/**
 * content script for RemotePageController
 */
import { PageController } from '@page-agent/page-controller'

import { shouldStopContentPolling } from './contentRuntimeGuards'
import {
	EXECUTE_JAVASCRIPT_MAX_RESULT_LENGTH,
	EXECUTE_JAVASCRIPT_TIMEOUT_MS,
	runExecuteJavascriptWithPolicy,
} from './executeJavascriptPolicy'

export function initPageController() {
	let pageController: PageController | null = null
	let intervalID: number | null = null
	let stopped = false
	const discordActionProofs = createDiscordActionProofRegistry()
	const consumedConfirmationIds = new Set<string>()

	function stopContentRuntime() {
		stopped = true
		if (intervalID !== null) {
			window.clearInterval(intervalID)
			intervalID = null
		}
		disposePageController()
	}

	function disposePageController() {
		if (pageController) {
			const controller = pageController
			pageController = null
			try {
				const disposeResult = controller.dispose() as unknown
				if (isPromiseLike(disposeResult)) {
					disposeResult.catch((error) => {
						if (!shouldStopContentPolling(error)) {
							console.warn(
								'[RemotePageController.ContentScript]: failed to dispose controller',
								error
							)
						}
					})
				}
			} catch (error) {
				if (!shouldStopContentPolling(error)) {
					console.warn('[RemotePageController.ContentScript]: failed to dispose controller', error)
				}
			}
		}
	}

	const runtime = getChromeRuntime()
	const storageLocal = getChromeStorageLocal()
	if (!runtime || !storageLocal) return

	let myTabIdPromise: Promise<number | null>
	try {
		myTabIdPromise = runtime
			.sendMessage({ type: 'PAGE_CONTROL', action: 'get_my_tab_id' })
			.then((response) => {
				return (response as { tabId: number | null }).tabId
			})
			.catch((error) => {
				if (shouldStopContentPolling(error)) {
					stopContentRuntime()
				} else {
					console.error('[RemotePageController.ContentScript]: Failed to get my tab id', error)
				}
				return null
			})
	} catch (error) {
		if (!shouldStopContentPolling(error)) {
			console.error('[RemotePageController.ContentScript]: Failed to get my tab id', error)
		}
		return
	}

	function getPC(): PageController {
		if (!pageController) {
			pageController = new PageController({
				enableMask: false,
				viewportExpansion: 400,
			})
		}
		return pageController
	}

	intervalID = window.setInterval(async () => {
		if (stopped) return

		try {
			const storageLocal = getChromeStorageLocal()
			if (!storageLocal) {
				stopContentRuntime()
				return
			}

			const agentHeartbeat = (await storageLocal.get('agentHeartbeat')).agentHeartbeat
			const now = Date.now()
			const agentInTouch = typeof agentHeartbeat === 'number' && now - agentHeartbeat < 2_000

			const isAgentRunning = (await storageLocal.get('isAgentRunning')).isAgentRunning
			const currentTabId = (await storageLocal.get('currentTabId')).currentTabId

			const shouldShowMask =
				isAgentRunning && agentInTouch && currentTabId === (await myTabIdPromise)

			if (shouldShowMask) {
				const pc = getPC()
				pc.initMask()
				await pc.showMask()
			} else {
				// await getPC().hideMask()
				if (pageController) {
					await pageController.hideMask()
					await pageController.cleanUpHighlights()
				}
			}

			if (!isAgentRunning && agentInTouch) {
				disposePageController()
			}
		} catch (error) {
			if (!shouldStopContentPolling(error)) {
				console.warn('[RemotePageController.ContentScript]: mask polling failed', error)
				return
			}

			stopContentRuntime()
		}
	}, 500)

	runtime.onMessage.addListener((message, sender, sendResponse): true | undefined => {
		if (!message || typeof message !== 'object' || message.type !== 'PAGE_CONTROL') {
			// sendResponse({
			// 	success: false,
			// 	error: `[RemotePageController.ContentScript]: Invalid message type: ${message.type}`,
			// })
			return
		}

		try {
			if (stopped) {
				sendContentError(sendResponse, 'Indofun AIGC assistant context is no longer active.')
				return true
			}

			const { action, payload } = message
			const methodName = getMethodName(action)
			const pc = getPC() as any
			if (isDiscordLocation() && DISCORD_MUTATION_ACTIONS.has(action)) {
				sendContentError(sendResponse, 'PAGE_AGENT_CONFIRMATION_REQUIRED')
				return true
			}

			switch (action) {
				case 'revoke_discord_action_proof':
					sendResponse({
						success: discordActionProofs.revoke(String(payload?.targetProof || '')),
					})
					break
				case 'describe_discord_action':
					describeDiscordAction(pc, payload, discordActionProofs.issue)
						.then((result) => sendResponse(result))
						.catch((error: unknown) => handleContentError(error, sendResponse, stopContentRuntime))
					break
				case 'execute_discord_confirmed_action':
					executeDiscordConfirmedAction(
						pc, payload, discordActionProofs, consumedConfirmationIds
					)
						.then((result) => sendResponse(result))
						.catch((error: unknown) => handleContentError(error, sendResponse, stopContentRuntime))
					break
				case 'get_last_update_time':
				case 'get_browser_state':
				case 'update_tree':
				case 'clean_up_highlights':
				case 'click_element':
				case 'input_text':
				case 'hover_element':
				case 'press_key':
				case 'select_option':
				case 'scroll':
				case 'scroll_horizontally':
				case 'extract_page_text':
				case 'extract_structured_table':
				case 'upload_file':
					pc[methodName](...(payload || []))
						.then((result: any) => sendResponse(result))
						.catch((error: unknown) => handleContentError(error, sendResponse, stopContentRuntime))
					break
				case 'execute_javascript':
					runExecuteJavascriptWithPolicy(
						() => pc.executeJavascript(String(payload?.script || '')),
						{
							timeoutMs: Number(payload?.timeoutMs) || EXECUTE_JAVASCRIPT_TIMEOUT_MS,
							maxLength: Number(payload?.maxLength) || EXECUTE_JAVASCRIPT_MAX_RESULT_LENGTH,
						}
					)
						.then((result: any) => sendResponse(result))
						.catch((error: unknown) => handleContentError(error, sendResponse, stopContentRuntime))
					break

				default:
					sendResponse({
						success: false,
						error: `Unknown PAGE_CONTROL action: ${action}`,
					})
			}
		} catch (error) {
			handleContentError(error, sendResponse, stopContentRuntime)
		}

		return true
	})
}

