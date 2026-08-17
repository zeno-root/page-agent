import type { BrowserState, UploadFilePayload } from '@page-agent/page-controller'

import type { TabsController } from './TabsController'
import { classifyDiscordAction } from './discord/DiscordActionClassifier'
import type {
	DiscordConfirmationGate,
	DiscordRiskConfirmation,
	DiscordRiskyActionInput,
} from './discord/DiscordConfirmationGate'
import type { DiscordSendResult } from './discord/types'
import {
	EXECUTE_JAVASCRIPT_MAX_RESULT_LENGTH,
	EXECUTE_JAVASCRIPT_TIMEOUT_MS,
} from './executeJavascriptPolicy'

const PREFIX = '[RemotePageController]'
const DIRECT_MESSAGE_FAILED_CODES = new Set([
	'DISCORD_SEND_ACCOUNT_CHANGED', 'DISCORD_SEND_AUTHORIZATION_INVALID', 'DISCORD_SEND_COMPOSER_NOT_EMPTY',
	'DISCORD_SEND_CONVERSATION_STALE', 'DISCORD_SEND_INPUT_FAILED', 'DISCORD_SEND_MESSAGE_INVALID',
	'DISCORD_SEND_REJECTED', 'DISCORD_SEND_TARGET_STALE',
	'PAGE_AGENT_CONFIRMATION_EXPIRED', 'PAGE_AGENT_CONFIRMATION_REJECTED',
	'PAGE_AGENT_CONFIRMATION_REQUIRED', 'PAGE_AGENT_CONFIRMATION_TARGET_CHANGED',
])

const debug = console.debug.bind(console, `\x1b[90m${PREFIX}\x1b[0m`)

function sendMessage(message: {
	type: 'PAGE_CONTROL'
	action: string
	targetTabId: number
	payload?: any
}): Promise<any> {
	return chrome.runtime.sendMessage(message).catch((error) => {
		console.error(PREFIX, message.action, error)
		return null
	})
}

/**
 * Agent side page controller.
 * - live in the agent env (extension page or content script)
 * - communicates with remote PageController via sw
 */
export class RemotePageController {
	tabsController: TabsController
	private getSelectedUploadFile?: () => UploadFilePayload | null
	private discordConfirmation?: {
		gate: DiscordConfirmationGate
		getTaskContext: () => { taskId: string; connectionId: string | null; tabId: number } | null
		onConfirmationRequired: (confirmation: DiscordRiskConfirmation) => void
		assertTargetCurrent?: () => Promise<void>
	}
	private pendingContentProofs = new Map<string, { tabId: number; proofs: Set<string> }>()
	private sensitiveDiscordMutation = false

	constructor(
		tabsController: TabsController,
		options: {
			getSelectedUploadFile?: () => UploadFilePayload | null
			discordConfirmation?: RemotePageController['discordConfirmation']
		} = {}
	) {
		this.tabsController = tabsController
		this.getSelectedUploadFile = options.getSelectedUploadFile
		this.discordConfirmation = options.discordConfirmation
	}

	get currentTabId(): number | null {
		return this.tabsController.currentTabId
	}

	get hasSensitiveDiscordMutation(): boolean {
		return this.sensitiveDiscordMutation
	}

	resetSensitiveDiscordMutation(): void {
		this.sensitiveDiscordMutation = false
	}

	private async getCurrentUrl(): Promise<string> {
		if (!this.currentTabId) return ''
		const { url } = await this.tabsController.getTabInfo(this.currentTabId)
		return url || ''
	}

