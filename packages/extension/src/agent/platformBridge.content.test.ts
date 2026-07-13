import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as platformBridgeContent from './platformBridge.content'
import { type PageAgentExtV2Factory, installPlatformBridgeMain } from './platformBridge.main'

const rawInstallPlatformBridgeContent = platformBridgeContent.installPlatformBridgeContent
const installPlatformBridgeContent = (
	target: Parameters<typeof rawInstallPlatformBridgeContent>[0],
	deps: Parameters<typeof rawInstallPlatformBridgeContent>[1]
) => rawInstallPlatformBridgeContent(target, { ...deps, allowUnboundSession: true })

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

function runtimeSuccess(message: Record<string, unknown>) {
	return message.type === 'TASK_LEASE_FINALIZE' ? { ok: true, status: message.state } : { ok: true }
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
		clientInstanceId: 'client-current',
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

class TestRuntimeMessages {
	private readonly listeners = new Set<(message: unknown) => void>()

	addListener(listener: (message: unknown) => void): void {
		this.listeners.add(listener)
	}

	removeListener(listener: (message: unknown) => void): void {
		this.listeners.delete(listener)
	}

	emit(message: unknown): void {
		for (const listener of this.listeners) listener(message)
	}
}

class BroadcastBus {
	readonly worlds: BroadcastWindow[] = []
	readonly posted: { sender: string; message: any; targetOrigin: string }[] = []

	createWorld(name: string): BroadcastWindow {
		const world = new BroadcastWindow(name, this)
		this.worlds.push(world)
		return world
	}

	broadcast(sender: BroadcastWindow, message: unknown, targetOrigin: string): void {
		this.posted.push({ sender: sender.name, message, targetOrigin })
		for (const world of this.worlds) world.emitBroadcast(message)
	}
}

class BroadcastWindow extends EventTarget {
	readonly location = { origin: 'https://indofun.ai' }
	PAGE_AGENT_EXT_V2?: PageAgentExtV2Factory

	constructor(
		readonly name: string,
		private readonly bus: BroadcastBus
	) {
		super()
	}

	postMessage(message: unknown, targetOrigin: string): void {
		this.bus.broadcast(this, message, targetOrigin)
	}

	emitBroadcast(data: unknown): void {
		const event = new Event('message')
		Object.defineProperties(event, {
			data: { value: data },
			source: { value: this },
		})
		this.dispatchEvent(event)
	}
}

async function flushPromises() {
	for (let index = 0; index < 8; index++) await Promise.resolve()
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
				return runtimeSuccess(message)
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
		expect(runtimeMessages.at(-1)).toEqual({
			type: 'TASK_LEASE_FINALIZE',
			requestId: 'task-1',
			state: 'completed',
		})
		expect(target.posted.at(-1)?.message).toMatchObject({
			action: 'result',
			requestId: 'task-1',
			operationId: 'operation-1',
			payload: { done: true },
		})
		expect(vi.getTimerCount()).toBe(0)
	})

	it('stops an ACKed execute while appearance persistence is pending without late execution', async () => {
		const target = new TestWindow()
		const appearance = deferred<undefined>()
		const runtimeMessages: any[] = []
		const createAgent = vi.fn()
		installPlatformBridgeContent(target, {
			async sendRuntimeMessage(message) {
				runtimeMessages.push(message)
				if (message.type === 'TASK_LEASE_ACQUIRE') {
					return { ok: true, acquired: true, duplicate: false }
				}
				return runtimeSuccess(message)
			},
			createAgent,
			saveAppearance: () => appearance.promise,
		})

		target.emitMessage(
			request('execute', {
				payload: {
					clientInstanceId: 'client-current',
					task: 'Open the dashboard',
					config: { baseURL: 'https://indofun.ai', model: 'gpt-5', appearance: {} },
				},
			})
		)
		await flushPromises()
		expect(target.posted[0]?.message.action).toBe('ack')

		target.emitMessage(request('stop', { operationId: 'stop-op' }))
		await flushPromises()
		appearance.resolve(undefined)
		await flushPromises()

		expect(createAgent).not.toHaveBeenCalled()
		expect(runtimeMessages.map((message) => message.type)).toEqual([
			'TASK_LEASE_ACQUIRE',
			'TASK_LEASE_FINALIZE',
		])
		expect(target.posted).toContainEqual({
			targetOrigin: 'https://indofun.ai',
			message: expect.objectContaining({
				operationId: 'operation-1',
				action: 'result',
				payload: { state: 'stopped' },
			}),
		})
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
		expect(target.posted.map((item) => item.message.action)).toEqual(['ack', 'result'])
		expect(target.posted.map((item) => item.message.operationId)).toEqual([
			'duplicate-op',
			'duplicate-op',
		])
		expect(target.posted.at(-1)?.message.payload).toEqual({
			state: 'running',
			duplicate: true,
			reconciled: true,
		})
		expect(vi.getTimerCount()).toBe(0)
	})

	it('resolves a duplicate Main execute as running without creating an agent or leaking timers', async () => {
		const bus = new BroadcastBus()
		const mainWorld = bus.createWorld('main')
		const contentWorld = bus.createWorld('content')
		const createAgent = vi.fn()
		rawInstallPlatformBridgeContent(contentWorld, {
			allowUnboundSession: true,
			async sendRuntimeMessage(message) {
				if (message.type === 'TASK_LEASE_ACQUIRE') {
					return { ok: true, acquired: false, duplicate: true, lease: { state: 'running' } }
				}
				return { ok: true }
			},
			createAgent,
			async saveAppearance() {},
		})
		const statuses: string[] = []
		const session = installPlatformBridgeMain(mainWorld, {
			createOperationId: () => 'duplicate-operation',
		}).bindSession({ bridgeSessionId: 'session-current', clientInstanceId: 'client-current' })
		let outcome: unknown
		void session
			.execute({
				requestId: 'task-1',
				clientInstanceId: 'client-current',
				task: 'Open the dashboard',
				config: {
					baseURL: 'https://indofun.ai',
					model: 'gpt-5',
					onStatusChange: (status) => statuses.push(status),
				},
			})
			.then((value) => {
				outcome = value
			})
		await flushPromises()

		expect(outcome).toEqual({ state: 'running', duplicate: true, reconciled: true })
		expect(statuses).toEqual(['running'])
		expect(createAgent).not.toHaveBeenCalled()
		expect(vi.getTimerCount()).toBe(0)
	})

	it.each(['completed', 'interrupted'] as const)(
		'returns a persisted %s duplicate without creating or replaying an agent after controller reconstruction',
		async (state) => {
			const target = new TestWindow()
			const createAgent = vi.fn()
			installPlatformBridgeContent(target, {
				async sendRuntimeMessage(message) {
					if (message.type === 'TASK_LEASE_ACQUIRE') {
						return {
							ok: true,
							acquired: false,
							duplicate: true,
							terminal: {
								requestId: 'task-1',
								clientInstanceId: 'client-current',
								state,
								finishedAt: 123,
							},
						}
					}
					return runtimeSuccess(message)
				},
				createAgent,
				async saveAppearance() {},
			})

			target.emitMessage(request('execute', { operationId: 'duplicate-terminal' }))
			await flushPromises()

			expect(createAgent).not.toHaveBeenCalled()
			expect(target.posted).toHaveLength(1)
			expect(target.posted[0]?.message).toMatchObject(
				state === 'completed'
					? {
							action: 'result',
							payload: { state: 'completed', reconciled: true, duplicate: true },
						}
					: {
							action: 'error',
							error: { errorCode: 'PAGE_AGENT_TASK_INTERRUPTED' },
						}
			)
		}
	)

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
				return runtimeSuccess(message)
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
		expect(runtimeMessages.filter((item) => item.type === 'TASK_LEASE_FINALIZE')).toEqual([
			{ type: 'TASK_LEASE_FINALIZE', requestId: 'task-1', state: 'interrupted' },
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
				action: 'result',
				payload: { state: 'stopped' },
			}),
		})
		expect(vi.getTimerCount()).toBe(0)
		execution.resolve({ late: true })
		await flushPromises()
		expect(target.posted.some((item) => item.message.payload?.late)).toBe(false)
	})

	it.each([
		['confirmed interrupted', { ok: true, status: 'interrupted' }, 'stopped'],
		['rejected', { ok: false, errorCode: 'PAGE_AGENT_TASK_INTERRUPTED' }, 'error'],
		['unknown', { ok: true, status: 'unknown' }, 'error'],
		['malformed', { ok: true }, 'error'],
		['completed concurrently', { ok: true, status: 'completed' }, 'unknown'],
		['throw', new Error('finalize storage failure'), 'error'],
	] as const)(
		'detached running stop handles finalize %s without reporting a false stopped state',
		async (_name, finalizeResponse, expected) => {
			const target = new TestWindow()
			installPlatformBridgeContent(target, {
				async sendRuntimeMessage(message) {
					if (message.type === 'TASK_STATUS') return { ok: true, status: 'running' }
					if (message.type === 'TASK_LEASE_FINALIZE') {
						if (finalizeResponse instanceof Error) throw finalizeResponse
						return finalizeResponse
					}
					return { ok: true }
				},
				createAgent: vi.fn(),
				async saveAppearance() {},
			})

			target.emitMessage(request('stop', { operationId: 'detached-stop' }))
			await flushPromises()
			const response = target.posted.at(-1)?.message
			if (expected === 'stopped' || expected === 'unknown') {
				expect(response).toMatchObject({
					action: 'result',
					payload: { state: expected },
				})
			} else {
				expect(response).toMatchObject({
					action: 'error',
					error: { errorCode: 'PAGE_AGENT_TASK_INTERRUPTED' },
				})
			}
			expect(
				target.posted.some(
					(item) => item.message.action === 'result' && item.message.payload?.state === 'stopped'
				)
			).toBe(expected === 'stopped')
		}
	)

	it('maps detached terminal task statuses consistently and caches confirmed terminal states', async () => {
		const target = new TestWindow()
		const statusCalls = new Map<string, number>()
		installPlatformBridgeContent(target, {
			async sendRuntimeMessage(message) {
				if (message.type === 'TASK_STATUS') {
					const requestId = String(message.requestId)
					statusCalls.set(requestId, (statusCalls.get(requestId) || 0) + 1)
					return {
						ok: true,
						status:
							requestId === 'detached-interrupted'
								? 'interrupted'
								: requestId === 'detached-completed'
									? 'completed'
									: 'unknown',
					}
				}
				return { ok: true }
			},
			createAgent: vi.fn(),
			async saveAppearance() {},
		})

		for (const [requestId, expectedStop, expectedStatus] of [
			['detached-interrupted', 'stopped', 'interrupted'],
			['detached-completed', 'unknown', 'completed'],
			['detached-unknown', 'unknown', 'unknown'],
		] as const) {
			target.emitMessage(request('stop', { requestId, operationId: `stop-${requestId}` }))
			await flushPromises()
			expect(target.posted.at(-1)?.message.payload).toEqual({ state: expectedStop })
			target.emitMessage(request('taskStatus', { requestId, operationId: `status-${requestId}` }))
			await flushPromises()
			expect(target.posted.at(-1)?.message.payload).toEqual({ state: expectedStatus })
		}

		expect(statusCalls.get('detached-interrupted')).toBe(1)
		expect(statusCalls.get('detached-completed')).toBe(1)
		expect(statusCalls.get('detached-unknown')).toBe(2)
	})

	it('settles execute and stop promises as stopped regardless of the late agent rejection order', async () => {
		const bus = new BroadcastBus()
		const mainWorld = bus.createWorld('main')
		const contentWorld = bus.createWorld('content')
		const execution = deferred<unknown>()
		const agent = new TestAgent([], execution.promise)
		rawInstallPlatformBridgeContent(contentWorld, {
			allowUnboundSession: true,
			async sendRuntimeMessage(message) {
				if (message.type === 'TASK_LEASE_ACQUIRE') {
					return { ok: true, acquired: true, duplicate: false }
				}
				return runtimeSuccess(message)
			},
			createAgent: () => agent,
			async saveAppearance() {},
		})
		let operation = 0
		const session = installPlatformBridgeMain(mainWorld, {
			createOperationId: () => `operation-${++operation}`,
		}).bindSession({ bridgeSessionId: 'session-current', clientInstanceId: 'client-current' })

		const executePromise = session.execute({
			requestId: 'task-1',
			clientInstanceId: 'client-current',
			task: 'Open the dashboard',
			config: { baseURL: 'https://indofun.ai', model: 'gpt-5' },
		})
		await flushPromises()
		const stopPromise = session.stop('task-1')
		await expect(executePromise).resolves.toEqual({ state: 'stopped' })
		await expect(stopPromise).resolves.toEqual({ state: 'stopped' })

		execution.reject(new Error('late interruption'))
		await flushPromises()
		expect(bus.posted.filter((item) => item.message.action === 'error')).toHaveLength(0)
	})

	it('fails both execute and stop closed when the terminal tombstone cannot be confirmed', async () => {
		const bus = new BroadcastBus()
		const mainWorld = bus.createWorld('main')
		const contentWorld = bus.createWorld('content')
		const execution = deferred<unknown>()
		rawInstallPlatformBridgeContent(contentWorld, {
			allowUnboundSession: true,
			async sendRuntimeMessage(message) {
				if (message.type === 'TASK_LEASE_ACQUIRE') {
					return { ok: true, acquired: true, duplicate: false }
				}
				if (message.type === 'TASK_LEASE_FINALIZE') {
					return { ok: true, status: 'unknown' }
				}
				return { ok: true }
			},
			createAgent: () => new TestAgent([], execution.promise),
			async saveAppearance() {},
		})
		let operation = 0
		const session = installPlatformBridgeMain(mainWorld, {
			createOperationId: () => `operation-${++operation}`,
		}).bindSession({ bridgeSessionId: 'session-current', clientInstanceId: 'client-current' })
		const executePromise = session.execute({
			requestId: 'task-1',
			clientInstanceId: 'client-current',
			task: 'Open the dashboard',
			config: { baseURL: 'https://indofun.ai', model: 'gpt-5' },
		})
		await flushPromises()
		const stopPromise = session.stop('task-1')

		await expect(executePromise).rejects.toMatchObject({ code: 'PAGE_AGENT_TASK_INTERRUPTED' })
		await expect(stopPromise).rejects.toMatchObject({ code: 'PAGE_AGENT_TASK_INTERRUPTED' })
		expect(
			bus.posted.some(
				(item) => item.message.action === 'result' && item.message.payload?.state === 'stopped'
			)
		).toBe(false)
	})

	it.each(['stop', 'completion'] as const)(
		'suppresses an in-flight heartbeat after task %s',
		async (terminalMode) => {
			const target = new TestWindow()
			const execution = deferred<unknown>()
			const heartbeat = deferred<unknown>()
			const agent = new TestAgent([], execution.promise)
			installPlatformBridgeContent(target, {
				heartbeatIntervalMs: 1_000,
				async sendRuntimeMessage(message) {
					if (message.type === 'TASK_LEASE_ACQUIRE') {
						return { ok: true, acquired: true, duplicate: false }
					}
					if (message.type === 'TASK_LEASE_HEARTBEAT') return heartbeat.promise
					return runtimeSuccess(message)
				},
				createAgent: () => agent,
				async saveAppearance() {},
			})
			target.emitMessage(request('execute'))
			await flushPromises()
			await vi.advanceTimersByTimeAsync(1_000)

			if (terminalMode === 'stop') {
				target.emitMessage(request('stop', { operationId: 'stop-op' }))
			} else {
				execution.resolve({ done: true })
			}
			await flushPromises()
			const heartbeatCountBeforeResolution = target.posted.filter(
				(item) => item.message.action === 'heartbeat'
			).length
			heartbeat.resolve({ ok: true })
			await flushPromises()

			expect(target.posted.filter((item) => item.message.action === 'heartbeat')).toHaveLength(
				heartbeatCountBeforeResolution
			)
			expect(agent.stopCalls).toBe(terminalMode === 'stop' ? 1 : 0)
		}
	)

	it('answers taskStatus, ping, and setAppearance explicitly', async () => {
		const target = new TestWindow()
		const saved: unknown[] = []
		installPlatformBridgeContent(target, {
			async sendRuntimeMessage(message) {
				if (message.type === 'TASK_STATUS') return { ok: true, status: 'interrupted' }
				return runtimeSuccess(message)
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

	it('accepts a 16384-byte taskStatus request and rejects 16385 bytes before runtime', async () => {
		const target = new TestWindow()
		const sendRuntimeMessage = vi.fn(async () => ({ ok: true, status: 'unknown' }))
		installPlatformBridgeContent(target, {
			sendRuntimeMessage,
			createAgent: vi.fn(),
			async saveAppearance() {},
		})
		const exactMessage = (size: number) => {
			const base = request('taskStatus', { operationId: 'size-op', payload: { padding: '' } })
			const baseBytes = new TextEncoder().encode(JSON.stringify(base)).byteLength
			return {
				...base,
				payload: { padding: 'x'.repeat(size - baseBytes) },
			}
		}

		target.emitMessage(exactMessage(16_384))
		await flushPromises()
		expect(sendRuntimeMessage).toHaveBeenCalledTimes(1)

		target.emitMessage(exactMessage(16_385))
		await flushPromises()
		expect(sendRuntimeMessage).toHaveBeenCalledTimes(1)
		expect(target.posted.at(-1)?.message).toMatchObject({
			action: 'error',
			error: { errorCode: 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE' },
		})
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

	it('lets only the newly background-bound content world answer after an extension reload', async () => {
		const bus = new BroadcastBus()
		const mainWorld = bus.createWorld('main')
		const oldContentWorld = bus.createWorld('old-content')
		const newContentWorld = bus.createWorld('new-content')
		const oldRuntimeMessages = new TestRuntimeMessages()
		const newRuntimeMessages = new TestRuntimeMessages()
		const oldRuntime = vi.fn(async () => {
			throw new Error('Extension context invalidated.')
		})
		const newRuntime = vi.fn(async (message: Record<string, unknown>) => {
			if (message.type === 'TASK_STATUS') return { ok: true, status: 'unknown' }
			return runtimeSuccess(message)
		})
		rawInstallPlatformBridgeContent(oldContentWorld, {
			allowUnboundSession: false,
			runtimeMessages: oldRuntimeMessages,
			sendRuntimeMessage: oldRuntime,
			createAgent: vi.fn(),
			async saveAppearance() {},
		})
		rawInstallPlatformBridgeContent(newContentWorld, {
			allowUnboundSession: false,
			runtimeMessages: newRuntimeMessages,
			sendRuntimeMessage: newRuntime,
			createAgent: vi.fn(),
			async saveAppearance() {},
		})
		oldRuntimeMessages.emit({
			type: 'PAGE_AGENT_PLATFORM_SESSION_INIT',
			protocolVersion: 2,
			bridgeSessionId: 'session-a',
			clientInstanceId: 'client-a',
		})
		newRuntimeMessages.emit({
			type: 'PAGE_AGENT_PLATFORM_SESSION_INIT',
			protocolVersion: 2,
			bridgeSessionId: 'session-a',
			clientInstanceId: 'client-a',
		})
		newRuntimeMessages.emit({
			type: 'PAGE_AGENT_PLATFORM_SESSION_INIT',
			protocolVersion: 2,
			bridgeSessionId: 'session-b',
			clientInstanceId: 'client-b',
		})
		const factory = installPlatformBridgeMain(mainWorld, {
			createOperationId: () => 'status-operation',
		})
		const session = factory.bindSession({
			bridgeSessionId: 'session-b',
			clientInstanceId: 'client-b',
		})

		await expect(session.taskStatus('fresh-task')).resolves.toEqual({ state: 'unknown' })
		expect(oldRuntime).not.toHaveBeenCalled()
		expect(newRuntime).toHaveBeenCalledWith({
			type: 'TASK_STATUS',
			requestId: 'fresh-task',
		})
		expect(
			bus.posted.filter(
				(item) => item.sender === 'old-content' && item.message.bridgeSessionId === 'session-b'
			)
		).toHaveLength(0)
	})

	it('bounds terminal task status history and evicts the oldest task first', async () => {
		const target = new TestWindow()
		const statusRequests: string[] = []
		installPlatformBridgeContent(target, {
			async sendRuntimeMessage(message) {
				if (message.type === 'TASK_LEASE_ACQUIRE') {
					return { ok: true, acquired: true, duplicate: false }
				}
				if (message.type === 'TASK_STATUS') {
					statusRequests.push(String(message.requestId))
					return { ok: true, status: 'unknown' }
				}
				return runtimeSuccess(message)
			},
			createAgent: () => new TestAgent([], Promise.resolve({ done: true })),
			async saveAppearance() {},
		})

		for (let index = 1; index <= 101; index++) {
			target.emitMessage(
				request('execute', {
					requestId: `task-${index}`,
					operationId: `execute-${index}`,
				})
			)
			await flushPromises()
		}
		target.emitMessage(request('taskStatus', { requestId: 'task-1', operationId: 'oldest' }))
		target.emitMessage(request('taskStatus', { requestId: 'task-2', operationId: 'recent' }))
		await flushPromises()

		expect(statusRequests).toEqual(['task-1'])
		expect(
			target.posted.find((item) => item.message.operationId === 'oldest')?.message.payload
		).toEqual({ state: 'unknown' })
		expect(
			target.posted.find((item) => item.message.operationId === 'recent')?.message.payload
		).toEqual({ state: 'completed' })
	})

	it('fails closed for a whitespace-only execute task before touching runtime', async () => {
		const target = new TestWindow()
		const sendRuntimeMessage = vi.fn()
		installPlatformBridgeContent(target, {
			sendRuntimeMessage,
			createAgent: vi.fn(),
			async saveAppearance() {},
		})
		target.emitMessage(
			request('execute', {
				payload: {
					clientInstanceId: 'client-current',
					task: ' \n\t ',
					config: { baseURL: 'https://indofun.ai', model: 'gpt-5' },
				},
			})
		)
		await flushPromises()

		expect(sendRuntimeMessage).not.toHaveBeenCalled()
		expect(target.posted[0]?.message.error).toEqual({
			errorCode: 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE',
		})
	})

	it.each([
		{
			name: 'official origin',
			input: { href: 'https://indofun.ai/studio', extensionToken: null, pageToken: null },
			expected: true,
		},
		{
			name: 'valid token pairing',
			input: {
				href: 'https://partner.example/studio',
				extensionToken: 'paired-token',
				pageToken: 'paired-token',
			},
			expected: true,
		},
		{
			name: 'invalid token pairing',
			input: {
				href: 'https://partner.example/studio',
				extensionToken: 'extension-token',
				pageToken: 'wrong-token',
			},
			expected: false,
		},
	])('initializes authorized bridge adapters in order for $name', async ({ input, expected }) => {
		const initialize = Reflect.get(platformBridgeContent, 'initializeAuthorizedPlatformBridges')
		expect(initialize).toBeTypeOf('function')
		const calls: string[] = []
		const initializeAuthorized = initialize as (
			authorization: typeof input,
			actions: {
				installV2(options: { allowUnboundSession: boolean }): void
				installLegacy(): void
				injectMainWorld(): Promise<unknown>
			}
		) => Promise<boolean>
		const result = await initializeAuthorized(input, {
			installV2: ({ allowUnboundSession }: { allowUnboundSession: boolean }) =>
				calls.push(allowUnboundSession ? 'v2:unbound' : 'v2:bound'),
			installLegacy: () => calls.push('legacy'),
			injectMainWorld: async () => {
				calls.push('main')
			},
		})

		expect(result).toBe(expected)
		expect(calls).toEqual(
			expected
				? [input.href === 'https://indofun.ai/studio' ? 'v2:bound' : 'v2:unbound', 'legacy', 'main']
				: []
		)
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
