import { describe, expect, it } from 'vitest'

import { PERSISTED_TASK_REDACTION, sanitizeSessionRecord } from './db'

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 }

describe('session persistence privacy', () => {
	it('removes independent message bodies from every free-text field of a sensitive session', () => {
		const body = 'private body'
		const record = sanitizeSessionRecord({
			id: 'session-1', task: `send "${body}" to Discord`, sensitive: true,
			history: [{
				type: 'step', stepIndex: 0,
				reflection: { memory: body, next_goal: `send ${body}` },
				action: { name: 'input_text', input: { index: 4, text: body }, output: body },
				usage, rawRequest: { body }, rawResponse: { body },
			}], status: 'stopped', createdAt: 1,
		})

		expect(record.task).toBe(PERSISTED_TASK_REDACTION)
		expect(record.sensitive).toBe(true)
		expect(record.requiresReentry).toBe(true)
		expect(record.status).toBe('stopped')
		expect(record.history[0]).toMatchObject({
			type: 'step', action: { name: 'input_text' }, usage,
		})
		expect(JSON.stringify(record)).not.toContain(body)
	})

	it('preserves non-Discord task, history and rerun compatibility', () => {
		const ordinary = {
			id: 'ordinary', task: 'read the example page', sensitive: false,
			history: [{ type: 'observation' as const, content: 'Example page' }],
			status: 'completed' as const, createdAt: 1,
		}
		const record = sanitizeSessionRecord(ordinary)

		expect(record.task).toBe(ordinary.task)
		expect(record.history).toEqual(ordinary.history)
		expect(record.requiresReentry).toBe(false)
	})

	it('migrates only explicitly marked legacy sensitive records', () => {
		const body = 'legacy private body'
		const sensitive = sanitizeSessionRecord({
			id: 'legacy-sensitive', task: `send ${body}`, requiresReentry: true,
			history: [{ type: 'error', message: body }], status: 'error', createdAt: 1,
		})
		const ordinary = sanitizeSessionRecord({
			id: 'legacy-ordinary', task: 'open example', history: [], status: 'completed', createdAt: 2,
		})

		expect(JSON.stringify(sensitive)).not.toContain(body)
		expect(ordinary.task).toBe('open example')
		expect(ordinary.requiresReentry).toBe(false)
	})

	it('allowlists sensitive records and redacts unknown future event shapes', () => {
		const body = 'future private body'
		const record = sanitizeSessionRecord({
			id: 'future-sensitive', task: body, sensitive: true,
			history: [{ type: 'future_event', content: body, nested: { body } }] as any,
			status: 'completed', createdAt: 3,
			futureTopLevelBody: body,
		} as any)

		expect(Object.keys(record).sort()).toEqual([
			'createdAt', 'history', 'id', 'requiresReentry', 'sensitive', 'status', 'task',
		])
		expect(record.history).toEqual([{
			type: 'error', message: '[sensitive Discord session content not persisted]',
		}])
		expect(JSON.stringify(record)).not.toContain(body)
	})

	it('allowlists known retry events instead of spreading runtime extras', () => {
		const body = 'retry private body'
		const record = sanitizeSessionRecord({
			id: 'retry-sensitive', task: body, sensitive: true,
			history: [{
				type: 'retry', message: body, attempt: 1, maxAttempts: 3,
				pendingBody: body, nested: { body },
			}] as any,
			status: 'error', createdAt: 4,
		})

		expect(record.history).toEqual([{
			type: 'retry', message: '[sensitive Discord session content not persisted]',
			attempt: 1, maxAttempts: 3,
		}])
		expect(JSON.stringify(record)).not.toContain(body)
	})
})
