import { describe, expect, it, vi } from 'vitest'

import { DiscordConfirmationGate, type DiscordRiskyActionInput } from './DiscordConfirmationGate'

const action = (overrides: Partial<DiscordRiskyActionInput> = {}): DiscordRiskyActionInput => ({
	taskId: 'task-1',
	connectionId: 'connection-1',
	tabId: 7,
	actionType: 'send_message',
	targetSummary: 'Server / #general / message composer',
	contentSummary: 'message with 5 characters',
	content: 'hello',
	...overrides,
})

function expectCode(fn: () => unknown, code: string) {
	try {
		fn()
		throw new Error('Expected operation to throw')
	} catch (error) {
		expect((error as { code?: string }).code).toBe(code)
	}
}

describe('DiscordConfirmationGate', () => {
	it('blocks the first mutation and exposes its full content only in the in-memory confirmation', () => {
		const gate = new DiscordConfirmationGate({ createId: () => 'confirmation-1' })
		const confirmation = gate.prepare(action())

		expect(confirmation).toMatchObject({
			confirmationId: 'confirmation-1', taskId: 'task-1', tabId: 7,
			actionType: 'send_message', content: 'hello',
		})
		expectCode(() => gate.consume(action()), 'PAGE_AGENT_CONFIRMATION_REQUIRED')
	})

	it('allows one exact action after approval and rejects replay', () => {
		const gate = new DiscordConfirmationGate({ createId: () => 'confirmation-1' })
		gate.prepare(action())
		gate.resolve({ confirmationId: 'confirmation-1', decision: 'approve' })
		expect(() => gate.consume(action())).not.toThrow()
		expectCode(() => gate.consume(action()), 'PAGE_AGENT_CONFIRMATION_EXPIRED')
	})

	it('fails closed after rejection, timeout, task end, and exact binding changes', () => {
		let now = 10
		const gate = new DiscordConfirmationGate({ now: () => now, ttlMs: 100, createId: () => 'c1' })
		gate.prepare(action())
		gate.resolve({ confirmationId: 'c1', decision: 'reject' })
		expectCode(() => gate.consume(action()), 'PAGE_AGENT_CONFIRMATION_REJECTED')

		const expired = new DiscordConfirmationGate({ now: () => now, ttlMs: 100, createId: () => 'c2' })
		expired.prepare(action())
		expired.resolve({ confirmationId: 'c2', decision: 'approve' })
		now = 111
		expectCode(() => expired.consume(action()), 'PAGE_AGENT_CONFIRMATION_EXPIRED')

		for (const changed of [
			{ connectionId: 'connection-2' }, { tabId: 8 }, { actionType: 'edit_message' as const },
			{ targetSummary: 'other target' }, { contentSummary: 'different summary' }, { content: 'HELLO' },
		]) {
			const changedGate = new DiscordConfirmationGate({ createId: () => `changed-${JSON.stringify(changed)}` })
			changedGate.prepare(action())
			changedGate.resolve({ confirmationId: changedGate.current()!.confirmationId, decision: 'approve' })
			expectCode(() => changedGate.consume(action(changed)), 'PAGE_AGENT_CONFIRMATION_TARGET_CHANGED')
		}

		const revoked = new DiscordConfirmationGate({ createId: () => 'c3' })
		revoked.prepare(action())
		revoked.resolve({ confirmationId: 'c3', decision: 'approve' })
		revoked.revokeTask('task-1')
		expectCode(() => revoked.consume(action()), 'PAGE_AGENT_CONFIRMATION_EXPIRED')
	})

	it('rejects a concurrent different mutation and does not replace the pending confirmation', () => {
		const gate = new DiscordConfirmationGate({ createId: vi.fn(() => 'confirmation-1') })
		const first = gate.prepare(action())
		expectCode(
			() => gate.prepare(action({ actionType: 'delete_message', targetSummary: 'message 2' })),
			'PAGE_AGENT_CONFIRMATION_REQUIRED'
		)
		expect(gate.current()).toEqual(first)
	})

	it('rejects unknown and replayed confirmation ids', () => {
		const gate = new DiscordConfirmationGate({ createId: () => 'c1' })
		gate.prepare(action())
		expectCode(
			() => gate.resolve({ confirmationId: 'other', decision: 'approve' }),
			'PAGE_AGENT_CONFIRMATION_EXPIRED'
		)
		gate.resolve({ confirmationId: 'c1', decision: 'approve' })
		gate.consume(action())
		expectCode(
			() => gate.resolve({ confirmationId: 'c1', decision: 'approve' }),
			'PAGE_AGENT_CONFIRMATION_EXPIRED'
		)
	})

	it('revokes an approval when its confirmation id is resolved twice before consumption', () => {
		const gate = new DiscordConfirmationGate({ createId: () => 'c1' })
		gate.prepare(action())
		gate.resolve({ confirmationId: 'c1', decision: 'approve' })
		expectCode(
			() => gate.resolve({ confirmationId: 'c1', decision: 'approve' }),
			'PAGE_AGENT_CONFIRMATION_EXPIRED'
		)
		expectCode(() => gate.consume(action()), 'PAGE_AGENT_CONFIRMATION_EXPIRED')
	})
})
