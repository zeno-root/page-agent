import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installPlatformBridgeContent } from './platformBridge.content'

class TestWindow extends EventTarget {
	readonly location = { origin: 'https://indofun.ai' }
	readonly posted: { message: any; targetOrigin: string }[] = []
	messageListeners = 0

	override addEventListener(
		type: string,
		callback: EventListenerOrEventListenerObject | null,
		options?: AddEventListenerOptions | boolean
	): void {
		super.addEventListener(type, callback, options)
		if (type === 'message') this.messageListeners++
	}

	postMessage(message: unknown, targetOrigin: string): void {
		this.posted.push({ message, targetOrigin })
	}

	emitMessage(data: unknown): void {
		const event = new Event('message')
		Object.defineProperties(event, {
			data: { value: data },
			source: { value: this },
		})
		this.dispatchEvent(event)
	}
}

class TestAgent extends EventTarget {
	status = 'idle'
	readonly calls: string[]
	readonly result: Promise<unknown>
	stopCalls = 0
	disposeCalls = 0

	constructor(calls: string[], result: Promise<unknown>) {
		super()
		this.calls = calls
		this.result = result
	}

	execute(task: string): Promise<unknown> {
		this.calls.push(`agent:execute:${task}`)
		this.status = 'running'
		return this.result
	}

	stop(): void {
		this.stopCalls++
		this.calls.push('agent:stop')
	}

	dispose(): void {
		this.disposeCalls++
		this.calls.push('agent:dispose')
	}

	emitActivity(detail: unknown): void {
		const event = new Event('activity')
		Object.defineProperty(event, 'detail', { value: detail })
		this.dispatchEvent(event)
	}
}

function deferred<T>() {
	let resolve!: (value: T) => void
	let reject!: (error: unknown) => void
	const promise = new Promise<T>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise
		reject = rejectPromise
	})
	return { promise, resolve, reject }
}

function request(
	action: string,
	options: {
		requestId?: string
		operationId?: unknown
		payload?: unknown
	} = {}
) {
	return {
		channel: 'PAGE_AGENT_EXT_V2_REQUEST',
		protocolVersion: 2,
		bridgeSessionId: 'session-current',
		requestId: options.requestId ?? 'task-1',
		operationId: Object.hasOwn(options, 'operationId') ? options.operationId : 'operation-1',
		action,
		payload:
			options.payload ??
			(action === 'execute'
				? {
						clientInstanceId: 'client-current',
						task: 'Open the dashboard',
						config: { baseURL: 'https://indofun.ai', model: 'gpt-5' },
					}
				: undefined),
	}
}

async function flushPromises() {
	await Promise.resolve()
	await Promise.resolve()
	await Promise.resolve()
}

