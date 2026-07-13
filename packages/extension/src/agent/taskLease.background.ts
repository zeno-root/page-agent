export const TASK_LEASE_STORAGE_KEY = 'PageAgentTaskLeaseV2'
export const TASK_TERMINAL_LEDGER_STORAGE_KEY = 'PageAgentTerminalTaskStatesV2'
export const DEFAULT_TASK_LEASE_TTL_MS = 30_000
export const MAX_TASK_TERMINAL_TOMBSTONES = 100

export interface TaskLease {
	requestId: string
	clientInstanceId: string
	state: 'running'
	startedAt: number
	lastHeartbeatAt: number
}

export interface TaskTerminalTombstone {
	requestId: string
	clientInstanceId: string
	state: 'completed' | 'interrupted'
	finishedAt: number
}

export type TaskLeaseAcquisition =
	| { acquired: true; duplicate: false; lease: TaskLease }
	| { acquired: false; duplicate: true; lease: TaskLease }
	| { acquired: false; duplicate: true; terminal: TaskTerminalTombstone }

export class TaskLeaseBusyError extends Error {
	readonly code = 'PAGE_AGENT_BUSY'

	constructor() {
		super('Another page agent task is already running')
		this.name = 'TaskLeaseBusyError'
	}
}

export class TaskLeaseInterruptedError extends Error {
	readonly code = 'PAGE_AGENT_TASK_INTERRUPTED'

	constructor() {
		super('The page agent task lease is no longer running')
		this.name = 'TaskLeaseInterruptedError'
	}
}

export interface TaskLeaseManager {
	acquire(input: { requestId: string; clientInstanceId: string }): Promise<TaskLeaseAcquisition>
	heartbeat(requestId: string): Promise<TaskLease>
	status(requestId: string): Promise<'running' | 'completed' | 'interrupted' | 'unknown'>
	finalize(
		requestId: string,
		state: 'completed' | 'interrupted'
	): Promise<'completed' | 'interrupted' | 'unknown'>
	release(requestId: string): Promise<void>
}

