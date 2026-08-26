import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
	getDiscordTabSnapshot,
	handleDiscordTabsScanMessage,
	scanDiscordTabs,
} from './DiscordTabs.background'
import { handleDiscordConfirmationAuthorizationMessage } from '../RemotePageController.background'
import type { DiscordBrowserApi, DiscordDomObservation } from './types'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DISCORD_URL_PATTERNS = ['https://discord.com/*', 'https://*.discord.com/*']
const RESULT_KEYS = [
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

const readyObservation: DiscordDomObservation = {
	adapterVersion: 'discord-dom-v1',
	avatarUrl: 'https://cdn.discordapp.com/avatars/123/avatar.png',
	channelName: 'launch-room',
	displayName: 'Alice Visible',
	guildName: 'Product Guild',
	loginState: 'logged-in',
	observedAt: '2026-08-14T08:09:10.000Z',
	origin: 'https://discord.com',
	pageType: 'channel',
	safePath: '/app/channel',
	scanStatus: 'ready',
	username: 'alice.user',
}

function browserApi({
	tabs,
	sendMessage,
}: {
	tabs: Array<Record<string, unknown>>
	sendMessage?: ReturnType<typeof vi.fn>
}) {
	const query = vi.fn(async (queryInfo: Record<string, unknown>) => {
		if (queryInfo.active) return tabs.filter((tab) => tab.active)
		return tabs
	})
	return {
		tabs: {
			query,
			sendMessage: sendMessage ?? vi.fn().mockResolvedValue(readyObservation),
		},
	} as unknown as DiscordBrowserApi & {
		tabs: {
			query: typeof query
			sendMessage: ReturnType<typeof vi.fn>
		}
	}
}

describe('scanDiscordTabs', () => {
	afterEach(() => {
		vi.useRealTimers()
		vi.restoreAllMocks()
	})

	it('uses the active current window as the current-window boundary', async () => {
		const api = browserApi({
			tabs: [
				{ id: 11, windowId: 8, active: true, url: 'https://discord.com/channels/1/2' },
				{ id: 12, windowId: 8, active: false, url: 'https://discord.com/channels/@me/3' },
				{ id: 21, windowId: 9, active: false, url: 'https://discord.com/channels/4/5' },
			],
		})

		const result = await scanDiscordTabs(api, 'current-window')

		expect(result.map(({ tabId, windowId }) => ({ tabId, windowId }))).toEqual([
			{ tabId: 11, windowId: 8 },
			{ tabId: 12, windowId: 8 },
		])
		expect(api.tabs.query).toHaveBeenNthCalledWith(1, { active: true, currentWindow: true })
		expect(api.tabs.query).toHaveBeenNthCalledWith(2, { url: DISCORD_URL_PATTERNS })
		expect(api.tabs.sendMessage).toHaveBeenCalledTimes(2)
		expect(api.tabs.sendMessage).toHaveBeenCalledWith(11, { type: 'DISCORD_DOM_OBSERVE' })
		expect(api.tabs.sendMessage).toHaveBeenCalledWith(12, { type: 'DISCORD_DOM_OBSERVE' })
	})

	it('scans Discord tabs across all windows concurrently and returns the exact whitelist', async () => {
		const resolveByTab = new Map<number, (value: typeof readyObservation) => void>()
		const sendMessage = vi.fn(
			(tabId: number) =>
				new Promise<typeof readyObservation>((resolve) => resolveByTab.set(tabId, resolve))
		)
		const api = browserApi({
			tabs: [
				{ id: 31, windowId: 3, url: 'https://discord.com/channels/1/2' },
				{ id: 41, windowId: 4, url: 'https://ptb.discord.com/channels/@me/9' },
			],
			sendMessage,
		})

		const scan = scanDiscordTabs(api, 'all-windows')
		await Promise.resolve()
		await Promise.resolve()

		expect(sendMessage).toHaveBeenCalledTimes(2)
		resolveByTab.get(31)?.(readyObservation)
		resolveByTab.get(41)?.({
			...readyObservation,
			origin: 'https://ptb.discord.com',
			pageType: 'dm',
			safePath: '/app/direct-message',
			guildName: null,
		})
		const result = await scan

		expect(api.tabs.query).toHaveBeenCalledOnce()
		expect(api.tabs.query).toHaveBeenCalledWith({ url: DISCORD_URL_PATTERNS })
		expect(result).toHaveLength(2)
		expect(RESULT_KEYS).toHaveLength(14)
		for (const observed of result) expect(Object.keys(observed).sort()).toEqual(RESULT_KEYS)
		expect(result.map(({ tabId, windowId }) => ({ tabId, windowId }))).toEqual([
			{ tabId: 31, windowId: 3 },
			{ tabId: 41, windowId: 4 },
		])
	})

	it('isolates inaccessible and timed-out tabs while preserving successful observations', async () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date('2026-08-14T09:10:11.000Z'))
		const sendMessage = vi.fn((tabId: number) => {
			if (tabId === 51) return Promise.reject(new Error('Missing host permission'))
			if (tabId === 52) return new Promise(() => {})
			return Promise.resolve(readyObservation)
		})
		const api = browserApi({
			tabs: [
				{ id: 51, windowId: 5, url: 'https://discord.com/channels/1/2' },
				{ id: 52, windowId: 5, url: 'https://discord.com/channels/@me/3' },
				{ id: 53, windowId: 6, url: 'https://discord.com/channels/4/5' },
			],
			sendMessage,
		})

		const scan = scanDiscordTabs(api, 'all-windows')
		await vi.advanceTimersByTimeAsync(1_500)
		const result = await scan

		expect(result[0]).toMatchObject({
			tabId: 51,
			windowId: 5,
			origin: 'https://discord.com',
			pageType: 'unknown',
			safePath: '/unknown',
			loginState: 'unknown',
			scanStatus: 'inaccessible',
		})
		expect(result[1]).toMatchObject({
			tabId: 52,
			windowId: 5,
			origin: 'https://discord.com',
			pageType: 'unknown',
			safePath: '/unknown',
			loginState: 'unknown',
			scanStatus: 'timeout',
		})
		expect(result[2]).toMatchObject({ tabId: 53, windowId: 6, scanStatus: 'ready' })
		expect(JSON.stringify(result)).not.toContain('Missing host permission')
	})

	it('ignores malformed tab records and treats malformed content responses as unsupported', async () => {
		const sendMessage = vi.fn().mockResolvedValue({
			...readyObservation,
			messageBody: 'LEAKED_MESSAGE_BODY',
		})
		const api = browserApi({
			tabs: [
				{ id: 61, windowId: 6, url: 'https://discord.com/channels/1/2' },
				{ id: undefined, windowId: 6, url: 'https://discord.com/channels/3/4' },
				{ id: 62, windowId: undefined, url: 'https://discord.com/channels/5/6' },
			],
			sendMessage,
		})

		const result = await scanDiscordTabs(api, 'all-windows')

		expect(result).toHaveLength(1)
		expect(result[0]).toMatchObject({ tabId: 61, windowId: 6, scanStatus: 'unsupported' })
		expect(JSON.stringify(result)).not.toContain('LEAKED_MESSAGE_BODY')
	})

	it.each([
		['spoofed origin', { ...readyObservation, origin: 'https://evil.example' }],
		['mismatched Discord origin', { ...readyObservation, origin: 'https://ptb.discord.com' }],
		[
			'non-Discord avatar',
			{ ...readyObservation, avatarUrl: 'https://cdn.discordapp.com.evil.example/avatar.png' },
		],
		['insecure avatar', { ...readyObservation, avatarUrl: 'http://cdn.discordapp.com/avatar.png' }],
		['overlong identity', { ...readyObservation, username: 'x'.repeat(257) }],
		['control characters', { ...readyObservation, channelName: 'launch\nroom' }],
		['C1 display name', { ...readyObservation, displayName: 'Alice\u0085Visible' }],
		['C1 guild name', { ...readyObservation, guildName: 'Product\u009fGuild' }],
		['C1 channel name', { ...readyObservation, channelName: 'launch\u0080room' }],
		[
			'inconsistent channel path',
			{ ...readyObservation, pageType: 'channel', safePath: '/app/direct-message' },
		],
		[
			'inconsistent login state',
			{ ...readyObservation, pageType: 'login', safePath: '/login', loginState: 'logged-in' },
		],
		['non-canonical timestamp', { ...readyObservation, observedAt: '2026-08-14' }],
	])('downgrades a %s content response without failing the batch', async (_name, observation) => {
		const api = browserApi({
			tabs: [{ id: 63, windowId: 6, url: 'https://discord.com/channels/1/2' }],
			sendMessage: vi.fn().mockResolvedValue(observation),
		})

		await expect(scanDiscordTabs(api, 'all-windows')).resolves.toEqual([
			expect.objectContaining({
				tabId: 63,
				windowId: 6,
				origin: 'https://discord.com',
				pageType: 'unknown',
				safePath: '/unknown',
				loginState: 'unknown',
				scanStatus: 'unsupported',
			}),
		])
	})

	it('isolates a C1 username while preserving valid CJK and emoji in another tab', async () => {
		const sendMessage = vi.fn((tabId: number) =>
			Promise.resolve(
				tabId === 64
					? { ...readyObservation, username: 'alice\u0080user' }
					: {
							...readyObservation,
							username: '创作者🌟',
							displayName: '爱丽丝😀',
							guildName: '产品研发',
							channelName: '发布🚀',
						}
			)
		)
		const api = browserApi({
			tabs: [
				{ id: 64, windowId: 6, url: 'https://discord.com/channels/1/2' },
				{ id: 65, windowId: 6, url: 'https://discord.com/channels/3/4' },
			],
			sendMessage,
		})

		await expect(scanDiscordTabs(api, 'all-windows')).resolves.toEqual([
			expect.objectContaining({
				tabId: 64,
				pageType: 'unknown',
				scanStatus: 'unsupported',
				username: null,
			}),
			expect.objectContaining({
				tabId: 65,
				pageType: 'channel',
				scanStatus: 'ready',
				username: '创作者🌟',
				displayName: '爱丽丝😀',
				guildName: '产品研发',
				channelName: '发布🚀',
			}),
		])
	})
})

