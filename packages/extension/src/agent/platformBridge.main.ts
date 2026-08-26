import { buildPageAgentExecuteConfig } from './pageBridgeAuth'
import {
	PAGE_AGENT_PROTOCOL_VERSION,
	PLATFORM_CAPABILITIES,
	isBoundedId,
} from './platformBridgeProtocol'

interface MainWorldTimers {
	setTimeout?: (callback: () => void, delay: number) => unknown
	clearTimeout?: (id: unknown) => void
}

interface PendingOperation {
	bridgeSessionId: string
	requestId: string
	operationId: string
	action: string
	resolve(value: unknown): void
	reject(error: unknown): void
	callbacks: {
		onStatusChange?: (value: unknown) => void
		onActivity?: (value: unknown) => void
		onHistoryUpdate?: (value: unknown) => void
	}
	timeoutId: unknown
}

export function installPlatformBridgeMain(
	windowRef: Window,
	targetOrigin: string,
	timers: MainWorldTimers = {}
) {
	const existing = (windowRef as any).PAGE_AGENT_EXT_V2
	if (existing?.protocolVersion === PAGE_AGENT_PROTOCOL_VERSION && typeof existing.bindSession === 'function') {
		return existing
	}

	const setTimer = timers.setTimeout ?? ((callback, delay) => globalThis.setTimeout(callback, delay))
	const clearTimer = timers.clearTimeout ?? ((id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>))
	const operations = new Map<string, PendingOperation>()
	const sessions = new Set<{ dispose(): void }>()
	let operationSequence = 0
	let disposed = false

	function handleMessage(event: MessageEvent) {
		if (event.source !== windowRef || event.origin !== targetOrigin || !isRecord(event.data)) return
		const message = event.data
		if (message.channel !== 'PAGE_AGENT_EXT_V2_RESPONSE' || message.protocolVersion !== 2) return
		if (!isBoundedId(message.operationId) || !isBoundedId(message.requestId) || !isBoundedId(message.bridgeSessionId)) return
		const pending = operations.get(message.operationId)
		if (!pending || pending.requestId !== message.requestId || pending.bridgeSessionId !== message.bridgeSessionId) return
		if (message.action === 'ack') {
			try { pending.callbacks.onStatusChange?.('running') } catch { /* Isolate page callbacks. */ }
			return
		}
		if (message.action === 'status_change') {
			try { pending.callbacks.onStatusChange?.(message.payload) } catch { /* Isolate page callbacks. */ }
			return
		}
		if (message.action === 'activity') {
			try { pending.callbacks.onActivity?.(message.payload) } catch { /* Isolate page callbacks. */ }
			return
		}
		if (message.action === 'history_change') {
			try { pending.callbacks.onHistoryUpdate?.(message.payload) } catch { /* Isolate page callbacks. */ }
			return
		}
		if (message.action === 'result') {
			finish(pending, (value) => pending.resolve(value), message.payload)
			return
		}
		if (message.action === 'error') {
			finish(pending, (error) => pending.reject(error), stableError(
				typeof message.errorCode === 'string' ? message.errorCode : 'PAGE_AGENT_TASK_INTERRUPTED'
			))
		}
	}

	function finish(pending: PendingOperation, settle: (value: any) => void, value: unknown) {
		if (!operations.delete(pending.operationId)) return
		if (pending.timeoutId !== null) clearTimer(pending.timeoutId)
		settle(value)
	}

	windowRef.addEventListener('message', handleMessage)

	const factory = Object.freeze({
		protocolVersion: PAGE_AGENT_PROTOCOL_VERSION,
		capabilities: PLATFORM_CAPABILITIES,
		bindSession(input: { bridgeSessionId: string; clientInstanceId: string }) {
			if (disposed || !isBoundedId(input?.bridgeSessionId) || !isBoundedId(input?.clientInstanceId, 64)) {
				throw stableError('PAGE_AGENT_BRIDGE_SESSION_STALE')
			}
			let sessionDisposed = false
			const ownedOperations = new Set<string>()

			function request(action: string, requestId: string, payload: unknown, callbacks = {}) {
				if (sessionDisposed || disposed) return Promise.reject(stableError('PAGE_AGENT_BRIDGE_SESSION_STALE'))
				if (!isBoundedId(requestId)) return Promise.reject(new TypeError('Invalid requestId'))
				const operationId = `v2-${++operationSequence}`
				return new Promise((resolve, reject) => {
					const pending: PendingOperation = {
						bridgeSessionId: input.bridgeSessionId,
						requestId,
						operationId,
						action,
						resolve,
						reject,
						callbacks,
						timeoutId: null,
					}
					pending.timeoutId = setTimer(() => {
						finish(
							pending,
							reject,
							stableError(action === 'execute'
								? 'PAGE_AGENT_TASK_INTERRUPTED'
								: 'PAGE_AGENT_BRIDGE_HEARTBEAT_TIMEOUT')
						)
					}, action === 'execute' ? 30 * 60_000 : 5_000)
					operations.set(operationId, pending)
					ownedOperations.add(operationId)
					windowRef.postMessage({
						channel: 'PAGE_AGENT_EXT_V2_REQUEST',
						protocolVersion: PAGE_AGENT_PROTOCOL_VERSION,
						bridgeSessionId: input.bridgeSessionId,
						clientInstanceId: input.clientInstanceId,
						requestId,
						operationId,
						action,
						payload,
					}, targetOrigin)
				})
			}

			const session = Object.freeze({
				protocolVersion: PAGE_AGENT_PROTOCOL_VERSION,
				capabilities: PLATFORM_CAPABILITIES,
				execute(executeInput: any) {
					if (!executeInput || executeInput.clientInstanceId !== input.clientInstanceId) {
						return Promise.reject(stableError('PAGE_AGENT_BRIDGE_SESSION_STALE'))
					}
					const config = isRecord(executeInput.config) ? executeInput.config : {}
					return request('execute', executeInput.requestId, {
						task: executeInput.task,
						config: buildPageAgentExecuteConfig(config),
					}, {
						onStatusChange: config.onStatusChange,
						onActivity: config.onActivity,
						onHistoryUpdate: config.onHistoryUpdate,
					})
				},
				stop(requestId: string) { return request('stop', requestId, {}) },
				taskStatus(requestId: string) { return request('taskStatus', requestId, {}) },
				ping() { return request('ping', `bridge-ping-${++operationSequence}`, {}) },
				setAppearance(appearance: unknown) {
					return request('setAppearance', `bridge-appearance-${++operationSequence}`, { appearance })
				},
				scanDiscordSessions(payload: unknown) {
					return request('scanDiscordSessions', `discord-sessions-${++operationSequence}`, payload)
				},
				readDiscordConversation(payload: unknown) {
					return request('readDiscordConversation', `discord-conversation-${++operationSequence}`, payload)
				},
				prepareDiscordMessage(payload: unknown) {
					return request('prepareDiscordMessage', `discord-prepare-${++operationSequence}`, payload)
				},
				resolveDiscordMessageConfirmation(payload: unknown) {
					return request('resolveDiscordMessageConfirmation', `discord-resolve-${++operationSequence}`, payload)
				},
				dispose() {
					if (sessionDisposed) return
					sessionDisposed = true
					for (const operationId of ownedOperations) {
						const pending = operations.get(operationId)
						if (pending) finish(
							pending,
							(error) => pending.reject(error),
							stableError('PAGE_AGENT_BRIDGE_SESSION_STALE')
						)
					}
					ownedOperations.clear()
					sessions.delete(session)
				},
			})
			sessions.add(session)
			return session
		},
		dispose() {
			if (disposed) return
			disposed = true
			for (const session of [...sessions]) session.dispose()
			windowRef.removeEventListener('message', handleMessage)
			if ((windowRef as any).PAGE_AGENT_EXT_V2 === factory) delete (windowRef as any).PAGE_AGENT_EXT_V2
		},
	})

	;(windowRef as any).PAGE_AGENT_EXT_V2 = factory
	return factory
}

function stableError(code: string): Error & { code: string } {
	const error = new Error(code) as Error & { code: string }
	error.code = code
	return error
}

function isRecord(value: unknown): value is Record<string, any> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}