export function createTaskLeaseManager(deps: {
	storage: Pick<chrome.storage.StorageArea, 'get' | 'set' | 'remove'>
	now: () => number
	ttlMs?: number
}): TaskLeaseManager {
	const ttlMs = deps.ttlMs ?? DEFAULT_TASK_LEASE_TTL_MS
	let operationQueue = Promise.resolve()

	function enqueue<T>(operation: () => Promise<T>): Promise<T> {
		const result = operationQueue.then(operation)
		operationQueue = result.then(
			() => undefined,
			() => undefined
		)
		return result
	}

	async function readLease(): Promise<TaskLease | null> {
		const result = await deps.storage.get(TASK_LEASE_STORAGE_KEY)
		return parseTaskLease(result[TASK_LEASE_STORAGE_KEY])
	}

	async function writeLease(lease: TaskLease): Promise<void> {
		await deps.storage.set({ [TASK_LEASE_STORAGE_KEY]: lease })
	}

	async function readTerminalLedger(): Promise<TaskTerminalTombstone[]> {
		const result = await deps.storage.get(TASK_TERMINAL_LEDGER_STORAGE_KEY)
		return parseTerminalLedger(result[TASK_TERMINAL_LEDGER_STORAGE_KEY])
	}

	async function writeTerminal(
		ledger: TaskTerminalTombstone[],
		tombstone: TaskTerminalTombstone
	): Promise<void> {
		const next = ledger.filter((item) => item.requestId !== tombstone.requestId)
		next.push(tombstone)
		await deps.storage.set({
			[TASK_TERMINAL_LEDGER_STORAGE_KEY]: next.slice(-MAX_TASK_TERMINAL_TOMBSTONES),
		})
	}

	async function finalizeLease(
		lease: TaskLease,
		state: 'completed' | 'interrupted',
		ledger: TaskTerminalTombstone[]
	): Promise<TaskTerminalTombstone> {
		const tombstone: TaskTerminalTombstone = {
			requestId: lease.requestId,
			clientInstanceId: lease.clientInstanceId,
			state,
			finishedAt: deps.now(),
		}
		// The tombstone must be durable before the global running lease is released.
		await writeTerminal(ledger, tombstone)
		await deps.storage.remove(TASK_LEASE_STORAGE_KEY)
		return tombstone
	}

	function isExpired(lease: TaskLease): boolean {
		return deps.now() - lease.lastHeartbeatAt >= ttlMs
	}

	return {
		acquire(input) {
			return enqueue(async () => {
				const ledger = await readTerminalLedger()
				const terminal = ledger.find((item) => item.requestId === input.requestId)
				if (terminal) return { acquired: false, duplicate: true, terminal }
				const existing = await readLease()
				if (existing && isExpired(existing)) {
					const interrupted = await finalizeLease(existing, 'interrupted', ledger)
					if (existing.requestId === input.requestId) {
						return { acquired: false, duplicate: true, terminal: interrupted }
					}
				}
				if (existing && !isExpired(existing)) {
					if (existing.requestId === input.requestId) {
						return { acquired: false, duplicate: true, lease: existing }
					}
					throw new TaskLeaseBusyError()
				}

				const now = deps.now()
				const lease: TaskLease = {
					requestId: input.requestId,
					clientInstanceId: input.clientInstanceId,
					state: 'running',
					startedAt: now,
					lastHeartbeatAt: now,
				}
				await writeLease(lease)
				return { acquired: true, duplicate: false, lease }
			})
		},

		heartbeat(requestId) {
			return enqueue(async () => {
				const existing = await readLease()
				if (!existing || existing.requestId !== requestId || isExpired(existing)) {
					throw new TaskLeaseInterruptedError()
				}

				const lease: TaskLease = {
					...existing,
					lastHeartbeatAt: deps.now(),
				}
				await writeLease(lease)
				return lease
			})
		},

		status(requestId) {
			return enqueue(async () => {
				const ledger = await readTerminalLedger()
				const terminal = ledger.find((item) => item.requestId === requestId)
				if (terminal) return terminal.state
				const existing = await readLease()
				if (!existing || existing.requestId !== requestId) return 'unknown'
				if (!isExpired(existing)) return 'running'
				await finalizeLease(existing, 'interrupted', ledger)
				return 'interrupted'
			})
		},

		finalize(requestId, state) {
			return enqueue(async () => {
				const ledger = await readTerminalLedger()
				const terminal = ledger.find((item) => item.requestId === requestId)
				if (terminal) return terminal.state
				const existing = await readLease()
				if (!existing || existing.requestId !== requestId) return 'unknown'
				return (await finalizeLease(existing, state, ledger)).state
			})
		},

		release(requestId) {
			return enqueue(async () => {
				const existing = await readLease()
				if (existing?.requestId === requestId) {
					await deps.storage.remove(TASK_LEASE_STORAGE_KEY)
				}
			})
		},
	}
}

function parseTerminalLedger(value: unknown): TaskTerminalTombstone[] {
	if (!Array.isArray(value)) return []
	const parsed: TaskTerminalTombstone[] = []
	for (const entry of value.slice(-MAX_TASK_TERMINAL_TOMBSTONES)) {
		if (!isPlainObject(entry)) continue
		if (typeof entry.requestId !== 'string' || entry.requestId.length === 0) continue
		if (typeof entry.clientInstanceId !== 'string' || entry.clientInstanceId.length === 0) continue
		if (entry.state !== 'completed' && entry.state !== 'interrupted') continue
		if (!isFiniteTimestamp(entry.finishedAt)) continue
		parsed.push({
			requestId: entry.requestId,
			clientInstanceId: entry.clientInstanceId,
			state: entry.state,
			finishedAt: entry.finishedAt,
		})
	}
	return parsed
}

function parseTaskLease(value: unknown): TaskLease | null {
	if (!isPlainObject(value)) return null
	if (typeof value.requestId !== 'string') return null
	if (typeof value.clientInstanceId !== 'string') return null
	if (value.state !== 'running') return null
	if (!isFiniteTimestamp(value.startedAt) || !isFiniteTimestamp(value.lastHeartbeatAt)) return null

	return {
		requestId: value.requestId,
		clientInstanceId: value.clientInstanceId,
		state: 'running',
		startedAt: value.startedAt,
		lastHeartbeatAt: value.lastHeartbeatAt,
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null) return false
	const prototype = Object.getPrototypeOf(value)
	return prototype === Object.prototype || prototype === null
}

function isFiniteTimestamp(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value)
}

