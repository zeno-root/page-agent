import { describe, expect, it, vi } from 'vitest'

import { createTaskLeaseManager, createTaskLeaseMessageHandler } from './taskLease.background'

function memoryStorage() {
	const values: Record<string, unknown> = {}
	return {
		values,
		area: {
			async get(key: string) { return { [key]: values[key] } },
			async set(items: Record<string, unknown>) { Object.assign(values, items) },
			async remove(key: string) { delete values[key] },
		},
	}
}

describe('global Page Agent task lease', () => {
	it('serializes acquisition and makes the same request idempotent', async () => {
		const storage = memoryStorage()
		let now = 1_000
		const manager = createTaskLeaseManager({ storage: storage.area, now: () => now })
		const [first, second] = await Promise.all([
			manager.acquire({ requestId: 'request-1', clientInstanceId: 'client-1' }),
			manager.acquire({ requestId: 'request-2', clientInstanceId: 'client-2' }),
		])
		expect([first.acquired, second.acquired]).toEqual([true, false])
		expect(second.lease?.requestId).toBe('request-1')

		const duplicate = await manager.acquire({ requestId: 'request-1', clientInstanceId: 'client-1' })
		expect(duplicate).toMatchObject({ acquired: true, duplicate: true })
		now += 5_000
		await expect(manager.heartbeat('request-1')).resolves.toMatchObject({ lastHeartbeatAt: now })
	})

	it('expires after 30 seconds and recovers from storage restart without sensitive fields', async () => {
		const storage = memoryStorage()
		let now = 2_000
		const firstManager = createTaskLeaseManager({ storage: storage.area, now: () => now })
		await firstManager.acquire({ requestId: 'request-1', clientInstanceId: 'client-1' })
		expect(storage.values).not.toHaveProperty('task')
		expect(JSON.stringify(storage.values)).not.toMatch(/prompt|token|url|content/i)

		const restartedManager = createTaskLeaseManager({ storage: storage.area, now: () => now })
		await expect(restartedManager.status('request-1')).resolves.toBe('running')
		now += 30_001
		await expect(restartedManager.status('request-1')).resolves.toBe('interrupted')
		await expect(restartedManager.acquire({ requestId: 'request-2', clientInstanceId: 'client-2' }))
			.resolves.toMatchObject({ acquired: true, duplicate: false, lease: { requestId: 'request-2' } })
	})

	it('records bounded terminal status before clearing and makes release idempotent', async () => {
		const storage = memoryStorage()
		const manager = createTaskLeaseManager({ storage: storage.area, now: () => 5_000 })
		await manager.acquire({ requestId: 'request-1', clientInstanceId: 'client-1' })
		await manager.finalize('request-1', 'completed')
		await expect(manager.status('request-1')).resolves.toBe('completed')
		await expect(manager.acquire({ requestId: 'request-1', clientInstanceId: 'client-1' }))
			.resolves.toEqual({
				acquired: false,
				duplicate: true,
				terminalState: 'completed',
				lease: null,
			})
		await expect(manager.release('request-1')).resolves.toBeUndefined()
		await expect(manager.release('request-1')).resolves.toBeUndefined()
	})

	it('accepts fixed lease actions only from an extension-owned top-frame content script', async () => {
		const manager = {
			acquire: vi.fn(async () => ({ acquired: true, duplicate: false })),
			heartbeat: vi.fn(), status: vi.fn(), finalize: vi.fn(), release: vi.fn(),
		}
		const handler = createTaskLeaseMessageHandler({ manager, extensionId: 'extension-id' })
		const sendResponse = vi.fn()
		expect(handler(
			{ type: 'PAGE_AGENT_TASK_LEASE_ACQUIRE_V2', requestId: 'request-1', clientInstanceId: 'client-1' },
			{ id: 'attacker', frameId: 0, tab: { id: 42 } } as chrome.runtime.MessageSender,
			sendResponse
		)).toBe(false)
		expect(manager.acquire).not.toHaveBeenCalled()

		expect(handler(
			{ type: 'PAGE_AGENT_TASK_LEASE_ACQUIRE_V2', requestId: 'request-1', clientInstanceId: 'client-1' },
			{ id: 'extension-id', frameId: 0, tab: { id: 42 } } as chrome.runtime.MessageSender,
			sendResponse
		)).toBe(true)
		await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledWith({ acquired: true, duplicate: false }))
	})
})
