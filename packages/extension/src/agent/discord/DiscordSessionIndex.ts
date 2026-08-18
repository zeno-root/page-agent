import {
	DISCORD_SELECTORS,
	DISCORD_SESSION_SELECTORS,
	findVisibleDiscordElement,
	isVisibleDiscordElement,
	safeDiscordAvatarUrl,
	textFromDiscordElement,
} from './DiscordDomAdapter'
import { redactUrlLikeText } from './DiscordUrlPolicy'
import {
	DISCORD_ADAPTER_VERSION,
	type DiscordChannelSummary,
	type DiscordDirectMessageSummary,
	type DiscordSessionSnapshot,
	type DiscordTargetRegistry,
} from './types'

const MAX_DISPLAY_LABEL_LENGTH = 128
const MAX_DM_PREVIEW_LENGTH = 256

export function createDiscordTargetRegistry(createRef: () => string): DiscordTargetRegistry {
	let targets = new Map<string, { element: Element; kind: 'friend' | 'unknown' }>()
	return {
		generation: -1,
		resolve(targetRef) {
			const target = targets.get(targetRef) ?? null
			return target && isVisibleDiscordElement(target.element) ? target.element : null
		},
		resolveFriend(targetRef) {
			const target = targets.get(targetRef) ?? null
			return target?.kind === 'friend' && isVisibleDiscordElement(target.element) ? target.element : null
		},
		register(element) {
			if (!isVisibleDiscordElement(element)) throw new Error('DISCORD_TARGET_NOT_VISIBLE')
			const ref = `dm_${createOpaqueSuffix(createRef)}`
			targets.set(ref, { element, kind: 'unknown' })
			return ref
		},
		registerFriend(element) {
			if (!isOneToOneFriendRow(element)) throw new Error('DISCORD_TARGET_NOT_FRIEND')
			const ref = `dm_${createOpaqueSuffix(createRef)}`
			targets.set(ref, { element, kind: 'friend' })
			return ref
		},
		clear(nextGeneration) {
			targets = new Map()
			this.generation = nextGeneration
		},
	}
}

export function observeDiscordSessionIndex(
	document: Document,
	options: { generation: number; registry: DiscordTargetRegistry }
): DiscordSessionSnapshot {
	if (options.registry.generation !== options.generation) options.registry.clear(options.generation)

	const identityPanel = findVisibleDiscordElement(document, DISCORD_SELECTORS.identityPanel)
	const accountSummary = {
		username: sanitizeSessionText(
			identityPanel
				? textFromDiscordElement(identityPanel, DISCORD_SELECTORS.username, MAX_DISPLAY_LABEL_LENGTH)
				: null
		),
		displayName: sanitizeSessionText(
			identityPanel
				? textFromDiscordElement(identityPanel, DISCORD_SELECTORS.displayName, MAX_DISPLAY_LABEL_LENGTH)
				: null
		),
		avatarUrl: identityPanel
			? safeDiscordAvatarUrl(findVisibleDiscordElement(identityPanel, DISCORD_SELECTORS.avatar))
			: null,
	}
	const observedAt = new Date().toISOString()
	const guildName = sanitizeSessionText(
		textFromDiscordElement(document, DISCORD_SELECTORS.guildName, MAX_DISPLAY_LABEL_LENGTH)
	) ?? ''

	return {
		generation: options.generation,
		accountSummary,
		directMessages: collectDirectMessages(document, options.registry),
		channels: collectChannels(document, guildName, observedAt),
		observedAt,
		adapterVersion: DISCORD_ADAPTER_VERSION,
	}
}

export function isDiscordSessionsScanMessage(
	value: unknown
): value is { type: 'DISCORD_SESSIONS_SCAN_V1'; generation: number } {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
	const request = value as Record<string, unknown>
	return (
		Object.keys(request).sort().join('\n') === ['generation', 'type'].join('\n') &&
		request.type === 'DISCORD_SESSIONS_SCAN_V1' &&
		Number.isSafeInteger(request.generation) &&
		Number(request.generation) >= 0
	)
}

function collectDirectMessages(document: Document, registry: DiscordTargetRegistry): DiscordDirectMessageSummary[] {
	const rows = collectVisibleRows(document, DISCORD_SESSION_SELECTORS.directMessageRows)
	return rows.flatMap((row) => {
		if (!isOneToOneFriendRow(row)) return []
		const displayName = sanitizeSessionText(
			textFromDiscordElement(row, DISCORD_SESSION_SELECTORS.rowLabel, MAX_DISPLAY_LABEL_LENGTH)
		)
		if (!displayName || !isVisibleDiscordElement(row)) return []
		return [{
			targetRef: registry.registerFriend(row),
			displayName,
			avatarUrl: safeDiscordAvatarUrl(renderedFriendAvatars(row)[0] ?? null),
			lastVisibleMessage: sanitizeSessionText(textFromDiscordElement(
				row, DISCORD_SESSION_SELECTORS.directMessagePreview, MAX_DM_PREVIEW_LENGTH
			)),
			visibleTime: sanitizeSessionText(textFromDiscordElement(
				row, DISCORD_SESSION_SELECTORS.visibleTime, MAX_DISPLAY_LABEL_LENGTH
			)),
			unread: hasUnreadState(row),
		}]
	})
}

