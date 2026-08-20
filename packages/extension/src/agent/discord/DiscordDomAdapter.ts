import {
	DISCORD_ADAPTER_VERSION,
	type DiscordDomObservation,
	type DiscordObservedIdentity,
	type DiscordPageType,
	type DiscordSafePath,
} from './types'

type SelectorGroup = ReadonlyArray<string>

export const DISCORD_SELECTORS = Object.freeze({
	identityPanel: [
		'[class*="sidebar_"] [class*="panels_"]',
		'[class*="panels_"]',
	] satisfies SelectorGroup,
	username: [
		'[class*="username_"]',
		'[class*="userTag_"]',
	] satisfies SelectorGroup,
	displayName: [
		'[class*="displayName_"]',
		'[class*="globalName_"]',
		'[class*="nameTag_"] [class*="name_"]',
		'[class*="panelTitleContainer_"] [class*="title_"]',
	] satisfies SelectorGroup,
	avatar: [
		'[class*="avatarWrapper_"] img[class*="avatar_"]',
		'img[class*="avatar_"]',
	] satisfies SelectorGroup,
	pageHeader: [
		'header[class*="titleWrapper_"]',
		'[class*="titleWrapper_"]',
	] satisfies SelectorGroup,
	guildName: [
		'[class*="guildName_"]',
		'[class*="communityInfoPill_"] [class*="text_"]',
	] satisfies SelectorGroup,
	channelName: [
		'[class*="channelName_"]',
		'h1[class*="title_"]',
	] satisfies SelectorGroup,
	settingsShell: [
		'[class*="standardSidebarView_"] [class*="sidebarRegion_"]',
		'[class*="standardSidebarView_"] nav[aria-label$="Settings"]',
	] satisfies SelectorGroup,
	loginShell: [
		'form[class*="authBox_"]',
		'[class*="authBox_"] form',
	] satisfies SelectorGroup,
})

export const DISCORD_SESSION_SELECTORS = Object.freeze({
	directMessageRows: [
		'[data-list-item-id^="private-channels___"]',
		'[data-list-item-id^="private-channels-uid_"]',
	] satisfies SelectorGroup,
	channelRows: ['[data-list-item-id^="channels___"]'] satisfies SelectorGroup,
	rowLabel: ['[class*="name_"]', '[class*="title_"]'] satisfies SelectorGroup,
	directMessagePreview: ['[class*="subtext_"]'] satisfies SelectorGroup,
	visibleTime: ['time', '[class*="time_"]'] satisfies SelectorGroup,
})

const PAGE_SUMMARIES: Record<DiscordPageType, DiscordSafePath> = {
	channel: '/app/channel',
	dm: '/app/direct-message',
	settings: '/app/settings',
	login: '/login',
	unknown: '/unknown',
}

export function observeDiscordDocument(
	document: Document,
	location: Location
): Omit<DiscordObservedIdentity, 'tabId' | 'windowId'> {
	const identityPanel = findVisible(document, DISCORD_SELECTORS.identityPanel)
	const settingsShell = findVisible(document, DISCORD_SELECTORS.settingsShell)
	const loginShell = findVisible(document, DISCORD_SELECTORS.loginShell)
	const pageHeader = findVisible(document, DISCORD_SELECTORS.pageHeader)
	const pageType = classifyPage(location.pathname, {
		hasIdentityPanel: Boolean(identityPanel),
		hasSettingsShell: Boolean(settingsShell),
		hasLoginShell: Boolean(loginShell),
		hasPageHeader: Boolean(pageHeader),
	})

	if (pageType === 'unknown') return unknownObservation(safeDiscordOrigin(location))

	const username = identityPanel
		? textFrom(identityPanel, DISCORD_SELECTORS.username)
		: null
	const displayName = identityPanel
		? textFrom(identityPanel, DISCORD_SELECTORS.displayName)
		: null
	const identityAvatars = identityPanel ? renderedDiscordAvatarElements(identityPanel) : []
	const avatarUrl = identityAvatars.length === 1 ? safeAvatarUrl(identityAvatars[0] ?? null) : null
	if (pageType !== 'login' && !username && !displayName && !avatarUrl) {
		return unknownObservation(safeDiscordOrigin(location))
	}
	const guildName =
		pageType === 'channel' && pageHeader
			? textFrom(pageHeader, DISCORD_SELECTORS.guildName)
			: null
	const channelName =
		(pageType === 'channel' || pageType === 'dm') && pageHeader
			? textFrom(pageHeader, DISCORD_SELECTORS.channelName)
			: null

	return {
		origin: safeDiscordOrigin(location),
		pageType,
		safePath: PAGE_SUMMARIES[pageType],
		username,
		displayName,
		avatarUrl,
		guildName,
		channelName,
		loginState: pageType === 'login' ? 'logged-out' : 'logged-in',
		observedAt: new Date().toISOString(),
		adapterVersion: DISCORD_ADAPTER_VERSION,
		scanStatus: 'ready',
	}
}

