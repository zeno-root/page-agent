import {
	DISCORD_SELECTORS,
	findVisibleDiscordElement,
	isVisibleDiscordElement,
	safeDiscordAvatarUrl,
	textFromDiscordElement,
} from './DiscordDomAdapter'
import type { DiscordConversationSnapshot, DiscordTargetRegistry } from './types'
import { containsUrlLikeText, redactUrlLikeText } from './DiscordUrlPolicy'
import { discordDirectMessageChannelId, isOneToOneFriendRow } from './DiscordSessionIndex'

const REQUIRED_LIMIT = 20
const REQUIRED_MAX_CHARS = 8_000
const MAX_DISPLAY_LABEL_LENGTH = 128
const NODE_SCAN_SLACK = 1_024
const OMITTED_VISIBLE_ENTRY = '[Unsupported visible message omitted]'
const MESSAGE_ROW_SELECTORS = [
	'li[data-list-item-id^="chat-messages___"]',
	'li[id^="chat-messages-"]',
]
const MESSAGE_CONTAINER_SELECTORS = ['[data-list-id="chat-messages"]']
const MESSAGE_TEXT_SELECTORS = ['[class*="messageContent_"]', '[data-slate-editor="true"]']
const MESSAGE_SENDER_SELECTORS = [
	'[class*="headerText_"] [class*="username_"]',
	'[class*="username_"]',
]
const MESSAGE_TIME_SELECTORS = ['time', '[class*="timestamp_"]']
type TextRead = { overLimit: true; value: null } | { overLimit: false; value: string | null }

export function collectDiscordMessageRowDescendants(
	container: Element,
	assertBeforeDeadline: () => void = () => {}
): Element[] {
	const rows = new Set<Element>()
	for (const selector of MESSAGE_ROW_SELECTORS) {
		assertBeforeDeadline()
		for (const row of container.querySelectorAll(selector)) {
			assertBeforeDeadline()
			rows.add(row)
		}
	}
	return [...rows]
}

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
	if (!target || target.ownerDocument !== document)
		throw conversationError('DISCORD_CONVERSATION_TARGET_STALE')
	if (input.registry.resolveFriend(input.targetRef) !== target)
		throw conversationError('DISCORD_CONVERSATION_NOT_DM')
	if (!isDirectMessageRoute(document)) throw conversationError('DISCORD_CHANNEL_READ_FORBIDDEN')
	if (!hasCurrentFriendEvidence(target)) throw conversationError('DISCORD_CONVERSATION_NOT_DM')
	if (!isCurrentTarget(target)) throw conversationError('DISCORD_CONVERSATION_TARGET_STALE')

	const friend = friendSummary(target)
	if (!friend) throw conversationError('DISCORD_CONVERSATION_NOT_DM')
	const accountNames = visibleAccountNames(document)
	const chronologicalRows = collectChronologicalMessageRows(document, target, assertBeforeDeadline)
	const newestFirst = [...chronologicalRows.rows].reverse()
	const messages: DiscordConversationSnapshot['messages'] = []
	let totalChars = 0
	let truncatedBy: DiscordConversationSnapshot['truncatedBy'] = 'none'

	for (const row of newestFirst) {
		assertBeforeDeadline()
		if (messages.length === input.limit) {
			truncatedBy = 'count'
			break
		}
		const result = readVisibleMessage(
			row,
			accountNames,
			input.maxChars - totalChars,
			assertBeforeDeadline
		)
		if (!result) continue
		if (result.overLimit) {
			truncatedBy = 'chars'
			break
		}
		const message = result.message
		messages.push(message)
		totalChars += message.text.length
	}
	if (truncatedBy === 'none' && chronologicalRows.hasAdditional) truncatedBy = 'count'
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
	const channelId = discordDirectMessageChannelId(target)
	const currentPath = target.ownerDocument.defaultView?.location.pathname ?? ''
	return channelId !== null && currentPath === `/channels/@me/${channelId}`
}

function hasCurrentFriendEvidence(target: Element): boolean {
	return isOneToOneFriendRow(target)
}