async function describeDiscordAction(
	pageController: { getBrowserState(): Promise<{ content?: string }> },
	request: unknown,
	issueProof: (element: Element, action: string, payload: unknown) => string
): Promise<{ success: true; targetSummary: string; targetProof: string; adapterIntent: string | null; adapterRisk: string | null }> {
	const action = typeof (request as any)?.action === 'string' ? (request as any).action : ''
	const payload = (request as any)?.payload
	let targetSummary = action
	let targetElement: Element = document.documentElement
	if (['click_element', 'input_text', 'select_option', 'upload_file'].includes(action)) {
		const index = Number(payload?.[0])
		const state = await pageController.getBrowserState()
		const indexedElement = (pageController as any)?.selectorMap?.get(index)?.ref
		if (indexedElement instanceof Element) targetElement = indexedElement
		const line = (state.content ?? '')
			.split('\n')
			.find((candidate) => new RegExp(`^\\*?\\[${index}\\](?:<|\\s|$)`).test(candidate.trim()))
		targetSummary = line?.trim() || `${action} element ${Number.isSafeInteger(index) ? index : 'unknown'}`
	} else if (action === 'press_key') {
		const active = document.activeElement
		if (active instanceof HTMLElement) {
			targetElement = active
			targetSummary = [
				active.getAttribute('aria-label'), active.getAttribute('placeholder'),
				active.getAttribute('role'), active.textContent,
			].find((value) => typeof value === 'string' && value.trim())?.trim() || action
		}
	}
	const normalized = targetSummary.toLowerCase()
	const adapterRisk = /data-page-agent-(?:risk|action)=["']?irreversible/.test(normalized)
		? 'irreversible'
		: null
	let adapterIntent: string | null = null
	if (!adapterRisk && /<a(?:\s|>)/.test(normalized)) adapterIntent = 'navigate'
	else if (!adapterRisk && /\b(expand|collapse|show more|open thread)\b/.test(normalized)) {
		adapterIntent = 'expand'
	}
	return {
		success: true,
		targetSummary: stripControlCharacters(targetSummary).slice(0, 512),
		adapterIntent,
		adapterRisk,
		targetProof: issueProof(targetElement, action, payload),
	}
}

const DISCORD_MUTATION_ACTIONS = new Set([
	'click_element', 'input_text', 'press_key', 'select_option', 'upload_file', 'execute_javascript',
])

async function executeDiscordConfirmedAction(
	pageController: any,
	request: unknown,
	proofRegistry: ReturnType<typeof createDiscordActionProofRegistry>,
	consumedConfirmationIds: Set<string>
): Promise<unknown> {
	if (!isExactConfirmedActionRequest(request)) throw confirmationContentError('PAGE_AGENT_CONFIRMATION_TARGET_CHANGED')
	if (consumedConfirmationIds.has(request.confirmationId)) {
		throw confirmationContentError('PAGE_AGENT_CONFIRMATION_EXPIRED')
	}
	const current = await describeDiscordAction(pageController, {
		action: request.action,
		payload: request.payload,
	}, proofRegistry.issue)
	if (!constantTimeEqual(current.targetProof, request.targetProof)) {
		proofRegistry.revoke(request.targetProof)
		proofRegistry.revoke(current.targetProof)
		consumedConfirmationIds.add(request.confirmationId)
		throw confirmationContentError('PAGE_AGENT_CONFIRMATION_TARGET_CHANGED')
	}
	if (!proofRegistry.consume(request.targetProof, request.action, request.payload)) {
		throw confirmationContentError('PAGE_AGENT_CONFIRMATION_TARGET_CHANGED')
	}
	consumedConfirmationIds.add(request.confirmationId)
	if (request.action === 'execute_javascript') {
		return runExecuteJavascriptWithPolicy(
			() => pageController.executeJavascript(String(request.payload?.script || '')),
			{
				timeoutMs: Number(request.payload?.timeoutMs) || EXECUTE_JAVASCRIPT_TIMEOUT_MS,
				maxLength: Number(request.payload?.maxLength) || EXECUTE_JAVASCRIPT_MAX_RESULT_LENGTH,
			}
		)
	}
	return pageController[getMethodName(request.action)](...(request.payload || []))
}

function createDiscordActionProofRegistry() {
	const byElement = new WeakMap<Element, Map<string, string>>()
	const byProof = new Map<string, {
		canonical: string; expiresAt: number; elementProofs: Map<string, string>; key: string
	}>()
	const canonical = (action: string, payload: unknown) => JSON.stringify([action, payload])
	return {
		issue: (element: Element, action: string, payload: unknown): string => {
			const key = canonical(action, payload)
			let elementProofs = byElement.get(element)
			if (!elementProofs) {
				elementProofs = new Map()
				byElement.set(element, elementProofs)
			}
			const existing = elementProofs.get(key)
			if (existing && (byProof.get(existing)?.expiresAt ?? 0) > Date.now()) return existing
			const proof = crypto.randomUUID()
			elementProofs.set(key, proof)
			byProof.set(proof, {
				canonical: key, expiresAt: Date.now() + 60_000, elementProofs, key,
			})
			setTimeout(() => {
				const record = byProof.get(proof)
				if (record && record.expiresAt <= Date.now()) {
					record.elementProofs.delete(record.key)
					byProof.delete(proof)
				}
			}, 60_000)
			return proof
		},
		consume: (proof: string, action: string, payload: unknown): boolean => {
			const record = byProof.get(proof)
			byProof.delete(proof)
			record?.elementProofs.delete(record.key)
			return Boolean(
				record && record.expiresAt > Date.now() &&
				constantTimeEqual(record.canonical, canonical(action, payload))
			)
		},
		revoke: (proof: string): boolean => {
			const record = byProof.get(proof)
			if (!record) return false
			record.elementProofs.delete(record.key)
			byProof.delete(proof)
			return true
		},
	}
}

function isExactConfirmedActionRequest(value: unknown): value is {
	action: string; payload: any; confirmationId: string; targetProof: string
} {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false
	const record = value as Record<string, unknown>
	return Object.keys(record).sort().join('\n') === ['action', 'confirmationId', 'payload', 'targetProof'].join('\n') &&
		DISCORD_MUTATION_ACTIONS.has(String(record.action)) &&
		typeof record.confirmationId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(record.confirmationId) &&
		typeof record.targetProof === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(record.targetProof)
}

function isDiscordLocation(): boolean {
	return location.protocol === 'https:' &&
		(location.hostname === 'discord.com' || location.hostname.endsWith('.discord.com'))
}

function constantTimeEqual(left: string, right: string): boolean {
	const length = Math.max(left.length, right.length)
	let mismatch = left.length ^ right.length
	for (let index = 0; index < length; index += 1) {
		mismatch |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0)
	}
	return mismatch === 0
}

