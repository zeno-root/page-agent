export const PAGE_AGENT_PROTOCOL_VERSION = 2 as const
export const REQUIRED_CAPABILITIES = Object.freeze(['execute', 'stop', 'taskStatus'] as const)
export const PLATFORM_CAPABILITIES = Object.freeze([
	...REQUIRED_CAPABILITIES,
	'appearance',
	'discordSessionsV1',
	'discordConversationV1',
	'discordMessageSendV1',
	'discordConfirmV1',
] as const)

export interface DiscordSessionsRequest {
	tabId: number
	generation: number
}

export interface DiscordConversationRequest extends DiscordSessionsRequest {
	targetRef: string
	limit: 20
	maxChars: 8000
}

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

export interface PlatformHelloRequest {
	protocolVersion: typeof PAGE_AGENT_PROTOCOL_VERSION
	clientInstanceId: string
}

export function parsePlatformHello(value: unknown): PlatformHelloRequest | null {
	if (!isRecord(value)) return null
	if (!sameKeys(Object.keys(value), ['clientInstanceId', 'protocolVersion', 'type'])) return null
	if (value.type !== 'PAGE_AGENT_PLATFORM_HELLO') return null
	if (value.protocolVersion !== PAGE_AGENT_PROTOCOL_VERSION) return null
	if (!isBoundedId(value.clientInstanceId, 64)) return null
	return {
		protocolVersion: PAGE_AGENT_PROTOCOL_VERSION,
		clientInstanceId: value.clientInstanceId,
	}
}

export function parseDiscordSessionsRequest(value: unknown): DiscordSessionsRequest | null {
	if (!isRecord(value)) return null
	if (!sameKeys(Object.keys(value), ['generation', 'tabId', 'type'])) return null
	if (value.type !== 'DISCORD_SESSIONS_SCAN_V1') return null
	if (!isPositiveSafeInteger(value.tabId) || !isNonNegativeSafeInteger(value.generation)) return null
	return { tabId: value.tabId, generation: value.generation }
}

export function parseDiscordConversationRequest(value: unknown): DiscordConversationRequest | null {
	if (!isRecord(value)) return null
	if (!sameKeys(Object.keys(value), ['generation', 'limit', 'maxChars', 'tabId', 'targetRef', 'type'])) return null
	if (value.type !== 'DISCORD_CONVERSATION_READ_V1') return null
	if (
		!isPositiveSafeInteger(value.tabId) ||
		!isNonNegativeSafeInteger(value.generation) ||
		!isBoundedId(value.targetRef) ||
		value.limit !== 20 ||
		value.maxChars !== 8000
	) return null
	return {
		tabId: value.tabId,
		targetRef: value.targetRef,
		generation: value.generation,
		limit: 20,
		maxChars: 8000,
	}
}

export function isBoundedId(value: unknown, maximum = 128): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= maximum &&
		/^[A-Za-z0-9_-]+$/.test(value)
}

function isPositiveSafeInteger(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isNonNegativeSafeInteger(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sameKeys(actual: string[], expected: string[]): boolean {
	return [...actual].sort().join('\n') === [...expected].sort().join('\n')
}
