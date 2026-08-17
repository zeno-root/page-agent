import { isTrustedIndofunAigcOrigin } from '../pageBridgeAuth'
import { consumeDiscordDirectMessageAuthorization } from '../RemotePageController.background'
import { containsUrlLikeText } from './DiscordUrlPolicy'
import {
	DISCORD_ADAPTER_VERSION,
	type DiscordBrowserApi,
	type DiscordBrowserTab,
	type DiscordConversationSnapshot,
	type DiscordDomObservation,
	type DiscordSendResult,
	type DiscordObservedIdentity,
	type DiscordRuntimeSender,
	type DiscordScanStatus,
	type DiscordSessionSnapshot,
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
const SESSION_SNAPSHOT_KEYS = [
	'accountSummary',
	'adapterVersion',
	'channels',
	'directMessages',
	'generation',
	'observedAt',
].sort()
const SESSION_ACCOUNT_KEYS = ['avatarUrl', 'displayName', 'username'].sort()
const SESSION_DIRECT_MESSAGE_KEYS = [
	'avatarUrl',
	'displayName',
	'lastVisibleMessage',
	'targetRef',
	'unread',
	'visibleTime',
].sort()
const SESSION_CHANNEL_KEYS = ['channelName', 'guildName', 'observedAt', 'type', 'unread'].sort()
const CONVERSATION_SNAPSHOT_KEYS = [
	'conversationNonce',
	'friend',
	'generation',
	'messages',
	'observedAt',
	'targetRef',
	'totalChars',
	'truncatedBy',
].sort()
const CONVERSATION_FRIEND_KEYS = ['avatarUrl', 'displayName'].sort()
const CONVERSATION_MESSAGE_KEYS = ['direction', 'senderDisplayName', 'text', 'visibleTime'].sort()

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
	if (
		!isScanMessage(message) &&
		!isTargetSnapshotMessage(message) &&
		!isSessionsScanMessage(message) &&
		!isConversationReadMessage(message) &&
		!isDirectMessagePrepareMessage(message) &&
		!isDirectMessageSendMessage(message)
	)
		return
	const senderHref = sender.tab?.url ?? sender.url
	if (!senderHref || !isTrustedIndofunAigcOrigin(senderHref)) {
		Promise.resolve().then(() => sendResponse({ success: false, error: 'DISCORD_TAB_SCAN_FAILED' }))
		return true
	}

	const operation =
		message.type === 'DISCORD_TABS_SCAN_V1'
			? scanDiscordTabs(browserApi, message.tabScope).then((tabs) => ({ success: true, tabs }))
			: message.type === 'DISCORD_SESSIONS_SCAN_V1'
				? getDiscordSessionSnapshot(browserApi, message.tabId, message.generation).then(
						(snapshot) =>
							snapshot === 'invalid'
								? { success: false, error: 'DISCORD_SESSION_INDEX_INVALID' }
								: snapshot
									? { success: true, snapshot }
									: { success: false, error: 'DISCORD_TAB_NOT_FOUND' }
					)
				: message.type === 'DISCORD_CONVERSATION_READ_V1'
					? getDiscordConversationSnapshot(browserApi, message).then((snapshot) =>
						typeof snapshot === 'string'
							? { success: false, error: snapshot }
							: { success: true, snapshot }
					)
					: message.type === 'DISCORD_DIRECT_MESSAGE_PREPARE_V1'
						? getDiscordDirectMessagePreparation(browserApi, message).then((preparation) =>
							typeof preparation === 'string'
								? { success: false, error: preparation }
								: { success: true, targetSummary: preparation.targetSummary }
						)
					: message.type === 'DISCORD_DIRECT_MESSAGE_SEND_V1'
						? getDiscordDirectMessageSendResult(browserApi, message).then((result) => ({ success: true, result }))
					: getDiscordTabSnapshot(browserApi, message.tabId).then((snapshot) =>
							snapshot
								? { success: true, snapshot }
								: { success: false, error: 'DISCORD_TAB_NOT_FOUND' }
						)
	operation.then(sendResponse).catch((error) => {
		if (message.type === 'DISCORD_DIRECT_MESSAGE_SEND_V1') {
			sendResponse({
				success: true,
				result: { status: 'unknown', errorCode: 'DISCORD_SEND_RESULT_UNKNOWN' },
			})
			return
		}
		sendResponse({
			success: false,
			error: message.type === 'DISCORD_CONVERSATION_READ_V1'
				? error instanceof TabScanTimeoutError
					? 'DISCORD_CONVERSATION_TIMEOUT'
					: 'DISCORD_CONVERSATION_UNSUPPORTED'
				: 'DISCORD_TAB_SCAN_FAILED',
		})
	})
	return true
}

