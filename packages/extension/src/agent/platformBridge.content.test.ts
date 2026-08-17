import { describe, expect, it, vi } from 'vitest'

import { createPlatformBridgeContentHandler } from './platformBridge.content'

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
})
