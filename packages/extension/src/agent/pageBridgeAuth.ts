export const TRUSTED_AIGC_ORIGINS = Object.freeze([
	'http://localhost:4800',
	'http://127.0.0.1:4800',
	'https://dev.indofun.ai',
	'https://beta.indofun.ai',
	'https://indofun.ai',
	'https://www.indofun.ai',
] as const)

const TRUSTED_AIGC_ORIGIN_SET = new Set<string>(TRUSTED_AIGC_ORIGINS)
const SECURE_AIGC_HOSTS = new Set(
	TRUSTED_AIGC_ORIGINS.filter((origin) => origin.startsWith('https://'))
		.map((origin) => new URL(origin).host)
)

const DISCORD_SCAN_RESULT_KEYS = [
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
	'tabId',
	'username',
	'windowId',
].sort()

export type DiscordBridgeTabScope =
	| 'current-window'
	| 'all-windows'
	| 'current_window'
	| 'all_windows'

export type DiscordBridgeAction =
	| 'DISCORD_SCAN_V1'
	| 'DISCORD_SNAPSHOT_V1'
	| 'DISCORD_TARGET_V1'
	| 'DISCORD_TARGET_CLEAR_V1'
	| 'DISCORD_CONFIRM_V1'
	| 'DISCORD_REJECT_V1'

interface DiscordBridgeWindow {
	addEventListener(type: 'message', listener: (event: any) => void): void
	removeEventListener(type: 'message', listener: (event: any) => void): void
	postMessage(message: unknown, targetOrigin: string): void
}

interface DiscordBridgeMessageEvent {
	source: unknown
	origin: string
	data: unknown
}

interface DiscordScanInput {
	tabScope: DiscordBridgeTabScope
}

interface DiscordTabInput {
	tabId: number
}

interface DiscordTargetInput extends DiscordTabInput {
	connectionId: string | null
}

interface DiscordConfirmationInput {
	confirmationId: string
}

interface DiscordBridgeRequestOptions {
	requestTimeoutMs?: number
	setTimeout?: (callback: () => void, delay: number) => unknown
	clearTimeout?: (id: unknown) => void
}

export function buildPageAgentExecuteConfig(config: Record<string, any>) {
	const sanitized = {
		baseURL: config.baseURL,
		model: config.model,
		apiKey: config.apiKey,
		systemInstruction: config.systemInstruction,
		includeInitialTab: config.includeInitialTab,
		experimentalIncludeAllTabs: config.experimentalIncludeAllTabs,
		appearance: config.appearance,
	}
	if (Number.isSafeInteger(config.targetTabId) && config.targetTabId > 0) {
		return {
			...sanitized,
			discordConnectionId: isBoundedIdentifier(config.discordConnectionId)
				? config.discordConnectionId
				: null,
			targetTabId: config.targetTabId,
		}
	}
	return sanitized
}

