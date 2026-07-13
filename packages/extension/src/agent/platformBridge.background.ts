import {
	PAGE_AGENT_PROTOCOL_VERSION,
	REQUIRED_CAPABILITIES,
	parsePlatformHello,
} from './platformBridgeProtocol'
import { validatePlatformSender } from './platformBridgeSender'

const CONTENT_SCRIPT_FILE = 'content-scripts/content.js'
const MAIN_WORLD_SCRIPT_FILE = 'main-world.js'
const PLATFORM_BRIDGE_CAPABILITIES = [...REQUIRED_CAPABILITIES, 'appearance'] as const

export type PlatformHelloResponse =
	| {
			ok: true
			extensionVersion: string
			protocolVersion: typeof PAGE_AGENT_PROTOCOL_VERSION
			bridgeSessionId: string
			capabilities: typeof PLATFORM_BRIDGE_CAPABILITIES
	  }
	| {
			ok: false
			errorCode: 'PAGE_AGENT_BRIDGE_INJECTION_BLOCKED'
	  }

export function createPlatformBridgeBackground(deps: {
	runtimeVersion: string
	scripting: Pick<typeof chrome.scripting, 'executeScript'>
	tabs: Pick<typeof chrome.tabs, 'sendMessage'>
	randomUUID: () => string
}): {
	handleExternalMessage(
		message: unknown,
		sender: chrome.runtime.MessageSender
	): Promise<PlatformHelloResponse | undefined>
} {
	const sessions = new Map<string, Promise<PlatformHelloResponse>>()
	const tabInitializationQueues = new Map<number, Promise<void>>()

	return {
		async handleExternalMessage(message, sender) {
			const hello = parsePlatformHello(message)
			if (!hello) return

			const validatedSender = validatePlatformSender(sender)
			if (!validatedSender.ok) return

			const sessionKey = JSON.stringify([validatedSender.tabId, hello.clientInstanceId])
			const existingSession = sessions.get(sessionKey)
			if (existingSession) return existingSession

			const bridgeSessionId = deps.randomUUID()
			const session = enqueueTabInitialization(validatedSender.tabId, () =>
				injectBridge(validatedSender.tabId, bridgeSessionId, hello.clientInstanceId)
			)
			sessions.set(sessionKey, session)
			const response = await session
			if (!response.ok && sessions.get(sessionKey) === session) {
				sessions.delete(sessionKey)
			}
			return response
		},
	}

	function enqueueTabInitialization<T>(tabId: number, operation: () => Promise<T>): Promise<T> {
		const previous = tabInitializationQueues.get(tabId)
		const result = previous ? previous.then(operation) : operation()
		const queueTail = result.then(
			() => undefined,
			() => undefined
		)
		tabInitializationQueues.set(tabId, queueTail)
		void queueTail.then(() => {
			if (tabInitializationQueues.get(tabId) === queueTail) {
				tabInitializationQueues.delete(tabId)
			}
		})
		return result
	}

	async function injectBridge(
		tabId: number,
		bridgeSessionId: string,
		clientInstanceId: string
	): Promise<PlatformHelloResponse> {
		try {
			await deps.scripting.executeScript({
				target: { tabId },
				files: [CONTENT_SCRIPT_FILE],
				world: 'ISOLATED',
			})
			await deps.tabs.sendMessage(tabId, {
				type: 'PAGE_AGENT_PLATFORM_SESSION_INIT',
				protocolVersion: PAGE_AGENT_PROTOCOL_VERSION,
				bridgeSessionId,
				clientInstanceId,
			})
			await deps.scripting.executeScript({
				target: { tabId },
				files: [MAIN_WORLD_SCRIPT_FILE],
				world: 'MAIN',
			})

			return {
				ok: true,
				extensionVersion: deps.runtimeVersion,
				protocolVersion: PAGE_AGENT_PROTOCOL_VERSION,
				bridgeSessionId,
				capabilities: PLATFORM_BRIDGE_CAPABILITIES,
			}
		} catch {
			return {
				ok: false,
				errorCode: 'PAGE_AGENT_BRIDGE_INJECTION_BLOCKED',
			}
		}
	}
}

export function createLegacyOpenHubExternalHandler(deps: {
	openHub: (wsPort: number) => Promise<void>
	removeTab: (tabId: number) => Promise<unknown>
}): {
	handleExternalMessage(
		message: unknown,
		sender: chrome.runtime.MessageSender
	): Promise<LegacyOpenHubResponse | undefined>
} {
	return {
		async handleExternalMessage(message, sender) {
			if (!isLegacyOpenHubMessage(message)) return

			const validatedSender = validatePlatformSender(sender)
			if (!validatedSender.ok) return

			try {
				await deps.openHub(message.wsPort)
			} catch {
				return legacyOpenHubFailure()
			}

			try {
				void deps.removeTab(validatedSender.tabId).catch(() => {})
			} catch {
				// Launcher tab cleanup is best-effort after the Hub is open.
			}
			return { ok: true }
		},
	}
}

export type LegacyOpenHubResponse =
	| { ok: true }
	| { ok: false; errorCode: 'PAGE_AGENT_OPEN_HUB_FAILED' }

export function legacyOpenHubFailure(): LegacyOpenHubResponse {
	return { ok: false, errorCode: 'PAGE_AGENT_OPEN_HUB_FAILED' }
}

export function isLegacyOpenHubMessage(
	message: unknown
): message is { type: 'OPEN_HUB'; wsPort: number } {
	return (
		typeof message === 'object' &&
		message !== null &&
		(message as Record<string, unknown>).type === 'OPEN_HUB' &&
		typeof (message as Record<string, unknown>).wsPort === 'number'
	)
}