	/** Core telemetry hook: never expose Discord mutation content to logs/history/activity. */
	async sanitizeToolTelemetry(
		toolName: string,
		input: unknown
	): Promise<{ input: unknown; redacted: boolean }> {
		const potentialMutations = new Set([
			'click_element_by_index', 'input_text', 'press_key', 'select_dropdown_option',
			'upload_file', 'execute_javascript',
		])
		if (!potentialMutations.has(toolName)) return { input, redacted: false }
		if (toolName === 'input_text' || toolName === 'select_dropdown_option') {
			const record = input && typeof input === 'object' ? input as Record<string, unknown> : {}
			const text = typeof record.text === 'string' ? record.text : ''
			return {
				input: { ...record, text: `[redacted Discord content: ${text.length} characters]` },
				redacted: true,
			}
		}
		if (toolName === 'execute_javascript') {
			const record = input && typeof input === 'object' ? input as Record<string, unknown> : {}
			const script = typeof record.script === 'string' ? record.script : ''
			return {
				input: { ...record, script: `[redacted Discord script: ${script.length} characters]` },
				redacted: true,
			}
		}
		return { input: '[redacted potential mutation input]', redacted: true }
	}

	revokePendingTask(taskId: string): void {
		const pending = this.pendingContentProofs.get(taskId)
		if (pending) {
			for (const proof of pending.proofs) this.revokeContentProof(pending.tabId, proof)
			this.pendingContentProofs.delete(taskId)
		}
		this.discordConfirmation?.gate.revokeTask(taskId)
	}

	private async getCurrentTitle(): Promise<string> {
		if (!this.currentTabId) return ''
		const { title } = await this.tabsController.getTabInfo(this.currentTabId)
		return title || ''
	}

	async getLastUpdateTime(): Promise<number> {
		if (!this.currentTabId) throw new Error('tabsController not initialized.')
		return sendMessage({
			type: 'PAGE_CONTROL',
			action: 'get_last_update_time',
			targetTabId: this.currentTabId,
		})
	}

	async getBrowserState(): Promise<BrowserState> {
		let browserState: BrowserState
		debug('getBrowserState', this.currentTabId)

		const currentUrl = await this.getCurrentUrl()
		const currentTitle = await this.getCurrentTitle()

		if (!this.currentTabId || !isContentScriptAllowed(currentUrl)) {
			browserState = {
				url: currentUrl,
				title: currentTitle,
				header: '',
				content: '(empty page. either current page is not readable or not loaded yet.)',
				footer: '',
			}
		} else {
			browserState = await sendMessage({
				type: 'PAGE_CONTROL',
				action: 'get_browser_state',
				targetTabId: this.currentTabId,
			})
		}

		const sum = await this.tabsController.summarizeTabs()
		browserState.header = sum + '\n\n' + (browserState.header || '')

		debug('getBrowserState: success', this.currentTabId)

		return browserState
	}

	async updateTree(): Promise<void> {
		if (!this.currentTabId || !isContentScriptAllowed(await this.getCurrentUrl())) {
			return
		}

		await sendMessage({
			type: 'PAGE_CONTROL',
			action: 'update_tree',
			targetTabId: this.currentTabId,
		})
	}

	async cleanUpHighlights(): Promise<void> {
		if (!this.currentTabId || !isContentScriptAllowed(await this.getCurrentUrl())) {
			return
		}

		await sendMessage({
			type: 'PAGE_CONTROL',
			action: 'clean_up_highlights',
			targetTabId: this.currentTabId,
		})
	}

	async clickElement(...args: any[]): Promise<DomActionReturn> {
		const res = await this.remoteCallDomAction('click_element', args)
		// @note may cause page navigation, wait for 1 second to ensure the page loading started
		await new Promise((resolve) => setTimeout(resolve, 1000))
		return res
	}

	async inputText(...args: any[]): Promise<DomActionReturn> {
		return this.remoteCallDomAction('input_text', args)
	}

	async hoverElement(...args: any[]): Promise<DomActionReturn> {
		return this.remoteCallDomAction('hover_element', args)
	}

	async pressKey(...args: any[]): Promise<DomActionReturn> {
		return this.remoteCallDomAction('press_key', args)
	}

	async selectOption(...args: any[]): Promise<DomActionReturn> {
		return this.remoteCallDomAction('select_option', args)
	}

