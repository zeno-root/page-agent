import {
	DISCORD_ADAPTER_VERSION,
	type DiscordBrowserApi,
	type DiscordBrowserTab,
	type DiscordDomObservation,
	type DiscordObservedIdentity,
	type DiscordRuntimeSender,
	type DiscordScanStatus,
	type DiscordTabScope,
} from './types'
import { isTrustedIndofunAigcOrigin } from '../pageBridgeAuth'

const DISCORD_URL_PATTERNS = ['https://discord.com/*', 'https://*.discord.com/*']
const TAB_SCAN_TIMEOUT_MS = 1_000
const DOM_OBSERVATION_KEYS = [
	'adapterVersion',
	'avatarUrl',
	'channelName',
	'displayName',
	'guildName',
	'loginState',
	'observedAt',
	'origin',
	'pageType',
	'safePath',
	'scanStatus',
	'username',
].sort()

export async function scanDiscordTabs(
	browserApi: DiscordBrowserApi,
	tabScope: DiscordTabScope
): Promise<DiscordObservedIdentity[]> {
	let currentWindowId: number | null = null
	if (tabScope === 'current-window') {
		const activeTabs = await browserApi.tabs.query({ active: true, currentWindow: true })
		currentWindowId = activeTabs.find(hasTabCoordinates)?.windowId ?? null
		if (currentWindowId === null) return []
	}

	const queriedTabs = await browserApi.tabs.query({ url: DISCORD_URL_PATTERNS })
	const eligibleTabs = queriedTabs.filter(
		(tab): tab is DiscordBrowserTab & { id: number; windowId: number } =>
			hasTabCoordinates(tab) &&
			isDiscordUrl(tab.url) &&
			(tabScope === 'all-windows' || tab.windowId === currentWindowId)
	)

	return Promise.all(eligibleTabs.map((tab) => observeTab(browserApi, tab)))
}

export async function getDiscordTabSnapshot(
	browserApi: DiscordBrowserApi,
	tabId: number
): Promise<DiscordObservedIdentity | null> {
	const queriedTabs = await browserApi.tabs.query({ url: DISCORD_URL_PATTERNS })
	const tab = queriedTabs.find(
		(candidate): candidate is DiscordBrowserTab & { id: number; windowId: number } =>
			candidate.id === tabId && hasTabCoordinates(candidate) && isDiscordUrl(candidate.url)
	)
	return tab ? observeTab(browserApi, tab) : null
}

export function handleDiscordTabsScanMessage(
	message: unknown,
	sender: DiscordRuntimeSender,
	sendResponse: (response: unknown) => void,
	browserApi: DiscordBrowserApi
): true | undefined {
	if (!isScanMessage(message) && !isTargetSnapshotMessage(message)) return
	const senderHref = sender.tab?.url ?? sender.url
	if (!senderHref || !isTrustedIndofunAigcOrigin(senderHref)) {
		Promise.resolve().then(() =>
			sendResponse({ success: false, error: 'DISCORD_TAB_SCAN_FAILED' })
		)
		return true
	}

	const operation = message.type === 'DISCORD_TABS_SCAN_V1'
		? scanDiscordTabs(browserApi, message.tabScope).then((tabs) => ({ success: true, tabs }))
		: getDiscordTabSnapshot(browserApi, message.tabId).then((snapshot) => (
			snapshot
				? { success: true, snapshot }
				: { success: false, error: 'DISCORD_TAB_NOT_FOUND' }
		))
	operation
		.then(sendResponse)
		.catch(() => sendResponse({ success: false, error: 'DISCORD_TAB_SCAN_FAILED' }))
	return true
}

async function observeTab(
	browserApi: DiscordBrowserApi,
	tab: DiscordBrowserTab & { id: number; windowId: number }
): Promise<DiscordObservedIdentity> {
	try {
		const observation = await withTimeout(
			browserApi.tabs.sendMessage(tab.id, { type: 'DISCORD_DOM_OBSERVE' }),
			TAB_SCAN_TIMEOUT_MS
		)
		if (!isDomObservation(observation, safeDiscordOrigin(tab.url))) {
			return fallbackObservation(tab, 'unsupported')
		}
		return { tabId: tab.id, windowId: tab.windowId, ...observation }
	} catch (error) {
		return fallbackObservation(tab, error instanceof TabScanTimeoutError ? 'timeout' : 'inaccessible')
	}
}

function fallbackObservation(
	tab: DiscordBrowserTab & { id: number; windowId: number },
	scanStatus: DiscordScanStatus
): DiscordObservedIdentity {
	return {
		tabId: tab.id,
		windowId: tab.windowId,
		origin: safeDiscordOrigin(tab.url),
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
		scanStatus,
	}
}

