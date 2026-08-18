import { describe, expect, it, vi } from 'vitest'

import { createPlatformBridgeContentHandler } from './platformBridge.content'
import { DiscordConfirmationGate } from './discord/DiscordConfirmationGate'

class FakeWindow {
	posted: unknown[] = []
	postMessage(message: unknown) { this.posted.push(message) }
}

function request(action: string, requestId: string, payload: unknown = {}) {
	return {
		source: null,
		origin: 'https://dev.indofun.ai',
		data: {
			channel: 'PAGE_AGENT_EXT_V2_REQUEST', protocolVersion: 2,
			bridgeSessionId: 'session-1', clientInstanceId: 'client-1',
			requestId, operationId: `op-${requestId}-${action}`, action, payload,
		},
	} as { source: unknown; origin: string; data: Record<string, unknown> }
}

describe('isolated content platform bridge v2', () => {
	it('acquires the global lease, ACKs before execution, heartbeats, and finalizes', async () => {
		const windowRef = new FakeWindow()
		let resolveExecution!: (value: unknown) => void
		const executeTask = vi.fn(() => new Promise((resolve) => { resolveExecution = resolve }))
		const runtimeMessages: unknown[] = []
		const sendRuntimeMessage = vi.fn(async (message: any) => {
			runtimeMessages.push(message)
			if (message.type === 'PAGE_AGENT_BRIDGE_SESSION_VALIDATE_V2') return { ok: true }
			if (message.type === 'PAGE_AGENT_TASK_LEASE_ACQUIRE_V2') return { acquired: true, duplicate: false }
			return { ok: true }
		})
		const handler = createPlatformBridgeContentHandler({
			windowRef: windowRef as unknown as Window,
			origin: 'https://dev.indofun.ai', sendRuntimeMessage, executeTask,
			stopTask: vi.fn(), saveAppearance: vi.fn(async () => undefined),
			setInterval: vi.fn(() => 7), clearInterval: vi.fn(),
		})
		const event = request('execute', 'request-1', {
			task: 'read title', config: { baseURL: '/api', model: 'gpt' },
		})
		event.source = windowRef
		const running = handler(event as unknown as MessageEvent)
		await vi.waitFor(() => expect(windowRef.posted).toHaveLength(1))
		expect(windowRef.posted[0]).toMatchObject({ action: 'ack', requestId: 'request-1' })
		expect(executeTask).toHaveBeenCalledTimes(1)
		resolveExecution({ answer: 'ok' })
		await running
		expect(windowRef.posted.at(-1)).toMatchObject({ action: 'result', payload: { answer: 'ok' } })
		expect(runtimeMessages).toContainEqual({ type: 'PAGE_AGENT_TASK_FINALIZE_V2', requestId: 'request-1', state: 'completed' })
	})

	it('returns reconciled running for a duplicate and fails closed on a busy lease', async () => {
		const windowRef = new FakeWindow()
		const sendRuntimeMessage = vi.fn(async (message: any) => {
			if (message.type === 'PAGE_AGENT_BRIDGE_SESSION_VALIDATE_V2') return { ok: true }
			if (message.requestId === 'request-1') return { acquired: true, duplicate: true }
			return { acquired: false, duplicate: false }
		})
		const handler = createPlatformBridgeContentHandler({
			windowRef: windowRef as unknown as Window,
			origin: 'https://dev.indofun.ai', sendRuntimeMessage,
			executeTask: vi.fn(), stopTask: vi.fn(),
			saveAppearance: vi.fn(async () => undefined),
		})
		for (const requestId of ['request-1', 'request-2']) {
			const event = request('execute', requestId, { task: 'read title', config: { baseURL: '/api', model: 'gpt' } })
			event.source = windowRef
			await handler(event as unknown as MessageEvent)
		}
		expect(windowRef.posted[0]).toMatchObject({
			action: 'result', payload: { state: 'running', duplicate: true, reconciled: true },
		})
		expect(windowRef.posted[1]).toMatchObject({ action: 'error', errorCode: 'PAGE_AGENT_BUSY' })
	})

	it('rejects an unsigned session before lease or task execution', async () => {
		const windowRef = new FakeWindow()
		const sendRuntimeMessage = vi.fn(async () => ({
			ok: false, errorCode: 'PAGE_AGENT_BRIDGE_SESSION_STALE',
		}))
		const executeTask = vi.fn()
		const handler = createPlatformBridgeContentHandler({
			windowRef: windowRef as unknown as Window,
			origin: 'https://dev.indofun.ai', sendRuntimeMessage, executeTask,
			stopTask: vi.fn(), saveAppearance: vi.fn(async () => undefined),
		})
		const event = request('ping', 'bridge-ping-1')
		event.source = windowRef
		await handler(event as unknown as MessageEvent)
		expect(windowRef.posted[0]).toMatchObject({
			action: 'error', errorCode: 'PAGE_AGENT_BRIDGE_SESSION_STALE',
		})
		expect(executeTask).not.toHaveBeenCalled()
	})

	it('returns terminal reconciliation without replaying a completed request', async () => {
		const windowRef = new FakeWindow()
		const sendRuntimeMessage = vi.fn(async (message: any) => {
			if (message.type === 'PAGE_AGENT_BRIDGE_SESSION_VALIDATE_V2') return { ok: true }
			return { acquired: false, duplicate: true, terminalState: 'completed', lease: null }
		})
		const executeTask = vi.fn()
		const handler = createPlatformBridgeContentHandler({
			windowRef: windowRef as unknown as Window,
			origin: 'https://dev.indofun.ai', sendRuntimeMessage, executeTask,
			stopTask: vi.fn(), saveAppearance: vi.fn(async () => undefined),
		})
		const event = request('execute', 'request-1', {
			task: 'read title', config: { baseURL: '/api', model: 'gpt' },
		})
		event.source = windowRef
		await handler(event as unknown as MessageEvent)
		expect(windowRef.posted[0]).toMatchObject({
			action: 'result',
			payload: { state: 'completed', duplicate: true, reconciled: true },
		})
		expect(executeTask).not.toHaveBeenCalled()
	})

	it('routes exact Discord chat reads to the trusted background and unwraps snapshots', async () => {
		const windowRef = new FakeWindow()
		const runtimeMessages: any[] = []
		const sendRuntimeMessage = vi.fn(async (message: any) => {
			runtimeMessages.push(message)
			if (message.type === 'PAGE_AGENT_BRIDGE_SESSION_VALIDATE_V2') return { ok: true }
			if (message.type === 'DISCORD_SESSIONS_SCAN_V1') return {
				success: true, snapshot: { generation: 7, directMessages: [], channels: [] },
			}
			if (message.type === 'DISCORD_CONVERSATION_READ_V1') return {
				success: true, snapshot: { generation: 8, targetRef: 'dm_opaque', messages: [] },
			}
			return { ok: true }
		})
		const handler = createPlatformBridgeContentHandler({
			windowRef: windowRef as unknown as Window,
			origin: 'https://dev.indofun.ai', sendRuntimeMessage,
			executeTask: vi.fn(), stopTask: vi.fn(), saveAppearance: vi.fn(async () => undefined),
		})

		const sessionsEvent = request('scanDiscordSessions', 'discord-sessions-1', {
			connectionId: 'oauth-1', tabId: 42, generation: 7,
		})
		sessionsEvent.source = windowRef
		await handler(sessionsEvent as unknown as MessageEvent)
		expect(runtimeMessages.at(-1)).toEqual({ type: 'DISCORD_SESSIONS_SCAN_V1', tabId: 42, generation: 7 })
		expect(windowRef.posted.at(-1)).toMatchObject({
			action: 'result', payload: { generation: 7, directMessages: [], channels: [] },
		})

		const conversationEvent = request('readDiscordConversation', 'discord-conversation-1', {
			tabId: 42, targetRef: 'dm_opaque', generation: 8, limit: 20, maxChars: 8000,
		})
		conversationEvent.source = windowRef
		await handler(conversationEvent as unknown as MessageEvent)
		expect(runtimeMessages.at(-1)).toEqual({
			type: 'DISCORD_CONVERSATION_READ_V1', tabId: 42, targetRef: 'dm_opaque',
			generation: 8, limit: 20, maxChars: 8000,
		})
		expect(windowRef.posted.at(-1)).toMatchObject({
			action: 'result', payload: { generation: 8, targetRef: 'dm_opaque', messages: [] },
		})
	})

	it('fails closed on malformed Discord chat requests and stable background errors', async () => {
		const windowRef = new FakeWindow()
		const sendRuntimeMessage = vi.fn(async (message: any) => {
			if (message.type === 'PAGE_AGENT_BRIDGE_SESSION_VALIDATE_V2') return { ok: true }
			return { success: false, error: 'DISCORD_CONVERSATION_TARGET_STALE' }
		})
		const handler = createPlatformBridgeContentHandler({
			windowRef: windowRef as unknown as Window,
			origin: 'https://dev.indofun.ai', sendRuntimeMessage,
			executeTask: vi.fn(), stopTask: vi.fn(), saveAppearance: vi.fn(async () => undefined),
		})

		const malformed = request('scanDiscordSessions', 'discord-sessions-bad', {
			connectionId: 'oauth-1', tabId: 42, generation: 7, extra: true,
		})
		malformed.source = windowRef
		await handler(malformed as unknown as MessageEvent)
		expect(windowRef.posted.at(-1)).toMatchObject({ action: 'error', errorCode: 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE' })
		expect(sendRuntimeMessage).toHaveBeenCalledTimes(1)

		const stale = request('readDiscordConversation', 'discord-conversation-stale', {
			tabId: 42, targetRef: 'dm_opaque', generation: 8, limit: 20, maxChars: 8000,
		})
		stale.source = windowRef
		await handler(stale as unknown as MessageEvent)
		expect(windowRef.posted.at(-1)).toMatchObject({ action: 'error', errorCode: 'DISCORD_CONVERSATION_TARGET_STALE' })
	})

	it('binds an exact draft to one approval before the Discord send router is reached', async () => {
		const windowRef = new FakeWindow()
		const runtimeMessages: any[] = []
		const sendRuntimeMessage = vi.fn(async (message: any) => {
			runtimeMessages.push(message)
			if (message.type === 'PAGE_AGENT_BRIDGE_SESSION_VALIDATE_V2') return { ok: true }
			if (message.type === 'DISCORD_DIRECT_MESSAGE_PREPARE_V1') {
				return { success: true, targetSummary: 'Friend' }
			}
			if (message.type === 'DISCORD_CONFIRMATION_APPROVED_V1') return { success: true }
			if (message.type === 'DISCORD_DIRECT_MESSAGE_SEND_V1') {
				return { success: true, result: { status: 'sent', observedAt: '2026-08-18T03:00:00.000Z' } }
			}
			return { ok: true }
		})
		const handler = createPlatformBridgeContentHandler({
			windowRef: windowRef as unknown as Window,
			origin: 'https://dev.indofun.ai', sendRuntimeMessage,
			executeTask: vi.fn(), stopTask: vi.fn(), saveAppearance: vi.fn(async () => undefined),
			discordConfirmationGate: new DiscordConfirmationGate({
				now: () => 1_000, ttlMs: 60_000, createId: () => 'confirmation-1',
			}),
		})

		const prepare = request('prepareDiscordMessage', 'discord-prepare-1', {
			tabId: 42, targetRef: 'dm_opaque', conversationNonce: 'nonce_1', generation: 9,
			draft: 'exact draft',
		})
		prepare.source = windowRef
		await handler(prepare as unknown as MessageEvent)
		expect(windowRef.posted.at(-1)).toMatchObject({
			action: 'result',
			payload: {
				draft: 'exact draft',
				confirmation: { id: 'confirmation-1', content: 'exact draft', expiresAt: 61_000, targetLabel: 'Friend' },
			},
		})
		expect(runtimeMessages.filter(message => message.type === 'DISCORD_DIRECT_MESSAGE_SEND_V1')).toHaveLength(0)

		const approve = request('resolveDiscordMessageConfirmation', 'discord-resolve-1', {
			confirmationId: 'confirmation-1', decision: 'approve', generation: 10,
		})
		approve.source = windowRef
		await handler(approve as unknown as MessageEvent)
		expect(windowRef.posted.at(-1)).toMatchObject({
			action: 'result', payload: { status: 'sent', observedAt: '2026-08-18T03:00:00.000Z' },
		})
		const authorization = runtimeMessages.find(message => message.type === 'DISCORD_CONFIRMATION_APPROVED_V1')
		expect(authorization).toMatchObject({
			confirmationId: 'confirmation-1', tabId: 42, actionType: 'send_message',
			content: 'exact draft', bindingValue: 'nonce_1', targetRef: 'dm_opaque',
		})
		expect(runtimeMessages.filter(message => message.type === 'DISCORD_DIRECT_MESSAGE_SEND_V1')).toHaveLength(1)
		expect(runtimeMessages.filter(message => message.type !== 'PAGE_AGENT_BRIDGE_SESSION_VALIDATE_V2').map(
			message => message.type
		)).toEqual([
			'DISCORD_DIRECT_MESSAGE_PREPARE_V1',
			'DISCORD_DIRECT_MESSAGE_PREPARE_V1',
			'DISCORD_CONFIRMATION_APPROVED_V1',
			'DISCORD_DIRECT_MESSAGE_SEND_V1',
		])

		const replay = request('resolveDiscordMessageConfirmation', 'discord-resolve-2', {
			confirmationId: 'confirmation-1', decision: 'approve', generation: 11,
		})
		replay.source = windowRef
		await handler(replay as unknown as MessageEvent)
		expect(windowRef.posted.at(-1)).toMatchObject({ action: 'error', errorCode: 'PAGE_AGENT_CONFIRMATION_EXPIRED' })
		expect(runtimeMessages.filter(message => message.type === 'DISCORD_DIRECT_MESSAGE_SEND_V1')).toHaveLength(1)
	})

	it('rejects a confirmation id presented by a different bound client session', async () => {
		const windowRef = new FakeWindow()
		const runtimeMessages: any[] = []
		const sendRuntimeMessage = vi.fn(async (message: any) => {
			runtimeMessages.push(message)
			if (message.type === 'PAGE_AGENT_BRIDGE_SESSION_VALIDATE_V2') return { ok: true }
			if (message.type === 'DISCORD_DIRECT_MESSAGE_PREPARE_V1') return { success: true, targetSummary: 'Friend' }
			return { success: true }
		})
		const handler = createPlatformBridgeContentHandler({
			windowRef: windowRef as unknown as Window,
			origin: 'https://dev.indofun.ai', sendRuntimeMessage,
			executeTask: vi.fn(), stopTask: vi.fn(), saveAppearance: vi.fn(async () => undefined),
			discordConfirmationGate: new DiscordConfirmationGate({
				now: () => 1_000, ttlMs: 60_000, createId: () => 'confirmation-1',
			}),
		})
		const prepare = request('prepareDiscordMessage', 'discord-prepare-1', {
			tabId: 42, targetRef: 'dm_opaque', conversationNonce: 'nonce_1', generation: 9, draft: 'exact draft',
		})
		prepare.source = windowRef
		await handler(prepare as unknown as MessageEvent)

		const foreign = request('resolveDiscordMessageConfirmation', 'discord-resolve-foreign', {
			confirmationId: 'confirmation-1', decision: 'approve', generation: 10,
		})
		foreign.source = windowRef
		foreign.data.clientInstanceId = 'client-2'
		await handler(foreign as unknown as MessageEvent)
		expect(windowRef.posted.at(-1)).toMatchObject({ action: 'error', errorCode: 'PAGE_AGENT_CONFIRMATION_EXPIRED' })
		expect(runtimeMessages.filter(message => message.type === 'DISCORD_CONFIRMATION_APPROVED_V1')).toHaveLength(0)
		expect(runtimeMessages.filter(message => message.type === 'DISCORD_DIRECT_MESSAGE_SEND_V1')).toHaveLength(0)
	})
})
