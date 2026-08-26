import {
	handleDiscordConfirmationAuthorizationMessage,
	handlePageControlMessage,
} from '@/agent/RemotePageController.background'
import { handleTabControlMessage, setupTabEventsPort } from '@/agent/TabsController.background'
import { handleLlmFetchMessage } from '@/agent/backgroundFetch'
import { handleDiscordTabsScanMessage } from '@/agent/discord/DiscordTabs.background'
import { createPlatformBridgeBackground } from '@/agent/platformBridge.background'
import { createTaskLeaseManager, createTaskLeaseMessageHandler } from '@/agent/taskLease.background'

export default defineBackground(() => {
	console.log('[Background] Service Worker started')
	const platformBridge = createPlatformBridgeBackground({
		runtimeVersion: chrome.runtime.getManifest().version,
		scripting: chrome.scripting,
		randomUUID: () => crypto.randomUUID(),
	})
	const taskLeaseManager = createTaskLeaseManager({
		storage: chrome.storage.session,
		now: () => Date.now(),
	})
	const handleTaskLeaseMessage = createTaskLeaseMessageHandler({
		manager: taskLeaseManager,
		extensionId: chrome.runtime.id,
	})

	// tab change events

	setupTabEventsPort()

	// generate user auth token

	chrome.storage.local.get('PageAgentExtUserAuthToken').then((result) => {
		if (result.PageAgentExtUserAuthToken) return

		const userAuthToken = crypto.randomUUID()
		chrome.storage.local.set({ PageAgentExtUserAuthToken: userAuthToken })
	})

	// message proxy

	chrome.runtime.onMessage.addListener((message, sender, sendResponse): true | undefined => {
		if (platformBridge.handleInternalMessage(
			message, sender, sendResponse, chrome.runtime.id
		)) return true
		if (handleTaskLeaseMessage(message, sender, sendResponse)) return true
		const confirmationAuthorization = handleDiscordConfirmationAuthorizationMessage(
			message, sender, sendResponse
		)
		if (confirmationAuthorization) return confirmationAuthorization
		const discordResponse = handleDiscordTabsScanMessage(message, sender, sendResponse, chrome)
		if (discordResponse) {
			return discordResponse
		} else if (message.type === 'TAB_CONTROL') {
			return handleTabControlMessage(message, sender, sendResponse)
		} else if (message.type === 'PAGE_CONTROL') {
			return handlePageControlMessage(message, sender, sendResponse)
		} else if (message.type === 'LLM_FETCH') {
			return handleLlmFetchMessage(message, sendResponse)
		} else {
			sendResponse({ error: 'Unknown message type' })
			return
		}
	})

	// external messages (from localhost launcher page via externally_connectable)

	chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse): true => {
		void platformBridge.handleExternalMessage(message, sender).then(async (response) => {
			if (response !== undefined) {
				sendResponse(response)
				return
			}
			if (isTrustedOpenHubRequest(message, sender)) {
				await openOrFocusHubTab(message.wsPort)
				if (sender.tab?.id) await chrome.tabs.remove(sender.tab.id)
				sendResponse({ ok: true })
				return
			}
			sendResponse(undefined)
		}).catch(() => sendResponse({
			ok: false,
			errorCode: 'PAGE_AGENT_BRIDGE_INJECTION_BLOCKED',
		}))
		return true
	})

	// setup

	chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {})
})

function isTrustedOpenHubRequest(
	message: unknown,
	sender: chrome.runtime.MessageSender
): message is { type: 'OPEN_HUB'; wsPort: number } {
	if (typeof message !== 'object' || message === null || Array.isArray(message)) return false
	const record = message as Record<string, unknown>
	if (Object.keys(record).sort().join('\n') !== ['type', 'wsPort'].sort().join('\n')) return false
	if (record.type !== 'OPEN_HUB' || !Number.isSafeInteger(record.wsPort)) return false
	if (Number(record.wsPort) < 1 || Number(record.wsPort) > 65_535) return false
	if (sender.frameId !== 0 || !Number.isSafeInteger(sender.tab?.id) || Number(sender.tab?.id) <= 0) return false
	try {
		const pageUrl = new URL(sender.url ?? '')
		const tabUrl = new URL(sender.tab?.url ?? '')
		return pageUrl.origin === 'http://localhost:4800' && tabUrl.origin === pageUrl.origin
	} catch {
		return false
	}
}

async function openOrFocusHubTab(wsPort: number) {
	const hubUrl = chrome.runtime.getURL('hub.html')
	const existing = await chrome.tabs.query({ url: `${hubUrl}*` })

	if (existing.length > 0 && existing[0].id) {
		await chrome.tabs.update(existing[0].id, {
			active: true,
			url: `${hubUrl}?ws=${wsPort}`,
		})
		return
	}

	await chrome.tabs.create({ url: `${hubUrl}?ws=${wsPort}`, pinned: true })
}
