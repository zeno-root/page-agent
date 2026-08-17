import {
	DISCORD_SELECTORS,
	findVisibleDiscordElement,
	isVisibleDiscordElement,
	safeDiscordAvatarUrl,
	textFromDiscordElement,
} from './DiscordDomAdapter'
import type { DiscordConversationSnapshot, DiscordTargetRegistry } from './types'

const REQUIRED_LIMIT = 20
const REQUIRED_MAX_CHARS = 8_000
const MAX_DISPLAY_LABEL_LENGTH = 128
const OMITTED_VISIBLE_ENTRY = '[Unsupported visible message omitted]'
const MESSAGE_ROW_SELECTORS = ['[data-list-item-id^="chat-messages___"]', '[id^="chat-messages-"]']
const MESSAGE_CONTAINER_SELECTORS = ['[data-list-id="chat-messages"][data-channel-id]']
const MESSAGE_TEXT_SELECTORS = ['[class*="messageContent_"]', '[data-slate-editor="true"]']
const MESSAGE_SENDER_SELECTORS = [
	'[class*="headerText_"] [class*="username_"]',
	'[class*="username_"]',
]
const MESSAGE_TIME_SELECTORS = ['time', '[class*="timestamp_"]']

export interface DiscordConversationReadInput {
	generation: number
	targetRef: string
	limit: 20
	maxChars: 8000
	registry: DiscordTargetRegistry
	deadlineAt?: number
	now?: () => number
}

export function isDiscordConversationReadMessage(
	value: unknown
): value is Omit<DiscordConversationReadInput, 'registry'> & {
	type: 'DISCORD_CONVERSATION_READ_V1'
} {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
	const request = value as Record<string, unknown>
	return (
		Object.keys(request).sort().join('\n') ===
			['deadlineAt', 'generation', 'limit', 'maxChars', 'targetRef', 'type'].join('\n') &&
		request.type === 'DISCORD_CONVERSATION_READ_V1' &&
		Number.isSafeInteger(request.generation) &&
		Number(request.generation) >= 0 &&
		typeof request.targetRef === 'string' &&
		/^dm_[A-Za-z0-9_-]{1,124}$/.test(request.targetRef) &&
		request.limit === REQUIRED_LIMIT &&
		request.maxChars === REQUIRED_MAX_CHARS &&
		Number.isSafeInteger(request.deadlineAt) &&
		Number(request.deadlineAt) > 0
	)
}

export function readDiscordConversation(
	document: Document,
	input: DiscordConversationReadInput
): DiscordConversationSnapshot {
	const assertBeforeDeadline = deadlineGuard(input)
	assertBeforeDeadline()
	if (input.limit !== REQUIRED_LIMIT || input.maxChars !== REQUIRED_MAX_CHARS) {
		throw conversationError('DISCORD_CONVERSATION_UNSUPPORTED')
	}
	if (input.registry.generation !== input.generation) {
		throw conversationError('DISCORD_CONVERSATION_TARGET_STALE')
	}
	const target = input.registry.resolve(input.targetRef)
	if (!target || target.ownerDocument !== document || !isCurrentTarget(target))
		throw conversationError('DISCORD_CONVERSATION_TARGET_STALE')
	if (!isDirectMessageRoute(document)) throw conversationError('DISCORD_CHANNEL_READ_FORBIDDEN')
	if (!hasOneToOneFriendEvidence(target)) throw conversationError('DISCORD_CONVERSATION_NOT_DM')

	const friend = friendSummary(target)
	if (!friend) throw conversationError('DISCORD_CONVERSATION_NOT_DM')
	const accountNames = visibleAccountNames(document)
	const newestFirst = collectChronologicalMessageRows(document, target, assertBeforeDeadline).reverse()
	const messages: DiscordConversationSnapshot['messages'] = []
	let totalChars = 0
	let truncatedBy: DiscordConversationSnapshot['truncatedBy'] = 'none'

	for (const row of newestFirst) {
		assertBeforeDeadline()
		if (messages.length === input.limit) {
			truncatedBy = 'count'
			break
		}
		const message = readVisibleMessage(row, accountNames)
		if (!message) continue
		if (totalChars + message.text.length > input.maxChars) {
			truncatedBy = 'chars'
			break
		}
		messages.push(message)
		totalChars += message.text.length
	}
	assertBeforeDeadline()

	return {
		generation: input.generation,
		targetRef: input.targetRef,
		conversationNonce: createConversationNonce(),
		friend,
		messages: messages.reverse(),
		totalChars,
		truncatedBy,
		observedAt: new Date().toISOString(),
	}
}

