import { isBoundedId } from './platformBridgeProtocol'
import {
	DiscordConfirmationGate,
	type DiscordRiskyActionInput,
} from './discord/DiscordConfirmationGate'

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
	discordConfirmationGate?: DiscordConfirmationGate
}) {
	const setHeartbeat = deps.setInterval ?? ((callback, delay) => globalThis.setInterval(callback, delay))
	const clearHeartbeat = deps.clearInterval ?? ((id) => globalThis.clearInterval(id as ReturnType<typeof setInterval>))
	let active: { requestId: string; heartbeatId: unknown } | null = null
	const discordGate = deps.discordConfirmationGate ?? new DiscordConfirmationGate()
	let discordPreparation: {
		risky: DiscordRiskyActionInput
		draft: string
		bridgeSessionId: string
		clientInstanceId: string
	} | null = null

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
			if (request.action === 'scanDiscordSessions') {
				const input = parseDiscordSessionsPayload(request.payload)
				if (!input) {
					post(request, 'error', { errorCode: 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE' })
					return
				}
				const response = await deps.sendRuntimeMessage({
					type: 'DISCORD_SESSIONS_SCAN_V1', tabId: input.tabId, generation: input.generation,
				})
				postDiscordResult(request, response, 'DISCORD_SESSION_INDEX_INVALID')
				return
			}
			if (request.action === 'readDiscordConversation') {
				const input = parseDiscordConversationPayload(request.payload)
				if (!input) {
					post(request, 'error', { errorCode: 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE' })
					return
				}
				const response = await deps.sendRuntimeMessage({
					type: 'DISCORD_CONVERSATION_READ_V1', ...input,
				})
				postDiscordResult(request, response, 'DISCORD_CONVERSATION_UNSUPPORTED')
				return
			}
			if (request.action === 'prepareDiscordMessage') {
				const input = parseDiscordPreparePayload(request.payload)
				if (!input) {
					post(request, 'error', { errorCode: 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE' })
					return
				}
				const preparation = await deps.sendRuntimeMessage({
					type: 'DISCORD_DIRECT_MESSAGE_PREPARE_V1', tabId: input.tabId,
					targetRef: input.targetRef, conversationNonce: input.conversationNonce,
				})
				if (!isDirectMessagePreparation(preparation)) {
					post(request, 'error', { errorCode: runtimeErrorCode(preparation, 'DISCORD_SEND_CONVERSATION_STALE') })
					return
				}
				if (discordPreparation) discordGate.revokeTask(discordPreparation.risky.taskId)
				const risky: DiscordRiskyActionInput = {
					taskId: `platform-chat-${request.bridgeSessionId}`,
					connectionId: request.clientInstanceId,
					tabId: input.tabId,
					actionType: 'send_message',
					targetSummary: preparation.targetSummary,
					contentSummary: `${input.draft.length} characters`,
					content: input.draft,
					bindingValue: input.conversationNonce,
					targetRef: input.targetRef,
				}
				const confirmation = discordGate.prepare(risky)
				discordPreparation = {
					risky, draft: input.draft,
					bridgeSessionId: request.bridgeSessionId,
					clientInstanceId: request.clientInstanceId,
				}
				post(request, 'result', { payload: {
					draft: input.draft,
					confirmation: {
						id: confirmation.confirmationId,
						content: input.draft,
						expiresAt: confirmation.expiresAt,
						targetLabel: confirmation.targetSummary,
					},
				} })
				return
			}
			if (request.action === 'resolveDiscordMessageConfirmation') {
				const input = parseDiscordResolvePayload(request.payload)
				if (!input || !discordPreparation ||
					discordPreparation.bridgeSessionId !== request.bridgeSessionId ||
					discordPreparation.clientInstanceId !== request.clientInstanceId) {
					post(request, 'error', { errorCode: input ? 'PAGE_AGENT_CONFIRMATION_EXPIRED' : 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE' })
					return
				}
				const binding = discordPreparation
				const authorization = discordGate.resolve({
					confirmationId: input.confirmationId, decision: input.decision,
				})
				if (!authorization) {
					discordPreparation = null
					post(request, 'result', { payload: { status: 'failed', errorCode: 'PAGE_AGENT_CONFIRMATION_REJECTED' } })
					return
				}
				let authorizationToken: string
				try {
					const current = await deps.sendRuntimeMessage({
						type: 'DISCORD_DIRECT_MESSAGE_PREPARE_V1', tabId: binding.risky.tabId,
						targetRef: binding.risky.targetRef, conversationNonce: binding.risky.bindingValue,
					})
					if (!isDirectMessagePreparation(current) || current.targetSummary !== binding.risky.targetSummary) {
						discordGate.revokeTask(binding.risky.taskId)
						discordPreparation = null
						post(request, 'error', { errorCode: 'PAGE_AGENT_CONFIRMATION_TARGET_CHANGED' })
						return
					}
					authorizationToken = discordGate.consume(binding.risky)
				} catch (error) {
					discordGate.revokeTask(binding.risky.taskId)
					discordPreparation = null
					throw error
				}
				discordPreparation = null
				const authorized = await deps.sendRuntimeMessage({
					type: 'DISCORD_CONFIRMATION_APPROVED_V1', ...authorization,
				})
				if (!isRecord(authorized) || authorized.success !== true) {
					post(request, 'error', { errorCode: 'PAGE_AGENT_CONFIRMATION_EXPIRED' })
					return
				}
				const sent = await deps.sendRuntimeMessage({
					type: 'DISCORD_DIRECT_MESSAGE_SEND_V1', tabId: binding.risky.tabId,
					targetRef: binding.risky.targetRef, conversationNonce: binding.risky.bindingValue,
					message: binding.draft, authorizationToken,
				})
				if (!isDirectMessageSendResponse(sent)) {
					post(request, 'result', { payload: { status: 'unknown', errorCode: 'DISCORD_SEND_RESULT_UNKNOWN' } })
					return
				}
				post(request, 'result', { payload: sent.result })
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

	function postDiscordResult(request: BridgeRequest, response: unknown, fallback: string) {
		if (isRecord(response) && response.success === true && hasOwn(response, 'snapshot')) {
			post(request, 'result', { payload: response.snapshot })
			return
		}
		post(request, 'error', { errorCode: runtimeErrorCode(response, fallback) })
	}
}

interface BridgeRequest {
	bridgeSessionId: string
	clientInstanceId: string
	requestId: string
	operationId: string
	action: 'execute' | 'stop' | 'taskStatus' | 'ping' | 'setAppearance' |
		'scanDiscordSessions' | 'readDiscordConversation' | 'prepareDiscordMessage' |
		'resolveDiscordMessageConfirmation'
	payload: unknown
}

function parseRequest(value: unknown): BridgeRequest | null {
	if (!isRecord(value) || value.channel !== 'PAGE_AGENT_EXT_V2_REQUEST' || value.protocolVersion !== 2) return null
	if (!isBoundedId(value.bridgeSessionId) || !isBoundedId(value.clientInstanceId, 64) ||
		!isBoundedId(value.requestId) || !isBoundedId(value.operationId)) return null
	if (![
		'execute', 'stop', 'taskStatus', 'ping', 'setAppearance',
		'scanDiscordSessions', 'readDiscordConversation', 'prepareDiscordMessage',
		'resolveDiscordMessageConfirmation',
	].includes(String(value.action))) return null
	return value as unknown as BridgeRequest
}

function parseDiscordSessionsPayload(value: unknown): { tabId: number; generation: number } | null {
	if (!hasExactKeys(value, ['connectionId', 'generation', 'tabId'])) return null
	if (!isBoundedId(value.connectionId) || !isPositiveInteger(value.tabId) || !isGeneration(value.generation)) return null
	return { tabId: value.tabId, generation: value.generation }
}

function parseDiscordConversationPayload(value: unknown): {
	tabId: number; targetRef: string; generation: number; limit: 20; maxChars: 8000
} | null {
	if (!hasExactKeys(value, ['generation', 'limit', 'maxChars', 'tabId', 'targetRef'])) return null
	if (!isPositiveInteger(value.tabId) || !isGeneration(value.generation) ||
		typeof value.targetRef !== 'string' || !/^dm_[A-Za-z0-9_-]{1,124}$/.test(value.targetRef) ||
		value.limit !== 20 || value.maxChars !== 8000) return null
	return {
		tabId: value.tabId, targetRef: value.targetRef, generation: value.generation,
		limit: 20, maxChars: 8000,
	}
}

function parseDiscordPreparePayload(value: unknown): {
	tabId: number; targetRef: string; conversationNonce: string; generation: number; draft: string
} | null {
	if (!hasExactKeys(value, ['conversationNonce', 'draft', 'generation', 'tabId', 'targetRef'])) return null
	if (!isPositiveInteger(value.tabId) || !isGeneration(value.generation) ||
		typeof value.targetRef !== 'string' || !/^dm_[A-Za-z0-9_-]{1,124}$/.test(value.targetRef) ||
		typeof value.conversationNonce !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value.conversationNonce) ||
		typeof value.draft !== 'string' || !value.draft.trim() || value.draft.length > 2_000) return null
	return {
		tabId: value.tabId, targetRef: value.targetRef, conversationNonce: value.conversationNonce,
		generation: value.generation, draft: value.draft,
	}
}

function parseDiscordResolvePayload(value: unknown): {
	confirmationId: string; decision: 'approve' | 'reject'; generation: number
} | null {
	if (!hasExactKeys(value, ['confirmationId', 'decision', 'generation'])) return null
	if (!isBoundedId(value.confirmationId) || !['approve', 'reject'].includes(String(value.decision)) ||
		!isGeneration(value.generation)) return null
	return {
		confirmationId: value.confirmationId,
		decision: value.decision as 'approve' | 'reject',
		generation: value.generation,
	}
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

function runtimeErrorCode(response: unknown, fallback: string): string {
	const error = isRecord(response) && typeof response.error === 'string' ? response.error : fallback
	return stableCode({ code: error })
}

function isDirectMessagePreparation(value: unknown): value is { success: true; targetSummary: string } {
	return hasExactKeys(value, ['success', 'targetSummary']) && value.success === true &&
		typeof value.targetSummary === 'string' && value.targetSummary.length > 0 && value.targetSummary.length <= 512
}

function isDirectMessageSendResponse(value: unknown): value is {
	success: true; result: { status: 'sent' | 'failed' | 'unknown'; errorCode?: string }
} {
	if (!hasExactKeys(value, ['result', 'success']) || value.success !== true || !isRecord(value.result)) return false
	if (!['sent', 'failed', 'unknown'].includes(String(value.result.status))) return false
	const keys = Object.keys(value.result).sort().join('\n')
	if (value.result.status === 'sent') {
		return keys === ['observedAt', 'status'].sort().join('\n') && isIsoTimestamp(value.result.observedAt)
	}
	return keys === ['errorCode', 'status'].sort().join('\n') && typeof value.result.errorCode === 'string'
}

function isIsoTimestamp(value: unknown): value is string {
	if (typeof value !== 'string' || value.length < 20 || value.length > 32) return false
	try {
		return new Date(value).toISOString() === value
	} catch {
		return false
	}
}

function isRecord(value: unknown): value is Record<string, any> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasExactKeys(value: unknown, keys: string[]): value is Record<string, any> {
	return isRecord(value) && Object.keys(value).sort().join('\n') === [...keys].sort().join('\n')
}

function hasOwn(value: object, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(value, key)
}

function isPositiveInteger(value: unknown): value is number {
	return Number.isSafeInteger(value) && Number(value) > 0
}

function isGeneration(value: unknown): value is number {
	return Number.isSafeInteger(value) && Number(value) >= 0
}