	async scroll(...args: any[]): Promise<DomActionReturn> {
		return this.remoteCallDomAction('scroll', args)
	}

	async scrollHorizontally(...args: any[]): Promise<DomActionReturn> {
		return this.remoteCallDomAction('scroll_horizontally', args)
	}

	async extractPageText(...args: any[]): Promise<DomActionReturn> {
		return this.remoteCallDomAction('extract_page_text', args)
	}

	async extractStructuredTable(...args: any[]): Promise<DomActionReturn> {
		return this.remoteCallDomAction('extract_structured_table', args)
	}

	async uploadFile(index: number): Promise<DomActionReturn> {
		const selectedFile = this.getSelectedUploadFile?.()
		if (!selectedFile) {
			return {
				success: false,
				message: 'No upload file selected. Select a file in the Side Panel before upload_file.',
			}
		}
		return this.remoteCallDomAction('upload_file', [index, selectedFile])
	}

	async executeJavascript(script: string, _signal?: AbortSignal): Promise<DomActionReturn> {
		return this.remoteCallPageControl('execute_javascript', {
			script,
			timeoutMs: EXECUTE_JAVASCRIPT_TIMEOUT_MS,
			maxLength: EXECUTE_JAVASCRIPT_MAX_RESULT_LENGTH,
		})
	}

	/**
	 * The only agent-exposed Discord direct-message mutation. It intentionally
	 * bypasses PageController dispatch: a generic action name would otherwise
	 * resolve to a nonexistent DOM-controller method.
	 */
	async sendDiscordDirectMessage(input: {
		targetRef: string
		conversationNonce: string
		message: string
	}): Promise<DiscordSendResult> {
		if (!this.currentTabId || !validDirectMessageInput(input) || !isDiscordPageUrl(await this.getCurrentUrl())) {
			return directMessageFailed('DISCORD_SEND_TARGET_STALE')
		}
		const confirmation = this.discordConfirmation
		const context = confirmation?.getTaskContext()
		if (!confirmation || !context || context.tabId !== this.currentTabId) {
			return directMessageFailed('PAGE_AGENT_CONFIRMATION_REQUIRED')
		}
		const prepared = await sendRuntimeMessage({
			type: 'DISCORD_DIRECT_MESSAGE_PREPARE_V1', tabId: context.tabId,
			targetRef: input.targetRef, conversationNonce: input.conversationNonce,
		})
		if (!isDirectMessagePreparationResponse(prepared)) return directMessageFailed('DISCORD_SEND_CONVERSATION_STALE')
		const actionType = classifyDiscordAction({ action: 'send_discord_direct_message' })
		if (actionType === 'safe') return directMessageFailed('PAGE_AGENT_CONFIRMATION_REQUIRED')
		const risky: DiscordRiskyActionInput = {
			taskId: context.taskId, connectionId: context.connectionId, tabId: context.tabId,
			actionType,
			targetSummary: prepared.targetSummary, contentSummary: `${input.message.length} characters`,
			content: input.message, bindingValue: input.conversationNonce, targetRef: input.targetRef,
		}
		this.sensitiveDiscordMutation = true
		try {
			const existing = confirmation.gate.current()
			const pending = confirmation.gate.prepare(risky)
			if (!existing) confirmation.onConfirmationRequired(pending)
			await confirmation.gate.waitForDecision(risky)
			await confirmation.assertTargetCurrent?.()
			const current = await sendRuntimeMessage({
				type: 'DISCORD_DIRECT_MESSAGE_PREPARE_V1', tabId: context.tabId,
				targetRef: input.targetRef, conversationNonce: input.conversationNonce,
			})
			if (!isDirectMessagePreparationResponse(current) || current.targetSummary !== prepared.targetSummary) {
				throw confirmationCodeError('PAGE_AGENT_CONFIRMATION_TARGET_CHANGED')
			}
			const authorizationToken = confirmation.gate.consume(risky)
			const response = await sendRuntimeMessage({
				type: 'DISCORD_DIRECT_MESSAGE_SEND_V1', tabId: context.tabId,
				targetRef: input.targetRef, conversationNonce: input.conversationNonce,
				message: input.message, authorizationToken,
			})
			return isDirectMessageSendResponse(response)
				? response.result
				: directMessageUnknown()
		} catch (error) {
			return directMessageFailed(errorCode(error))
		}
	}

