import type { ExecutionResult } from '@page-agent/core'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'

import {
	type PageAgentExtV2Factory,
	type RunningDuplicateExecutionResult,
	installPlatformBridgeMain,
} from './platformBridge.main'

class TestWindow extends EventTarget {
	readonly location = { origin: 'https://indofun.ai' }
	readonly posted: { message: unknown; targetOrigin: string }[] = []
	readonly listenerCounts = new Map<string, number>()
	PAGE_AGENT_EXT_V2?: PageAgentExtV2Factory

	override addEventListener(
		type: string,
		callback: EventListenerOrEventListenerObject | null,
		options?: AddEventListenerOptions | boolean
	): void {
		super.addEventListener(type, callback, options)
		this.listenerCounts.set(type, (this.listenerCounts.get(type) ?? 0) + 1)
	}

	override removeEventListener(
		type: string,
		callback: EventListenerOrEventListenerObject | null,
		options?: EventListenerOptions | boolean
	): void {
		super.removeEventListener(type, callback, options)
		this.listenerCounts.set(type, Math.max(0, (this.listenerCounts.get(type) ?? 0) - 1))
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

function bindSession(target: TestWindow) {
	const factory = installPlatformBridgeMain(target, {
		requestTimeoutMs: 1_000,
		heartbeatTimeoutMs: 3_000,
		createOperationId: (() => {
			let next = 0
			return () => `operation-${++next}`
		})(),
	})
	return factory.bindSession({
		bridgeSessionId: 'session-current',
		clientInstanceId: 'client-current',
	})
}

function response(
	requestId: string,
	type: 'ack' | 'status_change' | 'activity' | 'heartbeat' | 'result' | 'error',
	payload?: unknown,
	bridgeSessionId = 'session-current',
	operationId = 'operation-1'
) {
	return {
		channel: 'PAGE_AGENT_EXT_V2_RESPONSE',
		protocolVersion: 2,
		bridgeSessionId,
		requestId,
		operationId,
		action: type,
		...(type === 'error' ? { error: payload } : { payload }),
	}
}

describe('platform bridge main-world lifecycle', () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it('installs one frozen factory and emits readiness only once', () => {
		const target = new TestWindow()
		let readyCount = 0
		target.addEventListener('page-agent-ext-v2-ready', () => readyCount++)

		const first = installPlatformBridgeMain(target)
		const duplicate = installPlatformBridgeMain(target)

		expect(duplicate).toBe(first)
		expect(target.PAGE_AGENT_EXT_V2).toBe(first)
		expect(first.protocolVersion).toBe(2)
		expect(first.capabilities).toEqual(['execute', 'stop', 'taskStatus', 'appearance'])
		expect(Object.isFrozen(first)).toBe(true)
		expect(readyCount).toBe(1)
		expect(target.listenerCounts.get('message') ?? 0).toBe(0)
	})

	it('returns a frozen session bound to validated immutable ids', () => {
		const target = new TestWindow()
		const factory = installPlatformBridgeMain(target)

		expect(() => factory.bindSession({ bridgeSessionId: '', clientInstanceId: 'client' })).toThrow(
			'bridgeSessionId'
		)
		expect(() =>
			factory.bindSession({ bridgeSessionId: 'session', clientInstanceId: 'x'.repeat(65) })
		).toThrow('clientInstanceId')

		const session = factory.bindSession({
			bridgeSessionId: 'session-current',
			clientInstanceId: 'client-current',
		})
		expect(Object.isFrozen(session)).toBe(true)
		expect(session.protocolVersion).toBe(2)
		expect(typeof session.ping).toBe('function')
	})

	it('handles ACK before completion and cleans the request listener and timers on result', async () => {
		const target = new TestWindow()
		const session = bindSession(target)
		const onStatusChange = vi.fn()
		const execution = session.execute({
			requestId: 'execute-1',
			clientInstanceId: 'client-current',
			task: 'Open the dashboard',
			config: {
				baseURL: 'https://indofun.ai/api/page-agent/llm-proxy',
				model: 'gpt-5',
				onStatusChange,
			},
		})

		expect(target.posted).toEqual([
			{
				targetOrigin: 'https://indofun.ai',
				message: expect.objectContaining({
					channel: 'PAGE_AGENT_EXT_V2_REQUEST',
					protocolVersion: 2,
					bridgeSessionId: 'session-current',
					clientInstanceId: 'client-current',
					requestId: 'execute-1',
					operationId: 'operation-1',
					action: 'execute',
				}),
			},
		])
		expect(target.listenerCounts.get('message')).toBe(1)

		target.emitMessage(response('execute-1', 'ack', { state: 'running' }))
		expect(onStatusChange).toHaveBeenCalledWith('running')
		await vi.advanceTimersByTimeAsync(1_100)

		const terminalResult: ExecutionResult = { success: true, data: 'done', history: [] }
		target.emitMessage(response('execute-1', 'result', terminalResult))
		await expect(execution).resolves.toEqual(terminalResult)
		expect(target.listenerCounts.get('message')).toBe(0)
		expect(vi.getTimerCount()).toBe(0)
	})

	it('types and resolves a running duplicate result without waiting for heartbeat timeout', async () => {
		const target = new TestWindow()
		const session = bindSession(target)
		const onStatusChange = vi.fn()
		const execution = session.execute({
			requestId: 'duplicate-1',
			clientInstanceId: 'client-current',
			task: 'Open the dashboard',
			config: {
				baseURL: 'https://indofun.ai/api/page-agent/llm-proxy',
				model: 'gpt-5',
				onStatusChange,
			},
		})
		expectTypeOf(execution).toEqualTypeOf<
			Promise<ExecutionResult | RunningDuplicateExecutionResult>
		>()

		target.emitMessage(response('duplicate-1', 'ack', { state: 'running', duplicate: true }))
		target.emitMessage(
			response('duplicate-1', 'result', {
				state: 'running',
				duplicate: true,
				reconciled: true,
			})
		)

		await expect(execution).resolves.toEqual({
			state: 'running',
			duplicate: true,
			reconciled: true,
		})
		expect(onStatusChange).toHaveBeenCalledTimes(1)
		expect(onStatusChange).toHaveBeenCalledWith('running')
		expect(target.listenerCounts.get('message')).toBe(0)
		expect(vi.getTimerCount()).toBe(0)
	})

	it('drops stale-session responses before callbacks or settlement', async () => {
		const target = new TestWindow()
		const session = bindSession(target)
		const onActivity = vi.fn()
		const execution = session.execute({
			requestId: 'execute-1',
			clientInstanceId: 'client-current',
			task: 'Open the dashboard',
			config: {
				baseURL: 'https://indofun.ai/api/page-agent/llm-proxy',
				model: 'gpt-5',
				onActivity,
			},
		})

		target.emitMessage(response('execute-1', 'activity', { text: 'stale' }, 'session-old'))
		target.emitMessage(response('execute-1', 'result', { stale: true }, 'session-old'))
		target.emitMessage(
			response('execute-1', 'activity', { text: 'wrong operation' }, 'session-current', 'old-op')
		)
		expect(onActivity).not.toHaveBeenCalled()
		expect(target.listenerCounts.get('message')).toBe(1)

		target.emitMessage(response('execute-1', 'result', { current: true }))
		await expect(execution).resolves.toEqual({ current: true })
	})

	it('classifies a missing post-ACK heartbeat and cleans its lifecycle', async () => {
		const target = new TestWindow()
		const session = bindSession(target)
		const execution = session.execute({
			requestId: 'execute-1',
			clientInstanceId: 'client-current',
			task: 'Open the dashboard',
			config: { baseURL: 'https://indofun.ai', model: 'gpt-5' },
		})
		target.emitMessage(response('execute-1', 'ack', { state: 'running' }))
		const rejected = expect(execution).rejects.toMatchObject({
			code: 'PAGE_AGENT_BRIDGE_HEARTBEAT_TIMEOUT',
		})

		await vi.advanceTimersByTimeAsync(3_001)

		await rejected
		expect(target.listenerCounts.get('message')).toBe(0)
		expect(vi.getTimerCount()).toBe(0)
	})

	it('rejects initial request timeout and explicit errors with full cleanup', async () => {
		const target = new TestWindow()
		const session = bindSession(target)
		const timedOut = session.ping()
		const timedOutRejection = expect(timedOut).rejects.toMatchObject({
			code: 'PAGE_AGENT_BRIDGE_HEARTBEAT_TIMEOUT',
		})

		await vi.advanceTimersByTimeAsync(1_001)
		await timedOutRejection
		expect(target.listenerCounts.get('message')).toBe(0)

		const stopped = session.stop('stop-1')
		target.emitMessage(
			response(
				'stop-1',
				'error',
				{
					errorCode: 'PAGE_AGENT_EXTENSION_CONTEXT_INVALIDATED',
				},
				'session-current',
				'operation-2'
			)
		)
		await expect(stopped).rejects.toMatchObject({
			code: 'PAGE_AGENT_EXTENSION_CONTEXT_INVALIDATED',
		})
		expect(target.listenerCounts.get('message')).toBe(0)
		expect(vi.getTimerCount()).toBe(0)
	})

	it('uses one unique listener per pending request and dispose removes all lifecycle resources', async () => {
		const target = new TestWindow()
		const session = bindSession(target)
		const ping = session.ping()
		const status = session.taskStatus('status-1')

		expect(target.listenerCounts.get('message')).toBe(2)
		expect(vi.getTimerCount()).toBe(2)
		session.dispose()

		await expect(ping).rejects.toMatchObject({ code: 'PAGE_AGENT_TASK_INTERRUPTED' })
		await expect(status).rejects.toMatchObject({ code: 'PAGE_AGENT_TASK_INTERRUPTED' })
		expect(target.listenerCounts.get('message')).toBe(0)
		expect(vi.getTimerCount()).toBe(0)
		expect(() => session.ping()).toThrow('disposed')
	})

	it.each([undefined, '', 'x'.repeat(129)])(
		'ignores a malformed response without the current valid operationId %#',
		async (operationId) => {
			const target = new TestWindow()
			const session = bindSession(target)
			const ping = session.ping()
			const outcome = ping.then(
				(value) => value,
				(error) => ({ error })
			)
			target.emitMessage({
				channel: 'PAGE_AGENT_EXT_V2_RESPONSE',
				protocolVersion: 2,
				bridgeSessionId: 'session-current',
				requestId: 'client-current',
				operationId,
				action: 'result',
				payload: { bridgeSessionId: 'session-current' },
			})
			expect(target.listenerCounts.get('message')).toBe(1)
			target.emitMessage(
				response(
					'client-current',
					'result',
					{ bridgeSessionId: 'session-current' },
					'session-current',
					'operation-1'
				)
			)

			await expect(outcome).resolves.toEqual({ bridgeSessionId: 'session-current' })
			expect(target.listenerCounts.get('message')).toBe(0)
		}
	)

	it('fails only the matching operation for malformed concurrent same-task responses', async () => {
		const target = new TestWindow()
		const session = bindSession(target)
		const execution = session.execute({
			requestId: 'task-1',
			clientInstanceId: 'client-current',
			task: 'Open the dashboard',
			config: { baseURL: 'https://indofun.ai', model: 'gpt-5' },
		})
		const executionOutcome = execution.then(
			(value) => value,
			(error) => ({ error })
		)
		const status = session.taskStatus('task-1')
		const statusRejection = expect(status).rejects.toMatchObject({
			code: 'PAGE_AGENT_PROTOCOL_INCOMPATIBLE',
		})

		target.emitMessage({
			channel: 'PAGE_AGENT_EXT_V2_RESPONSE',
			protocolVersion: 2,
			bridgeSessionId: 'session-current',
			requestId: 'task-1',
			operationId: 'operation-2',
			action: 'unknown_response',
		})
		await statusRejection
		expect(target.listenerCounts.get('message')).toBe(1)

		target.emitMessage(
			response('task-1', 'result', { current: true }, 'session-current', 'operation-1')
		)
		await expect(executionOutcome).resolves.toEqual({ current: true })
		expect(target.listenerCounts.get('message')).toBe(0)
	})
})