export function createDiscordBridgeApi(
	windowRef: DiscordBridgeWindow,
	targetOrigin: string,
	nextId: () => number,
	requestOptions: DiscordBridgeRequestOptions = {}
) {
	const requestTimeoutMs =
		Number.isFinite(requestOptions.requestTimeoutMs) &&
		Number(requestOptions.requestTimeoutMs) > 0 &&
		Number(requestOptions.requestTimeoutMs) <= 30_000
			? Number(requestOptions.requestTimeoutMs)
			: 5_000
	const setRequestTimeout =
		requestOptions.setTimeout ?? ((callback, delay) => globalThis.setTimeout(callback, delay))
	const clearRequestTimeout =
		requestOptions.clearTimeout ?? ((id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>))
	return Object.freeze({
		capabilities: Object.freeze(['discordScanV1', 'discordTargetV1', 'discordConfirmV1'] as const),
		scanDiscordTabs(input: DiscordScanInput) {
			const payload = validateScanInput(input)
			if (!payload) return Promise.reject(new TypeError('Invalid Discord scan request'))
			return requestDiscordScan(windowRef, targetOrigin, nextId(), payload, {
				requestTimeoutMs,
				setTimeout: setRequestTimeout,
				clearTimeout: clearRequestTimeout,
			})
		},
		getDiscordTabSnapshot(input: DiscordTabInput) {
			if (!validateTabInput(input))
				return Promise.reject(new TypeError('Invalid Discord tab request'))
			return requestDiscordOperation(
				windowRef, targetOrigin, nextId(), 'DISCORD_SNAPSHOT_V1', input,
				isDiscordScanResult, { requestTimeoutMs, setTimeout: setRequestTimeout, clearTimeout: clearRequestTimeout }
			)
		},
		selectDiscordTarget(input: DiscordTargetInput) {
			if (!validateTargetInput(input)) {
				return Promise.reject(new TypeError('Invalid Discord target request'))
			}
			return requestDiscordOperation(
				windowRef, targetOrigin, nextId(), 'DISCORD_TARGET_V1', input,
				isSelectedResponse, { requestTimeoutMs, setTimeout: setRequestTimeout, clearTimeout: clearRequestTimeout }
			)
		},
		clearDiscordTarget() {
			return requestDiscordOperation(
				windowRef, targetOrigin, nextId(), 'DISCORD_TARGET_CLEAR_V1', {},
				isClearedResponse, { requestTimeoutMs, setTimeout: setRequestTimeout, clearTimeout: clearRequestTimeout }
			)
		},
		confirmDiscordAction(input: DiscordConfirmationInput) {
			if (!validateConfirmationInput(input)) {
				return Promise.reject(new TypeError('Invalid Discord confirmation request'))
			}
			return requestDiscordOperation(
				windowRef, targetOrigin, nextId(), 'DISCORD_CONFIRM_V1', input,
				isConfirmedResponse, { requestTimeoutMs, setTimeout: setRequestTimeout, clearTimeout: clearRequestTimeout }
			)
		},
		rejectDiscordAction(input: DiscordConfirmationInput) {
			if (!validateConfirmationInput(input)) {
				return Promise.reject(new TypeError('Invalid Discord confirmation request'))
			}
			return requestDiscordOperation(
				windowRef, targetOrigin, nextId(), 'DISCORD_REJECT_V1', input,
				isRejectedResponse, { requestTimeoutMs, setTimeout: setRequestTimeout, clearTimeout: clearRequestTimeout }
			)
		},
	})
}

export function createDiscordBridgeContentMessageHandler({
	href,
	origin,
	windowRef,
	sendRuntimeMessage,
	postPageResponse,
	resolveConfirmation,
}: {
	href: string
	origin: string
	windowRef: unknown
	sendRuntimeMessage: (message: unknown) => Promise<unknown>
	postPageResponse: (message: unknown) => void
	resolveConfirmation?: (input: {
		confirmationId: string; decision: 'approve' | 'reject'
	}) => unknown
}) {
	const trustedPage = isTrustedIndofunAigcOrigin(href) && origin === trustedOrigin(href)
	return async (event: DiscordBridgeMessageEvent): Promise<void> => {
		if (!trustedPage || event.source !== windowRef || event.origin !== origin) return
		const request = requestEnvelope(event.data)
		if (!request) return

		if (request.action === 'DISCORD_CONFIRM_V1' || request.action === 'DISCORD_REJECT_V1') {
			if (!validateFutureRequest(request.action, request.payload) || !resolveConfirmation) {
				postPageResponse(bridgeErrorResponse(request.id, request.action,
					resolveConfirmation ? 'DISCORD_BRIDGE_INVALID_REQUEST' : 'PAGE_AGENT_CONFIRMATION_EXPIRED'))
				return
			}
			try {
				await resolveConfirmation({
					confirmationId: (request.payload as DiscordConfirmationInput).confirmationId,
					decision: request.action === 'DISCORD_CONFIRM_V1' ? 'approve' : 'reject',
				})
				postPageResponse({
					channel: 'PAGE_AGENT_EXT_RESPONSE', id: request.id,
					action: `${request.action}_RESULT`,
					payload: request.action === 'DISCORD_CONFIRM_V1'
						? { confirmed: true }
						: { rejected: true },
				})
			} catch (error) {
				postPageResponse(bridgeErrorResponse(request.id, request.action,
					typeof (error as any)?.code === 'string' ? (error as any).code : 'PAGE_AGENT_CONFIRMATION_EXPIRED'))
			}
			return
		}

		if (request.action === 'DISCORD_TARGET_CLEAR_V1') {
			if (!validateFutureRequest(request.action, request.payload)) {
				postPageResponse(bridgeErrorResponse(request.id, request.action, 'DISCORD_BRIDGE_INVALID_REQUEST'))
				return
			}
			postPageResponse({
				channel: 'PAGE_AGENT_EXT_RESPONSE', id: request.id,
				action: `${request.action}_RESULT`, payload: { cleared: true },
			})
			return
		}

		const scanInput = request.action === 'DISCORD_SCAN_V1'
			? validateScanInput(request.payload)
			: null
		const tabInput = request.action === 'DISCORD_SNAPSHOT_V1'
			? (validateTabInput(request.payload) ? request.payload : null)
			: request.action === 'DISCORD_TARGET_V1'
				? (validateTargetInput(request.payload) ? request.payload : null)
				: null
		if (!scanInput && !tabInput) {
			postPageResponse(
				bridgeErrorResponse(request.id, request.action, 'DISCORD_BRIDGE_INVALID_REQUEST')
			)
			return
		}

		try {
			const response = await sendRuntimeMessage(scanInput
				? { type: 'DISCORD_TABS_SCAN_V1', tabScope: scanInput.tabScope }
				: { type: 'DISCORD_TARGET_SNAPSHOT_V1', tabId: tabInput!.tabId })
			if (tabInput) {
				if (!isValidRuntimeSnapshotResponse(response)) {
					postPageResponse(bridgeErrorResponse(request.id, request.action, 'DISCORD_BRIDGE_INVALID_RESPONSE'))
					return
				}
				if (!response.success) {
					postPageResponse(bridgeErrorResponse(request.id, request.action, response.error))
					return
				}
				postPageResponse({
					channel: 'PAGE_AGENT_EXT_RESPONSE', id: request.id,
					action: `${request.action}_RESULT`,
					payload: request.action === 'DISCORD_TARGET_V1'
						? { selected: true }
						: response.snapshot,
				})
				return
			}
			if (!isValidRuntimeScanResponse(response)) {
				postPageResponse(
					bridgeErrorResponse(request.id, request.action, 'DISCORD_BRIDGE_INVALID_RESPONSE')
				)
				return
			}
			if (!response.success) {
				postPageResponse(bridgeErrorResponse(request.id, request.action, response.error))
				return
			}
			postPageResponse({
				channel: 'PAGE_AGENT_EXT_RESPONSE',
				id: request.id,
				action: `${request.action}_RESULT`,
				payload: response.tabs,
			})
		} catch {
			postPageResponse(bridgeErrorResponse(request.id, request.action, 'DISCORD_TAB_SCAN_FAILED'))
		}
	}
}