async function getDiscordDirectMessageSendResult(
	browserApi: DiscordBrowserApi,
	request: {
		tabId: number
		targetRef: string
		conversationNonce: string
		message: string
		authorizationToken: string
	}
): Promise<DiscordSendResult> {
	if (!consumeDiscordDirectMessageAuthorization({
		tabId: request.tabId,
		authorizationToken: request.authorizationToken,
		message: request.message,
		conversationNonce: request.conversationNonce,
		targetRef: request.targetRef,
	})) return { status: 'failed', errorCode: 'PAGE_AGENT_CONFIRMATION_REQUIRED' }
	const queriedTabs = await browserApi.tabs.query({ url: DISCORD_URL_PATTERNS })
	const tab = queriedTabs.find(
		(candidate): candidate is DiscordBrowserTab & { id: number; windowId: number } =>
			candidate.id === request.tabId && hasTabCoordinates(candidate) && isDirectMessageUrl(candidate.url)
	)
	if (!tab) return { status: 'failed', errorCode: 'DISCORD_SEND_TARGET_STALE' }
	try {
		const response = await withTimeout(
			browserApi.tabs.sendMessage(tab.id, {
				type: 'DISCORD_DIRECT_MESSAGE_SEND_V1',
				targetRef: request.targetRef,
				conversationNonce: request.conversationNonce,
				message: request.message,
				authorizationToken: request.authorizationToken,
			}),
			TAB_SCAN_TIMEOUT_MS
		)
		return isDiscordSendResult(response)
			? response
			: { status: 'unknown', errorCode: 'DISCORD_SEND_RESULT_UNKNOWN' }
	} catch {
		return { status: 'unknown', errorCode: 'DISCORD_SEND_RESULT_UNKNOWN' }
	}
}

async function getDiscordDirectMessagePreparation(
	browserApi: DiscordBrowserApi,
	request: { tabId: number; targetRef: string; conversationNonce: string }
): Promise<{ targetSummary: string } | 'DISCORD_SEND_CONVERSATION_STALE' | 'DISCORD_SEND_TARGET_STALE'> {
	const tabs = await browserApi.tabs.query({ url: DISCORD_URL_PATTERNS })
	const tab = tabs.find((candidate): candidate is DiscordBrowserTab & { id: number; windowId: number } =>
		candidate.id === request.tabId && hasTabCoordinates(candidate) && isDirectMessageUrl(candidate.url)
	)
	if (!tab) return 'DISCORD_SEND_TARGET_STALE'
	try {
		const response = await withTimeout(browserApi.tabs.sendMessage(tab.id, {
			type: 'DISCORD_DIRECT_MESSAGE_PREPARE_V1', targetRef: request.targetRef,
			conversationNonce: request.conversationNonce,
		}), TAB_SCAN_TIMEOUT_MS)
		return isDirectMessagePreparation(response) ? response : 'DISCORD_SEND_CONVERSATION_STALE'
	} catch {
		return 'DISCORD_SEND_CONVERSATION_STALE'
	}
}

async function getDiscordSessionSnapshot(
	browserApi: DiscordBrowserApi,
	tabId: number,
	generation: number
): Promise<DiscordSessionSnapshot | 'invalid' | null> {
	const queriedTabs = await browserApi.tabs.query({ url: DISCORD_URL_PATTERNS })
	const tab = queriedTabs.find(
		(candidate): candidate is DiscordBrowserTab & { id: number; windowId: number } =>
			candidate.id === tabId && hasTabCoordinates(candidate) && isDiscordUrl(candidate.url)
	)
	if (!tab) return null
	const snapshot = await withTimeout(
		browserApi.tabs.sendMessage(tab.id, { type: 'DISCORD_SESSIONS_SCAN_V1', generation }),
		TAB_SCAN_TIMEOUT_MS
	)
	return isDiscordSessionSnapshot(snapshot, generation) ? snapshot : 'invalid'
}