function confirmationContentError(code: string): Error & { code: string } {
	const error = new Error(code) as Error & { code: string }
	error.code = code
	return error
}

function stripControlCharacters(value: string): string {
	return Array.from(value, (character) => {
		const code = character.charCodeAt(0)
		return code <= 31 || (code >= 127 && code <= 159) ? ' ' : character
	}).join('')
}

function getChromeRuntime(): typeof chrome.runtime | null {
	if (typeof chrome === 'undefined') return null
	const runtime = chrome.runtime
	if (
		!runtime?.id ||
		typeof runtime.sendMessage !== 'function' ||
		typeof runtime.onMessage?.addListener !== 'function'
	) {
		return null
	}
	return runtime
}

function getChromeStorageLocal(): chrome.storage.StorageArea | null {
	if (typeof chrome === 'undefined') return null
	const storageLocal = chrome.storage?.local
	if (!storageLocal || typeof storageLocal.get !== 'function') return null
	return storageLocal
}

function isPromiseLike(
	value: unknown
): value is PromiseLike<unknown> & { catch: Promise<unknown>['catch'] } {
	return (
		!!value &&
		typeof value === 'object' &&
		typeof (value as PromiseLike<unknown>).then === 'function' &&
		typeof (value as { catch?: unknown }).catch === 'function'
	)
}

