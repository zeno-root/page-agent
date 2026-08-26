import { describe, expect, it } from 'vitest'

import {
	buildPageAgentExecuteConfig,
	createDiscordBridgeApi,
	createDiscordBridgeContentMessageHandler,
} from '../pageBridgeAuth'

const SCAN_RESULT = {
	tabId: 42,
	windowId: 7,
	origin: 'https://discord.com',
	pageType: 'channel',
	safePath: '/app/channel',
	username: 'safe-user',
	displayName: 'Safe User',
	avatarUrl: 'https://cdn.discordapp.com/avatars/1/safe.webp',
	guildName: 'Safe Guild',
	channelName: 'general',
	loginState: 'logged-in',
	observedAt: '2026-08-14T06:00:00.000Z',
	adapterVersion: 'discord-dom-v1',
	scanStatus: 'ready',
}

function createWindowHarness() {
	const listeners = new Set<(event: unknown) => void>()
	const posts: { message: unknown; targetOrigin: string }[] = []
	const windowRef = {
		addEventListener(type: string, listener: (event: unknown) => void) {
			expect(type).toBe('message')
			listeners.add(listener)
		},
		removeEventListener(type: string, listener: (event: unknown) => void) {
			expect(type).toBe('message')
			listeners.delete(listener)
		},
		postMessage(message: unknown, targetOrigin: string) {
			posts.push({ message, targetOrigin })
		},
	}
	return {
		windowRef,
		posts,
		listenerCount: () => listeners.size,
		emit(event: unknown) {
			for (const listener of [...listeners]) listener(event)
		},
	}
}

