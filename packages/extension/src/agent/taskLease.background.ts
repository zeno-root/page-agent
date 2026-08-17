import { isBoundedId } from './platformBridgeProtocol'

const ACTIVE_LEASE_KEY = 'pageAgentTaskLeaseV2'
const TERMINAL_TASKS_KEY = 'pageAgentTaskTombstonesV2'
const DEFAULT_TTL_MS = 30_000
const MAX_TOMBSTONES = 100

export interface TaskLease {
	requestId: string
	clientInstanceId: string
	state: 'running'
	startedAt: number
	lastHeartbeatAt: number
}

type TerminalTaskState = 'completed' | 'interrupted'
interface TaskTombstone {
	requestId: string
	clientInstanceId: string
	state: TerminalTaskState
	finishedAt: number
}

interface LeaseStorage {
	get(key: string): Promise<Record<string, unknown>>
	set(items: Record<string, unknown>): Promise<void>
	remove(key: string): Promise<void>
}

export function createTaskLeaseManager(deps: {
	storage: LeaseStorage
	now: () => number
	ttlMs?: number
}) {
	const ttlMs = Number.isFinite(deps.ttlMs) && Number(deps.ttlMs) > 0
		? Number(deps.ttlMs)
		: DEFAULT_TTL_MS
	let operationQueue: Promise<unknown> = Promise.resolve()

	function serialize<T>(operation: () => Promise<T>): Promise<T> {
		const result = operationQueue.then(operation, operation)
		operationQueue = result.then(() => undefined, () => undefined)
		return result
	}

	async function readLease(): Promise<TaskLease | null> {
		const result = await deps.storage.get(ACTIVE_LEASE_KEY)
		const value = result[ACTIVE_LEASE_KEY]
		return isTaskLease(value) ? value : null
	}

	async function readTombstones(): Promise<TaskTombstone[]> {
		const result = await deps.storage.get(TERMINAL_TASKS_KEY)
		const value = result[TERMINAL_TASKS_KEY]
		return Array.isArray(value) ? value.filter(isTaskTombstone).slice(-MAX_TOMBSTONES) : []
	}

	async function writeTerminal(lease: TaskLease, state: TerminalTaskState): Promise<void> {
		const tombstones = await readTombstones()
		const withoutRequest = tombstones.filter((entry) => entry.requestId !== lease.requestId)
		withoutRequest.push({
			requestId: lease.requestId,
			clientInstanceId: lease.clientInstanceId,
			state,
			finishedAt: deps.now(),
		})
		await deps.storage.set({ [TERMINAL_TASKS_KEY]: withoutRequest.slice(-MAX_TOMBSTONES) })
		await deps.storage.remove(ACTIVE_LEASE_KEY)
	}

	async function currentLease(): Promise<TaskLease | null> {
		const lease = await readLease()
		if (!lease) return null
		if (deps.now() - lease.lastHeartbeatAt <= ttlMs) return lease
		await writeTerminal(lease, 'interrupted')
		return null
	}

	return Object.freeze({
		acquire(input: { requestId: string; clientInstanceId: string }) {
			return serialize(async () => {
				if (!isBoundedId(input.requestId) || !isBoundedId(input.clientInstanceId, 64)) {
					throw new TypeError('Invalid task lease identity')
				}
				const existing = await currentLease()
				if (existing) {
					const duplicate = existing.requestId === input.requestId &&
						existing.clientInstanceId === input.clientInstanceId
					return { acquired: duplicate, duplicate, lease: existing }
				}
				const terminal = (await readTombstones()).find(
					(entry) => entry.requestId === input.requestId
				)
				if (terminal) {
					return {
						acquired: false,
						duplicate: terminal.clientInstanceId === input.clientInstanceId,
						terminalState: terminal.state,
						lease: null,
					}
				}
				const timestamp = deps.now()
				const lease: TaskLease = {
					requestId: input.requestId,
					clientInstanceId: input.clientInstanceId,
					state: 'running',
					startedAt: timestamp,
					lastHeartbeatAt: timestamp,
				}
				await deps.storage.set({ [ACTIVE_LEASE_KEY]: lease })
				return { acquired: true, duplicate: false, lease }
			})
		},

		heartbeat(requestId: string) {
			return serialize(async () => {
				const lease = await currentLease()
				if (!lease || lease.requestId !== requestId) throw stableError('PAGE_AGENT_TASK_INTERRUPTED')
				const refreshed = { ...lease, lastHeartbeatAt: deps.now() }
				await deps.storage.set({ [ACTIVE_LEASE_KEY]: refreshed })
				return refreshed
			})
		},

		status(requestId: string): Promise<'running' | 'completed' | 'interrupted' | 'unknown'> {
			return serialize(async () => {
				const lease = await currentLease()
				if (lease?.requestId === requestId) return 'running'
				const tombstone = (await readTombstones()).find((entry) => entry.requestId === requestId)
				return tombstone?.state ?? 'unknown'
			})
		},

		finalize(requestId: string, state: TerminalTaskState) {
			return serialize(async () => {
				const lease = await readLease()
				if (!lease || lease.requestId !== requestId) return
				await writeTerminal(lease, state)
			})
		},

		release(requestId: string) {
			return serialize(async () => {
				const lease = await readLease()
				if (lease?.requestId === requestId) await deps.storage.remove(ACTIVE_LEASE_KEY)
			})
		},
	})
}

