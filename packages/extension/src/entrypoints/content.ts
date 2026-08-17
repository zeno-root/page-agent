import { initPageController } from '@/agent/RemotePageController.content'
import { savePlatformAppearanceSnapshot } from '@/agent/appearance'
import {
	getContentRuntimeErrorMessage,
	shouldStopContentPolling,
} from '@/agent/contentRuntimeGuards'
import { observeDiscordDocument } from '@/agent/discord/DiscordDomAdapter'
import {
	authorizePageBridgeOrigin,
	createDiscordBridgeContentMessageHandler,
	isDiscordBridgeAction,
	isTrustedIndofunAigcOrigin,
} from '@/agent/pageBridgeAuth'
import { resolveActiveDiscordConfirmation } from '@/agent/discord/DiscordConfirmationGate'

// import { DEMO_CONFIG } from '@/agent/constants'

const DEBUG_PREFIX = '[Content]'

export default defineContentScript({
	matches: ['<all_urls>'],
	runAt: 'document_end',

	main() {
		console.debug(`${DEBUG_PREFIX} Loaded on ${window.location.href}`)
		initPageController()
		initializeDiscordDomObserver()
		initializePlatformAppearanceObserver()
		void initializePageBridge()
	},
})

function initializeDiscordDomObserver() {
	chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
		if (message?.type !== 'DISCORD_DOM_OBSERVE') return
		sendResponse(observeDiscordDocument(document, window.location))
	})
}

function initializePlatformAppearanceObserver() {
	if (!isTrustedIndofunAigcOrigin(window.location.href)) return
	if (!getChromeStorageLocal()) return

	let lastSnapshotKey = ''
	const syncCurrentTheme = () => {
		const rawTheme =
			document.documentElement.getAttribute('data-theme') || localStorage.getItem('vod_theme')
		const themeMode = rawTheme === 'light' ? 'light' : 'dark'
		const appearance = {
			themeMode,
			resolvedTheme: themeMode,
			tokensVersion: 'v18.10.31',
			tokens: {
				brand: '#8b6dff',
				brand2: '#ff6dc4',
				accent: '#00e6c3',
			},
		}
		const snapshotKey = JSON.stringify(appearance)
		if (snapshotKey === lastSnapshotKey) return
		lastSnapshotKey = snapshotKey
		savePlatformAppearanceSnapshot(appearance).catch((error) => {
			console.warn(`${DEBUG_PREFIX} Failed to sync platform appearance`, error)
		})
	}

	syncCurrentTheme()
	new MutationObserver(syncCurrentTheme).observe(document.documentElement, {
		attributes: true,
		attributeFilter: ['data-theme'],
	})
	window.addEventListener('storage', (event) => {
		if (event.key === 'vod_theme') syncCurrentTheme()
	})
}

async function initializePageBridge() {
	try {
		const authorized = await authorizePageBridgeOrigin({
			href: window.location.href,
			readExtensionToken: async () => {
				const storageLocal = getChromeStorageLocal()
				if (!storageLocal) throw new Error('Extension storage is unavailable')
				const result = await storageLocal.get('PageAgentExtUserAuthToken')
				return typeof result.PageAgentExtUserAuthToken === 'string'
					? result.PageAgentExtUserAuthToken
					: null
			},
			readPageToken: () => localStorage.getItem('PageAgentExtUserAuthToken'),
		})
		if (!authorized) return

		console.log('[PageAgentExt]: Page bridge authorized. Exposing agent to page.')
		initializeDiscordPageBridge()

		// add isolated world script
		await exposeAgentToPage()

		// add main-world script
		await injectScript('/main-world.js')
	} catch (error) {
		if (!shouldStopContentPolling(error)) {
			console.warn(`${DEBUG_PREFIX} Failed to initialize page bridge`, error)
		}
	}
}

function initializeDiscordPageBridge() {
	const targetOrigin = pageMessageTargetOrigin()
	const handler = createDiscordBridgeContentMessageHandler({
		href: window.location.href,
		origin: window.location.origin,
		windowRef: window,
		sendRuntimeMessage: (message) => chrome.runtime.sendMessage(message),
		postPageResponse: (message) => window.postMessage(message, targetOrigin),
		resolveConfirmation: async (input) => {
			const authorization = resolveActiveDiscordConfirmation(input)
			if (authorization) {
				const response = await chrome.runtime.sendMessage({
					type: 'DISCORD_CONFIRMATION_APPROVED_V1', ...authorization,
				})
				if (response?.success !== true) throw new Error('PAGE_AGENT_CONFIRMATION_EXPIRED')
			}
		},
	})
	window.addEventListener('message', (event) => {
		void handler(event)
	})
}

