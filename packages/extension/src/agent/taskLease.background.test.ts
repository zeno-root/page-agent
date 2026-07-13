import { describe, expect, it } from 'vitest'

import {
	TASK_LEASE_STORAGE_KEY,
	TASK_TERMINAL_LEDGER_STORAGE_KEY,
	TaskLeaseBusyError,
	createTaskLeaseManager,
	createTaskLeaseMessageHandler,
} from './taskLease.background'

class MemorySessionStorage {
	private readonly values = new Map<string, unknown>()
	private getFailures: Error[] = []

	readonly area = {
		get: async (keys?: string | string[] | null) => {
			const failure = this.getFailures.shift()
			if (failure) throw failure

			const requested =
				typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : [...this.values.keys()]
			return Object.fromEntries(
				requested.filter((key) => this.values.has(key)).map((key) => [key, this.values.get(key)])
			)
		},
		set: async (items: Record<string, unknown>) => {
			for (const [key, value] of Object.entries(items)) this.values.set(key, structuredClone(value))
		},
		remove: async (keys: string | string[]) => {
			for (const key of typeof keys === 'string' ? [keys] : keys) this.values.delete(key)
		},
	} as Pick<chrome.storage.StorageArea, 'get' | 'set' | 'remove'>

	failNextGet(error: Error) {
		this.getFailures.push(error)
	}

	seed(key: string, value: unknown) {
		this.values.set(key, structuredClone(value))
	}

	read(key: string): unknown {
		const value = this.values.get(key)
		return value === undefined ? undefined : structuredClone(value)
	}
}

function createManager(storage = new MemorySessionStorage(), initialNow = 0) {
	let currentTime = initialNow
	return {
		manager: createTaskLeaseManager({
			storage: storage.area,
			now: () => currentTime,
		}),
		storage,
		setNow(value: number) {
			currentTime = value
		},
	}
}