export function isOneToOneFriendRow(row: Element): boolean {
	if (!isVisibleDiscordElement(row) || hasGroupOrUnknownIndicator(row)) return false
	const avatars = renderedFriendAvatars(row)
	if (avatars.length !== 1 || safeDiscordAvatarUrl(avatars[0] ?? null) === null) return false
	const channelId = privateChannelId(row)
	return channelId !== null && hasMatchingDirectMessageHref(row, channelId) && hasDirectMessageAccessibility(row)
}

function renderedFriendAvatars(row: Element): Element[] {
	return [...row.querySelectorAll('img[class*="avatar_"]')].filter((avatar) => {
		if (!avatar.ownerDocument.documentElement.contains(avatar)) return false
		if (avatar.matches('[hidden], [inert]')) return false
		if (avatar.parentElement?.closest('[hidden], [aria-hidden="true"], [inert]')) return false
		const view = avatar.ownerDocument.defaultView
		if (!view) return true
		for (let current: Element | null = avatar; current; current = current.parentElement) {
			const style = view.getComputedStyle(current)
			if (style.display === 'none' || style.visibility === 'hidden') return false
		}
		return true
	})
}

function hasGroupOrUnknownIndicator(row: Element): boolean {
	const value = [
		row.getAttribute('data-channel-type'),
		row.getAttribute('data-dm-kind'),
		...accessibilityLabels(row),
	].filter((item): item is string => item !== null).join(' ').toLowerCase()
	return /(?:^|\W)(?:group|group_dm|groupdm|unknown)(?:\W|$)|群组|群組|群聊|未知/.test(value)
}

function privateChannelId(row: Element): string | null {
	return /^private-channels(?:-uid_\d+)?___(\d+)$/.exec(
		row.getAttribute('data-list-item-id') ?? ''
	)?.[1] ?? null
}

function hasMatchingDirectMessageHref(row: Element, channelId: string): boolean {
	const links = [
		...(row.matches('a[href]') ? [row] : []),
		...row.querySelectorAll('a[href]'),
	].filter(isVisibleDiscordElement)
	return links.some((link) => {
		try {
			const url = new URL(link.getAttribute('href') ?? '', row.ownerDocument.location.href)
			return url.protocol === 'https:' && url.hostname === 'discord.com' && url.pathname === `/channels/@me/${channelId}`
		} catch {
			return false
		}
	})
}

function hasDirectMessageAccessibility(row: Element): boolean {
	return accessibilityLabels(row).some((label) => /\bdirect[\s-]+message\b|直接消息|直接訊息|私信|私訊/i.test(label))
}

function accessibilityLabels(row: Element): string[] {
	return [row, ...row.querySelectorAll('a[href]')].flatMap((element) =>
		[element.getAttribute('aria-label'), element.getAttribute('title')]
			.filter((value): value is string => value !== null)
	)
}

function collectChannels(document: Document, guildName: string, observedAt: string): DiscordChannelSummary[] {
	if (!guildName) return []
	const rows = collectVisibleRows(document, DISCORD_SESSION_SELECTORS.channelRows)
	return rows.flatMap((row) => {
		const channelName = sanitizeSessionText(
			textFromDiscordElement(row, DISCORD_SESSION_SELECTORS.rowLabel, MAX_DISPLAY_LABEL_LENGTH)
		)
		if (!channelName) return []
		return [{
			guildName,
			channelName,
			type: channelType(row),
			unread: hasUnreadState(row),
			observedAt,
		}]
	})
}

function collectVisibleRows(document: Document, selectors: ReadonlyArray<string>): Element[] {
	const rows = new Set<Element>()
	for (const selector of selectors) {
		for (const row of document.querySelectorAll(selector)) {
			if (isVisibleDiscordElement(row)) rows.add(row)
		}
	}
	return [...rows]
}

function hasUnreadState(row: Element): boolean {
	return /(?:^|\s)modeUnread(?:_|\s|$)/.test(row.className) || row.getAttribute('aria-label')?.includes('unread') === true
}

function channelType(row: Element): DiscordChannelSummary['type'] {
	const value = row.getAttribute('data-channel-type')
	if (value === 'text' || value === 'voice' || value === 'announcement') return value
	return 'unknown'
}

function createOpaqueSuffix(createRef: () => string): string {
	const suffix = createRef()
	if (!/^[A-Za-z0-9_-]{1,124}$/.test(suffix)) throw new Error('DISCORD_TARGET_REF_INVALID')
	return suffix
}

function sanitizeSessionText(value: string | null): string | null {
	return value === null ? null : redactUrlLikeText(value)
}
