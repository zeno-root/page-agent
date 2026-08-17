import { isBoundedId } from './platformBridgeProtocol'

type RuntimeMessenger = (message: unknown) => Promise<any>

export interface PlatformBridgeTaskInput {
	requestId: string
	task: string
	config: Record<string, unknown>
	onStatusChange(value: unknown): void
	onActivity(value: unknown): void
	onHistoryUpdate(value: unknown): void
}

export function createPlatformBridgeContentHandler(deps: {
	windowRef: Window
	origin: string
	sendRuntimeMessage: RuntimeMessenger
	executeTask(input: PlatformBridgeTaskInput): Promise<unknown>
	stopTask(requestId: string): void | Promise<void>
	saveAppearance(appearance: unknown): Promise<void>
	setInterval?: (callback: () => void, delay: number) => unknown
	clearInterval?: (id: unknown) => void
}) {
	const setHeartbeat = deps.setInterval ?? ((callback, delay) => globalThis.setInterval(callback, delay))
	const clearHeartbeat = deps.clearInterval ?? ((id) => globalThis.clearInterval(id as ReturnType<typeof setInterval>))
	let active: { requestId: string; heartbeatId: unknown } | null = null

	function post(request: BridgeRequest, action: string, extra: Record<string, unknown> = {}) {
		deps.windowRef.postMessage({
			channel: 'PAGE_AGENT_EXT_V2_RESPONSE',
			protocolVersion: 2,
			bridgeSessionId: request.bridgeSessionId,
			requestId: request.requestId,
			operationId: request.operationId,
			action,
			...extra,
		}, deps.origin)
	}

	async function finishActive(requestId: string, state: 'completed' | 'interrupted') {
		if (active?.requestId === requestId) {
			clearHeartbeat(active.heartbeatId)
			active = null
		}
		await deps.sendRuntimeMessage({ type: 'PAGE_AGENT_TASK_FINALIZE_V2', requestId, state })
	}

	return async function handleMessage(event: MessageEvent): Promise<void> {
		if (event.source !== deps.windowRef || event.origin !== deps.origin) return
		const request = parseRequest(event.data)
		if (!request) return
		try {
			const sessionValidation = await deps.sendRuntimeMessage({
				type: 'PAGE_AGENT_BRIDGE_SESSION_VALIDATE_V2',
				bridgeSessionId: request.bridgeSessionId,
				clientInstanceId: request.clientInstanceId,
			})
			if (sessionValidation?.ok !== true) {
				post(request, 'error', { errorCode: 'PAGE_AGENT_BRIDGE_SESSION_STALE' })
				return
			}
			if (request.action === 'ping') {
				await deps.sendRuntimeMessage({ type: 'PAGE_AGENT_BRIDGE_PING_V2' })
				post(request, 'result', { payload: { bridgeSessionId: request.bridgeSessionId } })
				return
			}
			if (request.action === 'taskStatus') {
				const response = await deps.sendRuntimeMessage({
					type: 'PAGE_AGENT_TASK_STATUS_V2', requestId: request.requestId,
				})
				post(request, 'result', { payload: { state: normalizeTaskState(response?.state) } })
				return
			}
			if (request.action === 'setAppearance') {
				await deps.saveAppearance(isRecord(request.payload) ? request.payload.appearance : undefined)
				post(request, 'result', { payload: { ok: true } })
				return
			}
			if (request.action === 'stop') {
				await deps.stopTask(request.requestId)
				await finishActive(request.requestId, 'interrupted')
				post(request, 'result', { payload: { state: 'stopped' } })
				return
			}

			const input = parseExecutePayload(request.payload)
			if (!input) {
				post(request, 'error', { errorCode: 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE' })
				return
			}
			const lease = await deps.sendRuntimeMessage({
				type: 'PAGE_AGENT_TASK_LEASE_ACQUIRE_V2',
				requestId: request.requestId,
				clientInstanceId: request.clientInstanceId,
			})
			if (lease?.duplicate === true && lease?.acquired === true) {
				post(request, 'result', { payload: { state: 'running', duplicate: true, reconciled: true } })
				return
			}
			if (
				lease?.duplicate === true && lease?.acquired === false &&
				(lease?.terminalState === 'completed' || lease?.terminalState === 'interrupted')
			) {
				post(request, 'result', { payload: {
					state: lease.terminalState,
					duplicate: true,
					reconciled: true,
				} })
				return
			}
			if (lease?.acquired !== true) {
				post(request, 'error', { errorCode: 'PAGE_AGENT_BUSY' })
				return
			}

			post(request, 'ack', { payload: { state: 'running' } })
			const heartbeatId = setHeartbeat(() => {
				void deps.sendRuntimeMessage({
					type: 'PAGE_AGENT_TASK_HEARTBEAT_V2', requestId: request.requestId,
				}).catch(() => {})
			}, 10_000)
			active = { requestId: request.requestId, heartbeatId }
			try {
				const result = await deps.executeTask({
					requestId: request.requestId,
					task: input.task,
					config: input.config,
					onStatusChange: (payload) => post(request, 'status_change', { payload }),
					onActivity: (payload) => post(request, 'activity', { payload }),
					onHistoryUpdate: (payload) => post(request, 'history_change', { payload }),
				})
				await finishActive(request.requestId, 'completed')
				post(request, 'result', { payload: result })
			} catch (error) {
				await finishActive(request.requestId, 'interrupted')
				post(request, 'error', { errorCode: stableCode(error) })
			}
		} catch (error) {
			post(request, 'error', { errorCode: stableCode(error) })
		}
	}
}

interface BridgeRequest {
	bridgeSessionId: string
	clientInstanceId: string
	requestId: string
	operationId: string
	action: 'execute' | 'stop' | 'taskStatus' | 'ping' | 'setAppearance'
	payload: unknown
}

function parseRequest(value: unknown): BridgeRequest | null {
	if (!isRecord(value) || value.channel !== 'PAGE_AGENT_EXT_V2_REQUEST' || value.protocolVersion !== 2) return null
	if (!isBoundedId(value.bridgeSessionId) || !isBoundedId(value.clientInstanceId, 64) ||
		!isBoundedId(value.requestId) || !isBoundedId(value.operationId)) return null
	if (!['execute', 'stop', 'taskStatus', 'ping', 'setAppearance'].includes(String(value.action))) return null
	return value as unknown as BridgeRequest
}

function parseExecutePayload(value: unknown): { task: string; config: Record<string, unknown> } | null {
	if (!isRecord(value) || typeof value.task !== 'string' || value.task.trim().length === 0 || value.task.length > 20_000) return null
	if (!isRecord(value.config) || typeof value.config.baseURL !== 'string' || typeof value.config.model !== 'string') return null
	return { task: value.task, config: value.config }
}

function normalizeTaskState(value: unknown): 'running' | 'completed' | 'interrupted' | 'unknown' {
	return ['running', 'completed', 'interrupted'].includes(String(value))
		? value as 'running' | 'completed' | 'interrupted'
		: 'unknown'
}

function stableCode(error: unknown): string {
	const code = typeof (error as any)?.code === 'string' ? (error as any).code : ''
	return /^(?:PAGE_AGENT|DISCORD)_[A-Z0-9_]+$/.test(code) ? code : 'PAGE_AGENT_TASK_INTERRUPTED'
}

function isRecord(value: unknown): value is Record<string, any> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}