describe('background task lease manager', () => {
	it('returns the existing lease for a duplicate request without refreshing its start time', async () => {
		const harness = createManager()
		const first = await harness.manager.acquire({
			requestId: 'request-1',
			clientInstanceId: 'client-1',
		})
		harness.setNow(12_000)

		const duplicate = await harness.manager.acquire({
			requestId: 'request-1',
			clientInstanceId: 'client-1-reloaded',
		})
		if (!('lease' in first)) throw new Error('expected a running lease')

		expect(first).toEqual({
			acquired: true,
			duplicate: false,
			lease: {
				requestId: 'request-1',
				clientInstanceId: 'client-1',
				state: 'running',
				startedAt: 0,
				lastHeartbeatAt: 0,
			},
		})
		expect(duplicate).toEqual({
			acquired: false,
			duplicate: true,
			lease: first.lease,
		})
	})

	it('rejects a conflicting request with the stable busy error', async () => {
		const { manager } = createManager()
		await manager.acquire({ requestId: 'request-1', clientInstanceId: 'client-1' })

		await expect(
			manager.acquire({ requestId: 'request-2', clientInstanceId: 'client-2' })
		).rejects.toBeInstanceOf(TaskLeaseBusyError)
		await expect(
			manager.acquire({ requestId: 'request-2', clientInstanceId: 'client-2' })
		).rejects.toMatchObject({ code: 'PAGE_AGENT_BUSY' })
	})

	it('serializes concurrent acquisitions so only one request wins', async () => {
		const { manager } = createManager()

		const results = await Promise.allSettled([
			manager.acquire({ requestId: 'request-1', clientInstanceId: 'client-1' }),
			manager.acquire({ requestId: 'request-2', clientInstanceId: 'client-2' }),
		])

		expect(results[0]).toMatchObject({
			status: 'fulfilled',
			value: { acquired: true, duplicate: false },
		})
		expect(results[1]).toMatchObject({
			status: 'rejected',
			reason: { code: 'PAGE_AGENT_BUSY' },
		})
	})

	it('keeps the acquisition queue usable after a storage operation fails', async () => {
		const storage = new MemorySessionStorage()
		storage.failNextGet(new Error('transient session storage failure'))
		const { manager } = createManager(storage)

		const failed = manager.acquire({ requestId: 'request-1', clientInstanceId: 'client-1' })
		const recovered = manager.acquire({ requestId: 'request-2', clientInstanceId: 'client-2' })

		await expect(failed).rejects.toThrow('transient session storage failure')
		await expect(recovered).resolves.toMatchObject({
			acquired: true,
			duplicate: false,
			lease: { requestId: 'request-2' },
		})
	})

	it('expires after 30 seconds and lets a new request replace the interrupted lease', async () => {
		const harness = createManager()
		await harness.manager.acquire({ requestId: 'request-1', clientInstanceId: 'client-1' })
		harness.setNow(30_000)

		await expect(harness.manager.status('request-1')).resolves.toBe('interrupted')
		await expect(harness.manager.status('request-2')).resolves.toBe('unknown')
		await expect(
			harness.manager.acquire({ requestId: 'request-2', clientInstanceId: 'client-2' })
		).resolves.toMatchObject({
			acquired: true,
			duplicate: false,
			lease: { requestId: 'request-2', startedAt: 30_000, lastHeartbeatAt: 30_000 },
		})
	})

	it('refreshes only the matching running request heartbeat', async () => {
		const harness = createManager()
		await harness.manager.acquire({ requestId: 'request-1', clientInstanceId: 'client-1' })
		harness.setNow(29_999)

		await expect(harness.manager.heartbeat('request-1')).resolves.toMatchObject({
			requestId: 'request-1',
			startedAt: 0,
			lastHeartbeatAt: 29_999,
		})
		harness.setNow(59_998)
		await expect(harness.manager.status('request-1')).resolves.toBe('running')
		await expect(harness.manager.heartbeat('request-2')).rejects.toMatchObject({
			code: 'PAGE_AGENT_TASK_INTERRUPTED',
		})
	})

	it('releases only the matching request and remains idempotent', async () => {
		const { manager } = createManager()
		await manager.acquire({ requestId: 'request-1', clientInstanceId: 'client-1' })

		await manager.release('request-2')
		await expect(manager.status('request-1')).resolves.toBe('running')
		await manager.release('request-1')
		await manager.release('request-1')
		await expect(manager.status('request-1')).resolves.toBe('unknown')
	})

	it('recovers the persisted lease after a background service worker restart', async () => {
		const storage = new MemorySessionStorage()
		const firstWorker = createManager(storage, 1_000)
		const acquired = await firstWorker.manager.acquire({
			requestId: 'request-1',
			clientInstanceId: 'client-1',
		})
		const restartedWorker = createManager(storage, 5_000)
		if (!('lease' in acquired)) throw new Error('expected a running lease')

		await expect(
			restartedWorker.manager.acquire({ requestId: 'request-1', clientInstanceId: 'client-1' })
		).resolves.toEqual({ acquired: false, duplicate: true, lease: acquired.lease })
		await expect(restartedWorker.manager.status('request-1')).resolves.toBe('running')
	})

	it('persists only non-sensitive lease metadata at the fixed storage key', async () => {
		const { manager, storage } = createManager()
		await manager.acquire({
			requestId: 'request-1',
			clientInstanceId: 'client-1',
			prompt: 'secret prompt',
			token: 'secret token',
			url: 'https://example.com/private',
			content: 'private content',
			config: { model: 'secret model' },
		} as Parameters<typeof manager.acquire>[0])

		expect(storage.read(TASK_LEASE_STORAGE_KEY)).toEqual({
			requestId: 'request-1',
			clientInstanceId: 'client-1',
			state: 'running',
			startedAt: 0,
			lastHeartbeatAt: 0,
		})
	})

	it('persists terminal tombstones across manager reconstruction and never reacquires the same request', async () => {
		const storage = new MemorySessionStorage()
		const firstWorker = createManager(storage, 1_000)
		await firstWorker.manager.acquire({ requestId: 'request-1', clientInstanceId: 'client-1' })
		await firstWorker.manager.finalize('request-1', 'completed')

		expect(storage.read(TASK_LEASE_STORAGE_KEY)).toBeUndefined()
		expect(storage.read(TASK_TERMINAL_LEDGER_STORAGE_KEY)).toEqual([
			{
				requestId: 'request-1',
				clientInstanceId: 'client-1',
				state: 'completed',
				finishedAt: 1_000,
			},
		])

		const restartedWorker = createManager(storage, 2_000)
		await expect(
			restartedWorker.manager.acquire({ requestId: 'request-1', clientInstanceId: 'client-new' })
		).resolves.toEqual({
			acquired: false,
			duplicate: true,
			terminal: {
				requestId: 'request-1',
				clientInstanceId: 'client-1',
				state: 'completed',
				finishedAt: 1_000,
			},
		})
		await expect(restartedWorker.manager.status('request-1')).resolves.toBe('completed')
		await expect(
			restartedWorker.manager.acquire({ requestId: 'request-2', clientInstanceId: 'client-2' })
		).resolves.toMatchObject({ acquired: true, duplicate: false })
	})

	it('serializes finalize before duplicate acquire and maps expired leases to interrupted tombstones', async () => {
		const harness = createManager()
		await harness.manager.acquire({ requestId: 'request-1', clientInstanceId: 'client-1' })
		const [finalized, duplicate] = await Promise.all([
			harness.manager.finalize('request-1', 'interrupted'),
			harness.manager.acquire({ requestId: 'request-1', clientInstanceId: 'client-2' }),
		])
		expect(finalized).toBe('interrupted')
		expect(duplicate).toMatchObject({
			acquired: false,
			duplicate: true,
			terminal: { state: 'interrupted' },
		})

		await harness.manager.acquire({ requestId: 'request-2', clientInstanceId: 'client-2' })
		harness.setNow(30_000)
		await expect(
			harness.manager.acquire({ requestId: 'request-2', clientInstanceId: 'client-reloaded' })
		).resolves.toMatchObject({
			acquired: false,
			duplicate: true,
			terminal: { state: 'interrupted' },
		})
	})

	it('bounds terminal tombstones to 100 sanitized entries and ignores malformed storage safely', async () => {
		const harness = createManager()
		for (let index = 0; index < 101; index++) {
			harness.setNow(index)
			await harness.manager.acquire({
				requestId: `request-${index}`,
				clientInstanceId: `client-${index}`,
			})
			await harness.manager.finalize(`request-${index}`, 'completed')
		}
		const ledger = harness.storage.read(TASK_TERMINAL_LEDGER_STORAGE_KEY) as Record<
			string,
			unknown
		>[]
		expect(ledger).toHaveLength(100)
		expect(ledger[0]?.requestId).toBe('request-1')
		expect(JSON.stringify(ledger)).not.toMatch(/prompt|token|url|content|config/i)

		harness.storage.seed(TASK_TERMINAL_LEDGER_STORAGE_KEY, [
			{ requestId: 'valid', clientInstanceId: 'client', state: 'completed', finishedAt: 1 },
			{
				requestId: 'bad',
				clientInstanceId: 'client',
				state: 'running',
				finishedAt: 2,
				token: 'secret',
			},
			'not-an-entry',
		])
		await expect(harness.manager.status('valid')).resolves.toBe('completed')
		await expect(harness.manager.status('bad')).resolves.toBe('unknown')
	})
})

