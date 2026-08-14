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
}

export interface DiscordRiskConfirmation extends Omit<DiscordRiskyActionInput, 'bindingValue'> {
	confirmationId: string
	expiresAt: number
}

type Decision = 'pending' | 'approved'
type TombstoneOutcome = 'rejected' | 'expired' | 'consumed' | 'target_changed' | 'revoked'

interface ActiveRecord {
	confirmation: DiscordRiskConfirmation
	fingerprint: string
	decision: Decision
}

interface Tombstone {
	confirmationId: string
	fingerprint: string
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
		const fingerprint = fingerprintAction(input)
		if (this.active) {
			if (constantTimeEqual(this.active.fingerprint, fingerprint)) {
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
		this.active = { confirmation, fingerprint, decision: 'pending' }
		this.tombstone = null
		return confirmation
	}

	resolve(input: { confirmationId: string; decision: 'approve' | 'reject' }): void {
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
			return
		}
		this.active.decision = 'approved'
	}

	consume(input: DiscordRiskyActionInput): void {
		this.expireIfNeeded()
		const fingerprint = fingerprintAction(input)
		if (!this.active) {
			if (this.tombstone && constantTimeEqual(this.tombstone.fingerprint, fingerprint)) {
				const code = codeForOutcome(this.tombstone.outcome)
				this.tombstone = null
				throw confirmationError(code)
			}
			throw confirmationError('PAGE_AGENT_CONFIRMATION_REQUIRED')
		}
		if (!constantTimeEqual(this.active.fingerprint, fingerprint)) {
			this.moveToTombstone('target_changed')
			throw confirmationError('PAGE_AGENT_CONFIRMATION_TARGET_CHANGED')
		}
		if (this.active.decision !== 'approved') {
			throw confirmationError('PAGE_AGENT_CONFIRMATION_REQUIRED')
		}
		this.moveToTombstone('consumed')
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
		this.tombstone = {
			confirmationId: this.active.confirmation.confirmationId,
			fingerprint: this.active.fingerprint,
			outcome,
		}
		this.active = null
	}
}

function fingerprintAction(input: DiscordRiskyActionInput): string {
	return digest([
		input.taskId,
		input.connectionId ?? '',
		String(input.tabId),
		input.actionType,
		input.targetSummary,
		input.contentSummary ?? '',
		input.content ?? '',
		input.bindingValue ?? '',
	].join('\u001f'))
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
}): void {
	if (!activeGate) throw confirmationError('PAGE_AGENT_CONFIRMATION_EXPIRED')
	activeGate.resolve(input)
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

function digest(value: string): string {
	let high = 0xcbf29ce4
	let low = 0x84222325
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index)
		low ^= code
		low = Math.imul(low, 0x1b3)
		high ^= code >>> 8
		high = Math.imul(high, 0x1000193)
	}
	return `${(high >>> 0).toString(16).padStart(8, '0')}${(low >>> 0).toString(16).padStart(8, '0')}`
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