describe('getDiscordTabSnapshot', () => {
	it('observes only the requested HTTPS Discord tab and returns null after it closes', async () => {
		const api = browserApi({
			tabs: [
				{ id: 42, windowId: 7, url: 'https://discord.com/channels/1/2' },
				{ id: 43, windowId: 7, url: 'https://example.test/' },
			],
		})

		await expect(getDiscordTabSnapshot(api, 42)).resolves.toEqual(
			expect.objectContaining({ tabId: 42, origin: 'https://discord.com' })
		)
		await expect(getDiscordTabSnapshot(api, 99)).resolves.toBeNull()
		expect(api.tabs.sendMessage).toHaveBeenCalledTimes(1)
	})
})

describe('Discord scan message contract', () => {
	it('returns a bounded snapshot for a target request from a trusted AIGC tab', async () => {
		const api = browserApi({
			tabs: [{ id: 42, windowId: 7, url: 'https://discord.com/channels/1/2' }],
		})
		const response = vi.fn()

		expect(
			handleDiscordTabsScanMessage(
				{ type: 'DISCORD_TARGET_SNAPSHOT_V1', tabId: 42 },
				{ tab: { url: 'https://indofun.ai/page-agent' } },
				response,
				api
			)
		).toBe(true)
		await vi.waitFor(() =>
			expect(response).toHaveBeenCalledWith({
				success: true,
				snapshot: expect.objectContaining({ tabId: 42, origin: 'https://discord.com' }),
			})
		)
	})

	it('routes a session index request only to the verified Discord tab for a trusted AIGC sender', async () => {
		const sessionSnapshot = {
			generation: 4,
			accountSummary: { username: 'visible_user', displayName: 'Visible User', avatarUrl: null },
			directMessages: [
				{
					targetRef: 'dm_opaque',
					displayName: 'Alpha',
					avatarUrl: null,
					lastVisibleMessage: 'Visible DM preview',
					visibleTime: null,
					unread: true,
				},
			],
			channels: [
				{
					guildName: 'Internal',
					channelName: 'general',
					type: 'text',
					unread: false,
					observedAt: '2026-08-17T08:09:10.000Z',
				},
			],
			observedAt: '2026-08-17T08:09:10.000Z',
			adapterVersion: 'discord-dom-v1',
		}
		const api = browserApi({
			tabs: [{ id: 42, windowId: 7, url: 'https://discord.com/channels/1/2' }],
			sendMessage: vi.fn(async (_tabId: number, message: { type: string }) =>
				message.type === 'DISCORD_SESSIONS_SCAN_V1' ? sessionSnapshot : readyObservation
			),
		})
		const response = vi.fn()

		expect(
			handleDiscordTabsScanMessage(
				{ type: 'DISCORD_SESSIONS_SCAN_V1', tabId: 42, generation: 4 },
				{ tab: { url: 'https://indofun.ai/page-agent' } },
				response,
				api
			)
		).toBe(true)
		await vi.waitFor(() =>
			expect(response).toHaveBeenCalledWith({ success: true, snapshot: sessionSnapshot })
		)
		expect(api.tabs.sendMessage).toHaveBeenCalledWith(42, {
			type: 'DISCORD_SESSIONS_SCAN_V1',
			generation: 4,
		})

		const missingResponse = vi.fn()
		expect(
			handleDiscordTabsScanMessage(
				{ type: 'DISCORD_SESSIONS_SCAN_V1', tabId: 99, generation: 4 },
				{ tab: { url: 'https://indofun.ai/page-agent' } },
				missingResponse,
				api
			)
		).toBe(true)
		await vi.waitFor(() =>
			expect(missingResponse).toHaveBeenCalledWith({
				success: false,
				error: 'DISCORD_TAB_NOT_FOUND',
			})
		)

		const malformedApi = browserApi({
			tabs: [{ id: 42, windowId: 7, url: 'https://discord.com/channels/1/2' }],
			sendMessage: vi.fn(async () => ({
				...sessionSnapshot,
				message: 'channel message body sentinel',
			})),
		})
		const malformedResponse = vi.fn()
		expect(
			handleDiscordTabsScanMessage(
				{ type: 'DISCORD_SESSIONS_SCAN_V1', tabId: 42, generation: 4 },
				{ tab: { url: 'https://indofun.ai/page-agent' } },
				malformedResponse,
				malformedApi
			)
		).toBe(true)
		await vi.waitFor(() =>
			expect(malformedResponse).toHaveBeenCalledWith({
				success: false,
				error: 'DISCORD_SESSION_INDEX_INVALID',
			})
		)
	})

	it.each([
		['account username', (snapshot: any) => { snapshot.accountSummary.username = 'custom:account' }],
		['account display name', (snapshot: any) => { snapshot.accountSummary.displayName = '//account.example/path' }],
		['DM display name', (snapshot: any) => { snapshot.directMessages[0].displayName = 'www.friend.example' }],
		['DM preview', (snapshot: any) => { snapshot.directMessages[0].lastVisibleMessage = '[preview](https://preview.example/x)' }],
		['DM visible time', (snapshot: any) => { snapshot.directMessages[0].visibleTime = '192.0.2.44/path' }],
		['channel guild name', (snapshot: any) => { snapshot.channels[0].guildName = 'mailto:guild@example.test' }],
		['channel name', (snapshot: any) => { snapshot.channels[0].channelName = 'ftp://channel.example/path' }],
	])('rejects a session snapshot retaining URL-like %s at the runtime boundary', async (_field, mutate) => {
		const snapshot = {
			generation: 4,
			accountSummary: { username: 'visible_user', displayName: 'Visible User', avatarUrl: null },
			directMessages: [{ targetRef: 'dm_opaque', displayName: 'Alpha', avatarUrl: null, lastVisibleMessage: 'Visible preview', visibleTime: '10:24', unread: true }],
			channels: [{ guildName: 'Internal', channelName: 'general', type: 'text', unread: false, observedAt: '2026-08-17T08:09:10.000Z' }],
			observedAt: '2026-08-17T08:09:10.000Z', adapterVersion: 'discord-dom-v1',
		}
		mutate(snapshot)
		const api = browserApi({
			tabs: [{ id: 42, windowId: 7, url: 'https://discord.com/channels/1/2' }],
			sendMessage: vi.fn(async () => snapshot),
		})
		const response = vi.fn()
		handleDiscordTabsScanMessage(
			{ type: 'DISCORD_SESSIONS_SCAN_V1', tabId: 42, generation: 4 },
			{ tab: { url: 'https://indofun.ai/page-agent' } }, response, api
		)
		await vi.waitFor(() => expect(response).toHaveBeenCalledWith({
			success: false, error: 'DISCORD_SESSION_INDEX_INVALID',
		}))
	})

	it('routes an exact bounded conversation read only through the verified Discord tab', async () => {
		const conversationSnapshot = {
			generation: 4,
			targetRef: 'dm_opaque',
			conversationNonce: 'conversation_1',
			friend: { displayName: 'Alpha', avatarUrl: null },
			messages: [
				{
					direction: 'incoming',
					senderDisplayName: 'Alpha',
					visibleTime: '10:24',
					text: 'Visible text only',
				},
			],
			totalChars: 17,
			truncatedBy: 'none',
			observedAt: '2026-08-17T08:09:10.000Z',
		}
		const api = browserApi({
			tabs: [{ id: 42, windowId: 7, url: 'https://discord.com/channels/@me/99' }],
			sendMessage: vi.fn(async (_tabId: number, message: { type: string }) =>
				message.type === 'DISCORD_CONVERSATION_READ_V1' ? conversationSnapshot : readyObservation
			),
		})
		const response = vi.fn()
		const request = {
			type: 'DISCORD_CONVERSATION_READ_V1',
			tabId: 42,
			targetRef: 'dm_opaque',
			generation: 4,
			limit: 20,
			maxChars: 8000,
		}

		expect(
			handleDiscordTabsScanMessage(
				request,
				{ tab: { url: 'https://indofun.ai/page-agent' } },
				response,
				api
			)
		).toBe(true)
		await vi.waitFor(() =>
			expect(response).toHaveBeenCalledWith({
				success: true,
				snapshot: conversationSnapshot,
			})
		)
		expect(api.tabs.sendMessage).toHaveBeenCalledWith(42, {
			type: 'DISCORD_CONVERSATION_READ_V1',
			targetRef: 'dm_opaque',
			generation: 4,
			limit: 20,
			maxChars: 8000,
			deadlineAt: expect.any(Number),
		})

		const invalidResponse = vi.fn()
		expect(
			handleDiscordTabsScanMessage(
				{ ...request, authorization: 'must never cross this bridge' },
				{ tab: { url: 'https://indofun.ai/page-agent' } },
				invalidResponse,
				api
			)
		).toBeUndefined()
		expect(api.tabs.sendMessage).toHaveBeenCalledTimes(1)
	})

	it('returns the stable conversation timeout without exposing a rejected tab response', async () => {
		vi.useFakeTimers()
		const lateResponse: { resolve: ((value: unknown) => void) | null } = { resolve: null }
		const api = browserApi({
			tabs: [{ id: 42, windowId: 7, url: 'https://discord.com/channels/@me/99' }],
			sendMessage: vi.fn(() => new Promise((resolve) => { lateResponse.resolve = resolve })),
		})
		const response = vi.fn()

		expect(
			handleDiscordTabsScanMessage(
				{
					type: 'DISCORD_CONVERSATION_READ_V1',
					tabId: 42,
					targetRef: 'dm_opaque',
					generation: 4,
					limit: 20,
					maxChars: 8000,
				},
				{ tab: { url: 'https://indofun.ai/page-agent' } },
				response,
				api
			)
		).toBe(true)
		await vi.advanceTimersByTimeAsync(1_000)
		expect(response).toHaveBeenCalledWith({
			success: false,
			error: 'DISCORD_CONVERSATION_TIMEOUT',
		})
		if (!lateResponse.resolve) throw new Error('late response resolver was not installed')
		lateResponse.resolve({ errorCode: 'DISCORD_CONVERSATION_NOT_DM' })
		await Promise.resolve()
		expect(response).toHaveBeenCalledTimes(1)
	})

	it('rejects an otherwise exact conversation snapshot containing a raw textual URL', async () => {
		const api = browserApi({
			tabs: [{ id: 42, windowId: 7, url: 'https://discord.com/channels/@me/99' }],
			sendMessage: vi.fn(async () => ({
				generation: 4,
				targetRef: 'dm_opaque',
				conversationNonce: 'conversation_1',
				friend: { displayName: 'Alpha', avatarUrl: null },
				messages: [{
					direction: 'incoming', senderDisplayName: 'Alpha', visibleTime: null,
					text: 'https://private.example/x',
				}],
				totalChars: 25,
				truncatedBy: 'none',
				observedAt: '2026-08-17T08:09:10.000Z',
			})),
		})
		const response = vi.fn()
		handleDiscordTabsScanMessage({
			type: 'DISCORD_CONVERSATION_READ_V1', tabId: 42, targetRef: 'dm_opaque',
			generation: 4, limit: 20, maxChars: 8000,
		}, { tab: { url: 'https://indofun.ai/page-agent' } }, response, api)

		await vi.waitFor(() => expect(response).toHaveBeenCalledWith({
			success: false, error: 'DISCORD_CONVERSATION_UNSUPPORTED',
		}))
	})

	it.each([
		['friend display name', { friend: { displayName: 'ftp://private.example/x', avatarUrl: null } }],
		['sender display name', { messages: [{ direction: 'incoming', senderDisplayName: 'custom:private', visibleTime: null, text: 'safe' }], totalChars: 4 }],
		['visible time', { messages: [{ direction: 'incoming', senderDisplayName: 'Alpha', visibleTime: '//private.example/x', text: 'safe' }], totalChars: 4 }],
	])('rejects URL-like %s in every conversation text field', async (_field, override) => {
		const snapshot = {
			generation: 4, targetRef: 'dm_opaque', conversationNonce: 'conversation_1',
			friend: { displayName: 'Alpha', avatarUrl: null },
			messages: [{ direction: 'incoming', senderDisplayName: 'Alpha', visibleTime: null, text: 'safe' }],
			totalChars: 4, truncatedBy: 'none', observedAt: '2026-08-17T08:09:10.000Z', ...override,
		}
		const api = browserApi({
			tabs: [{ id: 42, windowId: 7, url: 'https://discord.com/channels/@me/99' }],
			sendMessage: vi.fn(async () => snapshot),
		})
		const response = vi.fn()
		handleDiscordTabsScanMessage({
			type: 'DISCORD_CONVERSATION_READ_V1', tabId: 42, targetRef: 'dm_opaque', generation: 4, limit: 20, maxChars: 8000,
		}, { tab: { url: 'https://indofun.ai/page-agent' } }, response, api)
		await vi.waitFor(() => expect(response).toHaveBeenCalledWith({
			success: false, error: 'DISCORD_CONVERSATION_UNSUPPORTED',
		}))
	})

	it('routes only an exact current-DM send request and never echoes its message or authorization token', async () => {
		const api = browserApi({
			tabs: [{ id: 42, windowId: 7, url: 'https://discord.com/channels/@me/99' }],
			sendMessage: vi.fn(async (_tabId: number, message: { type: string }) =>
				message.type === 'DISCORD_DIRECT_MESSAGE_SEND_V1'
					? { status: 'sent', observedAt: '2026-08-17T08:09:10.000Z' }
					: readyObservation
			),
		})
		const response = vi.fn()
		const request = {
			type: 'DISCORD_DIRECT_MESSAGE_SEND_V1', tabId: 42, targetRef: 'dm_opaque',
			conversationNonce: 'conversation_1', message: 'exact draft', authorizationToken: 'authorization_1',
		}
		const authorizationResponse = vi.fn()
		handleDiscordConfirmationAuthorizationMessage({
			type: 'DISCORD_CONFIRMATION_APPROVED_V1', confirmationId: 'direct-send-1',
			authorizationToken: 'authorization_1', tabId: 42, actionType: 'send_message',
			targetSummary: 'Alpha direct-message composer', targetRef: 'dm_opaque',
			content: 'exact draft', bindingValue: 'conversation_1',
		}, {
			url: 'https://indofun.ai/page-agent', frameId: 0,
			tab: { id: 17, url: 'https://indofun.ai/page-agent' },
		} as chrome.runtime.MessageSender, authorizationResponse)
		expect(authorizationResponse).toHaveBeenCalledWith({ success: true })

		expect(handleDiscordTabsScanMessage(
			request, { tab: { url: 'https://indofun.ai/page-agent' } }, response, api
		)).toBe(true)
		await vi.waitFor(() => expect(response).toHaveBeenCalledWith({
			success: true, result: { status: 'sent', observedAt: '2026-08-17T08:09:10.000Z' },
		}))
		expect(api.tabs.sendMessage).toHaveBeenCalledWith(42, {
			type: 'DISCORD_DIRECT_MESSAGE_SEND_V1', targetRef: 'dm_opaque',
			conversationNonce: 'conversation_1', message: 'exact draft', authorizationToken: 'authorization_1',
		})
		expect(JSON.stringify(response.mock.calls)).not.toContain('exact draft')
		expect(JSON.stringify(response.mock.calls)).not.toContain('authorization_1')

		const invalidResponse = vi.fn()
		expect(handleDiscordTabsScanMessage(
			{ ...request, extra: 'forbidden' },
			{ tab: { url: 'https://indofun.ai/page-agent' } }, invalidResponse, api
		)).toBeUndefined()
		expect(invalidResponse).not.toHaveBeenCalled()
	})

	it('rejects an unregistered confirmation token before it can reach a Discord tab', async () => {
		const api = browserApi({
			tabs: [{ id: 42, windowId: 7, url: 'https://discord.com/channels/@me/99' }],
			sendMessage: vi.fn(async () => ({ status: 'sent', observedAt: '2026-08-17T08:09:10.000Z' })),
		})
		const response = vi.fn()
		handleDiscordTabsScanMessage({
			type: 'DISCORD_DIRECT_MESSAGE_SEND_V1', tabId: 42, targetRef: 'dm_opaque',
			conversationNonce: 'conversation_1', message: 'exact draft', authorizationToken: 'unregistered_1',
		}, { tab: { url: 'https://indofun.ai/page-agent' } }, response, api)

		await vi.waitFor(() => expect(response).toHaveBeenCalledWith({
			success: true, result: { status: 'failed', errorCode: 'PAGE_AGENT_CONFIRMATION_REQUIRED' },
		}))
		expect(api.tabs.sendMessage).not.toHaveBeenCalled()
	})
	it('responds asynchronously only to a V1 request from a trusted AIGC tab', async () => {
		const api = browserApi({
			tabs: [{ id: 71, windowId: 7, url: 'https://discord.com/channels/1/2' }],
		})
		const response = vi.fn()

		expect(
			handleDiscordTabsScanMessage(
				{ type: 'DISCORD_TABS_SCAN_V1', tabScope: 'all-windows' },
				{ tab: { url: 'https://indofun.ai/page-agent' } },
				response,
				api
			)
		).toBe(true)
		await vi.waitFor(() => expect(response).toHaveBeenCalledOnce())
		expect(response).toHaveBeenCalledWith({
			success: true,
			tabs: [expect.objectContaining({ tabId: 71 })],
		})
		expect(
			handleDiscordTabsScanMessage(
				{ type: 'OTHER' },
				{ tab: { url: 'https://indofun.ai/page-agent' } },
				response,
				api
			)
		).toBeUndefined()
	})

	it('accepts the trusted sender URL fallback when a runtime sender has no tab', async () => {
		const api = browserApi({ tabs: [] })
		const response = vi.fn()

		expect(
			handleDiscordTabsScanMessage(
				{ type: 'DISCORD_TABS_SCAN_V1', tabScope: 'all-windows' },
				{ url: 'http://127.0.0.1:4800/page-agent' },
				response,
				api
			)
		).toBe(true)
		await vi.waitFor(() => expect(response).toHaveBeenCalledWith({ success: true, tabs: [] }))
		expect(api.tabs.query).toHaveBeenCalledOnce()
	})

	it.each([
		['untrusted Discord tab', { tab: { url: 'https://discord.com/channels/1/2' } }],
		[
			'untrusted top-level tab',
			{ tab: { url: 'https://evil.example/' }, url: 'https://indofun.ai/' },
		],
		['cleartext production tab', { tab: { url: 'http://indofun.ai/page-agent' } }],
		['sender without a tab or URL', {}],
	])('rejects %s without enumerating tabs', async (_name, sender) => {
		const api = browserApi({ tabs: [] })
		const response = vi.fn()

		expect(
			handleDiscordTabsScanMessage(
				{ type: 'DISCORD_TABS_SCAN_V1', tabScope: 'all-windows' },
				sender,
				response,
				api
			)
		).toBe(true)
		await vi.waitFor(() =>
			expect(response).toHaveBeenCalledWith({
				success: false,
				error: 'DISCORD_TAB_SCAN_FAILED',
			})
		)
		expect(api.tabs.query).not.toHaveBeenCalled()
	})
})