export function createTaskLeaseMessageHandler(deps: {
	manager: {
		acquire(input: { requestId: string; clientInstanceId: string }): Promise<unknown>
		heartbeat(requestId: string): Promise<unknown>
		status(requestId: string): Promise<unknown>
		finalize(requestId: string, state: TerminalTaskState): Promise<unknown>
		release(requestId: string): Promise<unknown>
	}
	extensionId: string
}) {
	return (
		message: unknown,
		sender: chrome.runtime.MessageSender,
		sendResponse: (response?: any) => void
	): boolean => {
		if (!isExtensionContentSender(sender, deps.extensionId) || !isRecord(message)) return false
		const action = parseLeaseAction(message)
		if (!action) return false
		void action(deps.manager).then(sendResponse).catch((error) => sendResponse({
			ok: false,
			errorCode: typeof (error as any)?.code === 'string'
				? (error as any).code
				: 'PAGE_AGENT_TASK_INTERRUPTED',
		}))
		return true
	}
}

function parseLeaseAction(message: Record<string, unknown>): ((manager: any) => Promise<unknown>) | null {
	if (message.type === 'PAGE_AGENT_BRIDGE_PING_V2' && sameKeys(message, ['type'])) {
		return async () => ({ ok: true })
	}
	if (!isBoundedId(message.requestId)) return null
	if (message.type === 'PAGE_AGENT_TASK_LEASE_ACQUIRE_V2' &&
		sameKeys(message, ['clientInstanceId', 'requestId', 'type']) &&
		isBoundedId(message.clientInstanceId, 64)) {
		return (manager) => manager.acquire({
			requestId: message.requestId,
			clientInstanceId: message.clientInstanceId,
		})
	}
	if (message.type === 'PAGE_AGENT_TASK_HEARTBEAT_V2' && sameKeys(message, ['requestId', 'type'])) {
		return (manager) => manager.heartbeat(message.requestId)
	}
	if (message.type === 'PAGE_AGENT_TASK_STATUS_V2' && sameKeys(message, ['requestId', 'type'])) {
		return async (manager) => ({ state: await manager.status(message.requestId) })
	}
	if (message.type === 'PAGE_AGENT_TASK_FINALIZE_V2' &&
		sameKeys(message, ['requestId', 'state', 'type']) &&
		(message.state === 'completed' || message.state === 'interrupted')) {
		return async (manager) => {
			await manager.finalize(message.requestId, message.state)
			return { ok: true }
		}
	}
	if (message.type === 'PAGE_AGENT_TASK_LEASE_RELEASE_V2' && sameKeys(message, ['requestId', 'type'])) {
		return async (manager) => {
			await manager.release(message.requestId)
			return { ok: true }
		}
	}
	return null
}

function isExtensionContentSender(sender: chrome.runtime.MessageSender, extensionId: string): boolean {
	return sender.id === extensionId && sender.frameId === 0 &&
		Number.isSafeInteger(sender.tab?.id) && Number(sender.tab?.id) > 0
}

function isTaskLease(value: unknown): value is TaskLease {
	if (!isRecord(value) || !sameKeys(value, [
		'clientInstanceId', 'lastHeartbeatAt', 'requestId', 'startedAt', 'state',
	])) return false
	return isBoundedId(value.requestId) && isBoundedId(value.clientInstanceId, 64) &&
		value.state === 'running' && isTimestamp(value.startedAt) && isTimestamp(value.lastHeartbeatAt)
}

function isTaskTombstone(value: unknown): value is TaskTombstone {
	if (!isRecord(value) || !sameKeys(value, [
		'clientInstanceId', 'finishedAt', 'requestId', 'state',
	])) return false
	return isBoundedId(value.requestId) && isBoundedId(value.clientInstanceId, 64) &&
		(value.state === 'completed' || value.state === 'interrupted') && isTimestamp(value.finishedAt)
}

function isTimestamp(value: unknown): value is number {
	return Number.isFinite(value) && Number(value) >= 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sameKeys(value: Record<string, unknown>, expected: string[]): boolean {
	return Object.keys(value).sort().join('\n') === [...expected].sort().join('\n')
}

function stableError(code: string): Error & { code: string } {
	const error = new Error(code) as Error & { code: string }
	error.code = code
	return error
}
