import { isVisibleDiscordElement } from './DiscordDomAdapter'
import type { DiscordSendResult, DiscordTargetRegistry } from './types'

const DEFAULT_OBSERVATION_TIMEOUT_MS = 1_000
const MAX_MESSAGE_LENGTH = 2_000
const MAX_AUTHORIZATION_TOKEN_LENGTH = 256

export interface DiscordDirectMessageSendInput {
	document: Document
	targetRef: string
	conversationNonce: string
	message: string
	authorizationToken: string
	registry: DiscordTargetRegistry
	/** Test-only override; production callers use the bounded default. */
	observationTimeoutMs?: number
}

/**
 * Sends one already-confirmed direct message to the currently indexed friend.
 * The caller owns authorization-token verification and must consume it before
 * invoking this DOM-only adapter. This adapter never retries an Enter event.
 */
export async function sendDiscordDirectMessage(
	input: DiscordDirectMessageSendInput
): Promise<DiscordSendResult> {
	if (!validInput(input)) return failed('DISCORD_SEND_MESSAGE_INVALID')
	if (!validAuthorization(input.authorizationToken)) return failed('DISCORD_SEND_AUTHORIZATION_INVALID')
	const target = input.registry.resolveFriend(input.targetRef)
	if (!isCurrentDirectMessageTarget(input.document, target)) return failed('DISCORD_SEND_TARGET_STALE')
	const channelId = directMessageChannelId(target)
	if (!channelId) return failed('DISCORD_SEND_TARGET_STALE')
	const composer = currentComposer(input.document, channelId)
	if (!composer) return unknown()
	const view = input.document.defaultView
	if (!view) return unknown()
	// Never replace a user's draft. A non-empty textbox is a deterministic local
	// refusal, rather than a best-effort attempt to restore the draft later.
	if (composer.textContent !== '') return failed('DISCORD_SEND_COMPOSER_NOT_EMPTY')
	const messagesBefore = snapshotMessageRows(input.document, channelId)
	if (!messagesBefore.provable) return unknown()

	composer.focus()
	const beforeInputAccepted = composer.dispatchEvent(inputEvent(view, 'beforeinput', input.message, true))
	if (!beforeInputAccepted) {
		// The composer was empty before this attempt. Clear only text that the
		// cancelled event inserted synchronously; never proceed to another input
		// primitive after cancellation.
		if (composer.textContent === input.message) composer.textContent = ''
		return failed('DISCORD_SEND_INPUT_FAILED')
	}
	if (beforeInputAccepted) {
		// Match page-controller's contenteditable strategy: synthetic Slate/React
		// events first, then native execCommand when the DOM did not take the text.
		composer.innerText = input.message
		composer.dispatchEvent(inputEvent(view, 'input', input.message, false))
	}
	if (composer.textContent !== input.message && !insertWithExecCommand(input.document, composer, input.message)) {
		return failed('DISCORD_SEND_INPUT_FAILED')
	}
	// Do not press Enter after a framework, extension, or page mutation changed
	// what is in the composer. This is deliberately conservative.
	if (!composer.isConnected || !isCurrentComposer(input.document, composer, channelId) || composer.textContent !== input.message) return unknown()

	composer.dispatchEvent(new view.KeyboardEvent('keydown', {
		key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, composed: true,
	}))
	return observeOutcome(input.document, composer, channelId, input.message, messagesBefore, input.observationTimeoutMs)
}

function inputEvent(view: Window, type: 'beforeinput' | 'input', data: string, cancelable: boolean): Event {
	const constructors = view as unknown as { InputEvent?: typeof InputEvent; Event: typeof Event }
	if (typeof constructors.InputEvent === 'function') {
		return new constructors.InputEvent(type, { bubbles: true, composed: true, cancelable, inputType: 'insertText', data })
	}
	const event = new constructors.Event(type, { bubbles: true, composed: true, cancelable }) as Event & { data?: string; inputType?: string }
	Object.defineProperties(event, { data: { value: data }, inputType: { value: 'insertText' } })
	return event
}

function insertWithExecCommand(document: Document, composer: HTMLElement, message: string): boolean {
	const execCommand = (document as Document & { execCommand?: (command: string, showUi?: boolean, value?: string) => boolean }).execCommand
	if (typeof execCommand !== 'function') return false
	try {
		const selection = document.defaultView?.getSelection()
		const range = document.createRange()
		range.selectNodeContents(composer)
		selection?.removeAllRanges()
		selection?.addRange(range)
		execCommand.call(document, 'delete', false)
		return execCommand.call(document, 'insertText', false, message) && composer.textContent === message
	} catch {
		return false
	}
}