function requestDiscordOperation(
	windowRef: DiscordBridgeWindow,
	targetOrigin: string,
	id: number,
	action: 'DISCORD_SNAPSHOT_V1' | 'DISCORD_TARGET_V1' | 'DISCORD_TARGET_CLEAR_V1' |
		'DISCORD_CONFIRM_V1' | 'DISCORD_REJECT_V1',
	payload: unknown,
	validatePayload: (value: unknown) => boolean,
	requestOptions: Required<DiscordBridgeRequestOptions>
): Promise<unknown> {
	return new Promise((resolve, reject) => {
		let timeoutId: unknown = null
		let settled = false
		const cleanup = () => {
			windowRef.removeEventListener('message', handleMessage)
			if (timeoutId !== null) requestOptions.clearTimeout(timeoutId)
		}
		const finish = (handler: (value: any) => void, value: unknown) => {
			if (settled) return
			settled = true
			cleanup()
			handler(value)
		}
		const handleMessage = (event: DiscordBridgeMessageEvent) => {
			if (event.source !== windowRef || event.origin !== targetOrigin || !isRecord(event.data)) return
			if (
				event.data.channel !== 'PAGE_AGENT_EXT_RESPONSE' || event.data.id !== id ||
				event.data.action !== `${action}_RESULT`
			) return
			if (
				sameKeys(Object.keys(event.data), ['action', 'channel', 'errorCode', 'id']) &&
				typeof event.data.errorCode === 'string'
			) {
				const error = new Error(event.data.errorCode) as Error & { code: string }
				error.code = event.data.errorCode
				finish(reject, error)
				return
			}
			if (
				!sameKeys(Object.keys(event.data), ['action', 'channel', 'id', 'payload']) ||
				!validatePayload(event.data.payload)
			) {
				const error = new Error('DISCORD_BRIDGE_INVALID_RESPONSE') as Error & { code: string }
				error.code = 'DISCORD_BRIDGE_INVALID_RESPONSE'
				finish(reject, error)
				return
			}
			finish(resolve, event.data.payload)
		}
		windowRef.addEventListener('message', handleMessage)
		timeoutId = requestOptions.setTimeout(() => {
			const error = new Error('DISCORD_DOM_SCAN_TIMEOUT') as Error & { code: string }
			error.code = 'DISCORD_DOM_SCAN_TIMEOUT'
			finish(reject, error)
		}, requestOptions.requestTimeoutMs)
		try {
			windowRef.postMessage({ channel: 'PAGE_AGENT_EXT_REQUEST', id, action, payload }, targetOrigin)
		} catch {
			const error = new Error('PAGE_AGENT_DISCORD_BRIDGE_UNAVAILABLE') as Error & { code: string }
			error.code = 'PAGE_AGENT_DISCORD_BRIDGE_UNAVAILABLE'
			finish(reject, error)
		}
	})
}