const TASK_LEASE_MESSAGE_TYPES = [
	'TASK_LEASE_ACQUIRE',
	'TASK_LEASE_HEARTBEAT',
	'TASK_STATUS',
	'TASK_LEASE_FINALIZE',
	'TASK_LEASE_RELEASE',
] as const

type TaskLeaseMessageType = (typeof TASK_LEASE_MESSAGE_TYPES)[number]

export function isTaskLeaseInternalMessage(
	message: unknown
): message is Record<string, unknown> & { type: TaskLeaseMessageType } {
	if (!isPlainObject(message)) return false
	return TASK_LEASE_MESSAGE_TYPES.some((type) => message.type === type)
}

type TaskLeaseInternalResponse =
	| ({ ok: true } & TaskLeaseAcquisition)
	| { ok: true; lease: TaskLease }
	| { ok: true; status: 'running' | 'completed' | 'interrupted' | 'unknown' }
	| { ok: true }
	| {
			ok: false
			errorCode:
				| 'PAGE_AGENT_BUSY'
				| 'PAGE_AGENT_TASK_INTERRUPTED'
				| 'PAGE_AGENT_INTERNAL_MESSAGE_REJECTED'
				| 'PAGE_AGENT_INTERNAL_ERROR'
	  }

export function createTaskLeaseMessageHandler(deps: {
	manager: TaskLeaseManager
	runtimeId: string
}): {
	handleInternalMessage(
		message: unknown,
		sender: chrome.runtime.MessageSender
	): Promise<TaskLeaseInternalResponse | undefined>
} {
	return {
		async handleInternalMessage(message, sender) {
			if (!isTaskLeaseInternalMessage(message)) return
			if (!isOwnContentScriptSender(sender, deps.runtimeId) || !hasValidMessageFields(message)) {
				return { ok: false, errorCode: 'PAGE_AGENT_INTERNAL_MESSAGE_REJECTED' }
			}

			try {
				switch (message.type) {
					case 'TASK_LEASE_ACQUIRE': {
						const result = await deps.manager.acquire({
							requestId: message.requestId,
							clientInstanceId: message.clientInstanceId,
						})
						return { ok: true, ...result }
					}
					case 'TASK_LEASE_HEARTBEAT':
						return { ok: true, lease: await deps.manager.heartbeat(message.requestId) }
					case 'TASK_STATUS':
						return { ok: true, status: await deps.manager.status(message.requestId) }
					case 'TASK_LEASE_FINALIZE':
						return {
							ok: true,
							status: await deps.manager.finalize(message.requestId, message.state),
						}
					case 'TASK_LEASE_RELEASE':
						await deps.manager.release(message.requestId)
						return { ok: true }
				}
			} catch (error) {
				if (error instanceof TaskLeaseBusyError) {
					return { ok: false, errorCode: 'PAGE_AGENT_BUSY' }
				}
				if (error instanceof TaskLeaseInterruptedError) {
					return { ok: false, errorCode: 'PAGE_AGENT_TASK_INTERRUPTED' }
				}
				return { ok: false, errorCode: 'PAGE_AGENT_INTERNAL_ERROR' }
			}
		},
	}
}

function isOwnContentScriptSender(
	sender: chrome.runtime.MessageSender,
	runtimeId: string
): boolean {
	const tabId = sender.tab?.id
	return (
		sender.id === runtimeId && typeof tabId === 'number' && Number.isInteger(tabId) && tabId >= 0
	)
}

function hasValidMessageFields(
	message: Record<string, unknown> & { type: TaskLeaseMessageType }
): message is Record<string, unknown> &
	(
		| { type: 'TASK_LEASE_ACQUIRE'; requestId: string; clientInstanceId: string }
		| {
				type: 'TASK_LEASE_HEARTBEAT' | 'TASK_STATUS' | 'TASK_LEASE_RELEASE'
				requestId: string
		  }
		| {
				type: 'TASK_LEASE_FINALIZE'
				requestId: string
				state: 'completed' | 'interrupted'
		  }
	) {
	if (!isNonEmptyString(message.requestId)) return false
	if (message.type === 'TASK_LEASE_FINALIZE') {
		return message.state === 'completed' || message.state === 'interrupted'
	}
	return message.type !== 'TASK_LEASE_ACQUIRE' || isNonEmptyString(message.clientInstanceId)
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0
}