function validInput(input: DiscordDirectMessageSendInput): boolean {
	return (
		typeof input.document === 'object' && input.document !== null &&
		typeof input.document.querySelectorAll === 'function' &&
		/^[A-Za-z0-9_-]{1,128}$/.test(input.targetRef) &&
		/^[A-Za-z0-9_-]{1,128}$/.test(input.conversationNonce) &&
		typeof input.message === 'string' && input.message.length > 0 &&
		input.message.length <= MAX_MESSAGE_LENGTH && !/[\u0000-\u001f\u007f-\u009f]/.test(input.message)
	)
}

function validAuthorization(value: string): boolean {
	return typeof value === 'string' && value.length > 0 && value.length <= MAX_AUTHORIZATION_TOKEN_LENGTH &&
		!/\s|[\u0000-\u001f\u007f-\u009f]/.test(value)
}

function isCurrentDirectMessageTarget(document: Document, target: Element | null): target is Element {
	if (!target || target.ownerDocument !== document || !target.isConnected || !isVisibleDiscordElement(target)) return false
	const channelId = directMessageChannelId(target)
	if (!channelId || !isCurrent(target)) return false
	try {
		return document.defaultView?.location.pathname === `/channels/@me/${channelId}`
	} catch {
		return false
	}
}

function directMessageChannelId(target: Element): string | null {
	return /^private-channels___(\d+)$/.exec(target.getAttribute('data-list-item-id') ?? '')?.[1] ?? null
}

function isCurrent(target: Element): boolean {
	return target.getAttribute('aria-current') === 'page' || target.getAttribute('data-active') === 'true'
}

function currentComposer(document: Document, channelId: string): HTMLElement | null {
	const composers = [...document.querySelectorAll<HTMLElement>('[role="textbox"][contenteditable="true"]')]
		.filter((candidate) => isVisibleDiscordElement(candidate) && candidate.isConnected)
		.filter((candidate) => composerChannelId(candidate) === channelId)
	return composers.length === 1 ? composers[0]! : null
}

function composerChannelId(composer: Element): string | null {
	return composer.getAttribute('data-channel-id') ?? composer.closest('[data-channel-id]')?.getAttribute('data-channel-id') ?? null
}

async function observeOutcome(
	document: Document,
	composer: HTMLElement,
	channelId: string,
	message: string,
	messagesBefore: MessageRowSnapshot,
	timeoutMs: number | undefined
): Promise<DiscordSendResult> {
	const timeout = boundedTimeout(timeoutMs)
	const classify = (): DiscordSendResult | null => {
		if (!composer.isConnected || !isCurrentComposer(document, composer, channelId)) return unknown()
		if (deterministicRejection(composer, channelId)) return failed('DISCORD_SEND_REJECTED')
		if (composer.textContent === '' && hasNewExactOutgoingMessage(document, channelId, message, messagesBefore)) {
			return { status: 'sent', observedAt: new Date().toISOString() }
		}
		return null
	}
	const immediate = classify()
	if (immediate) return immediate

	return new Promise<DiscordSendResult>((resolve) => {
		const observerConstructor = document.defaultView?.MutationObserver
		if (!observerConstructor) {
			resolve(unknown())
			return
		}
		let settled = false
		const finish = (result: DiscordSendResult) => {
			if (settled) return
			settled = true
			observer.disconnect()
			clearTimeout(timer)
			resolve(result)
		}
		const inspect = () => {
			const result = classify()
			if (result) finish(result)
		}
		const observer = new observerConstructor(inspect)
		observer.observe(document.body, {
			childList: true, subtree: true, characterData: true, attributes: true,
			attributeFilter: ['data-send-state', 'aria-invalid', 'contenteditable', 'id', 'data-message-id', 'data-list-item-id', 'data-message-direction', 'data-is-self'],
		})
		const timer = setTimeout(() => finish(classify() ?? unknown()), timeout)
		inspect()
	})
}

function boundedTimeout(value: number | undefined): number {
	if (!Number.isSafeInteger(value) || value === undefined) return DEFAULT_OBSERVATION_TIMEOUT_MS
	return Math.min(Math.max(value, 1), DEFAULT_OBSERVATION_TIMEOUT_MS)
}

