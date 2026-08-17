import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import {
	authorizePageBridgeOrigin,
	createDiscordBridgeContentMessageHandler,
	isDiscordBridgeAction,
	shouldExposePageBridge,
} from './pageBridgeAuth'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

describe('content script page bridge authorization', () => {
	it('lets the dedicated Discord bridge own only its exact action allowlist', () => {
		for (const action of [
			'DISCORD_SCAN_V1',
			'DISCORD_SNAPSHOT_V1',
			'DISCORD_TARGET_V1',
			'DISCORD_TARGET_CLEAR_V1',
			'DISCORD_CONFIRM_V1',
			'DISCORD_REJECT_V1',
		]) {
			expect(isDiscordBridgeAction(action)).toBe(true)
		}
		expect(isDiscordBridgeAction('DISCORD_SCAN_V2')).toBe(false)
		expect(isDiscordBridgeAction('execute')).toBe(false)
	})

	it('keeps Discord actions out of the legacy page-action warning branch', () => {
		const contentSource = fs.readFileSync(
			path.resolve(__dirname, '../entrypoints/content.ts'),
			'utf8'
		)
		expect(contentSource).toContain('if (isDiscordBridgeAction(action)) break')
	})

	it('never forwards Discord bridge messages for an untrusted page origin', async () => {
		const windowRef = {}
		const runtimeMessages: unknown[] = []
		const pageResponses: unknown[] = []
		const handler = createDiscordBridgeContentMessageHandler({
			href: 'https://discord.com/channels/1/2',
			origin: 'https://discord.com',
			windowRef,
			sendRuntimeMessage: async (message) => {
				runtimeMessages.push(message)
				return { success: true, tabs: [] }
			},
			postPageResponse: (message) => pageResponses.push(message),
		})

		await handler({
			source: windowRef,
			origin: 'https://discord.com',
			data: {
				channel: 'PAGE_AGENT_EXT_REQUEST',
				id: 1,
				action: 'DISCORD_SCAN_V1',
				payload: { tabScope: 'all-windows' },
			},
		})

		expect(runtimeMessages).toEqual([])
		expect(pageResponses).toEqual([])
	})

	it.each(['https://discord.com/channels/1/2', 'https://example.com/'])(
		'rejects %s before either token storage reader runs',
		async (href) => {
			let extensionReads = 0
			let pageReads = 0

			await expect(
				authorizePageBridgeOrigin({
					href,
					readExtensionToken: async () => {
						extensionReads += 1
						throw new Error('extension storage must not be read')
					},
					readPageToken: () => {
						pageReads += 1
						throw new Error('page storage must not be read')
					},
				})
			).resolves.toBe(false)
			expect(extensionReads).toBe(0)
			expect(pageReads).toBe(0)
		}
	)

	it('keeps trusted AIGC page token authorization functional', async () => {
		let extensionReads = 0
		let pageReads = 0

		await expect(
			authorizePageBridgeOrigin({
				href: 'https://indofun.ai/page-agent',
				readExtensionToken: async () => {
					extensionReads += 1
					return 'trusted-token'
				},
				readPageToken: () => {
					pageReads += 1
					return 'trusted-token'
				},
			})
		).resolves.toBe(true)
		expect(extensionReads).toBe(1)
		expect(pageReads).toBe(1)
	})

	it.each([
		'http://indofun.ai/page-agent',
		'http://indofun.ai:3333/page-agent',
		'http://www.indofun.ai/page-agent',
		'http://api.indofun.ai/page-agent',
	])('rejects cleartext production origin %s before reading either token', async (href) => {
		let reads = 0
		await expect(
			authorizePageBridgeOrigin({
				href,
				readExtensionToken: async () => {
					reads += 1
					return 'secret'
				},
				readPageToken: () => {
					reads += 1
					return 'secret'
				},
			})
		).resolves.toBe(false)
		expect(reads).toBe(0)
	})

	it('keeps both real entrypoint token reads inside the origin-gated helper callbacks', () => {
		const contentPath = path.resolve(__dirname, '../entrypoints/content.ts')
		const source = fs.readFileSync(contentPath, 'utf8')
		const sourceFile = ts.createSourceFile(
			contentPath,
			source,
			ts.ScriptTarget.Latest,
			true,
			ts.ScriptKind.TS
		)
		let gateCall: ts.CallExpression | null = null
		const tokenReads: ts.CallExpression[] = []
		function visit(node: ts.Node) {
			if (ts.isCallExpression(node)) {
				if (node.expression.getText(sourceFile) === 'authorizePageBridgeOrigin') gateCall = node
				if (
					/storageLocal\.get|localStorage\.getItem/.test(node.expression.getText(sourceFile)) &&
					node.arguments[0]?.getText(sourceFile).includes('PageAgentExtUserAuthToken')
				) {
					tokenReads.push(node)
				}
			}
			ts.forEachChild(node, visit)
		}
		visit(sourceFile)

		const resolvedGateCall = gateCall as ts.CallExpression | null
		expect(resolvedGateCall).not.toBeNull()
		if (!resolvedGateCall) throw new Error('authorizePageBridgeOrigin call not found')
		const gateObject = resolvedGateCall.arguments[0]
		expect(gateObject && ts.isObjectLiteralExpression(gateObject)).toBe(true)
		expect(tokenReads).toHaveLength(2)
		for (const read of tokenReads) {
			expect(read.pos).toBeGreaterThanOrEqual(resolvedGateCall.pos)
			expect(read.end).toBeLessThanOrEqual(resolvedGateCall.end)
		}
	})

	it('allows trusted Indofun AIGC origins without manual token pairing', () => {
		expect(
			shouldExposePageBridge({
				href: 'http://127.0.0.1:4800/',
				extensionToken: 'extension-token',
				pageToken: '',
			})
		).toBe(true)
		expect(
			shouldExposePageBridge({
				href: 'http://localhost:4800/',
				extensionToken: 'extension-token',
				pageToken: null,
			})
		).toBe(true)
		expect(
			shouldExposePageBridge({
				href: 'http://[::1]:4800/',
				extensionToken: 'extension-token',
				pageToken: null,
			})
		).toBe(true)
		expect(
			shouldExposePageBridge({
				href: 'https://indofun.ai/',
				extensionToken: 'extension-token',
				pageToken: null,
			})
		).toBe(true)
		expect(
			shouldExposePageBridge({
				href: 'http://indofun.ai/',
				extensionToken: 'extension-token',
				pageToken: 'extension-token',
			})
		).toBe(false)
		expect(
			shouldExposePageBridge({
				href: 'https://indofun.ai:3333/',
				extensionToken: 'extension-token',
				pageToken: null,
			})
		).toBe(true)
		expect(
			shouldExposePageBridge({
				href: 'https://www.indofun.ai/',
				extensionToken: 'extension-token',
				pageToken: null,
			})
		).toBe(true)
		expect(
			shouldExposePageBridge({
				href: 'https://api.indofun.ai/',
				extensionToken: 'extension-token',
				pageToken: null,
			})
		).toBe(true)
		expect(
			shouldExposePageBridge({
				href: 'https://aigc.indofun.ai/',
				extensionToken: 'extension-token',
				pageToken: null,
			})
		).toBe(false)
		expect(
			shouldExposePageBridge({
				href: 'https://staging.aigc.indofun.ai/',
				extensionToken: 'extension-token',
				pageToken: null,
			})
		).toBe(false)
		expect(
			shouldExposePageBridge({
				href: 'https://aigc.indofun.com/',
				extensionToken: 'extension-token',
				pageToken: null,
			})
		).toBe(false)
		expect(
			shouldExposePageBridge({
				href: 'https://other.indofun.com/',
				extensionToken: 'extension-token',
				pageToken: null,
			})
		).toBe(false)
	})

	it('allows only the exact HTTPS dev platform origin without manual token pairing', () => {
		expect(
			shouldExposePageBridge({
				href: 'https://dev.indofun.ai/page-agent?source=extension#discord',
				extensionToken: null,
				pageToken: null,
			})
		).toBe(true)

		for (const href of [
			'http://dev.indofun.ai/page-agent',
			'https://dev.indofun.ai:8443/page-agent',
			'https://dev.indofun.ai.example.com/page-agent',
		]) {
			expect(
				shouldExposePageBridge({
					href,
					extensionToken: null,
					pageToken: null,
				})
			).toBe(false)
		}
	})

	it('keeps token pairing for non-trusted pages', () => {
		expect(
			shouldExposePageBridge({
				href: 'https://example.com/',
				extensionToken: 'extension-token',
				pageToken: 'extension-token',
			})
		).toBe(true)
		expect(
			shouldExposePageBridge({
				href: 'https://example.com/',
				extensionToken: 'extension-token',
				pageToken: '',
			})
		).toBe(false)
	})
})