async function getDiscordConversationSnapshot(
	browserApi: DiscordBrowserApi,
	request: { tabId: number; targetRef: string; generation: number; limit: 20; maxChars: 8000 }
): Promise<DiscordConversationSnapshot | ConversationErrorCode> {
	const queriedTabs = await browserApi.tabs.query({ url: DISCORD_URL_PATTERNS })
	const tab = queriedTabs.find(
		(candidate): candidate is DiscordBrowserTab & { id: number; windowId: number } =>
			candidate.id === request.tabId && hasTabCoordinates(candidate) && isDiscordUrl(candidate.url)
	)
	if (!tab) return 'DISCORD_CONVERSATION_TARGET_STALE'
	const response = await withTimeout(
		browserApi.tabs.sendMessage(tab.id, {
			type: 'DISCORD_CONVERSATION_READ_V1',
			targetRef: request.targetRef,
			generation: request.generation,
			limit: 20,
			maxChars: 8000,
			deadlineAt: Date.now() + TAB_SCAN_TIMEOUT_MS,
		}),
		TAB_SCAN_TIMEOUT_MS
	)
	if (isConversationErrorResponse(response)) return response.errorCode
	return isDiscordConversationSnapshot(response, request)
		? response
		: 'DISCORD_CONVERSATION_UNSUPPORTED'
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
		return fallbackObservation(
			tab,
			error instanceof TabScanTimeoutError ? 'timeout' : 'inaccessible'
		)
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

function isSessionsScanMessage(
	value: unknown
): value is { type: 'DISCORD_SESSIONS_SCAN_V1'; tabId: number; generation: number } {
	return (
		isRecord(value) &&
		Object.keys(value).sort().join('\n') === ['generation', 'tabId', 'type'].join('\n') &&
		value.type === 'DISCORD_SESSIONS_SCAN_V1' &&
		Number.isSafeInteger(value.tabId) &&
		Number(value.tabId) > 0 &&
		Number.isSafeInteger(value.generation) &&
		Number(value.generation) >= 0
	)
}

function isConversationReadMessage(
	value: unknown
): value is {
	type: 'DISCORD_CONVERSATION_READ_V1'
	tabId: number
	targetRef: string
	generation: number
	limit: 20
	maxChars: 8000
} {
	if (
		!isRecord(value) ||
		!sameKeys(
			Object.keys(value),
			['generation', 'limit', 'maxChars', 'tabId', 'targetRef', 'type'].sort()
		)
	)
		return false
	return (
		value.type === 'DISCORD_CONVERSATION_READ_V1' &&
		Number.isSafeInteger(value.tabId) &&
		Number(value.tabId) > 0 &&
		typeof value.targetRef === 'string' &&
		/^dm_[A-Za-z0-9_-]{1,124}$/.test(value.targetRef) &&
		Number.isSafeInteger(value.generation) &&
		Number(value.generation) >= 0 &&
		value.limit === 20 &&
		value.maxChars === 8000
	)
}

function isDirectMessageSendMessage(
	value: unknown
): value is {
	type: 'DISCORD_DIRECT_MESSAGE_SEND_V1'
	tabId: number
	targetRef: string
	conversationNonce: string
	message: string
	authorizationToken: string
} {
	if (!isRecord(value) || !sameKeys(
		Object.keys(value),
		['authorizationToken', 'conversationNonce', 'message', 'tabId', 'targetRef', 'type'].sort()
	)) return false
	return (
		value.type === 'DISCORD_DIRECT_MESSAGE_SEND_V1' &&
		Number.isSafeInteger(value.tabId) && Number(value.tabId) > 0 &&
		typeof value.targetRef === 'string' && /^dm_[A-Za-z0-9_-]{1,124}$/.test(value.targetRef) &&
		typeof value.conversationNonce === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value.conversationNonce) &&
		typeof value.message === 'string' && value.message.length > 0 && value.message.length <= 2_000 &&
		!/[\u0000-\u001f\u007f-\u009f]/.test(value.message) &&
		typeof value.authorizationToken === 'string' && value.authorizationToken.length > 0 &&
		value.authorizationToken.length <= 256 && !/\s|[\u0000-\u001f\u007f-\u009f]/.test(value.authorizationToken)
	)
}

