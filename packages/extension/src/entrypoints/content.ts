import { initPageController } from '@/agent/RemotePageController.content'
import { savePlatformAppearanceSnapshot } from '@/agent/appearance'
import {
	getContentRuntimeErrorMessage,
	shouldStopContentPolling,
} from '@/agent/contentRuntimeGuards'
import { resolveActiveDiscordConfirmation } from '@/agent/discord/DiscordConfirmationGate'
import {
	isDiscordConversationReadMessage,
	readDiscordConversation,
} from '@/agent/discord/DiscordConversationReader'
import { isTrustedDiscordLocation, observeDiscordDocument } from '@/agent/discord/DiscordDomAdapter'
import {
	createDiscordTargetRegistry,
	isDiscordSessionsScanMessage,
	observeDiscordSessionIndex,
} from '@/agent/discord/DiscordSessionIndex'
import {
	authorizePageBridgeOrigin,
	createDiscordBridgeContentMessageHandler,
	isDiscordBridgeAction,
	isTrustedIndofunAigcOrigin,
} from '@/agent/pageBridgeAuth'
import {
	type PlatformBridgeTaskInput,
	createPlatformBridgeContentHandler,
} from '@/agent/platformBridge.content'

// import { DEMO_CONFIG } from '@/agent/constants'

const DEBUG_PREFIX = '[Content]'

export default defineContentScript({
	matches: ['<all_urls>'],
	runAt: 'document_end',

	main() {
		if ((window as any).__PAGE_AGENT_CONTENT_V2_INSTALLED__ === true) return
		;(window as any).__PAGE_AGENT_CONTENT_V2_INSTALLED__ = true
		console.debug(`${DEBUG_PREFIX} Loaded on ${window.location.href}`)
		initPageController()
		initializeDiscordDomObserver()
		initializePlatformAppearanceObserver()
		initializePlatformBridgeV2()
		void initializePageBridge()
	},
})

function initializePlatformBridgeV2() {
	if (!isTrustedIndofunAigcOrigin(window.location.href)) return
	let multiPageAgent: any = null
	let activeRequestId = ''
	let activeActivity: ((value: unknown) => void) | null = null

	window.addEventListener('page-agent-discord-confirmation-required', ((event: CustomEvent) => {
		if (!activeRequestId || !activeActivity) return
		activeActivity({ type: 'discord_confirmation_required', confirmation: event.detail })
	}) as EventListener)

	const handler = createPlatformBridgeContentHandler({
		windowRef: window,
		origin: window.location.origin,
		sendRuntimeMessage: (message) => chrome.runtime.sendMessage(message),
		executeTask: async (input: PlatformBridgeTaskInput) => {
			const { MultiPageAgent } = await import('@/agent/MultiPageAgent')
			const { appearance, systemInstruction, ...agentConfig } = input.config as any
			if (appearance) await savePlatformAppearanceSnapshot(appearance)
			multiPageAgent?.dispose()
			multiPageAgent = new MultiPageAgent({
				...agentConfig,
				instructions: systemInstruction ? { system: systemInstruction } : undefined,
			})
			activeRequestId = input.requestId
			activeActivity = (value) => input.onActivity(value)
			multiPageAgent.addEventListener('statuschange', () => {
				if (activeRequestId === input.requestId) input.onStatusChange(multiPageAgent.status)
			})
			multiPageAgent.addEventListener('activity', (event: CustomEvent) => {
				if (activeRequestId === input.requestId) input.onActivity(event.detail)
			})
			multiPageAgent.addEventListener('historychange', () => {
				if (activeRequestId === input.requestId) input.onHistoryUpdate(multiPageAgent.history)
			})
			try {
				return await multiPageAgent.execute(input.task)
			} finally {
				if (activeRequestId === input.requestId) {
					activeRequestId = ''
					activeActivity = null
				}
			}
		},
		stopTask: async (requestId) => {
			if (activeRequestId !== requestId) return
			multiPageAgent?.stop()
			activeRequestId = ''
			activeActivity = null
		},
		saveAppearance: async (appearance) => {
			await savePlatformAppearanceSnapshot(appearance)
		},
	})
	window.addEventListener('message', (event) => {
		void handler(event)
	})
}

function initializeDiscordDomObserver() {
	const targetRegistry = createDiscordTargetRegistry(() => crypto.randomUUID())
	let indexedAccount: {
		username: string | null
		displayName: string | null
		avatarUrl: string | null
	} | null = null
	chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
		if (message?.type === 'DISCORD_DOM_OBSERVE') {
			sendResponse(observeDiscordDocument(document, window.location))
			return
		}
		if (!isTrustedDiscordLocation(window.location)) return
		if (isDiscordSessionsScanMessage(message)) {
			const snapshot = observeDiscordSessionIndex(document, {
				generation: message.generation,
				registry: targetRegistry,
			})
			indexedAccount = snapshot.accountSummary
			sendResponse(snapshot)
			return
		}
		if (!isDiscordConversationReadMessage(message)) return
		try {
			if (!sameDiscordAccount(indexedAccount, observeDiscordDocument(document, window.location))) {
				sendResponse({ errorCode: 'DISCORD_CONVERSATION_ACCOUNT_CHANGED' })
				return
			}
			sendResponse(readDiscordConversation(document, { ...message, registry: targetRegistry }))
		} catch (error) {
			const errorCode =
				typeof (error as { code?: unknown })?.code === 'string'
					? (error as { code: string }).code
					: 'DISCORD_CONVERSATION_UNSUPPORTED'
			const stableErrorCode =
				errorCode === 'DISCORD_CHANNEL_READ_FORBIDDEN'
					? 'DISCORD_CONVERSATION_NOT_DM'
					: errorCode
			sendResponse({
				errorCode: isConversationErrorCode(stableErrorCode)
					? stableErrorCode
					: 'DISCORD_CONVERSATION_UNSUPPORTED',
			})
		}
	})
}

function sameDiscordAccount(
	indexedAccount: {
		username: string | null
		displayName: string | null
		avatarUrl: string | null
	} | null,
	observation: ReturnType<typeof observeDiscordDocument>
): boolean {
	return Boolean(
		indexedAccount &&
		observation.pageType === 'dm' &&
		observation.loginState === 'logged-in' &&
		indexedAccount.username === observation.username &&
		indexedAccount.displayName === observation.displayName &&
		indexedAccount.avatarUrl === observation.avatarUrl
	)
}

function isConversationErrorCode(
	value: string
): value is
	| 'DISCORD_CONVERSATION_TARGET_STALE'
	| 'DISCORD_CONVERSATION_ACCOUNT_CHANGED'
	| 'DISCORD_CONVERSATION_NOT_DM'
	| 'DISCORD_CONVERSATION_UNSUPPORTED' {
	return [
		'DISCORD_CONVERSATION_TARGET_STALE',
		'DISCORD_CONVERSATION_ACCOUNT_CHANGED',
		'DISCORD_CONVERSATION_NOT_DM',
		'DISCORD_CONVERSATION_UNSUPPORTED',
	].includes(value)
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
					type: 'DISCORD_CONFIRMATION_APPROVED_V1',
					...authorization,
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
		window.postMessage(
			{
				channel: 'PAGE_AGENT_EXT_RESPONSE',
				id: activeRequestId,
				action: 'activity_event',
				payload: { type: 'discord_confirmation_required', confirmation: event.detail },
			},
			targetOrigin
		)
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
