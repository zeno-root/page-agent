import type { DiscordActionType } from './DiscordActionClassifier'

export interface DiscordRiskyActionInput {
	taskId: string
	connectionId: string | null
	tabId: number
	actionType: Exclude<DiscordActionType, 'safe'>
	targetSummary: string
	contentSummary: string | null
	/** Full content is transient and never copied to tombstones or persistence. */
	content: string | null
	/** Exact non-display value used only to bind the action in memory. */
	bindingValue?: string
	/** Opaque friend target produced by the current Discord conversation read. */
	targetRef?: string
}

export interface DiscordRiskConfirmation extends Omit<DiscordRiskyActionInput, 'bindingValue'> {
	confirmationId: string
	expiresAt: number
}

export interface DiscordConfirmationAuthorization {
	confirmationId: string
	authorizationToken: string
	tabId: number
	actionType: Exclude<DiscordActionType, 'safe'>
	targetSummary: string
	content: string | null
	bindingValue: string | null
	targetRef: string | null
}

type Decision = 'pending' | 'approved'
type TombstoneOutcome = 'rejected' | 'expired' | 'consumed' | 'target_changed' | 'revoked'

interface ActiveRecord {
	confirmation: DiscordRiskConfirmation
	exactBinding: string
	bindingValue: string | null
	decision: Decision
	timeoutId: ReturnType<typeof setTimeout> | null
	waiter: { resolve: () => void; reject: (error: Error) => void } | null
	authorizationToken: string | null
}

interface Tombstone {
	confirmationId: string
	outcome: TombstoneOutcome
}

export class DiscordConfirmationGate {
	private active: ActiveRecord | null = null
	private tombstone: Tombstone | null = null
	private readonly now: () => number
	private readonly ttlMs: number
	private readonly createId: () => string

	constructor(options: { now?: () => number; ttlMs?: number; createId?: () => string } = {}) {
		this.now = options.now ?? Date.now
		this.ttlMs = options.ttlMs ?? 60_000
		this.createId = options.createId ?? (() => crypto.randomUUID())
	}

	prepare(input: DiscordRiskyActionInput): DiscordRiskConfirmation {
		this.expireIfNeeded()
		const exactBinding = canonicalBinding(input)
		if (this.active) {
			if (constantTimeEqual(this.active.exactBinding, exactBinding)) {
				return this.active.confirmation
			}
			throw confirmationError('PAGE_AGENT_CONFIRMATION_REQUIRED')
		}

		const { bindingValue: _bindingValue, ...displayInput } = input
		const confirmation = Object.freeze({
			...displayInput,
			confirmationId: this.createId(),
			expiresAt: this.now() + this.ttlMs,
		})
		const active: ActiveRecord = {
			confirmation, exactBinding, bindingValue: input.bindingValue ?? null,
			decision: 'pending', timeoutId: null, waiter: null,
			authorizationToken: null,
		}
		active.timeoutId = setTimeout(() => {
			if (this.active === active) this.moveToTombstone('expired')
		}, this.ttlMs)
		this.active = active
		this.tombstone = null
		return confirmation
	}

	resolve(input: { confirmationId: string; decision: 'approve' | 'reject' }): DiscordConfirmationAuthorization | null {
		this.expireIfNeeded()
		if (!this.active || !constantTimeEqual(this.active.confirmation.confirmationId, input.confirmationId)) {
			throw confirmationError('PAGE_AGENT_CONFIRMATION_EXPIRED')
		}
		if (this.active.decision !== 'pending') {
			this.moveToTombstone('revoked')
			throw confirmationError('PAGE_AGENT_CONFIRMATION_EXPIRED')
		}
		if (input.decision === 'reject') {
			this.moveToTombstone('rejected')
			return null
		}
		this.active.decision = 'approved'
		this.active.authorizationToken = crypto.randomUUID()
		if (this.active.timeoutId) clearTimeout(this.active.timeoutId)
		this.active.timeoutId = null
		this.active.waiter?.resolve()
		return {
			confirmationId: this.active.confirmation.confirmationId,
			authorizationToken: this.active.authorizationToken,
			tabId: this.active.confirmation.tabId,
			actionType: this.active.confirmation.actionType,
			targetSummary: this.active.confirmation.targetSummary,
			content: this.active.confirmation.content,
			bindingValue: this.active.bindingValue,
			targetRef: this.active.confirmation.targetRef ?? null,
		}
	}