function isDirectMessageRoute(document: Document): boolean {
	try {
		return /^\/channels\/@me\/[^/]+\/?$/.test(document.defaultView?.location.pathname ?? '')
	} catch {
		return false
	}
}

function isCurrentTarget(target: Element): boolean {
	return (
		target.getAttribute('aria-current') === 'page' ||
		target.getAttribute('data-active') === 'true' ||
		/(?:^|\s)(?:selected|channelSelected)(?:_|\s|$)/.test(target.className)
	)
}

function hasOneToOneFriendEvidence(target: Element): boolean {
	if (target.getAttribute('data-dm-kind') !== 'friend') return false
	const avatars = [...target.querySelectorAll('img[class*="avatar_"]')].filter(isVisibleDiscordElement)
	return avatars.length === 1 && safeDiscordAvatarUrl(avatars[0] ?? null) !== null
}

function friendSummary(target: Element): DiscordConversationSnapshot['friend'] | null {
	const displayName = textFromDiscordElement(
		target,
		['[class*="name_"]', '[class*="title_"]'],
		MAX_DISPLAY_LABEL_LENGTH
	)
	if (!displayName) return null
	return {
		displayName,
		avatarUrl: safeDiscordAvatarUrl(findVisibleDiscordElement(target, DISCORD_SELECTORS.avatar)),
	}
}

function visibleAccountNames(document: Document): Set<string> {
	const panel = findVisibleDiscordElement(document, DISCORD_SELECTORS.identityPanel)
	const names = new Set<string>()
	if (!panel) return names
	for (const selectors of [DISCORD_SELECTORS.displayName, DISCORD_SELECTORS.username]) {
		const name = textFromDiscordElement(panel, selectors, MAX_DISPLAY_LABEL_LENGTH)
		if (name) names.add(name)
	}
	return names
}

function collectChronologicalMessageRows(
	document: Document,
	target: Element,
	assertBeforeDeadline: () => void
): Element[] {
	const channelId = target.getAttribute('data-list-item-id')?.replace(/^private-channels___/, '')
	if (!channelId) throw conversationError('DISCORD_CONVERSATION_NOT_DM')
	const containers = MESSAGE_CONTAINER_SELECTORS.flatMap((selector) =>
		(assertBeforeDeadline(), [...document.querySelectorAll(selector)]).filter(
			(container) =>
				isVisibleDiscordElement(container) &&
				!container.closest('[role="dialog"]') &&
				container.getAttribute('data-channel-id') === channelId
		)
	)
	if (containers.length !== 1) throw conversationError('DISCORD_CONVERSATION_UNSUPPORTED')
	const rows = new Set<Element>()
	for (const selector of MESSAGE_ROW_SELECTORS) {
		assertBeforeDeadline()
		for (const row of containers[0]!.querySelectorAll(selector)) {
			assertBeforeDeadline()
			if (isVisibleDiscordElement(row)) rows.add(row)
		}
	}
	const orderedRows = [...rows]
	let previous = -Infinity
	for (const row of orderedRows) {
		assertBeforeDeadline()
		const timestamp = chronologicalTimestamp(row)
		if (timestamp === null || timestamp < previous) {
			throw conversationError('DISCORD_CONVERSATION_UNSUPPORTED')
		}
		previous = timestamp
	}
	return orderedRows
}

function deadlineGuard(input: DiscordConversationReadInput): () => void {
	if (!Number.isSafeInteger(input.deadlineAt)) return () => {}
	const now = input.now ?? (() => Date.now())
	return () => {
		if (now() >= input.deadlineAt!) throw conversationError('DISCORD_CONVERSATION_TIMEOUT')
	}
}