describe('Discord page bridge', () => {
	it('builds an allowlisted task config with only frozen Discord identifiers', () => {
		expect(buildPageAgentExecuteConfig({
			baseURL: 'https://indofun.ai/api/page-agent/llm-proxy',
			model: 'server-configured',
			apiKey: 'existing-page-agent-key',
			discordConnectionId: 'dc_conn_1',
			targetTabId: 42,
			email: 'private@example.test',
			discordToken: 'forbidden',
			matchStatus: 'matched',
		})).toEqual({
			baseURL: 'https://indofun.ai/api/page-agent/llm-proxy',
			model: 'server-configured',
			apiKey: 'existing-page-agent-key',
			discordConnectionId: 'dc_conn_1',
			targetTabId: 42,
			systemInstruction: undefined,
			includeInitialTab: undefined,
			experimentalIncludeAllTabs: undefined,
			appearance: undefined,
		})
	})

	it('drops malformed target identifiers before crossing into the extension agent', () => {
		const config = buildPageAgentExecuteConfig({
			baseURL: 'https://indofun.ai/api/page-agent/llm-proxy',
			model: 'server-configured',
			discordConnectionId: 'bad@example.test',
			targetTabId: -1,
		})
		expect(config).not.toHaveProperty('discordConnectionId')
		expect(config).not.toHaveProperty('targetTabId')
	})

	it('does not add null Discord fields to ordinary Page Agent tasks', () => {
		const config = buildPageAgentExecuteConfig({ baseURL: '/proxy', model: 'server-configured' })
		expect(config).not.toHaveProperty('discordConnectionId')
		expect(config).not.toHaveProperty('targetTabId')
	})
	it('rejects an unanswered scan at a bounded timeout and removes its response listener', async () => {
		const harness = createWindowHarness()
		let timeoutCallback: (() => void) | null = null
		let timeoutDelay = 0
		let clearedTimeouts = 0
		const api = createDiscordBridgeApi(harness.windowRef, 'https://indofun.ai', () => 3, {
			requestTimeoutMs: 250,
			setTimeout(callback, delay) {
				timeoutCallback = callback
				timeoutDelay = delay
				return 91
			},
			clearTimeout(id) {
				expect(id).toBe(91)
				clearedTimeouts += 1
			},
		})

		const pending = api.scanDiscordTabs({ tabScope: 'all_windows' })
		expect(timeoutDelay).toBe(250)
		expect(harness.listenerCount()).toBe(1)
		expect(timeoutCallback).not.toBeNull()
		const fireTimeout = timeoutCallback as unknown as () => void
		fireTimeout()

		await expect(pending).rejects.toMatchObject({ code: 'PAGE_AGENT_DISCORD_SCAN_TIMEOUT' })
		expect(harness.listenerCount()).toBe(0)
		expect(clearedTimeouts).toBe(1)
	})

	it('declares confirmation only when confirm and reject correlate through the trusted bridge', async () => {
		const harness = createWindowHarness()
		let nextId = 1
		const api = createDiscordBridgeApi(harness.windowRef, 'https://indofun.ai', () => nextId++)

		expect(api.capabilities).toContain('discordScanV1')
		expect(api.capabilities).toContain('discordTargetV1')
		expect(api.capabilities).toContain('discordConfirmV1')
		const confirm = api.confirmDiscordAction({ confirmationId: 'confirmation-1' })
		harness.emit({ source: harness.windowRef, origin: 'https://indofun.ai', data: {
			channel: 'PAGE_AGENT_EXT_RESPONSE', id: 1, action: 'DISCORD_CONFIRM_V1_RESULT',
			payload: { confirmed: true },
		} })
		await expect(confirm).resolves.toEqual({ confirmed: true })
		const reject = api.rejectDiscordAction({ confirmationId: 'confirmation-2' })
		harness.emit({ source: harness.windowRef, origin: 'https://indofun.ai', data: {
			channel: 'PAGE_AGENT_EXT_RESPONSE', id: 2, action: 'DISCORD_REJECT_V1_RESULT',
			payload: { rejected: true },
		} })
		await expect(reject).resolves.toEqual({ rejected: true })
	})

	it('resolves confirmations only for an exact trusted page request', async () => {
		const windowRef = {}
		const decisions: unknown[] = []
		const pageResponses: unknown[] = []
		const handler = createDiscordBridgeContentMessageHandler({
			href: 'https://indofun.ai/page-agent', origin: 'https://indofun.ai', windowRef,
			sendRuntimeMessage: async () => ({ success: true, tabs: [] }),
			resolveConfirmation: (decision) => decisions.push(decision),
			postPageResponse: (message) => pageResponses.push(message),
		})
		await handler({ source: windowRef, origin: 'https://indofun.ai', data: {
			channel: 'PAGE_AGENT_EXT_REQUEST', id: 50, action: 'DISCORD_CONFIRM_V1',
			payload: { confirmationId: 'confirmation-1' },
		} })
		expect(decisions).toEqual([{ confirmationId: 'confirmation-1', decision: 'approve' }])
		expect(pageResponses).toEqual([{
			channel: 'PAGE_AGENT_EXT_RESPONSE', id: 50, action: 'DISCORD_CONFIRM_V1_RESULT',
			payload: { confirmed: true },
		}])
	})

	it('correlates snapshot, select, and clear through the existing page bridge', async () => {
		const harness = createWindowHarness()
		let nextId = 20
		const api = createDiscordBridgeApi(harness.windowRef, 'https://indofun.ai', () => nextId++)

		const snapshot = api.getDiscordTabSnapshot({ tabId: 42 })
		harness.emit({
			source: harness.windowRef,
			origin: 'https://indofun.ai',
			data: {
				channel: 'PAGE_AGENT_EXT_RESPONSE', id: 20,
				action: 'DISCORD_SNAPSHOT_V1_RESULT', payload: SCAN_RESULT,
			},
		})
		await expect(snapshot).resolves.toEqual(SCAN_RESULT)

		const select = api.selectDiscordTarget({ tabId: 42, connectionId: 'connection-1' })
		harness.emit({
			source: harness.windowRef,
			origin: 'https://indofun.ai',
			data: {
				channel: 'PAGE_AGENT_EXT_RESPONSE', id: 21,
				action: 'DISCORD_TARGET_V1_RESULT', payload: { selected: true },
			},
		})
		await expect(select).resolves.toEqual({ selected: true })

		const clear = api.clearDiscordTarget()
		harness.emit({
			source: harness.windowRef,
			origin: 'https://indofun.ai',
			data: {
				channel: 'PAGE_AGENT_EXT_RESPONSE', id: 22,
				action: 'DISCORD_TARGET_CLEAR_V1_RESULT', payload: { cleared: true },
			},
		})
		await expect(clear).resolves.toEqual({ cleared: true })
		expect(harness.posts.map(({ message }: any) => message)).toEqual([
			expect.objectContaining({ action: 'DISCORD_SNAPSHOT_V1', payload: { tabId: 42 } }),
			expect.objectContaining({
				action: 'DISCORD_TARGET_V1',
				payload: { tabId: 42, connectionId: 'connection-1' },
			}),
			expect.objectContaining({ action: 'DISCORD_TARGET_CLEAR_V1', payload: {} }),
		])
	})

	it('correlates scan responses by window source, exact origin, and request id', async () => {
		const harness = createWindowHarness()
		const api = createDiscordBridgeApi(harness.windowRef, 'https://indofun.ai', () => 17)
		const pending = api.scanDiscordTabs({ tabScope: 'current_window' })

		expect(harness.posts).toEqual([
			{
				targetOrigin: 'https://indofun.ai',
				message: {
					channel: 'PAGE_AGENT_EXT_REQUEST',
					id: 17,
					action: 'DISCORD_SCAN_V1',
					payload: { tabScope: 'current-window' },
				},
			},
		])

		const validResponse = {
			channel: 'PAGE_AGENT_EXT_RESPONSE',
			id: 17,
			action: 'DISCORD_SCAN_V1_RESULT',
			payload: [SCAN_RESULT],
		}
		harness.emit({ source: {}, origin: 'https://indofun.ai', data: validResponse })
		harness.emit({ source: harness.windowRef, origin: 'https://evil.example', data: validResponse })
		harness.emit({
			source: harness.windowRef,
			origin: 'https://indofun.ai',
			data: { ...validResponse, id: 18 },
		})
		expect(harness.listenerCount()).toBe(1)

		harness.emit({ source: harness.windowRef, origin: 'https://indofun.ai', data: validResponse })
		await expect(pending).resolves.toEqual([SCAN_RESULT])
		expect(harness.listenerCount()).toBe(0)
	})

	it('forwards only an exact trusted scan request to the authenticated runtime scanner', async () => {
		const windowRef = {}
		const runtimeMessages: unknown[] = []
		const pageResponses: unknown[] = []
		const handler = createDiscordBridgeContentMessageHandler({
			href: 'https://indofun.ai/page-agent',
			origin: 'https://indofun.ai',
			windowRef,
			sendRuntimeMessage: async (message) => {
				runtimeMessages.push(message)
				return { success: true, tabs: [SCAN_RESULT] }
			},
			postPageResponse: (message) => pageResponses.push(message),
		})

		await handler({
			source: windowRef,
			origin: 'https://indofun.ai',
			data: {
				channel: 'PAGE_AGENT_EXT_REQUEST',
				id: 9,
				action: 'DISCORD_SCAN_V1',
				payload: { tabScope: 'all-windows' },
			},
		})

		expect(runtimeMessages).toEqual([{ type: 'DISCORD_TABS_SCAN_V1', tabScope: 'all-windows' }])
		expect(pageResponses).toEqual([
			{
				channel: 'PAGE_AGENT_EXT_RESPONSE',
				id: 9,
				action: 'DISCORD_SCAN_V1_RESULT',
				payload: [SCAN_RESULT],
			},
		])
		expect(Object.keys(SCAN_RESULT)).toHaveLength(14)
	})

	it('validates a target through the runtime without returning connection identity data', async () => {
		const windowRef = {}
		const runtimeMessages: unknown[] = []
		const pageResponses: unknown[] = []
		const handler = createDiscordBridgeContentMessageHandler({
			href: 'https://indofun.ai/page-agent',
			origin: 'https://indofun.ai',
			windowRef,
			sendRuntimeMessage: async (message) => {
				runtimeMessages.push(message)
				return { success: true, snapshot: SCAN_RESULT }
			},
			postPageResponse: (message) => pageResponses.push(message),
		})

		await handler({
			source: windowRef,
			origin: 'https://indofun.ai',
			data: {
				channel: 'PAGE_AGENT_EXT_REQUEST', id: 30, action: 'DISCORD_TARGET_V1',
				payload: { tabId: 42, connectionId: 'dc_conn_private' },
			},
		})

		expect(runtimeMessages).toEqual([{ type: 'DISCORD_TARGET_SNAPSHOT_V1', tabId: 42 }])
		expect(pageResponses).toEqual([{
			channel: 'PAGE_AGENT_EXT_RESPONSE', id: 30,
			action: 'DISCORD_TARGET_V1_RESULT', payload: { selected: true },
		}])
		expect(JSON.stringify(pageResponses)).not.toContain('dc_conn_private')
	})

	it('does not forward trusted-page messages with a foreign source or mismatched origin', async () => {
		const windowRef = {}
		const runtimeMessages: unknown[] = []
		const pageResponses: unknown[] = []
		const handler = createDiscordBridgeContentMessageHandler({
			href: 'https://indofun.ai/page-agent',
			origin: 'https://indofun.ai',
			windowRef,
			sendRuntimeMessage: async (message) => {
				runtimeMessages.push(message)
				return { success: true, tabs: [] }
			},
			postPageResponse: (message) => pageResponses.push(message),
		})
		const data = {
			channel: 'PAGE_AGENT_EXT_REQUEST',
			id: 10,
			action: 'DISCORD_SCAN_V1',
			payload: { tabScope: 'all-windows' },
		}

		await handler({ source: {}, origin: 'https://indofun.ai', data })
		await handler({ source: windowRef, origin: 'https://evil.example', data })

		expect(runtimeMessages).toEqual([])
		expect(pageResponses).toEqual([])
	})

	it('rejects unknown input fields and nested case-insensitive sensitive keys without forwarding', async () => {
		const windowRef = {}
		const runtimeMessages: unknown[] = []
		const pageResponses: any[] = []
		const handler = createDiscordBridgeContentMessageHandler({
			href: 'https://indofun.ai/page-agent',
			origin: 'https://indofun.ai',
			windowRef,
			sendRuntimeMessage: async (message) => {
				runtimeMessages.push(message)
				return { success: true, tabs: [] }
			},
			postPageResponse: (message) => pageResponses.push(message),
		})

		for (const [id, payload] of [
			[1, { tabScope: 'all-windows', extra: true }],
			[2, { tabScope: 'all-windows', metadata: { Authorization: 'secret' } }],
			[3, { tabScope: 'all-windows', nested: { userEMAIL: 'private@example.test' } }],
		]) {
			await handler({
				source: windowRef,
				origin: 'https://indofun.ai',
				data: {
					channel: 'PAGE_AGENT_EXT_REQUEST',
					id,
					action: 'DISCORD_SCAN_V1',
					payload,
				},
			})
		}

		expect(runtimeMessages).toEqual([])
		expect(pageResponses).toHaveLength(3)
		expect(
			pageResponses.every((response) => response.errorCode === 'DISCORD_BRIDGE_INVALID_REQUEST')
		).toBe(true)
	})

	it('rejects scan responses with unknown or sensitive fields instead of exposing them to the page', async () => {
		const windowRef = {}
		const pageResponses: any[] = []
		const handler = createDiscordBridgeContentMessageHandler({
			href: 'https://indofun.ai/page-agent',
			origin: 'https://indofun.ai',
			windowRef,
			sendRuntimeMessage: async () => ({
				success: true,
				tabs: [{ ...SCAN_RESULT, profile: { CoOkIe: 'secret' } }],
			}),
			postPageResponse: (message) => pageResponses.push(message),
		})

		await handler({
			source: windowRef,
			origin: 'https://indofun.ai',
			data: {
				channel: 'PAGE_AGENT_EXT_REQUEST',
				id: 11,
				action: 'DISCORD_SCAN_V1',
				payload: { tabScope: 'current-window' },
			},
		})

		expect(pageResponses).toEqual([
			{
				channel: 'PAGE_AGENT_EXT_RESPONSE',
				id: 11,
				action: 'DISCORD_SCAN_V1_RESULT',
				errorCode: 'DISCORD_BRIDGE_INVALID_RESPONSE',
			},
		])
	})
})