function requestDiscordScan(
	windowRef: DiscordBridgeWindow,
	targetOrigin: string,
	id: number,
	payload: { tabScope: 'current-window' | 'all-windows' },
	requestOptions: Required<DiscordBridgeRequestOptions>
): Promise<unknown[]> {
	return new Promise((resolve, reject) => {
		let settled = false
		let timeoutId: unknown = null
		const cleanup = () => {
			windowRef.removeEventListener('message', handleMessage)
			if (timeoutId !== null) requestOptions.clearTimeout(timeoutId)
			timeoutId = null
		}
		const finish = (handler: (value: any) => void, value: unknown) => {
			if (settled) return
			settled = true
			cleanup()
			handler(value)
		}
		const handleMessage = (event: DiscordBridgeMessageEvent) => {
			if (event.source !== windowRef || event.origin !== targetOrigin) return
			if (!isRecord(event.data)) return
			if (
				event.data.channel !== 'PAGE_AGENT_EXT_RESPONSE' ||
				event.data.id !== id ||
				event.data.action !== 'DISCORD_SCAN_V1_RESULT'
			) {
				return
			}
			if (
				sameKeys(Object.keys(event.data), ['action', 'channel', 'errorCode', 'id']) &&
				typeof event.data.errorCode === 'string'
			) {
				const error = new Error(event.data.errorCode) as Error & { code: string }
				error.code = event.data.errorCode
				finish(reject, error)
				return
			}
			if (
				!sameKeys(Object.keys(event.data), ['action', 'channel', 'id', 'payload']) ||
				!isDiscordScanTabs(event.data.payload)
			) {
				const error = new Error('DISCORD_BRIDGE_INVALID_RESPONSE') as Error & { code: string }
				error.code = 'DISCORD_BRIDGE_INVALID_RESPONSE'
				finish(reject, error)
				return
			}
			finish(resolve, event.data.payload)
		}
		windowRef.addEventListener('message', handleMessage)
		timeoutId = requestOptions.setTimeout(() => {
			const error = new Error('PAGE_AGENT_DISCORD_SCAN_TIMEOUT') as Error & { code: string }
			error.code = 'PAGE_AGENT_DISCORD_SCAN_TIMEOUT'
			finish(reject, error)
		}, requestOptions.requestTimeoutMs)
		try {
			windowRef.postMessage(
				{
					channel: 'PAGE_AGENT_EXT_REQUEST',
					id,
					action: 'DISCORD_SCAN_V1',
					payload,
				},
				targetOrigin
			)
		} catch {
			const error = new Error('PAGE_AGENT_DISCORD_BRIDGE_UNAVAILABLE') as Error & { code: string }
			error.code = 'PAGE_AGENT_DISCORD_BRIDGE_UNAVAILABLE'
			finish(reject, error)
		}
	})
}

function requestEnvelope(value: unknown): {
	id: number
	action: DiscordBridgeAction
	payload: unknown
} | null {
	if (!isRecord(value)) return null
	if (!sameKeys(Object.keys(value), ['action', 'channel', 'id', 'payload'])) return null
	if (value.channel !== 'PAGE_AGENT_EXT_REQUEST') return null
	if (!Number.isSafeInteger(value.id) || Number(value.id) <= 0) return null
	if (!isDiscordBridgeAction(value.action)) return null
	return { id: Number(value.id), action: value.action, payload: value.payload }
}

export function isDiscordBridgeAction(value: unknown): value is DiscordBridgeAction {
	return [
		'DISCORD_SCAN_V1',
		'DISCORD_SNAPSHOT_V1',
		'DISCORD_TARGET_V1',
		'DISCORD_TARGET_CLEAR_V1',
		'DISCORD_CONFIRM_V1',
		'DISCORD_REJECT_V1',
	].includes(String(value))
}