function chronologicalTimestamp(row: Element): number | null {
	const time = findVisibleDiscordElement(row, ['time[datetime]'])
	const value = time?.getAttribute('datetime')
	if (!value) return null
	const parsed = new Date(value)
	return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value ? parsed.getTime() : null
}

function readVisibleMessage(
	row: Element,
	accountNames: ReadonlySet<string>
): DiscordConversationSnapshot['messages'][number] | null {
	const direction = messageDirection(row, accountNames)
	if (!direction) return null
	const senderDisplayName = textFromDiscordElement(
		row,
		MESSAGE_SENDER_SELECTORS,
		MAX_DISPLAY_LABEL_LENGTH
	)
	if (!senderDisplayName) return null
	const visibleTime = textFromDiscordElement(row, MESSAGE_TIME_SELECTORS, MAX_DISPLAY_LABEL_LENGTH)
	const text = messageText(row)
	if (text) return { direction, senderDisplayName, visibleTime, text }
	if (!hasUnsupportedVisibleEntry(row)) return null
	return { direction, senderDisplayName, visibleTime, text: OMITTED_VISIBLE_ENTRY }
}

function messageDirection(
	row: Element,
	accountNames: ReadonlySet<string>
): 'incoming' | 'outgoing' | null {
	const declared = row.getAttribute('data-message-direction')
	if (declared === 'incoming' || declared === 'outgoing') return declared
	const self = row.getAttribute('data-is-self')
	if (self === 'true') return 'outgoing'
	if (self === 'false') return 'incoming'
	const sender = textFromDiscordElement(row, MESSAGE_SENDER_SELECTORS, MAX_DISPLAY_LABEL_LENGTH)
	if (!sender) return null
	return accountNames.has(sender) ? 'outgoing' : 'incoming'
}

function messageText(row: Element): string | null {
	for (const selector of MESSAGE_TEXT_SELECTORS) {
		for (const candidate of row.querySelectorAll(selector)) {
			if (!isVisibleDiscordElement(candidate)) continue
			const value = visiblePlainText(candidate)
			if (value) return value
		}
	}
	return null
}

function visiblePlainText(root: Element): string | null {
	const view = root.ownerDocument.defaultView
	if (!view) return null
	const walker = root.ownerDocument.createTreeWalker(root, view.NodeFilter.SHOW_TEXT)
	const text: string[] = []
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const parent = node.parentElement
		if (!parent || !isVisibleDiscordElement(parent) || hasNonTextAncestor(parent, root)) continue
		text.push(node.nodeValue ?? '')
	}
	const value = redactRawUrls(text
		.join('')
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim())
	return value || null
}

function redactRawUrls(value: string): string {
	return value
		.replace(/\[([^\]]*)\]\((?:(?:https?:\/\/)|www\.|mailto:)[^)]+\)/gi, '$1 [URL omitted]')
		.replace(/(?:(?:https?:\/\/)|www\.)[^\s)\]}>,]+|mailto:[^\s)\]}>,]+/gi, '[URL omitted]')
}

function hasNonTextAncestor(element: Element, root: Element): boolean {
	for (
		let current: Element | null = element;
		current && current !== root;
		current = current.parentElement
	) {
		if (
			['A', 'IMG', 'VIDEO', 'AUDIO', 'SVG', 'CANVAS'].includes(current.tagName) ||
			/(?:attachment|embed|media|sticker|accessory)/i.test(current.className)
		)
			return true
	}
	return false
}

function hasUnsupportedVisibleEntry(row: Element): boolean {
	for (const candidate of row.querySelectorAll(
		'img, video, audio, [class*="attachment_"], [class*="sticker_"], [class*="embed_"]'
	)) {
		if (isVisibleDiscordElement(candidate)) return true
	}
	return false
}

function createConversationNonce(): string {
	const random = globalThis.crypto?.randomUUID
	if (typeof random === 'function') return random.call(globalThis.crypto)
	return `conversation_${Date.now().toString(36)}`
}

function conversationError(code: string): Error & { code: string } {
	const error = new Error(code) as Error & { code: string }
	error.code = code
	return error
}
