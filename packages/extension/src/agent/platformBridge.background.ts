import {
	PAGE_AGENT_PROTOCOL_VERSION,
	PLATFORM_CAPABILITIES,
	parsePlatformHello,
} from './platformBridgeProtocol'
import { validatePlatformSender } from './platformBridgeSender'

export interface PlatformHelloSuccess {
	ok: true
	extensionVersion: string
	protocolVersion: typeof PAGE_AGENT_PROTOCOL_VERSION
	bridgeSessionId: string
	capabilities: typeof PLATFORM_CAPABILITIES
}

export type PlatformHelloResponse = PlatformHelloSuccess | {
	ok: false
	errorCode: 'PAGE_AGENT_BRIDGE_INJECTION_BLOCKED'
}

export function createPlatformBridgeBackground(deps: {
	runtimeVersion: string
	scripting: Pick<typeof chrome.scripting, 'executeScript'>
	randomUUID: () => string
}) {
	const sessions = new Map<string, PlatformHelloSuccess>()

	return Object.freeze({
		async handleExternalMessage(
			message: unknown,
			sender: chrome.runtime.MessageSender
		): Promise<PlatformHelloResponse | undefined> {
			const hello = parsePlatformHello(message)
			if (!hello) return undefined
			const validatedSender = validatePlatformSender(sender)
			if (!validatedSender.ok) return undefined

			const cacheKey = `${validatedSender.tabId}\n${hello.clientInstanceId}`
			const existing = sessions.get(cacheKey)
			if (existing) return existing

			try {
				await deps.scripting.executeScript({
					target: { tabId: validatedSender.tabId },
					files: ['content-scripts/content.js'],
					world: 'ISOLATED',
				})
				await deps.scripting.executeScript({
					target: { tabId: validatedSender.tabId },
					files: ['main-world.js'],
					world: 'MAIN',
				})
			} catch {
				return { ok: false, errorCode: 'PAGE_AGENT_BRIDGE_INJECTION_BLOCKED' }
			}

			const response: PlatformHelloSuccess = {
				ok: true,
				extensionVersion: deps.runtimeVersion,
				protocolVersion: PAGE_AGENT_PROTOCOL_VERSION,
				bridgeSessionId: deps.randomUUID(),
				capabilities: PLATFORM_CAPABILITIES,
			}
			sessions.set(cacheKey, response)
			return response
		},

		handleInternalMessage(
			message: unknown,
			sender: chrome.runtime.MessageSender,
			sendResponse: (response: unknown) => void,
			extensionId: string
		): boolean {
			if (!isRecord(message) || message.type !== 'PAGE_AGENT_BRIDGE_SESSION_VALIDATE_V2') return false
			const tabId = sender.tab?.id
			const validSender = sender.id === extensionId && sender.frameId === 0 &&
				Number.isSafeInteger(tabId) && Number(tabId) > 0
			const validMessage = sameKeys(Object.keys(message), [
				'bridgeSessionId', 'clientInstanceId', 'type',
			]) && typeof message.bridgeSessionId === 'string' &&
				typeof message.clientInstanceId === 'string'
			const session = validSender && validMessage
				? sessions.get(`${Number(tabId)}\n${message.clientInstanceId}`)
				: null
			const ok = session?.bridgeSessionId === message.bridgeSessionId
			sendResponse(ok
				? { ok: true }
				: { ok: false, errorCode: 'PAGE_AGENT_BRIDGE_SESSION_STALE' })
			return true
		},
	})
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sameKeys(actual: string[], expected: string[]): boolean {
	return [...actual].sort().join('\n') === [...expected].sort().join('\n')
}