function isDirectMessagePrepareMessage(value: unknown): value is {
	type: 'DISCORD_DIRECT_MESSAGE_PREPARE_V1'; tabId: number; targetRef: string; conversationNonce: string
} {
	if (!isRecord(value) || !sameKeys(Object.keys(value), ['conversationNonce', 'tabId', 'targetRef', 'type'])) return false
	return value.type === 'DISCORD_DIRECT_MESSAGE_PREPARE_V1' &&
		Number.isSafeInteger(value.tabId) && Number(value.tabId) > 0 &&
		typeof value.targetRef === 'string' && /^dm_[A-Za-z0-9_-]{1,124}$/.test(value.targetRef) &&
		typeof value.conversationNonce === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value.conversationNonce)
}

function isDirectMessagePreparation(value: unknown): value is { targetSummary: string } {
	return isRecord(value) && sameKeys(Object.keys(value), ['targetSummary']) &&
		typeof value.targetSummary === 'string' && value.targetSummary.length > 0 &&
		value.targetSummary.length <= 512 && !/[\u0000-\u001f\u007f-\u009f]/.test(value.targetSummary)
}

function isDiscordSendResult(value: unknown): value is DiscordSendResult {
	if (!isRecord(value)) return false
	if (value.status === 'sent') {
		return sameKeys(Object.keys(value), ['observedAt', 'status']) && isIsoTimestamp(value.observedAt)
	}
	if (value.status === 'unknown') {
		return sameKeys(Object.keys(value), ['errorCode', 'status']) &&
			value.errorCode === 'DISCORD_SEND_RESULT_UNKNOWN'
	}
	return value.status === 'failed' &&
		sameKeys(Object.keys(value), ['errorCode', 'status']) &&
		typeof value.errorCode === 'string' && /^DISCORD_SEND_[A-Z_]{1,96}$/.test(value.errorCode)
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

function isDirectMessageUrl(value: unknown): boolean {
	if (!isDiscordUrl(value)) return false
	try {
		return /^\/channels\/@me\/\d+\/?$/.test(new URL(String(value)).pathname)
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
		return url.protocol === 'https:' && allowedHost && url.username === '' && url.password === ''
	} catch {
		return false
	}
}

function isDiscordSessionSnapshot(
	value: unknown,
	generation: number
): value is DiscordSessionSnapshot {
	if (!isRecord(value) || !sameKeys(Object.keys(value), SESSION_SNAPSHOT_KEYS)) return false
	return (
		value.generation === generation &&
		isSessionAccountSummary(value.accountSummary) &&
		Array.isArray(value.directMessages) &&
		value.directMessages.every(isSessionDirectMessage) &&
		Array.isArray(value.channels) &&
		value.channels.every(isSessionChannel) &&
		isIsoTimestamp(value.observedAt) &&
		value.adapterVersion === DISCORD_ADAPTER_VERSION
	)
}

function isSessionAccountSummary(value: unknown): boolean {
	return (
		isRecord(value) &&
		sameKeys(Object.keys(value), SESSION_ACCOUNT_KEYS) &&
		isSessionText(value.username) &&
		isSessionText(value.displayName) &&
		isSafeAvatarUrl(value.avatarUrl)
	)
}

function isSessionDirectMessage(value: unknown): boolean {
	return (
		isRecord(value) &&
		sameKeys(Object.keys(value), SESSION_DIRECT_MESSAGE_KEYS) &&
		typeof value.targetRef === 'string' &&
		/^dm_[A-Za-z0-9_-]{1,124}$/.test(value.targetRef) &&
		isSafeSessionField(value.displayName, 128) &&
		isSafeAvatarUrl(value.avatarUrl) &&
		isSessionText(value.lastVisibleMessage, 256) &&
		isSessionText(value.visibleTime) &&
		typeof value.unread === 'boolean'
	)
}

function isSessionChannel(value: unknown): boolean {
	return (
		isRecord(value) &&
		sameKeys(Object.keys(value), SESSION_CHANNEL_KEYS) &&
		isSafeSessionField(value.guildName, 128) &&
		isSafeSessionField(value.channelName, 128) &&
		['text', 'voice', 'announcement', 'unknown'].includes(String(value.type)) &&
		typeof value.unread === 'boolean' &&
		isIsoTimestamp(value.observedAt)
	)
}

type ConversationErrorCode =
	| 'DISCORD_CONVERSATION_TARGET_STALE'
	| 'DISCORD_CONVERSATION_ACCOUNT_CHANGED'
	| 'DISCORD_CONVERSATION_NOT_DM'
	| 'DISCORD_CONVERSATION_UNSUPPORTED'
	| 'DISCORD_CONVERSATION_TIMEOUT'

function isConversationErrorResponse(
	value: unknown
): value is { errorCode: ConversationErrorCode } {
	return (
		isRecord(value) &&
		sameKeys(Object.keys(value), ['errorCode']) &&
		[
			'DISCORD_CONVERSATION_TARGET_STALE',
			'DISCORD_CONVERSATION_ACCOUNT_CHANGED',
			'DISCORD_CONVERSATION_NOT_DM',
			'DISCORD_CONVERSATION_UNSUPPORTED',
			'DISCORD_CONVERSATION_TIMEOUT',
		].includes(String(value.errorCode))
	)
}

function isDiscordConversationSnapshot(
	value: unknown,
	request: { targetRef: string; generation: number }
): value is DiscordConversationSnapshot {
	if (!isRecord(value) || !sameKeys(Object.keys(value), CONVERSATION_SNAPSHOT_KEYS)) return false
	if (
		value.generation !== request.generation ||
		value.targetRef !== request.targetRef ||
		!isRequiredSessionText(value.conversationNonce, 128) ||
		!isConversationFriend(value.friend) ||
		!Array.isArray(value.messages) ||
		value.messages.length > 20 ||
		!value.messages.every(isConversationMessage) ||
		!Number.isSafeInteger(value.totalChars) ||
		Number(value.totalChars) < 0 ||
		Number(value.totalChars) > 8000 ||
		!['none', 'count', 'chars'].includes(String(value.truncatedBy)) ||
		!isIsoTimestamp(value.observedAt)
	)
		return false
	return (
		value.totalChars === value.messages.reduce((total, message) => total + message.text.length, 0)
	)
}

function isConversationFriend(value: unknown): boolean {
	return (
		isRecord(value) &&
		sameKeys(Object.keys(value), CONVERSATION_FRIEND_KEYS) &&
		isSafeConversationField(value.displayName, 128) &&
		isSafeAvatarUrl(value.avatarUrl)
	)
}

function isConversationMessage(value: unknown): boolean {
	return (
		isRecord(value) &&
		sameKeys(Object.keys(value), CONVERSATION_MESSAGE_KEYS) &&
		(value.direction === 'incoming' || value.direction === 'outgoing') &&
		isSafeConversationField(value.senderDisplayName, 128) &&
		(value.visibleTime === null || isSafeConversationField(value.visibleTime, 128)) &&
		isSafeConversationText(value.text)
	)
}

function isSafeConversationText(value: unknown): value is string {
	return isSafeConversationField(value, 8000)
}

function isSafeConversationField(value: unknown, maxLength: number): value is string {
	return isRequiredSessionText(value, maxLength) && !containsUrlLikeText(value)
}

function isSessionText(value: unknown, maxLength = 128): value is string | null {
	return value === null || isSafeSessionField(value, maxLength)
}

function isSafeSessionField(value: unknown, maxLength: number): value is string {
	return isRequiredSessionText(value, maxLength) && !containsUrlLikeText(value)
}

function isRequiredSessionText(value: unknown, maxLength: number): value is string {
	return (
		typeof value === 'string' &&
		value.length > 0 &&
		value.length <= maxLength &&
		!/[\u0000-\u001f\u007f-\u009f]/.test(value)
	)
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