function friendSummary(target: Element): DiscordConversationSnapshot['friend'] | null {
	const displayName = textFromDiscordElement(
		target,
		['[class*="name_"]', '[class*="title_"]'],
		MAX_DISPLAY_LABEL_LENGTH
	)
	if (!displayName) return null
	if (containsUrlLikeText(displayName)) throw conversationError('DISCORD_CONVERSATION_UNSUPPORTED')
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
): { rows: Element[]; hasAdditional: boolean } {
	const channelId = discordDirectMessageChannelId(target)
	if (!channelId) throw conversationError('DISCORD_CONVERSATION_NOT_DM')
	assertBeforeDeadline()
	const container = currentDiscordMessageContainer(document, channelId)
	if (!container) throw conversationError('DISCORD_CONVERSATION_UNSUPPORTED')
	const orderedRows = collectDiscordMessageRowDescendants(container, assertBeforeDeadline)
		.filter((row) => (assertBeforeDeadline(), isVisibleDiscordElement(row)))
	let previousMessageId = ''
	for (const row of orderedRows) {
		assertBeforeDeadline()
		const messageId = discordMessageRowId(row)
		const rowChannelId = discordMessageRowChannelId(row)
		if (
			!messageId ||
			(!container.hasAttribute('data-channel-id') && rowChannelId !== channelId) ||
			(previousMessageId && compareDecimalIds(messageId, previousMessageId) <= 0)
		) {
			throw conversationError('DISCORD_CONVERSATION_UNSUPPORTED')
		}
		previousMessageId = messageId
	}
	const returnedRows = orderedRows.slice(-REQUIRED_LIMIT)
	let previous = -Infinity
	for (const row of returnedRows) {
		assertBeforeDeadline()
		const timestamp = chronologicalTimestamp(row)
		if (timestamp === null || timestamp < previous) {
			throw conversationError('DISCORD_CONVERSATION_UNSUPPORTED')
		}
		previous = timestamp
	}
	return { rows: returnedRows, hasAdditional: orderedRows.length > REQUIRED_LIMIT }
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

export function discordMessageRowId(row: Element): string | null {
	const id = row.getAttribute('data-list-item-id') ?? row.id
	const legacy = /^chat-messages___(\d+)$/.exec(id)
	if (legacy) return legacy[1] ?? null
	return /^chat-messages-\d+-(\d+)$/.exec(id)?.[1] ?? null
}

export function discordMessageRowChannelId(row: Element): string | null {
	const id = row.getAttribute('data-list-item-id') ?? row.id
	return /^chat-messages-(\d+)-\d+$/.exec(id)?.[1] ?? null
}

export function currentDiscordMessageContainer(document: Document, channelId: string): HTMLElement | null {
	const containers = MESSAGE_CONTAINER_SELECTORS.flatMap((selector) =>
		[...document.querySelectorAll<HTMLElement>(selector)].filter((container) => {
			if (!isVisibleDiscordElement(container) || container.closest('[role="dialog"]')) return false
			if (container.getAttribute('data-channel-id') === channelId) return true
			if (
				container.hasAttribute('data-channel-id') || container.tagName !== 'OL' ||
				container.getAttribute('role') !== 'list' || container.closest('main') === null
			) return false
			return collectDiscordMessageRowDescendants(container).every(
				(row) => discordMessageRowChannelId(row) === channelId
			)
		})
	)
	return containers.length === 1 ? containers[0]! : null
}

export function currentDiscordComposer(
	document: Document,
	channelId: string,
	messageContainer: HTMLElement
): HTMLElement | null {
	const currentMain = messageContainer.closest('main')
	const composers = [...document.querySelectorAll<HTMLElement>('[role="textbox"][contenteditable="true"]')]
		.filter((composer) => isVisibleDiscordElement(composer) && !composer.closest('[role="dialog"]'))
		.filter((composer) => {
			const declaredChannel = composer.getAttribute('data-channel-id') ??
				composer.closest('[data-channel-id]')?.getAttribute('data-channel-id')
			if (declaredChannel !== null && declaredChannel !== undefined) return declaredChannel === channelId
			return !messageContainer.hasAttribute('data-channel-id') && currentMain !== null &&
				composer.getAttribute('data-slate-editor') === 'true' && composer.closest('main') === currentMain
		})
	return composers.length === 1 ? composers[0]! : null
}

function compareDecimalIds(left: string, right: string): number {
	const normalizedLeft = left.replace(/^0+/, '') || '0'
	const normalizedRight = right.replace(/^0+/, '') || '0'
	if (normalizedLeft.length !== normalizedRight.length) return normalizedLeft.length - normalizedRight.length
	return normalizedLeft.localeCompare(normalizedRight)
}

function readVisibleMessage(
	row: Element,
	accountNames: ReadonlySet<string>,
	maxTextChars: number,
	assertBeforeDeadline: () => void
): { overLimit: true } | { overLimit: false; message: DiscordConversationSnapshot['messages'][number] } | null {
	const direction = messageDirection(row, accountNames)
	if (!direction) return null
	const senderDisplayName = textFromDiscordElement(
		row,
		MESSAGE_SENDER_SELECTORS,
		MAX_DISPLAY_LABEL_LENGTH
	)
	if (!senderDisplayName) return null
	const visibleTime = textFromDiscordElement(row, MESSAGE_TIME_SELECTORS, MAX_DISPLAY_LABEL_LENGTH)
	if (containsUrlLikeText(senderDisplayName) || (visibleTime && containsUrlLikeText(visibleTime))) {
		throw conversationError('DISCORD_CONVERSATION_UNSUPPORTED')
	}
	const text = messageText(row, maxTextChars, assertBeforeDeadline)
	if (text.overLimit) return { overLimit: true }
	if (text.value) return { overLimit: false, message: { direction, senderDisplayName, visibleTime, text: text.value } }
	if (!hasUnsupportedVisibleEntry(row)) return null
	if (OMITTED_VISIBLE_ENTRY.length > maxTextChars) return { overLimit: true }
	return { overLimit: false, message: { direction, senderDisplayName, visibleTime, text: OMITTED_VISIBLE_ENTRY } }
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

function messageText(
	row: Element,
	maxTextChars: number,
	assertBeforeDeadline: () => void
): TextRead {
	for (const selector of MESSAGE_TEXT_SELECTORS) {
		for (const candidate of row.querySelectorAll(selector)) {
			if (!isVisibleDiscordElement(candidate)) continue
			const value = visiblePlainText(candidate, maxTextChars, assertBeforeDeadline)
			if (value.overLimit || value.value) return value
		}
	}
	return { overLimit: false, value: null }
}

function visiblePlainText(
	root: Element,
	maxTextChars: number,
	assertBeforeDeadline: () => void
): TextRead {
	const view = root.ownerDocument.defaultView
	if (!view) return { overLimit: false, value: null }
	const walker = root.ownerDocument.createTreeWalker(root, view.NodeFilter.SHOW_TEXT)
	const text: string[] = []
	let scannedChars = 0
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		assertBeforeDeadline()
		const parent = node.parentElement
		if (!parent || !isVisibleDiscordElement(parent) || hasNonTextAncestor(parent, root)) continue
		const raw = node.nodeValue ?? ''
		scannedChars += raw.length
		if (scannedChars > maxTextChars + NODE_SCAN_SLACK) return { overLimit: true, value: null }
		const safe = redactUrlLikeText(raw).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
		assertBeforeDeadline()
		if (text.join('').length + safe.length > maxTextChars + NODE_SCAN_SLACK) {
			return { overLimit: true, value: null }
		}
		text.push(safe)
	}
	assertBeforeDeadline()
	const value = text
		.join('')
		.replace(/\s+/g, ' ')
		.trim()
	assertBeforeDeadline()
	if (value.length > maxTextChars) return { overLimit: true, value: null }
	return { overLimit: false, value: value || null }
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
