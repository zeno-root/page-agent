import { describe, expect, it, vi } from 'vitest'

import { installPlatformBridgeMain } from './platformBridge.main'

class FakeWindow {
	listeners = new Set<(event: MessageEvent) => void>()
	posted: unknown[] = []
	addEventListener(type: string, listener: (event: MessageEvent) => void) {
		if (type === 'message') this.listeners.add(listener)
	}
	removeEventListener(type: string, listener: (event: MessageEvent) => void) {
		if (type === 'message') this.listeners.delete(listener)
	}
	postMessage(message: unknown) { this.posted.push(message) }
	emit(data: unknown) {
		for (const listener of this.listeners) listener({ source: this, origin: 'https://dev.indofun.ai', data } as unknown as MessageEvent)
	}
}

describe('main world platform bridge v2', () => {
	it('binds a session, emits execute ACK callbacks, and cleans the request on result', async () => {
		const windowRef = new FakeWindow()
		const factory = installPlatformBridgeMain(windowRef as unknown as Window, 'https://dev.indofun.ai', {
			setTimeout: vi.fn(() => 1),
			clearTimeout: vi.fn(),
		})
		const session = factory.bindSession({ bridgeSessionId: 'session-1', clientInstanceId: 'client-1' })
		const onStatusChange = vi.fn()
		const promise = session.execute({
			requestId: 'request-1', clientInstanceId: 'client-1', task: 'read title',
			config: { baseURL: '/api', model: 'gpt', onStatusChange },
		})
		const request = windowRef.posted[0] as Record<string, unknown>
		expect(request).toMatchObject({
			channel: 'PAGE_AGENT_EXT_V2_REQUEST', protocolVersion: 2,
			bridgeSessionId: 'session-1', requestId: 'request-1', action: 'execute',
		})
		expect(JSON.stringify(request)).not.toContain('onStatusChange')

		const operationId = request.operationId
		windowRef.emit({
			channel: 'PAGE_AGENT_EXT_V2_RESPONSE', protocolVersion: 2,
			bridgeSessionId: 'session-1', requestId: 'request-1', operationId,
			action: 'ack', payload: { state: 'running' },
		})
		expect(onStatusChange).toHaveBeenCalledWith('running')
		windowRef.emit({
			channel: 'PAGE_AGENT_EXT_V2_RESPONSE', protocolVersion: 2,
			bridgeSessionId: 'session-1', requestId: 'request-1', operationId,
			action: 'result', payload: { ok: true },
		})
		await expect(promise).resolves.toEqual({ ok: true })
	})

	it('rejects stale sessions and dispose removes its shared listener', async () => {
		const windowRef = new FakeWindow()
		const factory = installPlatformBridgeMain(windowRef as unknown as Window, 'https://dev.indofun.ai')
		const session = factory.bindSession({ bridgeSessionId: 'session-1', clientInstanceId: 'client-1' })
		const ping = session.ping()
		const request = windowRef.posted[0] as Record<string, unknown>
		windowRef.emit({
			channel: 'PAGE_AGENT_EXT_V2_RESPONSE', protocolVersion: 2,
			bridgeSessionId: 'stale-session', requestId: request.requestId,
			operationId: request.operationId, action: 'result', payload: { bridgeSessionId: 'stale-session' },
		})
		expect(await Promise.race([ping.then(() => 'settled'), Promise.resolve('pending')])).toBe('pending')
		session.dispose()
		await expect(ping).rejects.toMatchObject({ code: 'PAGE_AGENT_BRIDGE_SESSION_STALE' })
		factory.dispose()
		expect(windowRef.listeners.size).toBe(0)
	})

	it('times out and cleans an execute operation that never reaches a terminal response', async () => {
		const windowRef = new FakeWindow()
		const scheduled: (() => void)[] = []
		const clearTimeout = vi.fn()
		const factory = installPlatformBridgeMain(windowRef as unknown as Window, 'https://dev.indofun.ai', {
			setTimeout: vi.fn((callback) => { scheduled.push(callback); return scheduled.length }),
			clearTimeout,
		})
		const session = factory.bindSession({ bridgeSessionId: 'session-1', clientInstanceId: 'client-1' })
		const execution = session.execute({
			requestId: 'request-timeout', clientInstanceId: 'client-1', task: 'read title',
			config: { baseURL: '/api', model: 'gpt' },
		})
		expect(scheduled).toHaveLength(1)
		scheduled[0]()
		await expect(execution).rejects.toMatchObject({ code: 'PAGE_AGENT_TASK_INTERRUPTED' })
		expect(clearTimeout).toHaveBeenCalledTimes(1)
		factory.dispose()
	})
})