	/** @note Managed by content script via storage polling. */
	async showMask(): Promise<void> {}
	/** @note Managed by content script via storage polling. */
	async hideMask(): Promise<void> {}
	/** @note Managed by content script via storage polling. */
	dispose(): void {}

	private async remoteCallDomAction(action: string, payload: any[]): Promise<DomActionReturn> {
		return this.remoteCallPageControl(action, payload)
	}

	private async remoteCallPageControl(action: string, payload: any): Promise<DomActionReturn> {
		if (!this.currentTabId) {
			return { success: false, message: 'RemotePageController not initialized.' }
		}

		if (!isContentScriptAllowed(await this.getCurrentUrl())) {
			return {
				success: false,
				message:
					'Operation not allowed on this page. Use open_new_tab to navigate to a web page first.',
			}
		}

		const authorization = await this.guardDiscordMutation(action, payload)
		if (authorization && 'success' in authorization) return authorization

		const result = await sendMessage({
			type: 'PAGE_CONTROL',
			action: authorization ? 'execute_discord_confirmed_action' : action,
			targetTabId: this.currentTabId!,
			payload: authorization ? { action, payload, ...authorization } : payload,
		})
		if (action === 'input_text' && this.discordConfirmation) {
			return result?.success === true
				? { success: true, message: '✅ Entered confirmed text into the selected Discord target.' }
				: result
		}
		return result
	}

	private async guardDiscordMutation(
		action: string,
		payload: any
	): Promise<DomActionReturn | {
		confirmationId: string; targetProof: string; authorizationToken: string
	} | null> {
		if (!isDiscordPageUrl(await this.getCurrentUrl())) return null
		const confirmation = this.discordConfirmation
		const context = confirmation?.getTaskContext()
		if (!confirmation || !context) {
			return confirmationFailure('PAGE_AGENT_CONFIRMATION_REQUIRED')
		}
		if (context.tabId !== this.currentTabId) {
			return confirmationFailure('PAGE_AGENT_CONFIRMATION_TARGET_CHANGED')
		}
		if (classifyDiscordAction({
			action,
			key: action === 'press_key' ? String(payload?.[0] ?? '') : undefined,
		}) === 'safe') return null
		this.sensitiveDiscordMutation = true
		const description = await this.describeDiscordAction(action, payload, context.tabId)
		if (!description) {
			return confirmationFailure('PAGE_AGENT_CONFIRMATION_TARGET_CHANGED')
		}
		const risky = buildRiskyAction(context, action, payload, description)
		if (!risky) return null
		const issuedProofs = new Set([description.targetProof])
		this.pendingContentProofs.set(context.taskId, { tabId: context.tabId, proofs: issuedProofs })
		try {
			const existing = confirmation.gate.current()
			const pending = confirmation.gate.prepare(risky)
			if (!existing) confirmation.onConfirmationRequired(pending)
			await confirmation.gate.waitForDecision(risky)
			try {
				await confirmation.assertTargetCurrent?.()
			} catch {
				throw confirmationCodeError('PAGE_AGENT_CONFIRMATION_TARGET_CHANGED')
			}

			const currentDescription = await this.describeDiscordAction(action, payload, context.tabId)
			if (!currentDescription) throw confirmationCodeError('PAGE_AGENT_CONFIRMATION_TARGET_CHANGED')
			issuedProofs.add(currentDescription.targetProof)
			const currentRisky = buildRiskyAction(context, action, payload, currentDescription)
			if (!currentRisky) throw confirmationCodeError('PAGE_AGENT_CONFIRMATION_TARGET_CHANGED')
			const authorizationToken = confirmation.gate.consume(currentRisky)
			this.pendingContentProofs.delete(context.taskId)
			return {
				confirmationId: pending.confirmationId,
				targetProof: currentDescription.targetProof,
				authorizationToken,
			}
		} catch (error) {
			for (const proof of issuedProofs) this.revokeContentProof(context.tabId, proof)
			this.pendingContentProofs.delete(context.taskId)
			return confirmationFailure(errorCode(error))
		}
	}

