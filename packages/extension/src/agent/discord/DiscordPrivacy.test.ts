import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildPageAgentExecuteConfig } from '../pageBridgeAuth'
import { DiscordConfirmationGate, type DiscordRiskyActionInput } from './DiscordConfirmationGate'
import { scanDiscordTabs } from './DiscordTabs.background'
import type { DiscordBrowserApi, DiscordDomObservation } from './types'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SECRET =
	'private-body access-token refresh-token client-secret Cookie Authorization private@example.test'
const SECRET_PATTERN =
	/private-body|access[-_ ]?token|refresh[-_ ]?token|client[-_ ]?secret|cookie|authorization|private@example\.test/i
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

const observation: DiscordDomObservation = {
	adapterVersion: 'discord-dom-v1',
	avatarUrl: null,
	channelName: 'general',
	displayName: 'Visible User',
	guildName: 'Guild',
	loginState: 'logged-in',
	observedAt: '2026-08-14T06:00:00.000Z',
	origin: 'https://discord.com',
	pageType: 'channel',
	safePath: '/app/channel',
	scanStatus: 'ready',
	username: 'visible.user',
}

const riskyAction = (content = SECRET): DiscordRiskyActionInput => ({
	taskId: 'task-1',
	connectionId: 'connection-1',
	tabId: 11,
	actionType: 'send_message',
	targetSummary: '#general composer',
	contentSummary: 'private content',
	content,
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
				sendMessage: vi.fn(async (tabId: number) =>
					tabId === 11
						? observation
						: { ...observation, email: 'private@example.test', authorization: SECRET }
				),
			},
		} as unknown as DiscordBrowserApi

		const results = await scanDiscordTabs(api, 'all-windows')
		expect(results.map(({ tabId, windowId }) => ({ tabId, windowId }))).toEqual([
			{ tabId: 11, windowId: 1 },
			{ tabId: 21, windowId: 2 },
		])
		for (const result of results) expect(Object.keys(result).sort()).toEqual(RESULT_KEYS)
		expect(results[1].scanStatus).toBe('unsupported')
		expect(JSON.stringify(results)).not.toMatch(SECRET_PATTERN)
	})

	it('never sends OAuth email or credentials into extension execute config', () => {
		const config = buildPageAgentExecuteConfig({
			baseURL: '/api/page-agent/llm-proxy',
			model: 'server-configured',
			discordConnectionId: 'connection-1',
			targetTabId: 11,
			email: 'private@example.test',
			accessToken: 'access-token',
			refreshToken: 'refresh-token',
			clientSecret: 'client-secret',
			Cookie: 'Cookie',
			Authorization: 'Authorization',
		})
		expect(config).toMatchObject({ discordConnectionId: 'connection-1', targetTabId: 11 })
		expect(JSON.stringify(config)).not.toMatch(SECRET_PATTERN)
	})

	it('approve, reject and timeout keep full content ephemeral and out of console, logger and storage', async () => {
		vi.useFakeTimers()
		const consoleWrites: unknown[] = []
		for (const method of ['log', 'info', 'warn', 'error'] as const) {
			vi.spyOn(console, method).mockImplementation((...values) => {
				consoleWrites.push(values)
			})
		}

		const approved = new DiscordConfirmationGate({ createId: () => 'approve' })
		approved.prepare(riskyAction())
		const approval = approved.waitForDecision(riskyAction())
		approved.resolve({ confirmationId: 'approve', decision: 'approve' })
		await expect(approval).resolves.toBeUndefined()
		approved.consume(riskyAction())

		const rejected = new DiscordConfirmationGate({ createId: () => 'reject' })
		rejected.prepare(riskyAction())
		const rejection = rejected.waitForDecision(riskyAction())
		const rejectedResult = expect(rejection).rejects.toMatchObject({
			code: 'PAGE_AGENT_CONFIRMATION_REJECTED',
		})
		rejected.resolve({ confirmationId: 'reject', decision: 'reject' })
		await rejectedResult

		const expired = new DiscordConfirmationGate({ createId: () => 'timeout', ttlMs: 25 })
		expired.prepare(riskyAction())
		const timeout = expired.waitForDecision(riskyAction())
		const timeoutResult = expect(timeout).rejects.toMatchObject({
			code: 'PAGE_AGENT_CONFIRMATION_EXPIRED',
		})
		await vi.advanceTimersByTimeAsync(25)
		await timeoutResult

		expect(JSON.stringify(consoleWrites)).not.toMatch(SECRET_PATTERN)
		expect(approved.current()).toBeNull()
		expect(rejected.current()).toBeNull()
		expect(expired.current()).toBeNull()
	})

	it('writes a sensitive finished session through the real DB adapter only after structural redaction', async () => {
		const persisted: unknown[] = []
		vi.doMock('idb', () => ({
			openDB: vi.fn(async () => ({
				put: vi.fn(async (_store: string, value: unknown) => {
					persisted.push(value)
				}),
			})),
		}))
		const { PERSISTED_TASK_REDACTION, saveSession } = await import('../../lib/db')
		const record = await saveSession({
			task: `send ${SECRET} to Discord`,
			sensitive: true,
			status: 'stopped',
			history: [
				{
					type: 'step',
					stepIndex: 0,
					reflection: { memory: SECRET },
					action: { name: 'input_text', input: { text: SECRET }, output: SECRET },
					usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
					rawRequest: { body: SECRET },
					rawResponse: { body: SECRET },
				},
			] as any,
		})

		expect(persisted).toHaveLength(1)
		expect(persisted[0]).toEqual(record)
		expect(record.task).toBe(PERSISTED_TASK_REDACTION)
		expect(record.requiresReentry).toBe(true)
		expect(JSON.stringify(persisted)).not.toMatch(SECRET_PATTERN)
	})

	it('real getBrowserState never passes visible page content to a console alias', async () => {
		vi.resetModules()
		const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
		vi.stubGlobal('chrome', {
			runtime: {
				sendMessage: vi.fn(async () => ({
					url: 'https://discord.com/channels/1/2',
					title: 'Discord',
					header: '',
					content: SECRET,
					footer: '',
				})),
			},
		})
		const { RemotePageController } = await import('../RemotePageController')
		const controller = new RemotePageController({
			currentTabId: 11,
			getTabInfo: vi.fn(async () => ({
				url: 'https://discord.com/channels/1/2',
				title: 'Discord',
			})),
			summarizeTabs: vi.fn(async () => 'one safe tab'),
		} as any)

		const state = await controller.getBrowserState()
		expect(state.content).toBe(SECRET)
		expect(JSON.stringify(debug.mock.calls)).not.toMatch(SECRET_PATTERN)
	})

	it('AST privacy sentinel covers every Task 8-11 bridge, execution, UI and persistence sink', () => {
		const files = [
			'../pageBridgeAuth.ts',
			'../MultiPageAgent.ts',
			'../RemotePageController.ts',
			'../RemotePageController.content.ts',
			'../RemotePageController.background.ts',
			'../useAgent.ts',
			'../../entrypoints/content.ts',
			'../../entrypoints/background.ts',
			'../../entrypoints/sidepanel/App.tsx',
			'../../lib/db.ts',
			'DiscordTabs.background.ts',
			'DiscordDomAdapter.ts',
			'DiscordConversationReader.ts',
			'DiscordConversationContentHandler.ts',
			'DiscordUrlPolicy.ts',
			'DiscordConfirmationGate.ts',
			'DiscordMessageSender.ts',
		]
		const sources = files.map((file) => ({
			file,
			source: fs.readFileSync(path.resolve(__dirname, file), 'utf8'),
		}))
		const source = sources.map(({ source: value }) => value).join('\n')
		expect(source).not.toMatch(/chrome\.(?:cookies|identity)|browser\.(?:cookies|identity)/)

		const forbiddenIdentifiers =
			/^(?:content|fullContent|email|token|accessToken|refreshToken|clientSecret|cookie|authorization|currentTask|history|body)$/i
		for (const { file, source: value } of sources) {
			const tree = ts.createSourceFile(
				file,
				value,
				ts.ScriptTarget.Latest,
				true,
				file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
			)
			const consoleAliases = new Set<string>()
			const findAliases = (node: ts.Node) => {
				if (
					ts.isVariableDeclaration(node) &&
					ts.isIdentifier(node.name) &&
					node.initializer &&
					ts.isCallExpression(node.initializer) &&
					ts.isPropertyAccessExpression(node.initializer.expression) &&
					node.initializer.expression.name.text === 'bind' &&
					ts.isPropertyAccessExpression(node.initializer.expression.expression) &&
					node.initializer.expression.expression.expression.getText(tree) === 'console'
				)
					consoleAliases.add(node.name.text)
				ts.forEachChild(node, findAliases)
			}
			findAliases(tree)
			const inspect = (node: ts.Node) => {
				if (ts.isCallExpression(node)) {
					const isAlias =
						ts.isIdentifier(node.expression) && consoleAliases.has(node.expression.text)
					const owner = ts.isPropertyAccessExpression(node.expression)
						? node.expression.expression.getText(tree)
						: ''
					const method = ts.isPropertyAccessExpression(node.expression)
						? node.expression.name.text
						: ''
					const isConsole =
						isAlias ||
						(owner === 'console' && ['log', 'info', 'warn', 'error', 'debug'].includes(method))
					const isStorageWrite = /storage\.(?:local|sync)$/.test(owner) && method === 'set'
					if (isConsole || isStorageWrite) {
						const leaked = node.arguments.some((argument) => {
							let found = false
							const visitArgument = (child: ts.Node) => {
								if (
									ts.isIdentifier(child) &&
									(forbiddenIdentifiers.test(child.text) ||
										/^(?:browserState|payload)$/.test(child.text))
								)
									found = true
								if (!found) ts.forEachChild(child, visitArgument)
							}
							visitArgument(argument)
							return found
						})
						expect(leaked, `${file}: ${node.getText(tree)}`).toBe(false)
					}
				}
				ts.forEachChild(node, inspect)
			}
			inspect(tree)
		}
	})
})