function isCurrentComposer(document: Document, composer: HTMLElement, channelId: string): boolean {
	return currentComposer(document, channelId) === composer
}

function deterministicRejection(composer: HTMLElement, channelId: string): boolean {
	return composer.getAttribute('data-send-state') === 'failed' ||
		composer.getAttribute('aria-invalid') === 'true' ||
		composer.closest(`[data-channel-id="${channelId}"]`)?.getAttribute('data-send-state') === 'failed'
}

interface MessageRowSnapshot {
	container: HTMLElement | null
	elements: Set<HTMLElement>
	stableIds: Set<string>
	maxStableId: string | null
	totalRows: number
	allRowsStable: boolean
	provable: boolean
}

function snapshotMessageRows(document: Document, channelId: string): MessageRowSnapshot {
	const container = currentConversationContainer(document, channelId)
	const elements = new Set(container ? messageRows(container) : [])
	const stableIds = [...elements].map(stableMessageRowId)
	const allRowsStable = stableIds.every((value) => value !== null)
	return {
		container,
		elements,
		stableIds: new Set(stableIds.filter((value): value is string => value !== null)),
		maxStableId: maximumStableId(stableIds.filter((value): value is string => value !== null)),
		totalRows: elements.size,
		allRowsStable,
		provable: container !== null && allRowsStable,
	}
}

function hasNewExactOutgoingMessage(
	document: Document,
	channelId: string,
	message: string,
	before: MessageRowSnapshot
): boolean {
	const container = currentConversationContainer(document, channelId)
	if (!before.provable || !container || container !== before.container) return false
	const rows = messageRows(container)
	if ([...before.elements].some((row) => !rows.includes(row))) return false
	for (const row of rows) {
		// A recycled/pre-existing row is ambiguous even if its text now happens to
		// match; it cannot prove that this Enter produced a new outgoing message.
		if (before.elements.has(row)) continue
		if (!isOutgoingRow(row)) continue
		const stableId = stableMessageRowId(row)
		if (stableId === null || before.stableIds.has(stableId) ||
			(before.maxStableId !== null && !strictlyAfter(stableId, before.maxStableId))) continue
		for (const content of row.querySelectorAll<HTMLElement>('[class*="messageContent_"], [data-message-content]')) {
			if (isVisibleDiscordElement(content) && content.textContent === message) return true
		}
	}
	return false
}

function currentConversationContainer(document: Document, channelId: string): HTMLElement | null {
	const containers = [...document.querySelectorAll<HTMLElement>('[data-list-id="chat-messages"][data-channel-id]')].filter((container) =>
		container.getAttribute('data-channel-id') === channelId &&
		!container.closest('[role="dialog"]') && isVisibleDiscordElement(container)
	)
	return containers.length === 1 ? containers[0]! : null
}

function messageRows(container: HTMLElement): HTMLElement[] {
	return [...container.children]
		.map((row) => row as HTMLElement)
		.filter((row) => isMessageRow(row))
		.filter((row) => isVisibleDiscordElement(row))
}

function isMessageRow(row: HTMLElement): boolean {
	return row.matches('[data-message-direction], [data-is-self], [data-message-id], [data-list-item-id^="chat-messages___"], [id^="chat-messages-"]') ||
		row.querySelector('[class*="messageContent_"], [data-message-content]') !== null
}

function isOutgoingRow(row: HTMLElement): boolean {
	return row.getAttribute('data-message-direction') === 'outgoing' || row.getAttribute('data-is-self') === 'true'
}

function stableMessageRowId(row: HTMLElement): string | null {
	const raw = row.getAttribute('data-message-id') ?? row.getAttribute('data-list-item-id') ?? row.id
	const decimal = /(?:^|___|-)(\d+)$/.exec(raw ?? '')?.[1]
	return decimal ? decimal.replace(/^0+/, '') || '0' : null
}

function maximumStableId(values: string[]): string | null {
	return values.reduce<string | null>((maximum, value) => !maximum || strictlyAfter(value, maximum) ? value : maximum, null)
}

function strictlyAfter(left: string, right: string): boolean {
	return left.length === right.length ? left > right : left.length > right.length
}

function failed(errorCode: string): DiscordSendResult {
	return { status: 'failed', errorCode }
}

function unknown(): DiscordSendResult {
	return { status: 'unknown', errorCode: 'DISCORD_SEND_RESULT_UNKNOWN' }
}
