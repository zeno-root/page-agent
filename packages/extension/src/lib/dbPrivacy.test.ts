import { describe, expect, it } from 'vitest'

import { PERSISTED_TASK_REDACTION, sanitizeSessionRecord } from './db'

describe('session persistence privacy', () => {
	it('replaces every task and strips its copies from durable history', () => {
		const secret = 'send "private body" after navigating to Discord'
		const record = sanitizeSessionRecord({
			id: 'session-1', task: secret, history: [{
				type: 'error', message: `Failed task: ${secret}`, rawResponse: { task: secret },
			}], status: 'stopped', createdAt: 1,
			requiresReentry: false,
		})

		expect(record.task).toBe(PERSISTED_TASK_REDACTION)
		expect(record.requiresReentry).toBe(true)
		expect(record.status).toBe('stopped')
		expect(record.history).toEqual([{
			type: 'error', message: `Failed task: ${PERSISTED_TASK_REDACTION}`,
		}])
		expect(JSON.stringify(record)).not.toContain(secret)
	})

	it('redacts legacy records on read and keeps the stable marker idempotent', () => {
		const legacySecret = 'legacy private Discord task'
		const legacy = sanitizeSessionRecord({
			id: 'legacy', task: legacySecret, history: [], status: 'completed', createdAt: 1,
			requiresReentry: false,
		})
		const again = sanitizeSessionRecord(legacy)

		expect(legacy.task).toBe(PERSISTED_TASK_REDACTION)
		expect(legacy.requiresReentry).toBe(true)
		expect(again).toEqual(legacy)
		expect(JSON.stringify(again)).not.toContain(legacySecret)
	})
})
