import type { BrowserState, UploadFilePayload } from '@page-agent/page-controller'

import type { TabsController } from './TabsController'
import { classifyDiscordAction } from './discord/DiscordActionClassifier'
import type {
	DiscordConfirmationGate,
	DiscordRiskConfirmation,
	DiscordRiskyActionInput,
} from './discord/DiscordConfirmationGate'
import {
	EXECUTE_JAVASCRIPT_MAX_RESULT_LENGTH,
	EXECUTE_JAVASCRIPT_TIMEOUT_MS,
} from './executeJavascriptPolicy'

const PREFIX = '[RemotePageController]'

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
	}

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

	private async getCurrentUrl(): Promise<string> {
		if (!this.currentTabId) return ''
		const { url } = await this.tabsController.getTabInfo(this.currentTabId)
		return url || ''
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

		debug('getBrowserState: success', this.currentTabId, browserState)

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

		const confirmationFailure = await this.guardDiscordMutation(action, payload)
		if (confirmationFailure) return confirmationFailure

		const result = await sendMessage({
			type: 'PAGE_CONTROL',
			action: action,
			targetTabId: this.currentTabId!,
			payload,
		})
		if (action === 'input_text' && this.discordConfirmation) {
			return result?.success === true
				? { success: true, message: '✅ Entered confirmed text into the selected Discord target.' }
				: result
		}
		return result
	}

	private async guardDiscordMutation(action: string, payload: any): Promise<DomActionReturn | null> {
		const confirmation = this.discordConfirmation
		const context = confirmation?.getTaskContext()
		if (!confirmation || !context || context.tabId !== this.currentTabId) return null
		if (classifyDiscordAction({
			action,
			key: action === 'press_key' ? String(payload?.[0] ?? '') : undefined,
		}) === 'safe') return null
		const description = await sendMessage({
			type: 'PAGE_CONTROL', action: 'describe_discord_action', targetTabId: context.tabId,
			payload: { action, payload },
		})
		if (!description || description.success !== true) {
			return confirmationFailure('PAGE_AGENT_CONFIRMATION_TARGET_CHANGED')
		}
		const actionType = classifyDiscordAction({
			action,
			target: description.targetSummary,
			content: actionContent(action, payload).content,
			key: action === 'press_key' ? String(payload?.[0] ?? '') : undefined,
			adapterIntent: description.adapterIntent ?? undefined,
			adapterRisk: description.adapterRisk ?? undefined,
		})
		if (actionType === 'safe') return null
		const content = actionContent(action, payload)
		const risky: DiscordRiskyActionInput = {
			taskId: context.taskId,
			connectionId: context.connectionId,
			tabId: context.tabId,
			actionType,
			targetSummary: boundedSummary(description.targetSummary, `${action} target`),
			contentSummary: content.summary,
			content: content.display,
			bindingValue: content.binding,
		}
		try {
			confirmation.gate.consume(risky)
			return null
		} catch (error) {
			const code = errorCode(error)
			if (code === 'PAGE_AGENT_CONFIRMATION_REQUIRED') {
				try {
					const pending = confirmation.gate.prepare(risky)
					confirmation.onConfirmationRequired(pending)
					return confirmationFailure(code, pending.confirmationId)
				} catch (prepareError) {
					return confirmationFailure(errorCode(prepareError))
				}
			}
			return confirmationFailure(code)
		}
	}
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