function validateFutureRequest(action: DiscordBridgeAction, payload: unknown): boolean {
	if (action === 'DISCORD_SNAPSHOT_V1') return validateTabInput(payload)
	if (action === 'DISCORD_TARGET_V1') return validateTargetInput(payload)
	if (action === 'DISCORD_TARGET_CLEAR_V1')
		return isRecord(payload) && Object.keys(payload).length === 0
	if (action === 'DISCORD_CONFIRM_V1' || action === 'DISCORD_REJECT_V1') {
		return validateConfirmationInput(payload)
	}
	return false
}

function validateScanInput(value: unknown): { tabScope: 'current-window' | 'all-windows' } | null {
	if (!isRecord(value) || containsSensitiveKey(value)) return null
	if (!sameKeys(Object.keys(value), ['tabScope'])) return null
	if (value.tabScope === 'current-window' || value.tabScope === 'current_window') {
		return { tabScope: 'current-window' }
	}
	if (value.tabScope === 'all-windows' || value.tabScope === 'all_windows') {
		return { tabScope: 'all-windows' }
	}
	return null
}

function validateTabInput(value: unknown): value is DiscordTabInput {
	return (
		isRecord(value) &&
		!containsSensitiveKey(value) &&
		sameKeys(Object.keys(value), ['tabId']) &&
		Number.isSafeInteger(value.tabId) &&
		Number(value.tabId) > 0
	)
}

function validateTargetInput(value: unknown): value is DiscordTargetInput {
	return (
		isRecord(value) &&
		!containsSensitiveKey(value) &&
		sameKeys(Object.keys(value), ['connectionId', 'tabId']) &&
		Number.isSafeInteger(value.tabId) &&
		Number(value.tabId) > 0 &&
		(value.connectionId === null || isBoundedIdentifier(value.connectionId))
	)
}

function isSelectedResponse(value: unknown): boolean {
	return isRecord(value) && sameKeys(Object.keys(value), ['selected']) && value.selected === true
}

function isClearedResponse(value: unknown): boolean {
	return isRecord(value) && sameKeys(Object.keys(value), ['cleared']) && value.cleared === true
}

function isConfirmedResponse(value: unknown): boolean {
	return isRecord(value) && sameKeys(Object.keys(value), ['confirmed']) && value.confirmed === true
}

function isRejectedResponse(value: unknown): boolean {
	return isRecord(value) && sameKeys(Object.keys(value), ['rejected']) && value.rejected === true
}

function isValidRuntimeSnapshotResponse(
	value: unknown
): value is { success: true; snapshot: unknown } | { success: false; error: string } {
	if (!isRecord(value) || containsSensitiveKey(value)) return false
	if (value.success === true) {
		return sameKeys(Object.keys(value), ['snapshot', 'success']) && isDiscordScanResult(value.snapshot)
	}
	return value.success === false && sameKeys(Object.keys(value), ['error', 'success']) &&
		['DISCORD_TAB_NOT_FOUND', 'DISCORD_TAB_SCAN_FAILED'].includes(String(value.error))
}

function validateConfirmationInput(value: unknown): value is DiscordConfirmationInput {
	return (
		isRecord(value) &&
		!containsSensitiveKey(value) &&
		sameKeys(Object.keys(value), ['confirmationId']) &&
		isBoundedIdentifier(value.confirmationId)
	)
}

function isBoundedIdentifier(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		value.length > 0 &&
		value.length <= 128 &&
		/^[A-Za-z0-9_-]+$/.test(value)
	)
}

function isValidRuntimeScanResponse(
	value: unknown
): value is { success: true; tabs: unknown[] } | { success: false; error: string } {
	if (!isRecord(value) || containsSensitiveKey(value)) return false
	if (value.success === true) {
		return sameKeys(Object.keys(value), ['success', 'tabs']) && isDiscordScanTabs(value.tabs)
	}
	return (
		value.success === false &&
		sameKeys(Object.keys(value), ['error', 'success']) &&
		value.error === 'DISCORD_TAB_SCAN_FAILED'
	)
}

function isDiscordScanTabs(value: unknown): value is unknown[] {
	return Array.isArray(value) && value.every(isDiscordScanResult)
}

