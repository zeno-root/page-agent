import type { AgentActivity, AgentStatus, ExecutionResult } from '@page-agent/core'

import type { ExecuteConfig, PlatformAppearanceConfig } from '../entrypoints/main-world'

const PROTOCOL_VERSION = 2 as const
const CAPABILITIES = Object.freeze(['execute', 'stop', 'taskStatus', 'appearance'] as const)
const INSTALL_SENTINEL = Symbol.for('page-agent-ext-v2-main-installed')
const MAX_BRIDGE_SESSION_ID_LENGTH = 128
const MAX_CLIENT_INSTANCE_ID_LENGTH = 64

type StableBridgeErrorCode =
	| 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE'
	| 'PAGE_AGENT_BRIDGE_HEARTBEAT_TIMEOUT'
	| 'PAGE_AGENT_EXTENSION_CONTEXT_INVALIDATED'
	| 'PAGE_AGENT_BRIDGE_SESSION_STALE'
	| 'PAGE_AGENT_BUSY'
	| 'PAGE_AGENT_TASK_INTERRUPTED'

type BridgeResponseAction = 'ack' | 'status_change' | 'activity' | 'heartbeat' | 'result' | 'error'

interface BridgeResponse {
	channel: 'PAGE_AGENT_EXT_V2_RESPONSE'
	protocolVersion: 2
	bridgeSessionId: string
	requestId: string
	operationId: string
	action: BridgeResponseAction
	payload?: unknown
	error?: unknown
}

interface BridgeWindow extends EventTarget {
	readonly location: { readonly origin: string }
	postMessage(message: unknown, targetOrigin: string): void
	dispatchEvent(event: Event): boolean
	PAGE_AGENT_EXT_V2?: PageAgentExtV2Factory
	[INSTALL_SENTINEL]?: PageAgentExtV2Factory
}

export interface PageAgentExtV2Factory {
	readonly protocolVersion: 2
	readonly capabilities: typeof CAPABILITIES
	bindSession(input: { bridgeSessionId: string; clientInstanceId: string }): PageAgentExtV2Session
}

export interface RunningDuplicateExecutionResult {
	state: 'running'
	duplicate: true
	reconciled: true
}

export interface PageAgentExtV2Session {
	readonly protocolVersion: 2
	readonly capabilities: typeof CAPABILITIES
	execute(input: {
		requestId: string
		clientInstanceId: string
		task: string
		config: ExecuteConfig
	}): Promise<ExecutionResult | RunningDuplicateExecutionResult>
	stop(requestId: string): Promise<{ state: 'stopped' | 'unknown' }>
	taskStatus(
		requestId: string
	): Promise<{ state: 'running' | 'completed' | 'interrupted' | 'unknown' }>
	ping(): Promise<{ bridgeSessionId: string }>
	setAppearance(appearance: PlatformAppearanceConfig): Promise<{ ok: true }>
	dispose(): void
}

export class PlatformBridgeError extends Error {
	constructor(readonly code: StableBridgeErrorCode) {
		super(code)
		this.name = 'PlatformBridgeError'
	}
}

export function installPlatformBridgeMain(
	target: BridgeWindow,
	options: {
		requestTimeoutMs?: number
		heartbeatTimeoutMs?: number
		createOperationId?: () => string
	} = {}
): PageAgentExtV2Factory {
	const installed = target[INSTALL_SENTINEL]
	if (installed) return installed

	const requestTimeoutMs = options.requestTimeoutMs ?? 3_000
	const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 30_000
	const createOperationId = options.createOperationId ?? (() => crypto.randomUUID())
	const factory = Object.freeze<PageAgentExtV2Factory>({
		protocolVersion: PROTOCOL_VERSION,
		capabilities: CAPABILITIES,
		bindSession(input) {
			assertBoundId('bridgeSessionId', input.bridgeSessionId, MAX_BRIDGE_SESSION_ID_LENGTH)
			assertBoundId('clientInstanceId', input.clientInstanceId, MAX_CLIENT_INSTANCE_ID_LENGTH)
			return createBoundSession(target, input, {
				requestTimeoutMs,
				heartbeatTimeoutMs,
				createOperationId,
			})
		},
	})

	Object.defineProperty(target, INSTALL_SENTINEL, {
		value: factory,
		configurable: false,
		writable: false,
	})
	Object.defineProperty(target, 'PAGE_AGENT_EXT_V2', {
		value: factory,
		configurable: false,
		writable: false,
	})
	target.dispatchEvent(new Event('page-agent-ext-v2-ready'))
	return factory
}

