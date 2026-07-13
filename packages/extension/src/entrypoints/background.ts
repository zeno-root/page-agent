import { handlePageControlMessage } from '@/agent/RemotePageController.background'
import { handleTabControlMessage, setupTabEventsPort } from '@/agent/TabsController.background'
import { handleLlmFetchMessage } from '@/agent/backgroundFetch'
import {
	createLegacyOpenHubExternalHandler,
	createPlatformBridgeBackground,
	isLegacyOpenHubMessage,
	legacyOpenHubFailure,
} from '@/agent/platformBridge.background'
import {
	createTaskLeaseManager,
	createTaskLeaseMessageHandler,
	isTaskLeaseInternalMessage,
} from '@/agent/taskLease.background'

export default defineBackground(() => {
	console.log('[Background] Service Worker started')

	// tab change events

	setupTabEventsPort()

	// generate user auth token

	chrome.storage.local.get('PageAgentExtUserAuthToken').then((result) => {
		if (result.PageAgentExtUserAuthToken) return

		const userAuthToken = crypto.randomUUID()
		chrome.storage.local.set({ PageAgentExtUserAuthToken: userAuthToken })
	})

	// message proxy
	const taskLeaseMessages = createTaskLeaseMessageHandler({
		manager: createTaskLeaseManager({
			storage: chrome.storage.session,
			now: () => Date.now(),
		}),
		runtimeId: chrome.runtime.id,
	})

	chrome.runtime.onMessage.addListener((message, sender, sendResponse): true | undefined => {
		if (message.type === 'TAB_CONTROL') {
			return handleTabControlMessage(message, sender, sendResponse)
		} else if (message.type === 'PAGE_CONTROL') {
			return handlePageControlMessage(message, sender, sendResponse)
		} else if (message.type === 'LLM_FETCH') {
			return handleLlmFetchMessage(message, sendResponse)
		} else if (isTaskLeaseInternalMessage(message)) {
			void taskLeaseMessages
				.handleInternalMessage(message, sender)
				.then(sendResponse)
				.catch(() => sendResponse({ ok: false, errorCode: 'PAGE_AGENT_INTERNAL_ERROR' }))
			return true
		} else {
			sendResponse({ error: 'Unknown message type' })
			return
		}
	})

	// external messages (from trusted platform pages via externally_connectable)

	const platformBridge = createPlatformBridgeBackground({
		runtimeVersion: __VERSION__,
		scripting: chrome.scripting,
		tabs: chrome.tabs,
		randomUUID: () => crypto.randomUUID(),
	})
	const legacyOpenHub = createLegacyOpenHubExternalHandler({
		openHub: openOrFocusHubTab,
		removeTab: (tabId) => chrome.tabs.remove(tabId),
	})

	chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
		if (isLegacyOpenHubMessage(message)) {
			void legacyOpenHub
				.handleExternalMessage(message, sender)
				.then(sendResponse)
				.catch(() => sendResponse(legacyOpenHubFailure()))
			return true
		}

		void platformBridge
			.handleExternalMessage(message, sender)
			.then(sendResponse)
			.catch(() => sendResponse({ ok: false, errorCode: 'PAGE_AGENT_BRIDGE_INJECTION_BLOCKED' }))
		return true
	})

	// setup

	chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {})
})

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