function isDiscordScanResult(value: unknown): boolean {
	if (!isRecord(value) || containsSensitiveKey(value)) return false
	if (!sameKeys(Object.keys(value), DISCORD_SCAN_RESULT_KEYS)) return false
	return (
		Number.isSafeInteger(value.tabId) &&
		Number(value.tabId) > 0 &&
		Number.isSafeInteger(value.windowId) &&
		Number(value.windowId) >= 0 &&
		isDiscordOrigin(value.origin) &&
		['channel', 'dm', 'settings', 'login', 'unknown'].includes(String(value.pageType)) &&
		['/app/channel', '/app/direct-message', '/app/settings', '/login', '/unknown'].includes(
			String(value.safePath)
		) &&
		isNullableSafeText(value.username) &&
		isNullableSafeText(value.displayName) &&
		isNullableSafeUrl(value.avatarUrl) &&
		isNullableSafeText(value.guildName) &&
		isNullableSafeText(value.channelName) &&
		['logged-in', 'logged-out', 'unknown'].includes(String(value.loginState)) &&
		isIsoTimestamp(value.observedAt) &&
		value.adapterVersion === 'discord-dom-v1' &&
		['ready', 'unsupported', 'inaccessible', 'timeout'].includes(String(value.scanStatus))
	)
}

function isDiscordOrigin(value: unknown): boolean {
	if (typeof value !== 'string') return false
	try {
		const url = new URL(value)
		return (
			url.origin === value &&
			url.protocol === 'https:' &&
			(url.hostname === 'discord.com' || url.hostname.endsWith('.discord.com'))
		)
	} catch {
		return false
	}
}

function isNullableSafeText(value: unknown): boolean {
	return (
		value === null ||
		(typeof value === 'string' &&
			value.length <= 256 &&
			!hasControlCharacters(value))
	)
}

function hasControlCharacters(value: string): boolean {
	return Array.from(value).some((character) => {
		const code = character.charCodeAt(0)
		return code <= 31 || (code >= 127 && code <= 159)
	})
}

function isNullableSafeUrl(value: unknown): boolean {
	return (
		value === null ||
		(typeof value === 'string' && value.length <= 2_048 && value.startsWith('https://'))
	)
}

function isIsoTimestamp(value: unknown): boolean {
	if (typeof value !== 'string') return false
	const parsed = new Date(value)
	return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value
}

function containsSensitiveKey(value: unknown, seen = new WeakSet<object>()): boolean {
	if (typeof value !== 'object' || value === null) return false
	if (seen.has(value)) return true
	seen.add(value)
	for (const [key, nested] of Object.entries(value)) {
		if (/(?:token|cookie|authorization|email)/i.test(key)) return true
		if (containsSensitiveKey(nested, seen)) return true
	}
	return false
}

function bridgeErrorResponse(id: number, action: DiscordBridgeAction, errorCode: string) {
	return {
		channel: 'PAGE_AGENT_EXT_RESPONSE',
		id,
		action: `${action}_RESULT`,
		errorCode,
	}
}

function sameKeys(actual: string[], expected: string[]): boolean {
	return [...actual].sort().join('\n') === [...expected].sort().join('\n')
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function trustedOrigin(href: string): string {
	try {
		return new URL(href).origin
	} catch {
		return ''
	}
}

export function isTrustedIndofunAigcOrigin(href: string): boolean {
	try {
		const url = new URL(href)
		return TRUSTED_AIGC_ORIGIN_SET.has(url.origin)
	} catch {
		return false
	}
}

export async function authorizePageBridgeOrigin({
	href,
	readExtensionToken,
	readPageToken,
}: {
	href: string
	readExtensionToken: () => Promise<string | null | undefined>
	readPageToken: () => string | null | undefined
}): Promise<boolean> {
	if (!isTrustedIndofunAigcOrigin(href)) return false
	const extensionToken = await readExtensionToken()
	const pageToken = readPageToken()
	return shouldExposePageBridge({ href, extensionToken, pageToken })
}

export function shouldExposePageBridge({
	href,
	extensionToken,
	pageToken,
}: {
	href: string
	extensionToken: string | null | undefined
	pageToken: string | null | undefined
}): boolean {
	if (isTrustedIndofunAigcOrigin(href)) return true
	if (isCleartextProductionAigcOrigin(href)) return false
	if (!extensionToken || !pageToken) return false
	return pageToken === extensionToken
}

function isCleartextProductionAigcOrigin(href: string): boolean {
	try {
		const url = new URL(href)
		return url.protocol === 'http:' && SECURE_AIGC_HOSTS.has(url.host)
	} catch {
		return false
	}
}