	waitForDecision(input: DiscordRiskyActionInput): Promise<void> {
		this.expireIfNeeded()
		const exactBinding = canonicalBinding(input)
		if (!this.active || !constantTimeEqual(this.active.exactBinding, exactBinding)) {
			return Promise.reject(confirmationError('PAGE_AGENT_CONFIRMATION_TARGET_CHANGED'))
		}
		if (this.active.decision === 'approved') return Promise.resolve()
		if (this.active.waiter) {
			return Promise.reject(confirmationError('PAGE_AGENT_CONFIRMATION_REQUIRED'))
		}
		return new Promise<void>((resolve, reject) => {
			if (!this.active) {
				reject(confirmationError('PAGE_AGENT_CONFIRMATION_EXPIRED'))
				return
			}
			this.active.waiter = { resolve, reject }
		})
	}

	consume(input: DiscordRiskyActionInput): string {
		this.expireIfNeeded()
		const exactBinding = canonicalBinding(input)
		if (!this.active) {
			if (this.tombstone) {
				const code = codeForOutcome(this.tombstone.outcome)
				this.tombstone = null
				throw confirmationError(code)
			}
			throw confirmationError('PAGE_AGENT_CONFIRMATION_REQUIRED')
		}
		if (!constantTimeEqual(this.active.exactBinding, exactBinding)) {
			this.moveToTombstone('target_changed')
			throw confirmationError('PAGE_AGENT_CONFIRMATION_TARGET_CHANGED')
		}
		if (this.active.decision !== 'approved') {
			throw confirmationError('PAGE_AGENT_CONFIRMATION_REQUIRED')
		}
		const authorizationToken = this.active.authorizationToken
		if (!authorizationToken) throw confirmationError('PAGE_AGENT_CONFIRMATION_REQUIRED')
		this.moveToTombstone('consumed')
		return authorizationToken
	}

	revokeTask(taskId: string): void {
		if (this.active?.confirmation.taskId === taskId) this.moveToTombstone('revoked')
	}

	current(): DiscordRiskConfirmation | null {
		this.expireIfNeeded()
		return this.active?.confirmation ?? null
	}

	private expireIfNeeded(): void {
		if (this.active && this.now() >= this.active.confirmation.expiresAt) {
			this.moveToTombstone('expired')
		}
	}

	private moveToTombstone(outcome: TombstoneOutcome): void {
		if (!this.active) return
		if (this.active.timeoutId) clearTimeout(this.active.timeoutId)
		const waiter = this.active.waiter
		this.tombstone = {
			confirmationId: this.active.confirmation.confirmationId,
			outcome,
		}
		this.active = null
		if (waiter && outcome !== 'consumed') waiter.reject(confirmationError(codeForOutcome(outcome)))
	}
}

function canonicalBinding(input: DiscordRiskyActionInput): string {
	return JSON.stringify([
		input.taskId, input.connectionId, input.tabId, input.actionType, input.targetSummary,
		input.content, input.bindingValue ?? null, input.targetRef ?? null,
	])
}

let activeGate: DiscordConfirmationGate | null = null

export function activateDiscordConfirmationGate(gate: DiscordConfirmationGate): () => void {
	activeGate = gate
	return () => {
		if (activeGate === gate) activeGate = null
	}
}

export function resolveActiveDiscordConfirmation(input: {
	confirmationId: string
	decision: 'approve' | 'reject'
}): DiscordConfirmationAuthorization | null {
	if (!activeGate) throw confirmationError('PAGE_AGENT_CONFIRMATION_EXPIRED')
	return activeGate.resolve(input)
}

/** Fixed-size digest comparison keeps mismatch location from changing comparison work. */
function constantTimeEqual(left: string, right: string): boolean {
	const length = Math.max(left.length, right.length)
	let mismatch = left.length ^ right.length
	for (let index = 0; index < length; index += 1) {
		mismatch |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0)
	}
	return mismatch === 0
}

function codeForOutcome(outcome: TombstoneOutcome): string {
	if (outcome === 'rejected') return 'PAGE_AGENT_CONFIRMATION_REJECTED'
	if (outcome === 'target_changed') return 'PAGE_AGENT_CONFIRMATION_TARGET_CHANGED'
	return 'PAGE_AGENT_CONFIRMATION_EXPIRED'
}

function confirmationError(code: string): Error & { code: string } {
	const error = new Error(code) as Error & { code: string }
	error.code = code
	return error
}
