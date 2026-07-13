import { isExtensionContextInvalidatedError } from './contentRuntimeGuards'
import {
	type BridgeAuthorizationInput,
	isTrustedIndofunAigcOrigin,
	shouldExposePageBridge,
} from './pageBridgeAuth'

const PROTOCOL_VERSION = 2 as const
const INSTALL_SENTINEL = Symbol.for('page-agent-ext-v2-content-installed')
const MAX_ID_LENGTH = 128
export const MAX_TERMINAL_TASK_STATES = 100

type BridgeAction = 'execute' | 'stop' | 'taskStatus' | 'ping' | 'setAppearance'
type BridgeResponseAction = 'ack' | 'status_change' | 'activity' | 'heartbeat' | 'result' | 'error'

interface BridgeRequest {
	channel: 'PAGE_AGENT_EXT_V2_REQUEST'
	protocolVersion: 2
	bridgeSessionId: string
	clientInstanceId: string
	requestId: string
	operationId: string
	action: BridgeAction
	payload?: unknown
}

interface BridgeResponse {
	channel: 'PAGE_AGENT_EXT_V2_RESPONSE'
	protocolVersion: 2
	bridgeSessionId: string
	requestId: string
	operationId: string
	action: BridgeResponseAction
	payload?: unknown
	error?: { errorCode: string }
}

interface BridgeWindow extends EventTarget {
	readonly location: { readonly origin: string }
	postMessage(message: unknown, targetOrigin: string): void
	[INSTALL_SENTINEL]?: PlatformBridgeContentController
}

interface BridgeAgent extends EventTarget {
	status: string
	execute(task: string): Promise<unknown>
	stop(): void
	dispose(): void
}

interface PlatformBridgeContentDeps {
	sendRuntimeMessage(message: Record<string, unknown>): Promise<any>
	createAgent(config: Record<string, unknown>): BridgeAgent | Promise<BridgeAgent>
	saveAppearance(appearance: unknown): Promise<unknown>
	allowUnboundSession?: boolean
	runtimeMessages?: {
		addListener(listener: (message: unknown) => void): void
		removeListener(listener: (message: unknown) => void): void
	}
	heartbeatIntervalMs?: number
	onResponse?(response: BridgeResponse): void
}

interface PlatformBridgeContentController {
	dispose(): void
}

interface TaskRecord {
	request: BridgeRequest
	agent: BridgeAgent | null
	heartbeatTimer: ReturnType<typeof setInterval> | null
	heartbeatInFlight: boolean
	terminal: boolean
}

export async function initializeAuthorizedPlatformBridges(
	authorization: BridgeAuthorizationInput,
	actions: {
		installV2(options: { allowUnboundSession: boolean }): void
		installLegacy(): void
		injectMainWorld(): Promise<unknown>
	}
): Promise<boolean> {
	if (!shouldExposePageBridge(authorization)) return false
	actions.installV2({
		allowUnboundSession: !isTrustedIndofunAigcOrigin(authorization.href),
	})
	actions.installLegacy()
	await actions.injectMainWorld()
	return true
}

