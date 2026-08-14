import {
	DISCORD_ADAPTER_VERSION,
	type DiscordBrowserApi,
	type DiscordBrowserTab,
	type DiscordDomObservation,
	type DiscordObservedIdentity,
	type DiscordScanStatus,
	type DiscordTabScope,
} from './types'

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

export function handleDiscordTabsScanMessage(
	message: unknown,
	sendResponse: (response: unknown) => void,
	browserApi: DiscordBrowserApi
): true | undefined {
	if (!isScanMessage(message)) return

	scanDiscordTabs(browserApi, message.tabScope)
		.then((tabs) => sendResponse({ success: true, tabs }))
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
		if (!isDomObservation(observation)) {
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

function isDomObservation(value: unknown): value is DiscordDomObservation {
	if (!isRecord(value)) return false
	if (!sameKeys(Object.keys(value), DOM_OBSERVATION_KEYS)) return false
	return (
		value.adapterVersion === DISCORD_ADAPTER_VERSION &&
		isNullableString(value.avatarUrl) &&
		isNullableString(value.channelName) &&
		isNullableString(value.displayName) &&
		isNullableString(value.guildName) &&
		['logged-in', 'logged-out', 'unknown'].includes(String(value.loginState)) &&
		isIsoTimestamp(value.observedAt) &&
		typeof value.origin === 'string' &&
		['channel', 'dm', 'settings', 'login', 'unknown'].includes(String(value.pageType)) &&
		['/app/channel', '/app/direct-message', '/app/settings', '/login', '/unknown'].includes(
			String(value.safePath)
		) &&
		['ready', 'unsupported'].includes(String(value.scanStatus)) &&
		isNullableString(value.username)
	)
}

function isScanMessage(value: unknown): value is { type: 'DISCORD_TABS_SCAN'; tabScope: DiscordTabScope } {
	return (
		isRecord(value) &&
		value.type === 'DISCORD_TABS_SCAN' &&
		(value.tabScope === 'current-window' || value.tabScope === 'all-windows')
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

function isNullableString(value: unknown): value is string | null {
	return value === null || typeof value === 'string'
}

function isIsoTimestamp(value: unknown): boolean {
	return typeof value === 'string' && Number.isFinite(Date.parse(value))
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
