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

	composer.focus()
	composer.textContent = input.message
	composer.dispatchEvent(new view.Event('input', { bubbles: true, composed: true }))
	if (!composer.isConnected || composer.textContent !== input.message) return unknown()

	composer.dispatchEvent(new view.KeyboardEvent('keydown', {
		key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, composed: true,
	}))
	return observeOutcome(input.document, composer, channelId, input.message, input.observationTimeoutMs)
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
	timeoutMs: number | undefined
): Promise<DiscordSendResult> {
	const timeout = boundedTimeout(timeoutMs)
	const classify = (): DiscordSendResult | null => {
		if (!composer.isConnected || !isCurrentComposer(document, composer, channelId)) return unknown()
		if (deterministicRejection(composer, channelId)) return failed('DISCORD_SEND_REJECTED')
		if (composer.textContent === '' && hasExactOutgoingMessage(document, channelId, message)) {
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
			attributeFilter: ['data-send-state', 'aria-invalid', 'contenteditable'],
		})
		const timer = setTimeout(() => finish(unknown()), timeout)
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

function hasExactOutgoingMessage(document: Document, channelId: string, message: string): boolean {
	const containers = [...document.querySelectorAll<HTMLElement>('[data-list-id="chat-messages"][data-channel-id]')].filter((container) =>
		container.getAttribute('data-channel-id') === channelId &&
		!container.closest('[role="dialog"]') && isVisibleDiscordElement(container)
	)
	if (containers.length !== 1) return false
	for (const row of containers[0]!.querySelectorAll<HTMLElement>('[data-message-direction="outgoing"], [data-is-self="true"]')) {
		if (!isVisibleDiscordElement(row)) continue
		for (const content of row.querySelectorAll<HTMLElement>('[class*="messageContent_"], [data-message-content]')) {
			if (isVisibleDiscordElement(content) && content.textContent === message) return true
		}
	}
	return false
}

function failed(errorCode: string): DiscordSendResult {
	return { status: 'failed', errorCode }
}

function unknown(): DiscordSendResult {
	return { status: 'unknown', errorCode: 'DISCORD_SEND_RESULT_UNKNOWN' }
}
