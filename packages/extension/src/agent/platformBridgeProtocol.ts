export const PAGE_AGENT_PROTOCOL_VERSION = 2

export const REQUIRED_CAPABILITIES = ['execute', 'stop', 'taskStatus'] as const

export type PlatformBridgeErrorCode =
	| 'PAGE_AGENT_EXTENSION_NOT_DETECTED'
	| 'PAGE_AGENT_EXTENSION_UPDATE_REQUIRED'
	| 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE'
	| 'PAGE_AGENT_BRIDGE_INJECTION_BLOCKED'
	| 'PAGE_AGENT_BRIDGE_HEARTBEAT_TIMEOUT'
	| 'PAGE_AGENT_EXTENSION_CONTEXT_INVALIDATED'
	| 'PAGE_AGENT_BRIDGE_SESSION_STALE'
	| 'PAGE_AGENT_BUSY'
	| 'PAGE_AGENT_TASK_INTERRUPTED'
	| 'PAGE_AGENT_UNSUPPORTED_BROWSER'

export interface PlatformHello {
	type: 'PAGE_AGENT_PLATFORM_HELLO'
	protocolVersion: typeof PAGE_AGENT_PROTOCOL_VERSION
	clientInstanceId: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null) return false
	const prototype = Object.getPrototypeOf(value)
	return prototype === Object.prototype || prototype === null
}

export function parsePlatformHello(value: unknown): PlatformHello | null {
	if (!isPlainObject(value)) return null
	try {
		if (new TextEncoder().encode(JSON.stringify(value)).byteLength > 16_384) return null
	} catch {
		return null
	}
	if (value.type !== 'PAGE_AGENT_PLATFORM_HELLO') return null
	if (value.protocolVersion !== PAGE_AGENT_PROTOCOL_VERSION) return null
	if (typeof value.clientInstanceId !== 'string') return null
	if (value.clientInstanceId.length === 0 || value.clientInstanceId.length > 64) {
		return null
	}

	return {
		type: 'PAGE_AGENT_PLATFORM_HELLO',
		protocolVersion: PAGE_AGENT_PROTOCOL_VERSION,
		clientInstanceId: value.clientInstanceId,
	}
}