	private revokeContentProof(tabId: number, targetProof: string): void {
		void sendMessage({
			type: 'PAGE_CONTROL', action: 'revoke_discord_action_proof', targetTabId: tabId,
			payload: { targetProof },
		})
	}

	private async describeDiscordAction(action: string, payload: any, tabId: number): Promise<{
		targetSummary: string
		targetProof: string
		adapterIntent?: string
		adapterRisk?: string
	} | null> {
		const description = await sendMessage({
			type: 'PAGE_CONTROL', action: 'describe_discord_action', targetTabId: tabId,
			payload: { action, payload },
		})
		if (!description || description.success !== true) return null
		return {
			targetSummary: boundedSummary(description.targetSummary, `${action} target`),
			targetProof: boundedSummary(description.targetProof, `${action}:document`),
			adapterIntent: description.adapterIntent ?? undefined,
			adapterRisk: description.adapterRisk ?? undefined,
		}
	}
}

function sendRuntimeMessage(message: unknown): Promise<unknown> {
	return chrome.runtime.sendMessage(message).catch(() => null)
}

function validDirectMessageInput(input: { targetRef: string; conversationNonce: string; message: string }): boolean {
	return /^dm_[A-Za-z0-9_-]{1,124}$/.test(input.targetRef) &&
		/^[A-Za-z0-9_-]{1,128}$/.test(input.conversationNonce) &&
		typeof input.message === 'string' && input.message.length > 0 && input.message.length <= 2_000 &&
		!/[\u0000-\u001f\u007f-\u009f]/.test(input.message)
}

function isDirectMessagePreparationResponse(value: unknown): value is { success: true; targetSummary: string } {
	return Boolean(value && typeof value === 'object' && (value as any).success === true &&
		typeof (value as any).targetSummary === 'string' && (value as any).targetSummary.length > 0)
}

function isDirectMessageSendResponse(value: unknown): value is { success: true; result: DiscordSendResult } {
	if (!hasExactOwnKeys(value, ['result', 'success']) || value.success !== true) return false
	const result = value.result
	if (hasExactOwnKeys(result, ['observedAt', 'status']) && result.status === 'sent') {
		return isCanonicalObservedAt(result.observedAt)
	}
	if (hasExactOwnKeys(result, ['errorCode', 'status']) && result.status === 'unknown') {
		return result.errorCode === 'DISCORD_SEND_RESULT_UNKNOWN'
	}
	return hasExactOwnKeys(result, ['errorCode', 'status']) && result.status === 'failed' &&
		typeof result.errorCode === 'string' && DIRECT_MESSAGE_FAILED_CODES.has(result.errorCode)
}

function hasExactOwnKeys(
	value: unknown,
	expectedKeys: readonly string[]
): value is Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false
	const ownKeys = Object.keys(value)
	return ownKeys.length === expectedKeys.length &&
		expectedKeys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
}

function isCanonicalObservedAt(value: unknown): boolean {
	if (typeof value !== 'string') return false
	const date = new Date(value)
	return Number.isFinite(date.getTime()) && date.toISOString() === value
}

function directMessageFailed(errorCode: string): DiscordSendResult {
	return { status: 'failed', errorCode }
}

function directMessageUnknown(): DiscordSendResult {
	return { status: 'unknown', errorCode: 'DISCORD_SEND_RESULT_UNKNOWN' }
}

