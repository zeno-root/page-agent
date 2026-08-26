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
			{ targetSummary: 'other target' }, { content: 'HELLO' },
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

	it('compares the exact canonical action rather than a colliding custom digest', () => {
		const gate = new DiscordConfirmationGate({ createId: () => 'c1' })
		gate.prepare(action({ content: '0000020a' }))
		gate.resolve({ confirmationId: 'c1', decision: 'approve' })
		expectCode(
			() => gate.consume(action({ content: '00001a94' })),
			'PAGE_AGENT_CONFIRMATION_TARGET_CHANGED'
		)
	})

	it('binds a direct-message approval to its full content and current conversation nonce', () => {
		const gate = new DiscordConfirmationGate({ createId: () => 'c1' })
		const approved = action({
			content: 'exact draft',
			contentSummary: '12 characters',
			bindingValue: 'conversation_1',
			targetRef: 'dm_current_friend',
		})
		gate.prepare(approved)
		gate.resolve({ confirmationId: 'c1', decision: 'approve' })

		expectCode(
			() => gate.consume({ ...approved, bindingValue: 'conversation_2' }),
			'PAGE_AGENT_CONFIRMATION_TARGET_CHANGED'
		)
		const changedTarget = new DiscordConfirmationGate({ createId: () => 'c-target' })
		changedTarget.prepare(approved)
		changedTarget.resolve({ confirmationId: 'c-target', decision: 'approve' })
		expectCode(
			() => changedTarget.consume({ ...approved, targetRef: 'dm_other_friend' }),
			'PAGE_AGENT_CONFIRMATION_TARGET_CHANGED'
		)

		const summaryOnly = new DiscordConfirmationGate({ createId: () => 'c2' })
		summaryOnly.prepare(approved)
		summaryOnly.resolve({ confirmationId: 'c2', decision: 'approve' })
		expect(() => summaryOnly.consume({ ...approved, contentSummary: 'edited display summary' })).not.toThrow()
	})

	it('exports the approved direct-message binding only to the transient authorization handoff', () => {
		const gate = new DiscordConfirmationGate({ createId: () => 'c1' })
		const approved = action({
			targetSummary: 'Alpha direct-message composer', content: 'exact draft',
			bindingValue: 'conversation_1',
		})
		gate.prepare(approved)
		expect(gate.resolve({ confirmationId: 'c1', decision: 'approve' })).toMatchObject({
			confirmationId: 'c1', tabId: 7, actionType: 'send_message',
			targetSummary: 'Alpha direct-message composer', content: 'exact draft',
			bindingValue: 'conversation_1',
			targetRef: null,
		})
	})

	it('settles an awaiting action deterministically on approve, reject, timeout, and revoke', async () => {
		vi.useFakeTimers()
		try {
			const approved = new DiscordConfirmationGate({ createId: () => 'approve' })
			approved.prepare(action())
			const approval = approved.waitForDecision(action())
			approved.resolve({ confirmationId: 'approve', decision: 'approve' })
			await expect(approval).resolves.toBeUndefined()

			const rejected = new DiscordConfirmationGate({ createId: () => 'reject' })
			rejected.prepare(action())
			const rejection = rejected.waitForDecision(action())
			const rejectedExpectation = expect(rejection).rejects.toMatchObject({ code: 'PAGE_AGENT_CONFIRMATION_REJECTED' })
			rejected.resolve({ confirmationId: 'reject', decision: 'reject' })
			await rejectedExpectation

			const expired = new DiscordConfirmationGate({ createId: () => 'expire', ttlMs: 100 })
			expired.prepare(action())
			const expiration = expired.waitForDecision(action())
			const expiredExpectation = expect(expiration).rejects.toMatchObject({ code: 'PAGE_AGENT_CONFIRMATION_EXPIRED' })
			await vi.advanceTimersByTimeAsync(100)
			await expiredExpectation

			const revoked = new DiscordConfirmationGate({ createId: () => 'revoke' })
			revoked.prepare(action())
			const revocation = revoked.waitForDecision(action())
			const revokedExpectation = expect(revocation).rejects.toMatchObject({ code: 'PAGE_AGENT_CONFIRMATION_EXPIRED' })
			revoked.revokeTask('task-1')
			await revokedExpectation
		} finally {
			vi.useRealTimers()
		}
	})
})
