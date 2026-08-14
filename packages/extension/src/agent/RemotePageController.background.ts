/**
 * background logics for RemotePageController
 * - redirect messages from RemotePageController(Agent, extension pages) to ContentScript
 */
import {
	EXECUTE_JAVASCRIPT_MAX_RESULT_LENGTH,
	EXECUTE_JAVASCRIPT_TIMEOUT_MS,
	runExecuteJavascriptWithPolicy,
} from './executeJavascriptPolicy'
import { isTrustedIndofunAigcOrigin } from './pageBridgeAuth'

const contentSecrets = new Map<number, string>()
const approvedConfirmations = new Map<string, {
	authorizationToken: string; tabId: number; expiresAt: number; timer: ReturnType<typeof setTimeout>
}>()

export function handleDiscordConfirmationAuthorizationMessage(
	message: unknown,
	sender: chrome.runtime.MessageSender,
	sendResponse: (response: unknown) => void
): true | undefined {
	if (!message || typeof message !== 'object' ||
		(message as any).type !== 'DISCORD_CONFIRMATION_APPROVED_V1') return
	const record = message as Record<string, unknown>
	if (!isTrustedApprovalSender(sender) ||
		Object.keys(record).sort().join('\n') !== [
			'authorizationToken', 'confirmationId', 'tabId', 'type',
		].join('\n') || typeof record.confirmationId !== 'string' ||
		typeof record.authorizationToken !== 'string' || !Number.isSafeInteger(record.tabId)) {
		sendResponse({ success: false, error: 'PAGE_AGENT_CONFIRMATION_EXPIRED' })
		return true
	}
	const existing = approvedConfirmations.get(record.confirmationId)
	if (existing) clearTimeout(existing.timer)
	while (approvedConfirmations.size >= 1_024) {
		const oldest = approvedConfirmations.entries().next().value as
			[string, { timer: ReturnType<typeof setTimeout> }] | undefined
		if (!oldest) break
		clearTimeout(oldest[1].timer)
		approvedConfirmations.delete(oldest[0])
	}
	const timer = setTimeout(() => approvedConfirmations.delete(record.confirmationId as string), 60_000)
	approvedConfirmations.set(record.confirmationId, {
		authorizationToken: record.authorizationToken,
		tabId: Number(record.tabId),
		expiresAt: Date.now() + 60_000,
		timer,
	})
	sendResponse({ success: true })
	return true
}

function isTrustedApprovalSender(sender: chrome.runtime.MessageSender): boolean {
	if (!Number.isSafeInteger(sender.tab?.id) || Number(sender.tab?.id) <= 0 ||
		sender.frameId !== 0 || !sender.url || !sender.tab?.url) return false
	if (!isTrustedIndofunAigcOrigin(sender.url) || !isTrustedIndofunAigcOrigin(sender.tab.url)) {
		return false
	}
	try {
		return new URL(sender.url).origin === new URL(sender.tab.url).origin
	} catch {
		return false
	}
}

export function handlePageControlMessage(
	message: { type: 'PAGE_CONTROL'; action: string; payload: any; targetTabId: number },
	sender: chrome.runtime.MessageSender,
	sendResponse: (response: unknown) => void
): true | undefined {
	const PREFIX = '[RemotePageController.background]'

	const debug = console.debug.bind(console, `\x1b[90m${PREFIX}\x1b[0m`)

	const { action, payload, targetTabId } = message

	if (action === 'get_my_tab_id') {
		debug('get_my_tab_id', sender.tab?.id)
		const tabId = sender.tab?.id || null
		if (tabId === null) {
			sendResponse({ tabId: null, pageControlSecret: null })
			return
		}
		const pageControlSecret = crypto.randomUUID()
		contentSecrets.set(tabId, pageControlSecret)
		sendResponse({ tabId, pageControlSecret })
		return
	}

	if (action === 'execute_javascript') {
		runExecuteJavascriptWithPolicy(
			() => executeJavascriptInFinalDocument(targetTabId, String(payload?.script || '')),
			{
				timeoutMs: Number(payload?.timeoutMs) || EXECUTE_JAVASCRIPT_TIMEOUT_MS,
				maxLength: Number(payload?.maxLength) || EXECUTE_JAVASCRIPT_MAX_RESULT_LENGTH,
			}
		)
			.then(sendResponse)
			.catch((error) => sendResponse({
				success: false,
				message: `❌ Error executing JavaScript: ${
					error instanceof Error ? error.message : String(error)
				}`,
			}))
		return true
	}

	let forwardedPayload = payload
	if (action === 'execute_discord_confirmed_action') {
		const confirmationId = String(payload?.confirmationId || '')
		const authorizationToken = String(payload?.authorizationToken || '')
		const approved = approvedConfirmations.get(confirmationId)
		approvedConfirmations.delete(confirmationId)
		if (approved) clearTimeout(approved.timer)
		const pageControlSecret = contentSecrets.get(targetTabId)
		if (!approved || approved.expiresAt <= Date.now() || approved.tabId !== targetTabId ||
			!constantTimeEqual(approved.authorizationToken, authorizationToken) || !pageControlSecret) {
			sendResponse({ success: false, error: 'PAGE_AGENT_CONFIRMATION_REQUIRED' })
			return true
		}
		const { authorizationToken: _authorizationToken, ...confirmedPayload } = payload
		forwardedPayload = { ...confirmedPayload, pageControlSecret }
	}

	// proxy to content script
	chrome.tabs
		.sendMessage(targetTabId, {
			type: 'PAGE_CONTROL',
			action,
			payload: forwardedPayload,
		})
		.then((result) => {
			sendResponse(result)
		})
		.catch((error) => {
			if (isMissingContentScriptReceiverError(error)) {
				sendResponse({
					success: false,
					error: 'NO_CONTENT_SCRIPT_RECEIVER: Target tab is not ready for Page Agent controls.',
				})
				return
			}
			console.error(PREFIX, error)
			sendResponse({
				success: false,
				error: error instanceof Error ? error.message : String(error),
			})
		})

	return true // async response
}

function constantTimeEqual(left: string, right: string): boolean {
	const length = Math.max(left.length, right.length)
	let mismatch = left.length ^ right.length
	for (let index = 0; index < length; index += 1) {
		mismatch |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0)
	}
	return mismatch === 0
}

async function executeJavascriptInFinalDocument(
	tabId: number,
	script: string
): Promise<{ success: boolean; message: string }> {
	const [result] = await chrome.scripting.executeScript({
		target: { tabId },
		world: 'MAIN',
		func: async (source: string) => {
			const onDiscord = location.protocol === 'https:' &&
				(location.hostname === 'discord.com' || location.hostname.endsWith('.discord.com'))
			if (onDiscord) throw new Error('PAGE_AGENT_CONFIRMATION_REQUIRED')
			const asyncFunction = (0, eval)(`(async () => { ${source} })`)
			return asyncFunction()
		},
		args: [script],
	})
	return {
		success: true,
		message: `✅ Executed JavaScript. Result: ${formatJavascriptResult(result?.result)}`,
	}
}

function formatJavascriptResult(result: unknown): string {
	if (typeof result === 'undefined') return 'undefined'
	if (result === null) return 'null'
	if (typeof result === 'string') return result
	if (typeof result === 'number' || typeof result === 'boolean' || typeof result === 'bigint') {
		return result.toString()
	}
	try {
		return JSON.stringify(result) || '[unserializable result]'
	} catch {
		return '[unserializable result]'
	}
}

function isMissingContentScriptReceiverError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
	return message.includes('Could not establish connection') && message.includes('Receiving end')
}