function isDomObservation(value: unknown, expectedOrigin: string): value is DiscordDomObservation {
	if (!isRecord(value)) return false
	if (!sameKeys(Object.keys(value), DOM_OBSERVATION_KEYS)) return false
	const fieldsValid =
		value.adapterVersion === DISCORD_ADAPTER_VERSION &&
		isSafeAvatarUrl(value.avatarUrl) &&
		isBoundedSafeText(value.channelName) &&
		isBoundedSafeText(value.displayName) &&
		isBoundedSafeText(value.guildName) &&
		['logged-in', 'logged-out', 'unknown'].includes(String(value.loginState)) &&
		isIsoTimestamp(value.observedAt) &&
		expectedOrigin !== '' &&
		value.origin === expectedOrigin &&
		['channel', 'dm', 'settings', 'login', 'unknown'].includes(String(value.pageType)) &&
		['/app/channel', '/app/direct-message', '/app/settings', '/login', '/unknown'].includes(
			String(value.safePath)
		) &&
		['ready', 'unsupported'].includes(String(value.scanStatus)) &&
		isBoundedSafeText(value.username)
	if (!fieldsValid) return false
	return hasConsistentObservationState(value)
}

function hasConsistentObservationState(value: Record<string, unknown>): boolean {
	const hasIdentityEvidence = Boolean(value.username || value.displayName || value.avatarUrl)
	if (value.pageType === 'unknown') {
		return (
			value.safePath === '/unknown' &&
			value.loginState === 'unknown' &&
			value.scanStatus === 'unsupported' &&
			value.username === null &&
			value.displayName === null &&
			value.avatarUrl === null &&
			value.guildName === null &&
			value.channelName === null
		)
	}
	if (value.pageType === 'login') {
		return (
			value.safePath === '/login' &&
			value.loginState === 'logged-out' &&
			value.scanStatus === 'ready' &&
			!hasIdentityEvidence &&
			value.guildName === null &&
			value.channelName === null
		)
	}
	if (!hasIdentityEvidence || value.loginState !== 'logged-in' || value.scanStatus !== 'ready') {
		return false
	}
	if (value.pageType === 'channel') return value.safePath === '/app/channel'
	if (value.pageType === 'dm') {
		return value.safePath === '/app/direct-message' && value.guildName === null
	}
	return (
		value.pageType === 'settings' &&
		value.safePath === '/app/settings' &&
		value.guildName === null &&
		value.channelName === null
	)
}

function isScanMessage(
	value: unknown
): value is { type: 'DISCORD_TABS_SCAN_V1'; tabScope: DiscordTabScope } {
	return (
		isRecord(value) &&
		value.type === 'DISCORD_TABS_SCAN_V1' &&
		(value.tabScope === 'current-window' || value.tabScope === 'all-windows')
	)
}

function isTargetSnapshotMessage(
	value: unknown
): value is { type: 'DISCORD_TARGET_SNAPSHOT_V1'; tabId: number } {
	return (
		isRecord(value) &&
		Object.keys(value).sort().join('\n') === ['tabId', 'type'].join('\n') &&
		value.type === 'DISCORD_TARGET_SNAPSHOT_V1' &&
		Number.isSafeInteger(value.tabId) &&
		Number(value.tabId) > 0
	)
}

function hasTabCoordinates(tab: DiscordBrowserTab): tab is DiscordBrowserTab & {
	id: number
	windowId: number
} {
	return Number.isInteger(tab.id) && Number.isInteger(tab.windowId)
}

function isDiscordUrl(value: unknown): boolean {
	if (typeof value !== 'string') return false
	try {
		const url = new URL(value)
		return (
			url.protocol === 'https:' &&
			(url.hostname === 'discord.com' || url.hostname.endsWith('.discord.com'))
		)
	} catch {
		return false
	}
}

function safeDiscordOrigin(value: unknown): string {
	if (!isDiscordUrl(value)) return ''
	return new URL(String(value)).origin
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isBoundedSafeText(value: unknown): value is string | null {
	return (
		value === null ||
		(typeof value === 'string' &&
			value.length <= 256 &&
			!/[\u0000-\u001f\u007f-\u009f]/.test(value))
	)
}

function isIsoTimestamp(value: unknown): boolean {
	if (typeof value !== 'string') return false
	const date = new Date(value)
	return Number.isFinite(date.getTime()) && date.toISOString() === value
}

function isSafeAvatarUrl(value: unknown): value is string | null {
	if (value === null) return true
	if (typeof value !== 'string' || value.length > 2_048) return false
	try {
		const url = new URL(value)
		const allowedHost =
			url.hostname === 'cdn.discordapp.com' ||
			url.hostname === 'media.discordapp.net' ||
			/^images-ext-\d+\.discordapp\.net$/.test(url.hostname)
		return (
			url.protocol === 'https:' &&
			allowedHost &&
			url.username === '' &&
			url.password === ''
		)
	} catch {
		return false
	}
}

function sameKeys(actual: string[], expected: string[]): boolean {
	return actual.sort().join('\n') === expected.join('\n')
}

class TabScanTimeoutError extends Error {}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new TabScanTimeoutError()), timeoutMs)
		promise.then(
			(value) => {
				clearTimeout(timer)
				resolve(value)
			},
			(error) => {
				clearTimeout(timer)
				reject(error)
			}
		)
	})
}