function createBoundSession(
	target: BridgeWindow,
	bound: { bridgeSessionId: string; clientInstanceId: string },
	options: {
		requestTimeoutMs: number
		heartbeatTimeoutMs: number
		createOperationId: () => string
	}
): PageAgentExtV2Session {
	let disposed = false
	const pending = new Set<(error: PlatformBridgeError) => void>()

	function ensureActive() {
		if (disposed) throw new Error('PageAgentExtV2Session has been disposed')
	}

	function request<T>(input: {
		requestId: string
		operationId: string
		action: 'execute' | 'stop' | 'taskStatus' | 'ping' | 'setAppearance'
		payload?: unknown
		onEvent?: (response: BridgeResponse, resetHeartbeat: () => void) => void
		expectsHeartbeat?: boolean
	}): Promise<T> {
		ensureActive()
		assertBoundId('requestId', input.requestId, 128)
		assertBoundId('operationId', input.operationId, 128)

		return new Promise<T>((resolve, reject) => {
			let requestTimer: ReturnType<typeof setTimeout> | undefined
			let heartbeatTimer: ReturnType<typeof setTimeout> | undefined
			let settled = false

			const cleanup = () => {
				if (requestTimer !== undefined) clearTimeout(requestTimer)
				if (heartbeatTimer !== undefined) clearTimeout(heartbeatTimer)
				target.removeEventListener('message', handleMessage)
				pending.delete(interrupt)
			}
			const fail = (error: PlatformBridgeError) => {
				if (settled) return
				settled = true
				cleanup()
				reject(error)
			}
			const finish = (value: unknown) => {
				if (settled) return
				settled = true
				cleanup()
				resolve(value as T)
			}
			const interrupt = (error: PlatformBridgeError) => fail(error)
			const resetHeartbeat = () => {
				if (!input.expectsHeartbeat) return
				if (heartbeatTimer !== undefined) clearTimeout(heartbeatTimer)
				heartbeatTimer = setTimeout(
					() => fail(new PlatformBridgeError('PAGE_AGENT_BRIDGE_HEARTBEAT_TIMEOUT')),
					options.heartbeatTimeoutMs
				)
			}
			function handleMessage(event: Event) {
				const messageEvent = event as MessageEvent
				if (messageEvent.source !== target) return
				const response = parseResponse(messageEvent.data)
				if (!response) {
					const candidate = messageEvent.data as Record<string, unknown> | null
					if (
						candidate?.channel === 'PAGE_AGENT_EXT_V2_RESPONSE' &&
						candidate.requestId === input.requestId &&
						candidate.bridgeSessionId === bound.bridgeSessionId &&
						candidate.operationId === input.operationId
					) {
						fail(new PlatformBridgeError('PAGE_AGENT_PROTOCOL_INCOMPATIBLE'))
					}
					return
				}
				if (response.bridgeSessionId !== bound.bridgeSessionId) return
				if (response.requestId !== input.requestId) return
				if (response.operationId !== input.operationId) return

				switch (response.action) {
					case 'ack':
						if (requestTimer !== undefined) clearTimeout(requestTimer)
						requestTimer = undefined
						resetHeartbeat()
						input.onEvent?.(response, resetHeartbeat)
						return
					case 'heartbeat':
						resetHeartbeat()
						input.onEvent?.(response, resetHeartbeat)
						return
					case 'status_change':
					case 'activity':
						input.onEvent?.(response, resetHeartbeat)
						return
					case 'result':
						finish(response.payload)
						return
					case 'error':
						fail(new PlatformBridgeError(parseStableErrorCode(response.error)))
				}
			}

			pending.add(interrupt)
			target.addEventListener('message', handleMessage)
			requestTimer = setTimeout(
				() => fail(new PlatformBridgeError('PAGE_AGENT_BRIDGE_HEARTBEAT_TIMEOUT')),
				options.requestTimeoutMs
			)
			target.postMessage(
				{
					channel: 'PAGE_AGENT_EXT_V2_REQUEST',
					protocolVersion: PROTOCOL_VERSION,
					bridgeSessionId: bound.bridgeSessionId,
					clientInstanceId: bound.clientInstanceId,
					requestId: input.requestId,
					operationId: input.operationId,
					action: input.action,
					...(input.payload === undefined ? {} : { payload: input.payload }),
				},
				target.location.origin
			)
		})
	}

	const session: PageAgentExtV2Session = {
		protocolVersion: PROTOCOL_VERSION,
		capabilities: CAPABILITIES,
		execute(input) {
			if (input.clientInstanceId !== bound.clientInstanceId) {
				return Promise.reject(new PlatformBridgeError('PAGE_AGENT_BRIDGE_SESSION_STALE'))
			}
			const {
				onStatusChange,
				onActivity,
				onHistoryUpdate: _onHistoryUpdate,
				...wireConfig
			} = input.config
			return request<ExecutionResult | RunningDuplicateExecutionResult>({
				requestId: input.requestId,
				operationId: options.createOperationId(),
				action: 'execute',
				payload: {
					clientInstanceId: bound.clientInstanceId,
					task: input.task,
					config: wireConfig,
				},
				expectsHeartbeat: true,
				onEvent(response) {
					if (response.action === 'ack') onStatusChange?.('running' as AgentStatus)
					if (response.action === 'status_change') {
						onStatusChange?.(response.payload as AgentStatus)
					}
					if (response.action === 'activity') {
						onActivity?.(response.payload as AgentActivity)
					}
				},
			})
		},
		stop(taskRequestId) {
			return request({
				requestId: taskRequestId,
				operationId: options.createOperationId(),
				action: 'stop',
			})
		},
		taskStatus(taskRequestId) {
			return request({
				requestId: taskRequestId,
				operationId: options.createOperationId(),
				action: 'taskStatus',
			})
		},
		ping() {
			return request({
				requestId: bound.clientInstanceId,
				operationId: options.createOperationId(),
				action: 'ping',
			})
		},
		setAppearance(appearance) {
			return request({
				requestId: bound.clientInstanceId,
				operationId: options.createOperationId(),
				action: 'setAppearance',
				payload: { appearance },
			})
		},
		dispose() {
			if (disposed) return
			disposed = true
			for (const interrupt of [...pending]) {
				interrupt(new PlatformBridgeError('PAGE_AGENT_TASK_INTERRUPTED'))
			}
		},
	}

	return Object.freeze(session)
}