function getChromeStorageLocal(): chrome.storage.StorageArea | null {
	if (typeof chrome === 'undefined') return null
	const storageLocal = chrome.storage?.local
	if (!storageLocal || typeof storageLocal.get !== 'function') return null
	return storageLocal
}

async function exposeAgentToPage() {
	const { MultiPageAgent } = await import('@/agent/MultiPageAgent')
	console.log('[PageAgentExt]: MultiPageAgent loaded')
	const targetOrigin = pageMessageTargetOrigin()

	/**
	 * singleton MultiPageAgent to handle requests from the page
	 */
	let multiPageAgent: InstanceType<typeof MultiPageAgent> | null = null
	let activeRequestId: number | null = null
	window.addEventListener('page-agent-discord-confirmation-required', ((event: CustomEvent) => {
		if (activeRequestId === null) return
		window.postMessage({
			channel: 'PAGE_AGENT_EXT_RESPONSE',
			id: activeRequestId,
			action: 'activity_event',
			payload: { type: 'discord_confirmation_required', confirmation: event.detail },
		}, targetOrigin)
	}) as EventListener)

	window.addEventListener('message', async (e) => {
		if (e.source !== window) return

		const data = e.data
		if (typeof data !== 'object' || data === null) return
		if (data.channel !== 'PAGE_AGENT_EXT_REQUEST') return

		const { action, payload, id } = data

		switch (action) {
			case 'execute': {
				// singleton check
				if (multiPageAgent && multiPageAgent.status === 'running') {
					window.postMessage(
						{
							channel: 'PAGE_AGENT_EXT_RESPONSE',
							id,
							action: 'execute_result',
							error: 'Agent is already running a task. Please wait until it finishes.',
						},
						targetOrigin
					)
					return
				}
				activeRequestId = id

				try {
					const { task, config } = payload
					const { appearance, systemInstruction, ...agentConfig } = config
					if (appearance) await savePlatformAppearanceSnapshot(appearance)

					// Dispose old instance before creating new one
					multiPageAgent?.dispose()

					multiPageAgent = new MultiPageAgent({
						...agentConfig,
						instructions: systemInstruction ? { system: systemInstruction } : undefined,
					})

					// events

					multiPageAgent.addEventListener('statuschange', (event) => {
						if (!multiPageAgent) return
						window.postMessage(
							{
								channel: 'PAGE_AGENT_EXT_RESPONSE',
								id,
								action: 'status_change_event',
								payload: multiPageAgent.status,
							},
							targetOrigin
						)
					})

					multiPageAgent.addEventListener('activity', (event) => {
						if (!multiPageAgent) return
						window.postMessage(
							{
								channel: 'PAGE_AGENT_EXT_RESPONSE',
								id,
								action: 'activity_event',
								payload: (event as CustomEvent).detail,
							},
							targetOrigin
						)
					})

					multiPageAgent.addEventListener('historychange', (event) => {
						if (!multiPageAgent) return
						window.postMessage(
							{
								channel: 'PAGE_AGENT_EXT_RESPONSE',
								id,
								action: 'history_change_event',
								payload: multiPageAgent.history,
							},
							targetOrigin
						)
					})

					// result

					const result = await multiPageAgent.execute(task)

					window.postMessage(
						{
							channel: 'PAGE_AGENT_EXT_RESPONSE',
							id,
							action: 'execute_result',
							payload: result,
						},
						targetOrigin
					)
				} catch (error) {
					window.postMessage(
						{
							channel: 'PAGE_AGENT_EXT_RESPONSE',
							id,
							action: 'execute_result',
							error: getContentRuntimeErrorMessage(error),
						},
						targetOrigin
					)
				}

				activeRequestId = null
				break
			}

			case 'stop': {
				multiPageAgent?.stop()
				activeRequestId = null
				break
			}

			case 'setAppearance': {
				await savePlatformAppearanceSnapshot(payload?.appearance)
				window.postMessage(
					{
						channel: 'PAGE_AGENT_EXT_RESPONSE',
						id,
						action: 'set_appearance_result',
						payload: { ok: true },
					},
					targetOrigin
				)
				break
			}

			default:
				if (isDiscordBridgeAction(action)) break
				console.warn(`${DEBUG_PREFIX} Unknown action from page:`, action)
				break
		}
	})
}

function pageMessageTargetOrigin(): string {
	const origin = window.location.origin
	return origin && origin !== 'null' ? origin : '*'
}
