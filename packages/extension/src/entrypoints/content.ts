import { MultiPageAgent } from '@/agent/MultiPageAgent'
import { initPageController } from '@/agent/RemotePageController.content'
import { savePlatformAppearanceSnapshot } from '@/agent/appearance'
import {
	getContentRuntimeErrorMessage,
	shouldStopContentPolling,
} from '@/agent/contentRuntimeGuards'
import { isTrustedIndofunAigcOrigin } from '@/agent/pageBridgeAuth'
import {
	initializeAuthorizedPlatformBridges,
	installPlatformBridgeContent,
} from '@/agent/platformBridge.content'

// import { DEMO_CONFIG } from '@/agent/constants'

const DEBUG_PREFIX = '[Content]'
const LEGACY_CONTENT_SENTINEL = Symbol.for('page-agent-ext-legacy-content-installed')

export default defineContentScript({
	matches: ['<all_urls>'],
	runAt: 'document_end',

	main() {
		console.debug(`${DEBUG_PREFIX} Loaded on ${window.location.href}`)
		initPageController()
		initializePlatformAppearanceObserver()
		if (isTrustedIndofunAigcOrigin(window.location.href)) {
			initializeV2PlatformBridge({ allowUnboundSession: false })
		}
		void initializePageBridge()
	},
})

function initializeV2PlatformBridge(options: { allowUnboundSession: boolean }) {
	installPlatformBridgeContent(window, {
		...options,
		runtimeMessages: chrome.runtime.onMessage,
		sendRuntimeMessage: (message) => chrome.runtime.sendMessage(message),
		createAgent(config) {
			const { systemInstruction, ...agentConfig } = config
			return new MultiPageAgent({
				...agentConfig,
				instructions:
					typeof systemInstruction === 'string' ? { system: systemInstruction } : undefined,
			} as ConstructorParameters<typeof MultiPageAgent>[0])
		},
		saveAppearance: savePlatformAppearanceSnapshot,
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
		// if auth token matches, expose agent to page
		const storageLocal = getChromeStorageLocal()
		if (!storageLocal) return
		const result = await storageLocal.get('PageAgentExtUserAuthToken')

		const extToken =
			typeof result.PageAgentExtUserAuthToken === 'string' ? result.PageAgentExtUserAuthToken : null
		const pageToken = localStorage.getItem('PageAgentExtUserAuthToken')
		const initialized = await initializeAuthorizedPlatformBridges(
			{
				href: window.location.href,
				extensionToken: extToken,
				pageToken,
			},
			{
				installV2: initializeV2PlatformBridge,
				installLegacy: exposeLegacyAgentToPage,
				injectMainWorld: () => injectScript('/main-world.js'),
			}
		)
		if (!initialized) return

		console.log('[PageAgentExt]: Page bridge authorized. Exposing agent to page.')
	} catch (error) {
		if (!shouldStopContentPolling(error)) {
			console.warn(`${DEBUG_PREFIX} Failed to initialize page bridge`, error)
		}
	}
}

function getChromeStorageLocal(): chrome.storage.StorageArea | null {
	if (typeof chrome === 'undefined') return null
	const storageLocal = chrome.storage?.local
	if (!storageLocal || typeof storageLocal.get !== 'function') return null
	return storageLocal
}

function exposeLegacyAgentToPage() {
	const sentinelTarget = window as typeof window & { [LEGACY_CONTENT_SENTINEL]?: true }
	if (sentinelTarget[LEGACY_CONTENT_SENTINEL]) return
	Object.defineProperty(sentinelTarget, LEGACY_CONTENT_SENTINEL, {
		value: true,
		configurable: false,
		writable: false,
	})
	console.log('[PageAgentExt]: MultiPageAgent loaded')
	const targetOrigin = pageMessageTargetOrigin()

	/**
	 * singleton MultiPageAgent to handle requests from the page
	 */
	let multiPageAgent: InstanceType<typeof MultiPageAgent> | null = null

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

				break
			}

			case 'stop': {
				multiPageAgent?.stop()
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
				console.warn(`${DEBUG_PREFIX} Unknown action from page:`, action)
				break
		}
	})
}

function pageMessageTargetOrigin(): string {
	const origin = window.location.origin
	return origin && origin !== 'null' ? origin : '*'
}