interface DomActionReturn {
	success: boolean
	message: string
	code?: string
	confirmationId?: string
}

function confirmationFailure(code: string, confirmationId?: string): DomActionReturn {
	return { success: false, message: code, code, ...(confirmationId ? { confirmationId } : {}) }
}

function errorCode(error: unknown): string {
	return typeof (error as { code?: unknown })?.code === 'string'
		? (error as { code: string }).code
		: 'PAGE_AGENT_CONFIRMATION_EXPIRED'
}

function confirmationCodeError(code: string): Error & { code: string } {
	const error = new Error(code) as Error & { code: string }
	error.code = code
	return error
}

function buildRiskyAction(
	context: { taskId: string; connectionId: string | null; tabId: number },
	action: string,
	payload: any,
	description: { targetSummary: string; targetProof: string; adapterIntent?: string; adapterRisk?: string }
): DiscordRiskyActionInput | null {
	const content = actionContent(action, payload)
	const actionType = classifyDiscordAction({
		action,
		target: description.targetSummary,
		content: content.content,
		key: action === 'press_key' ? String(payload?.[0] ?? '') : undefined,
		adapterIntent: description.adapterIntent,
		adapterRisk: description.adapterRisk,
	})
	if (actionType === 'safe') return null
	return {
		taskId: context.taskId,
		connectionId: context.connectionId,
		tabId: context.tabId,
		actionType,
		targetSummary: description.targetSummary,
		contentSummary: content.summary,
		content: content.display,
		bindingValue: `${description.targetProof}\u001f${content.binding}`,
	}
}

function boundedSummary(value: unknown, fallback: string): string {
	if (typeof value !== 'string') return fallback
	const normalized = stripControlCharacters(value).trim()
	return normalized.slice(0, 512) || fallback
}

function stripControlCharacters(value: string): string {
	return Array.from(value, (character) => {
		const code = character.charCodeAt(0)
		return code <= 31 || (code >= 127 && code <= 159) ? ' ' : character
	}).join('')
}

function actionContent(action: string, payload: any): {
	content: string | undefined; display: string | null; summary: string | null; binding: string
} {
	if (action === 'input_text') {
		const text = String(payload?.[1] ?? '')
		return { content: text, display: text, summary: `${text.length} characters`, binding: text }
	}
	if (action === 'upload_file') {
		const file = payload?.[1] ?? {}
		const name = boundedSummary(file.name, 'selected file')
		const summary = `${name} (${Number.isFinite(file.size) ? file.size : 'unknown'} bytes)`
		return { content: name, display: name, summary, binding: JSON.stringify(file) }
	}
	if (action === 'execute_javascript') {
		const script = String(payload?.script ?? '')
		return { content: undefined, display: null, summary: `${script.length} character script`, binding: script }
	}
	const value = Array.isArray(payload) && payload.length > 1 ? String(payload[1]) : ''
	return { content: value || undefined, display: value || null, summary: value ? `${value.length} characters` : null, binding: JSON.stringify(payload ?? null) }
}

function isDiscordPageUrl(value: string): boolean {
	try {
		const url = new URL(value)
		return url.protocol === 'https:' &&
			(url.hostname === 'discord.com' || url.hostname.endsWith('.discord.com'))
	} catch {
		return false
	}
}

/**
 * Check if a URL can run content scripts.
 */
export function isContentScriptAllowed(url: string | undefined): boolean {
	if (!url) return false

	const restrictedPatterns = [
		/^chrome:\/\//,
		/^chrome-extension:\/\//,
		/^about:/,
		/^edge:\/\//,
		/^brave:\/\//,
		/^opera:\/\//,
		/^vivaldi:\/\//,
		/^file:\/\//,
		/^view-source:/,
		/^devtools:\/\//,
	]

	return !restrictedPatterns.some((pattern) => pattern.test(url))
}