describe('platform bridge content executor', () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it('acquires the lease, posts ACK, then creates and executes the agent', async () => {
		const target = new TestWindow()
		const calls: string[] = []
		const execution = deferred<unknown>()
		const agent = new TestAgent(calls, execution.promise)
		const runtimeMessages: any[] = []
		installPlatformBridgeContent(target, {
			heartbeatIntervalMs: 1_000,
			async sendRuntimeMessage(message) {
				runtimeMessages.push(message)
				calls.push(`runtime:${message.type}`)
				if (message.type === 'TASK_LEASE_ACQUIRE') {
					return { ok: true, acquired: true, duplicate: false }
				}
				return { ok: true }
			},
			createAgent() {
				calls.push('agent:create')
				return agent
			},
			async saveAppearance() {},
			onResponse(response) {
				calls.push(`post:${response.action}`)
			},
		})

		target.emitMessage(request('execute'))
		await flushPromises()

		expect(calls.slice(0, 4)).toEqual([
			'runtime:TASK_LEASE_ACQUIRE',
			'post:ack',
			'agent:create',
			'agent:execute:Open the dashboard',
		])
		expect(target.posted[0]).toEqual({
			targetOrigin: 'https://indofun.ai',
			message: expect.objectContaining({
				channel: 'PAGE_AGENT_EXT_V2_RESPONSE',
				protocolVersion: 2,
				bridgeSessionId: 'session-current',
				requestId: 'task-1',
				operationId: 'operation-1',
				action: 'ack',
			}),
		})

		agent.emitActivity({ text: 'browser action' })
		await vi.advanceTimersByTimeAsync(1_000)
		expect(runtimeMessages.filter((item) => item.type === 'TASK_LEASE_HEARTBEAT')).toEqual([
			{ type: 'TASK_LEASE_HEARTBEAT', requestId: 'task-1' },
		])
		expect(target.posted.some((item) => item.message.action === 'heartbeat')).toBe(true)

		execution.resolve({ done: true })
		await flushPromises()
		expect(runtimeMessages.at(-1)).toEqual({ type: 'TASK_LEASE_RELEASE', requestId: 'task-1' })
		expect(target.posted.at(-1)?.message).toMatchObject({
			action: 'result',
			requestId: 'task-1',
			operationId: 'operation-1',
			payload: { done: true },
		})
		expect(vi.getTimerCount()).toBe(0)
	})

	it('returns the existing ACK/status for a duplicate without creating or executing an agent', async () => {
		const target = new TestWindow()
		const createAgent = vi.fn()
		installPlatformBridgeContent(target, {
			async sendRuntimeMessage(message) {
				expect(message).toEqual({
					type: 'TASK_LEASE_ACQUIRE',
					requestId: 'task-1',
					clientInstanceId: 'client-current',
				})
				return { ok: true, acquired: false, duplicate: true, lease: { state: 'running' } }
			},
			createAgent,
			async saveAppearance() {},
		})

		target.emitMessage(request('execute', { operationId: 'duplicate-op' }))
		await flushPromises()

		expect(createAgent).not.toHaveBeenCalled()
		expect(target.posted.map((item) => item.message.action)).toEqual(['ack', 'status_change'])
		expect(target.posted.map((item) => item.message.operationId)).toEqual([
			'duplicate-op',
			'duplicate-op',
		])
		expect(vi.getTimerCount()).toBe(0)
	})

	it('maps a conflicting lease to PAGE_AGENT_BUSY without creating an agent', async () => {
		const target = new TestWindow()
		const createAgent = vi.fn()
		installPlatformBridgeContent(target, {
			async sendRuntimeMessage() {
				return { ok: false, errorCode: 'PAGE_AGENT_BUSY' }
			},
			createAgent,
			async saveAppearance() {},
		})

		target.emitMessage(request('execute'))
		await flushPromises()

		expect(createAgent).not.toHaveBeenCalled()
		expect(target.posted).toHaveLength(1)
		expect(target.posted[0].message).toMatchObject({
			action: 'error',
			error: { errorCode: 'PAGE_AGENT_BUSY' },
		})
	})

	it('stops idempotently, settles the execute operation, clears heartbeat, and releases once', async () => {
		const target = new TestWindow()
		const execution = deferred<unknown>()
		const agent = new TestAgent([], execution.promise)
		const runtimeMessages: any[] = []
		installPlatformBridgeContent(target, {
			async sendRuntimeMessage(message) {
				runtimeMessages.push(message)
				if (message.type === 'TASK_LEASE_ACQUIRE') {
					return { ok: true, acquired: true, duplicate: false }
				}
				return { ok: true }
			},
			createAgent: () => agent,
			async saveAppearance() {},
		})
		target.emitMessage(request('execute'))
		await flushPromises()

		target.emitMessage(request('stop', { operationId: 'stop-op-1' }))
		await flushPromises()
		target.emitMessage(request('stop', { operationId: 'stop-op-2' }))
		await flushPromises()

		expect(agent.stopCalls).toBe(1)
		expect(runtimeMessages.filter((item) => item.type === 'TASK_LEASE_RELEASE')).toEqual([
			{ type: 'TASK_LEASE_RELEASE', requestId: 'task-1' },
		])
		expect(
			target.posted
				.filter((item) => item.message.operationId.startsWith('stop-op'))
				.map((item) => item.message.payload)
		).toEqual([{ state: 'stopped' }, { state: 'stopped' }])
		expect(target.posted).toContainEqual({
			targetOrigin: 'https://indofun.ai',
			message: expect.objectContaining({
				operationId: 'operation-1',
				action: 'error',
				error: { errorCode: 'PAGE_AGENT_TASK_INTERRUPTED' },
			}),
		})
		expect(vi.getTimerCount()).toBe(0)
		execution.resolve({ late: true })
		await flushPromises()
		expect(target.posted.some((item) => item.message.payload?.late)).toBe(false)
	})

	it('answers taskStatus, ping, and setAppearance explicitly', async () => {
		const target = new TestWindow()
		const saved: unknown[] = []
		installPlatformBridgeContent(target, {
			async sendRuntimeMessage(message) {
				if (message.type === 'TASK_STATUS') return { ok: true, status: 'interrupted' }
				return { ok: true }
			},
			createAgent: vi.fn(),
			async saveAppearance(appearance) {
				saved.push(appearance)
			},
		})

		target.emitMessage(request('taskStatus', { operationId: 'status-op' }))
		target.emitMessage(request('ping', { requestId: 'client-current', operationId: 'ping-op' }))
		target.emitMessage(
			request('setAppearance', {
				requestId: 'client-current',
				operationId: 'appearance-op',
				payload: { appearance: { themeMode: 'light' } },
			})
		)
		await flushPromises()

		expect(saved).toEqual([{ themeMode: 'light' }])
		expect(target.posted.map((item) => [item.message.operationId, item.message.payload])).toEqual(
			expect.arrayContaining([
				['status-op', { state: 'interrupted' }],
				['ping-op', { bridgeSessionId: 'session-current' }],
				['appearance-op', { ok: true }],
			])
		)
	})

	it('emits context-invalidated once and never replays execute', async () => {
		const target = new TestWindow()
		const runtimeMessages: unknown[] = []
		const createAgent = vi.fn()
		installPlatformBridgeContent(target, {
			async sendRuntimeMessage(message) {
				runtimeMessages.push(message)
				throw new Error('Extension context invalidated.')
			},
			createAgent,
			async saveAppearance() {},
		})

		target.emitMessage(request('execute'))
		await flushPromises()
		await vi.runAllTimersAsync()

		expect(runtimeMessages).toHaveLength(1)
		expect(createAgent).not.toHaveBeenCalled()
		expect(target.posted).toHaveLength(1)
		expect(target.posted[0].message).toMatchObject({
			action: 'error',
			error: { errorCode: 'PAGE_AGENT_EXTENSION_CONTEXT_INVALIDATED' },
		})
	})

	it.each([undefined, '', 'x'.repeat(129)])(
		'fails closed for an invalid operationId and does not touch runtime %#',
		async (operationId) => {
			const target = new TestWindow()
			const sendRuntimeMessage = vi.fn()
			installPlatformBridgeContent(target, {
				sendRuntimeMessage,
				createAgent: vi.fn(),
				async saveAppearance() {},
			})
			target.emitMessage(request('execute', { operationId }))
			await flushPromises()

			expect(sendRuntimeMessage).not.toHaveBeenCalled()
			expect(target.posted[0]?.message).toMatchObject({
				action: 'error',
				error: { errorCode: 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE' },
			})
		}
	)

	it('fails closed for an unknown action and installs only one message listener', async () => {
		const target = new TestWindow()
		const deps = {
			sendRuntimeMessage: vi.fn(),
			createAgent: vi.fn(),
			saveAppearance: vi.fn(),
		}
		const first = installPlatformBridgeContent(target, deps)
		const duplicate = installPlatformBridgeContent(target, deps)
		target.emitMessage(request('deleteAllTasks'))
		await flushPromises()

		expect(duplicate).toBe(first)
		expect(target.messageListeners).toBe(1)
		expect(deps.sendRuntimeMessage).not.toHaveBeenCalled()
		expect(target.posted[0].message.error).toEqual({
			errorCode: 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE',
		})
	})
})
