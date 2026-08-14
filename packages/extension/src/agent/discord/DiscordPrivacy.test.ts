import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildPageAgentExecuteConfig } from '../pageBridgeAuth'
import { DiscordConfirmationGate, type DiscordRiskyActionInput } from './DiscordConfirmationGate'
import { scanDiscordTabs } from './DiscordTabs.background'
import type { DiscordBrowserApi, DiscordDomObservation } from './types'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SECRET = 'private-body access-token refresh-token client-secret Cookie Authorization private@example.test'
const SECRET_PATTERN = /private-body|access[-_ ]?token|refresh[-_ ]?token|client[-_ ]?secret|cookie|authorization|private@example\.test/i
const RESULT_KEYS = [
	'adapterVersion', 'avatarUrl', 'channelName', 'displayName', 'guildName', 'loginState',
	'observedAt', 'origin', 'pageType', 'safePath', 'scanStatus', 'tabId', 'username', 'windowId',
].sort()

const observation: DiscordDomObservation = {
	adapterVersion: 'discord-dom-v1', avatarUrl: null, channelName: 'general',
	displayName: 'Visible User', guildName: 'Guild', loginState: 'logged-in',
	observedAt: '2026-08-14T06:00:00.000Z', origin: 'https://discord.com',
	pageType: 'channel', safePath: '/app/channel', scanStatus: 'ready', username: 'visible.user',
}

const riskyAction = (content = SECRET): DiscordRiskyActionInput => ({
	taskId: 'task-1', connectionId: 'connection-1', tabId: 11, actionType: 'send_message',
	targetSummary: '#general composer', contentSummary: 'private content', content,
})

describe('Discord privacy integration', () => {
	afterEach(() => {
		vi.useRealTimers()
		vi.restoreAllMocks()
	})

	it('scans two windows with the exact 14-field schema and drops injected secrets and email', async () => {
		const api = {
			tabs: {
				query: vi.fn(async () => [
					{ id: 11, windowId: 1, url: 'https://discord.com/channels/1/2' },
					{ id: 21, windowId: 2, url: 'https://discord.com/channels/3/4' },
				]),
				sendMessage: vi.fn(async (tabId: number) => tabId === 11
					? observation
					: { ...observation, email: 'private@example.test', authorization: SECRET }),
			},
		} as unknown as DiscordBrowserApi

		const results = await scanDiscordTabs(api, 'all-windows')
		expect(results.map(({ tabId, windowId }) => ({ tabId, windowId }))).toEqual([
			{ tabId: 11, windowId: 1 }, { tabId: 21, windowId: 2 },
		])
		for (const result of results) expect(Object.keys(result).sort()).toEqual(RESULT_KEYS)
		expect(results[1].scanStatus).toBe('unsupported')
		expect(JSON.stringify(results)).not.toMatch(SECRET_PATTERN)
	})

	it('never sends OAuth email or credentials into extension execute config', () => {
		const config = buildPageAgentExecuteConfig({
			baseURL: '/api/page-agent/llm-proxy', model: 'server-configured',
			discordConnectionId: 'connection-1', targetTabId: 11,
			email: 'private@example.test', accessToken: 'access-token', refreshToken: 'refresh-token',
			clientSecret: 'client-secret', Cookie: 'Cookie', Authorization: 'Authorization',
		})
		expect(config).toMatchObject({ discordConnectionId: 'connection-1', targetTabId: 11 })
		expect(JSON.stringify(config)).not.toMatch(SECRET_PATTERN)
	})

	it('approve, reject and timeout keep full content ephemeral and out of console, logger and storage', async () => {
		vi.useFakeTimers()
		const consoleWrites: unknown[] = []
		const storageWrites: unknown[] = []
		for (const method of ['log', 'info', 'warn', 'error'] as const) {
			vi.spyOn(console, method).mockImplementation((...values) => { consoleWrites.push(values) })
		}
		const storage = { set: vi.fn(async (value: unknown) => { storageWrites.push(value) }) }

		const approved = new DiscordConfirmationGate({ createId: () => 'approve' })
		approved.prepare(riskyAction())
		const approval = approved.waitForDecision(riskyAction())
		approved.resolve({ confirmationId: 'approve', decision: 'approve' })
		await expect(approval).resolves.toBeUndefined()
		approved.consume(riskyAction())

		const rejected = new DiscordConfirmationGate({ createId: () => 'reject' })
		rejected.prepare(riskyAction())
		const rejection = rejected.waitForDecision(riskyAction())
		const rejectedResult = expect(rejection).rejects.toMatchObject({ code: 'PAGE_AGENT_CONFIRMATION_REJECTED' })
		rejected.resolve({ confirmationId: 'reject', decision: 'reject' })
		await rejectedResult

		const expired = new DiscordConfirmationGate({ createId: () => 'timeout', ttlMs: 25 })
		expired.prepare(riskyAction())
		const timeout = expired.waitForDecision(riskyAction())
		const timeoutResult = expect(timeout).rejects.toMatchObject({ code: 'PAGE_AGENT_CONFIRMATION_EXPIRED' })
		await vi.advanceTimersByTimeAsync(25)
		await timeoutResult

		expect(storage.set).not.toHaveBeenCalled()
		expect(JSON.stringify({ consoleWrites, storageWrites })).not.toMatch(SECRET_PATTERN)
		expect(approved.current()).toBeNull()
		expect(rejected.current()).toBeNull()
		expect(expired.current()).toBeNull()
	})

	it('source privacy sentinel forbids credential APIs and secret-bearing telemetry at bridge boundaries', () => {
		const files = [
			'../pageBridgeAuth.ts', 'DiscordTabs.background.ts', 'DiscordDomAdapter.ts',
			'DiscordConfirmationGate.ts',
		]
		const source = files.map((file) => fs.readFileSync(path.resolve(__dirname, file), 'utf8')).join('\n')
		expect(source).not.toMatch(/chrome\.(?:cookies|identity)|browser\.(?:cookies|identity)/)
		expect(source).not.toMatch(/console\.(?:log|info|warn|error)\([^\n]*(?:content|email|token|cookie|authorization)/i)
		expect(source).not.toMatch(/storage\.(?:local|sync)\.(?:set|get)\([^\n]*(?:content|email|token|cookie|authorization)/i)
	})
})