function ownContentScriptSender(
	overrides: Partial<chrome.runtime.MessageSender> = {}
): chrome.runtime.MessageSender {
	return {
		id: 'extension-id',
		tab: { id: 42 } as chrome.tabs.Tab,
		...overrides,
	}
}

describe('background task lease internal messages', () => {
	it('accepts only fixed lease actions from this extension content script', async () => {
		const { manager } = createManager()
		const handler = createTaskLeaseMessageHandler({ manager, runtimeId: 'extension-id' })
		const sender = ownContentScriptSender()

		await expect(
			handler.handleInternalMessage(
				{
					type: 'TASK_LEASE_ACQUIRE',
					requestId: 'request-1',
					clientInstanceId: 'client-1',
				},
				sender
			)
		).resolves.toMatchObject({ ok: true, acquired: true, duplicate: false })
		await expect(
			handler.handleInternalMessage(
				{ type: 'TASK_LEASE_HEARTBEAT', requestId: 'request-1' },
				sender
			)
		).resolves.toMatchObject({ ok: true, lease: { requestId: 'request-1' } })
		await expect(
			handler.handleInternalMessage({ type: 'TASK_STATUS', requestId: 'request-1' }, sender)
		).resolves.toEqual({ ok: true, status: 'running' })
		await expect(
			handler.handleInternalMessage({ type: 'TASK_LEASE_RELEASE', requestId: 'request-1' }, sender)
		).resolves.toEqual({ ok: true })
		await expect(
			handler.handleInternalMessage({ type: 'TASK_LEASE_DELETE_ALL' }, sender)
		).resolves.toBeUndefined()
	})

	it('finalizes a matching lease atomically and exposes terminal duplicates and status', async () => {
		const { manager } = createManager()
		const handler = createTaskLeaseMessageHandler({ manager, runtimeId: 'extension-id' })
		const sender = ownContentScriptSender()
		await handler.handleInternalMessage(
			{ type: 'TASK_LEASE_ACQUIRE', requestId: 'request-1', clientInstanceId: 'client-1' },
			sender
		)

		await expect(
			handler.handleInternalMessage(
				{ type: 'TASK_LEASE_FINALIZE', requestId: 'request-1', state: 'completed' },
				sender
			)
		).resolves.toEqual({ ok: true, status: 'completed' })
		await expect(
			handler.handleInternalMessage(
				{ type: 'TASK_LEASE_ACQUIRE', requestId: 'request-1', clientInstanceId: 'client-2' },
				sender
			)
		).resolves.toMatchObject({
			ok: true,
			acquired: false,
			duplicate: true,
			terminal: { state: 'completed' },
		})
		await expect(
			handler.handleInternalMessage({ type: 'TASK_STATUS', requestId: 'request-1' }, sender)
		).resolves.toEqual({ ok: true, status: 'completed' })
	})

	it.each([
		ownContentScriptSender({ id: 'another-extension' }),
		ownContentScriptSender({ id: undefined }),
		ownContentScriptSender({ tab: undefined }),
		ownContentScriptSender({ tab: { id: Number.NaN } as chrome.tabs.Tab }),
	])('rejects a lease action unless it comes from its own content script %#', async (sender) => {
		const { manager } = createManager()
		const handler = createTaskLeaseMessageHandler({ manager, runtimeId: 'extension-id' })

		await expect(
			handler.handleInternalMessage(
				{
					type: 'TASK_LEASE_ACQUIRE',
					requestId: 'request-1',
					clientInstanceId: 'client-1',
				},
				sender
			)
		).resolves.toEqual({ ok: false, errorCode: 'PAGE_AGENT_INTERNAL_MESSAGE_REJECTED' })
	})

	it('maps a conflicting acquire to PAGE_AGENT_BUSY without exposing internal errors', async () => {
		const { manager } = createManager()
		const handler = createTaskLeaseMessageHandler({ manager, runtimeId: 'extension-id' })
		const sender = ownContentScriptSender()
		await handler.handleInternalMessage(
			{
				type: 'TASK_LEASE_ACQUIRE',
				requestId: 'request-1',
				clientInstanceId: 'client-1',
			},
			sender
		)

		const response = await handler.handleInternalMessage(
			{
				type: 'TASK_LEASE_ACQUIRE',
				requestId: 'request-2',
				clientInstanceId: 'client-2',
			},
			sender
		)

		expect(response).toEqual({ ok: false, errorCode: 'PAGE_AGENT_BUSY' })
		expect(JSON.stringify(response)).not.toContain('request-1')
	})

	it('cannot select another storage key or invoke an arbitrary storage operation', async () => {
		const { manager, storage } = createManager()
		storage.seed('protected-key', { token: 'keep-me' })
		const handler = createTaskLeaseMessageHandler({ manager, runtimeId: 'extension-id' })

		await handler.handleInternalMessage(
			{
				type: 'TASK_LEASE_ACQUIRE',
				requestId: 'request-1',
				clientInstanceId: 'client-1',
				storageKey: 'protected-key',
				operation: 'remove',
				prompt: 'do not persist me',
			},
			ownContentScriptSender()
		)

		expect(storage.read('protected-key')).toEqual({ token: 'keep-me' })
		expect(storage.read(TASK_LEASE_STORAGE_KEY)).toEqual({
			requestId: 'request-1',
			clientInstanceId: 'client-1',
			state: 'running',
			startedAt: 0,
			lastHeartbeatAt: 0,
		})
	})
})
