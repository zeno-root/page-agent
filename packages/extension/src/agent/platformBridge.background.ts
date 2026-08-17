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
	})
}