function classifyPage(
	pathname: string,
	chromeState: {
		hasIdentityPanel: boolean
		hasSettingsShell: boolean
		hasLoginShell: boolean
		hasPageHeader: boolean
	}
): DiscordPageType {
	if (chromeState.hasSettingsShell) return 'settings'
	if (pathname === '/login' && chromeState.hasLoginShell) return 'login'
	if (!chromeState.hasIdentityPanel || !chromeState.hasPageHeader) return 'unknown'
	if (/^\/channels\/@me\/[^/]+\/?$/.test(pathname)) return 'dm'
	if (/^\/channels\/[^/@][^/]*\/[^/]+\/?$/.test(pathname)) return 'channel'
	return 'unknown'
}

export function findVisibleDiscordElement(root: ParentNode, selectors: SelectorGroup): Element | null {
	for (const selector of selectors) {
		for (const candidate of root.querySelectorAll(selector)) {
			if (isVisible(candidate)) return candidate
		}
	}
	return null
}

export function isVisibleDiscordElement(element: Element): boolean {
	if (!element.ownerDocument.documentElement.contains(element)) return false
	if (element.closest('[hidden], [aria-hidden="true"], [inert]')) return false
	const view = element.ownerDocument.defaultView
	if (!view) return true
	for (let current: Element | null = element; current; current = current.parentElement) {
		const style = view.getComputedStyle(current)
		if (style.display === 'none' || style.visibility === 'hidden') return false
	}
	return true
}

export function renderedDiscordAvatarElements(root: ParentNode): Element[] {
	return [...root.querySelectorAll('img[class*="avatar_"]')].filter((avatar) => {
		if (!avatar.ownerDocument.documentElement.contains(avatar)) return false
		if (avatar.matches('[hidden], [inert]')) return false
		if (avatar.parentElement?.closest('[hidden], [inert]')) return false
		const view = avatar.ownerDocument.defaultView
		if (!view) return true
		for (let current: Element | null = avatar; current; current = current.parentElement) {
			const style = view.getComputedStyle(current)
			if (style.display === 'none' || style.visibility === 'hidden') return false
		}
		return true
	})
}

function findVisible(root: ParentNode, selectors: SelectorGroup): Element | null {
	return findVisibleDiscordElement(root, selectors)
}

function isVisible(element: Element): boolean {
	return isVisibleDiscordElement(element)
}

function textFrom(root: ParentNode, selectors: SelectorGroup): string | null {
	return textFromDiscordElement(root, selectors)
}

export function textFromDiscordElement(root: ParentNode, selectors: SelectorGroup, limit = 128): string | null {
	const element = findVisible(root, selectors)
	if (!element) return null
	const value = visibleText(element).replace(/\s+/g, ' ').trim()
	return value ? value.slice(0, limit) : null
}

function visibleText(root: Element): string {
	const view = root.ownerDocument.defaultView
	if (!view) return ''
	const walker = root.ownerDocument.createTreeWalker(root, view.NodeFilter.SHOW_TEXT)
	const parts: string[] = []
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		if (node.parentElement && isVisible(node.parentElement)) parts.push(node.nodeValue ?? '')
	}
	return parts.join('')
}

export function safeDiscordAvatarUrl(element: Element | null): string | null {
	if (!element) return null
	const view = element.ownerDocument.defaultView
	if (!view || !(element instanceof view.HTMLImageElement)) return null
	try {
		const url = new URL(element.src)
		const hostAllowed =
			url.hostname === 'cdn.discordapp.com' ||
			url.hostname === 'media.discordapp.net' ||
			/^images-ext-\d+\.discordapp\.net$/.test(url.hostname)
		return url.protocol === 'https:' && hostAllowed ? url.href : null
	} catch {
		return null
	}
}

function safeAvatarUrl(element: Element | null): string | null {
	return safeDiscordAvatarUrl(element)
}

function safeDiscordOrigin(location: Location): string {
	try {
		const url = new URL(location.href)
		const hostAllowed = url.hostname === 'discord.com' || url.hostname.endsWith('.discord.com')
		return url.protocol === 'https:' && hostAllowed ? url.origin : ''
	} catch {
		return ''
	}
}

export function isTrustedDiscordLocation(location: Location): boolean {
	return safeDiscordOrigin(location) !== ''
}

function unknownObservation(origin: string): DiscordDomObservation {
	return {
		origin,
		pageType: 'unknown',
		safePath: '/unknown',
		username: null,
		displayName: null,
		avatarUrl: null,
		guildName: null,
		channelName: null,
		loginState: 'unknown',
		observedAt: new Date().toISOString(),
		adapterVersion: DISCORD_ADAPTER_VERSION,
		scanStatus: 'unsupported',
	}
}