describe('Discord privacy and permission guard', () => {
	it('parses the manifest permission arrays and keeps sensitive browser capabilities absent', () => {
		const configPath = path.resolve(__dirname, '../../../wxt.config.js')
		const source = fs.readFileSync(configPath, 'utf8')
		const sourceFile = ts.createSourceFile(
			configPath,
			source,
			ts.ScriptTarget.Latest,
			true,
			ts.ScriptKind.JS
		)
		const manifestArrays = new Map<string, string[]>()

		function visit(node: ts.Node) {
			if (
				ts.isPropertyAssignment(node) &&
				(ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
				['permissions', 'host_permissions'].includes(node.name.text) &&
				ts.isArrayLiteralExpression(node.initializer)
			) {
				manifestArrays.set(
					node.name.text,
					node.initializer.elements.filter(ts.isStringLiteral).map((element) => element.text)
				)
			}
			ts.forEachChild(node, visit)
		}
		visit(sourceFile)

		expect(manifestArrays.get('permissions')).toEqual([
			'tabs',
			'tabGroups',
			'sidePanel',
			'storage',
			'scripting',
		])
		expect(manifestArrays.get('host_permissions')).toEqual(['<all_urls>'])
		expect(manifestArrays.get('permissions')).not.toEqual(
			expect.arrayContaining(['cookies', 'history', 'downloads'])
		)
	})

	it('rejects Discord scanner source that reads credentials, storage, messages, or request headers', () => {
		const productionFiles = ['DiscordDomAdapter.ts', 'DiscordTabs.background.ts'].map((name) =>
			path.resolve(__dirname, name)
		)
		const forbidden = [
			/\bdocument\s*(?:\.\s*cookie|\[\s*['"]cookie['"]\s*\])/i,
			/\b(?:chrome|browser)\s*(?:\.\s*cookies|\[\s*['"]cookies['"]\s*\])/i,
			/\b(?:localStorage|sessionStorage|indexedDB)\b/,
			/\bAuthorization\b/i,
			/\b(?:oauth|accessToken|refreshToken|email)\b/i,
			/\b(?:request|response)\s*\.\s*headers\b/i,
			/\b(?:messageList|messagesWrapper|messageContent|composer|textArea|textarea|input)\b/i,
		]

		for (const file of productionFiles) {
			const source = fs.readFileSync(file, 'utf8')
			for (const pattern of forbidden)
				expect(source, `${path.basename(file)}: ${pattern}`).not.toMatch(pattern)
		}
	})
})