function getErrorMessage(error: unknown): string {
	if (error instanceof Error) return error.message
	if (typeof error === 'string') return error
	return 'Unknown content script error'
}

function handleContentError(
	error: unknown,
	sendResponse: (response?: any) => void,
	stopContentRuntime: () => void
) {
	if (shouldStopContentPolling(error)) {
		stopContentRuntime()
	}
	sendContentError(sendResponse, getErrorMessage(error))
}

function sendContentError(sendResponse: (response?: any) => void, error: string) {
	try {
		sendResponse({ success: false, error })
	} catch (sendError) {
		if (!shouldStopContentPolling(sendError)) {
			console.warn('[RemotePageController.ContentScript]: failed to send response', sendError)
		}
	}
}

function getMethodName(action: string): string {
	switch (action) {
		case 'get_last_update_time':
			return 'getLastUpdateTime' as const
		case 'get_browser_state':
			return 'getBrowserState' as const
		case 'update_tree':
			return 'updateTree' as const
		case 'clean_up_highlights':
			return 'cleanUpHighlights' as const

		// DOM actions

		case 'click_element':
			return 'clickElement' as const
		case 'input_text':
			return 'inputText' as const
		case 'hover_element':
			return 'hoverElement' as const
		case 'press_key':
			return 'pressKey' as const
		case 'select_option':
			return 'selectOption' as const
		case 'scroll':
			return 'scroll' as const
		case 'scroll_horizontally':
			return 'scrollHorizontally' as const
		case 'extract_page_text':
			return 'extractPageText' as const
		case 'extract_structured_table':
			return 'extractStructuredTable' as const
		case 'upload_file':
			return 'uploadFile' as const
		case 'execute_javascript':
			return 'executeJavascript' as const

		default:
			return action
	}
}