function parseResponse(value: unknown): BridgeResponse | null {
	if (!isPlainObject(value)) return null
	if (value.channel !== 'PAGE_AGENT_EXT_V2_RESPONSE') return null
	if (value.protocolVersion !== PROTOCOL_VERSION) return null
	if (
		typeof value.bridgeSessionId !== 'string' ||
		typeof value.requestId !== 'string' ||
		typeof value.operationId !== 'string' ||
		value.operationId.length === 0 ||
		value.operationId.length > 128
	) {
		return null
	}
	if (!isResponseAction(value.action)) return null
	return value as unknown as BridgeResponse
}

function isResponseAction(value: unknown): value is BridgeResponseAction {
	return (
		value === 'ack' ||
		value === 'status_change' ||
		value === 'activity' ||
		value === 'heartbeat' ||
		value === 'result' ||
		value === 'error'
	)
}

function parseStableErrorCode(value: unknown): StableBridgeErrorCode {
	if (!isPlainObject(value)) return 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE'
	switch (value.errorCode) {
		case 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE':
		case 'PAGE_AGENT_BRIDGE_HEARTBEAT_TIMEOUT':
		case 'PAGE_AGENT_EXTENSION_CONTEXT_INVALIDATED':
		case 'PAGE_AGENT_BRIDGE_SESSION_STALE':
		case 'PAGE_AGENT_BUSY':
		case 'PAGE_AGENT_TASK_INTERRUPTED':
			return value.errorCode
		default:
			return 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE'
	}
}

function assertBoundId(name: string, value: unknown, maxLength: number): asserts value is string {
	if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
		throw new TypeError(`${name} must be a non-empty string up to ${maxLength} characters`)
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null) return false
	const prototype = Object.getPrototypeOf(value)
	return prototype === Object.prototype || prototype === null
}