export function installPlatformBridgeContent(
	target: BridgeWindow,
	deps: PlatformBridgeContentDeps
): PlatformBridgeContentController {
	const installed = target[INSTALL_SENTINEL]
	if (installed) return installed

	const heartbeatIntervalMs = deps.heartbeatIntervalMs ?? 10_000
	const allowUnboundSession = deps.allowUnboundSession === true
	const activeTasks = new Map<string, TaskRecord>()
	const taskStates = new Map<string, 'completed' | 'interrupted'>()
	let boundSession: { bridgeSessionId: string; clientInstanceId: string } | null = null
	let disposed = false

	function handleRuntimeMessage(message: unknown) {
		if (!isPlainObject(message)) return
		if (message.type !== 'PAGE_AGENT_PLATFORM_SESSION_INIT') return
		if (message.protocolVersion !== PROTOCOL_VERSION) return
		if (!validId(message.bridgeSessionId) || !validClientInstanceId(message.clientInstanceId)) {
			return
		}
		boundSession = {
			bridgeSessionId: message.bridgeSessionId,
			clientInstanceId: message.clientInstanceId,
		}
	}

	deps.runtimeMessages?.addListener(handleRuntimeMessage)

	function rememberTaskState(requestId: string, state: 'completed' | 'interrupted') {
		taskStates.delete(requestId)
		taskStates.set(requestId, state)
		while (taskStates.size > MAX_TERMINAL_TASK_STATES) {
			const oldestRequestId = taskStates.keys().next().value
			if (typeof oldestRequestId !== 'string') break
			taskStates.delete(oldestRequestId)
		}
	}

	function post(
		request: Pick<BridgeRequest, 'bridgeSessionId' | 'requestId' | 'operationId'>,
		action: BridgeResponseAction,
		value?: unknown
	) {
		const response: BridgeResponse = {
			channel: 'PAGE_AGENT_EXT_V2_RESPONSE',
			protocolVersion: PROTOCOL_VERSION,
			bridgeSessionId: request.bridgeSessionId,
			requestId: request.requestId,
			operationId: request.operationId,
			action,
			...(action === 'error'
				? { error: { errorCode: String((value as { errorCode?: unknown })?.errorCode) } }
				: { payload: value }),
		}
		target.postMessage(response, target.location.origin)
		deps.onResponse?.(response)
	}

	async function finalizeTask(record: TaskRecord, state: 'completed' | 'interrupted') {
		try {
			const response = await deps.sendRuntimeMessage({
				type: 'TASK_LEASE_FINALIZE',
				requestId: record.request.requestId,
				state,
			})
			if (response?.ok !== true || response.status !== state) {
				throw new Error('Task finalization failed')
			}
		} catch {
			// Keep the active lease when the terminal tombstone cannot be persisted.
			throw new Error('Task finalization failed')
		}
	}

	async function finishTask(
		record: TaskRecord,
		state: 'completed' | 'interrupted',
		action: 'result' | 'error',
		value: unknown
	) {
		if (record.terminal) return false
		record.terminal = true
		if (record.heartbeatTimer !== null) clearInterval(record.heartbeatTimer)
		activeTasks.delete(record.request.requestId)
		try {
			await finalizeTask(record, state)
		} catch {
			record.agent?.dispose()
			post(record.request, 'error', { errorCode: 'PAGE_AGENT_TASK_INTERRUPTED' })
			return false
		}
		rememberTaskState(record.request.requestId, state)
		record.agent?.dispose()
		post(record.request, action, value)
		return true
	}

	async function heartbeat(record: TaskRecord) {
		if (record.terminal || record.heartbeatInFlight) return
		record.heartbeatInFlight = true
		try {
			const response = await deps.sendRuntimeMessage({
				type: 'TASK_LEASE_HEARTBEAT',
				requestId: record.request.requestId,
			})
			if (record.terminal) return
			if (response?.ok === true) {
				post(record.request, 'heartbeat', { state: 'running' })
				return
			}
			const errorCode = stableRuntimeErrorCode(response?.errorCode)
			record.agent?.stop()
			await finishTask(record, 'interrupted', 'error', { errorCode })
		} catch (error) {
			if (record.terminal) return
			const errorCode = isExtensionContextInvalidatedError(error)
				? 'PAGE_AGENT_EXTENSION_CONTEXT_INVALIDATED'
				: 'PAGE_AGENT_TASK_INTERRUPTED'
			record.agent?.stop()
			await finishTask(record, 'interrupted', 'error', { errorCode })
		} finally {
			record.heartbeatInFlight = false
		}
	}

	async function execute(request: BridgeRequest) {
		const payload = parseExecutePayload(request.payload)
		if (!payload || payload.clientInstanceId !== request.clientInstanceId) {
			post(request, 'error', { errorCode: 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE' })
			return
		}

		let acquisition: any
		try {
			acquisition = await deps.sendRuntimeMessage({
				type: 'TASK_LEASE_ACQUIRE',
				requestId: request.requestId,
				clientInstanceId: payload.clientInstanceId,
			})
		} catch (error) {
			post(request, 'error', {
				errorCode: isExtensionContextInvalidatedError(error)
					? 'PAGE_AGENT_EXTENSION_CONTEXT_INVALIDATED'
					: 'PAGE_AGENT_TASK_INTERRUPTED',
			})
			return
		}

		if (acquisition?.ok !== true) {
			post(request, 'error', { errorCode: stableRuntimeErrorCode(acquisition?.errorCode) })
			return
		}
		if (acquisition.duplicate === true) {
			if (acquisition.terminal?.state === 'completed') {
				rememberTaskState(request.requestId, 'completed')
				post(request, 'result', { state: 'completed', reconciled: true, duplicate: true })
				return
			}
			if (acquisition.terminal?.state === 'interrupted') {
				rememberTaskState(request.requestId, 'interrupted')
				post(request, 'error', { errorCode: 'PAGE_AGENT_TASK_INTERRUPTED' })
				return
			}
			post(request, 'ack', { state: 'running', duplicate: true })
			post(request, 'result', { state: 'running', duplicate: true, reconciled: true })
			return
		}
		if (acquisition.acquired !== true) {
			post(request, 'error', { errorCode: 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE' })
			return
		}

		const config = { ...payload.config }
		const appearance = config.appearance
		delete config.appearance
		const record: TaskRecord = {
			request,
			agent: null,
			heartbeatInFlight: false,
			terminal: false,
			heartbeatTimer: null,
		}
		activeTasks.set(request.requestId, record)
		record.heartbeatTimer = setInterval(() => void heartbeat(record), heartbeatIntervalMs)
		post(request, 'ack', { state: 'running', duplicate: false })
		try {
			if (appearance !== undefined) await deps.saveAppearance(appearance)
			if (record.terminal) return
			const agent = await deps.createAgent(config)
			if (record.terminal) {
				agent.dispose()
				return
			}
			record.agent = agent

			agent.addEventListener('statuschange', () => {
				if (!record.terminal) post(request, 'status_change', agent.status)
			})
			agent.addEventListener('activity', (event) => {
				if (!record.terminal) post(request, 'activity', (event as CustomEvent).detail)
			})

			if (record.terminal) return
			try {
				const result = await agent.execute(payload.task)
				await finishTask(record, 'completed', 'result', result)
			} catch (error) {
				await finishTask(record, 'interrupted', 'error', {
					errorCode: isExtensionContextInvalidatedError(error)
						? 'PAGE_AGENT_EXTENSION_CONTEXT_INVALIDATED'
						: 'PAGE_AGENT_TASK_INTERRUPTED',
				})
			}
		} catch (error) {
			await finishTask(record, 'interrupted', 'error', {
				errorCode: isExtensionContextInvalidatedError(error)
					? 'PAGE_AGENT_EXTENSION_CONTEXT_INVALIDATED'
					: 'PAGE_AGENT_TASK_INTERRUPTED',
			})
		}
	}

	async function stop(request: BridgeRequest) {
		const record = activeTasks.get(request.requestId)
		if (record) {
			record.agent?.stop()
			const finalized = await finishTask(record, 'interrupted', 'result', { state: 'stopped' })
			if (!finalized) {
				post(request, 'error', { errorCode: 'PAGE_AGENT_TASK_INTERRUPTED' })
				return
			}
			post(request, 'result', { state: 'stopped' })
			return
		}

		if (taskStates.get(request.requestId) === 'interrupted') {
			post(request, 'result', { state: 'stopped' })
			return
		}
		if (taskStates.get(request.requestId) === 'completed') {
			post(request, 'result', { state: 'unknown' })
			return
		}

		let status: any
		try {
			status = await deps.sendRuntimeMessage({ type: 'TASK_STATUS', requestId: request.requestId })
			if (status?.ok !== true) {
				post(request, 'error', { errorCode: stableRuntimeErrorCode(status?.errorCode) })
				return
			}
			if (!isTaskStatus(status.status)) {
				post(request, 'error', { errorCode: 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE' })
				return
			}
			if (status.status === 'running') {
				const finalized = await deps.sendRuntimeMessage({
					type: 'TASK_LEASE_FINALIZE',
					requestId: request.requestId,
					state: 'interrupted',
				})
				if (finalized?.ok === true && finalized.status === 'interrupted') {
					rememberTaskState(request.requestId, 'interrupted')
					post(request, 'result', { state: 'stopped' })
					return
				}
				if (finalized?.ok === true && finalized.status === 'completed') {
					rememberTaskState(request.requestId, 'completed')
					post(request, 'result', { state: 'unknown' })
					return
				}
				post(request, 'error', {
					errorCode:
						finalized?.ok === false
							? stableRuntimeErrorCode(finalized.errorCode)
							: 'PAGE_AGENT_TASK_INTERRUPTED',
				})
				return
			}
			if (status.status === 'interrupted') {
				rememberTaskState(request.requestId, 'interrupted')
				post(request, 'result', { state: 'stopped' })
				return
			}
			if (status.status === 'completed') {
				rememberTaskState(request.requestId, 'completed')
				post(request, 'result', { state: 'unknown' })
				return
			}
		} catch (error) {
			post(request, 'error', {
				errorCode: isExtensionContextInvalidatedError(error)
					? 'PAGE_AGENT_EXTENSION_CONTEXT_INVALIDATED'
					: 'PAGE_AGENT_TASK_INTERRUPTED',
			})
			return
		}
		post(request, 'result', { state: 'unknown' })
	}

	async function taskStatus(request: BridgeRequest) {
		if (activeTasks.has(request.requestId)) {
			post(request, 'result', { state: 'running' })
			return
		}
		const localState = taskStates.get(request.requestId)
		if (localState) {
			post(request, 'result', { state: localState })
			return
		}
		try {
			const response = await deps.sendRuntimeMessage({
				type: 'TASK_STATUS',
				requestId: request.requestId,
			})
			if (response?.ok !== true || !isTaskStatus(response.status)) {
				post(request, 'error', { errorCode: stableRuntimeErrorCode(response?.errorCode) })
				return
			}
			post(request, 'result', { state: response.status })
		} catch (error) {
			post(request, 'error', {
				errorCode: isExtensionContextInvalidatedError(error)
					? 'PAGE_AGENT_EXTENSION_CONTEXT_INVALIDATED'
					: 'PAGE_AGENT_TASK_INTERRUPTED',
			})
		}
	}

	async function handleRequest(request: BridgeRequest) {
		switch (request.action) {
			case 'execute':
				await execute(request)
				return
			case 'stop':
				await stop(request)
				return
			case 'taskStatus':
				await taskStatus(request)
				return
			case 'ping':
				post(request, 'result', { bridgeSessionId: request.bridgeSessionId })
				return
			case 'setAppearance': {
				const appearance = isPlainObject(request.payload) ? request.payload.appearance : undefined
				await deps.saveAppearance(appearance)
				post(request, 'result', { ok: true })
			}
		}
	}

	function handleMessage(event: Event) {
		if (disposed) return
		const messageEvent = event as MessageEvent
		if (messageEvent.source !== target) return
		const parsed = parseRequest(messageEvent.data)
		if (parsed.ok) {
			if (
				!allowUnboundSession &&
				(parsed.request.bridgeSessionId !== boundSession?.bridgeSessionId ||
					parsed.request.clientInstanceId !== boundSession.clientInstanceId)
			) {
				return
			}
			void handleRequest(parsed.request).catch((error) => {
				post(parsed.request, 'error', {
					errorCode: isExtensionContextInvalidatedError(error)
						? 'PAGE_AGENT_EXTENSION_CONTEXT_INVALIDATED'
						: 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE',
				})
			})
			return
		}
		if (parsed.correlation) {
			post(parsed.correlation, 'error', { errorCode: 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE' })
		}
	}

	target.addEventListener('message', handleMessage)
	const controller: PlatformBridgeContentController = {
		dispose() {
			if (disposed) return
			disposed = true
			target.removeEventListener('message', handleMessage)
			deps.runtimeMessages?.removeListener(handleRuntimeMessage)
			for (const record of activeTasks.values()) {
				if (record.heartbeatTimer !== null) clearInterval(record.heartbeatTimer)
				record.agent?.stop()
				record.agent?.dispose()
			}
			activeTasks.clear()
		},
	}
	Object.defineProperty(target, INSTALL_SENTINEL, {
		value: controller,
		configurable: false,
		writable: false,
	})
	return controller
}

function parseRequest(value: unknown):
	| { ok: true; request: BridgeRequest }
	| {
			ok: false
			correlation?: Pick<BridgeRequest, 'bridgeSessionId' | 'requestId' | 'operationId'>
	  } {
	if (!isPlainObject(value) || value.channel !== 'PAGE_AGENT_EXT_V2_REQUEST') {
		return { ok: false }
	}
	const bridgeSessionId = validId(value.bridgeSessionId) ? value.bridgeSessionId : 'invalid-session'
	const clientInstanceId = validClientInstanceId(value.clientInstanceId)
		? value.clientInstanceId
		: 'invalid-client'
	const requestId = validId(value.requestId) ? value.requestId : 'invalid-request'
	const operationId = validId(value.operationId) ? value.operationId : 'invalid-operation'
	const correlation = { bridgeSessionId, requestId, operationId }
	if (value.protocolVersion !== PROTOCOL_VERSION) return { ok: false, correlation }
	if (
		bridgeSessionId !== value.bridgeSessionId ||
		clientInstanceId !== value.clientInstanceId ||
		requestId !== value.requestId ||
		operationId !== value.operationId ||
		!isBridgeAction(value.action)
	) {
		return { ok: false, correlation }
	}
	if (value.action === 'taskStatus' && !isSerializedWithinLimit(value, 16_384)) {
		return { ok: false, correlation }
	}
	return { ok: true, request: value as unknown as BridgeRequest }
}

function parseExecutePayload(
	value: unknown
): { clientInstanceId: string; task: string; config: Record<string, unknown> } | null {
	if (!isPlainObject(value)) return null
	if (
		!validId(value.clientInstanceId) ||
		typeof value.task !== 'string' ||
		value.task.trim().length === 0
	) {
		return null
	}
	if (!isPlainObject(value.config)) return null
	return { clientInstanceId: value.clientInstanceId, task: value.task, config: value.config }
}

function isBridgeAction(value: unknown): value is BridgeAction {
	return (
		value === 'execute' ||
		value === 'stop' ||
		value === 'taskStatus' ||
		value === 'ping' ||
		value === 'setAppearance'
	)
}

function isTaskStatus(
	value: unknown
): value is 'running' | 'completed' | 'interrupted' | 'unknown' {
	return (
		value === 'running' || value === 'completed' || value === 'interrupted' || value === 'unknown'
	)
}

function isSerializedWithinLimit(value: unknown, maximumBytes: number): boolean {
	try {
		return new TextEncoder().encode(JSON.stringify(value)).byteLength <= maximumBytes
	} catch {
		return false
	}
}

function stableRuntimeErrorCode(value: unknown): string {
	switch (value) {
		case 'PAGE_AGENT_BUSY':
		case 'PAGE_AGENT_TASK_INTERRUPTED':
		case 'PAGE_AGENT_EXTENSION_CONTEXT_INVALIDATED':
			return value
		default:
			return 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE'
	}
}

function validId(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH
}

function validClientInstanceId(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= 64
}

function isPlainObject(value: unknown): value is Record<string, any> {
	if (typeof value !== 'object' || value === null) return false
	const prototype = Object.getPrototypeOf(value)
	return prototype === Object.prototype || prototype === null
}
