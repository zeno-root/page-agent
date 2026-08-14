import type { HistoricalEvent } from '@page-agent/core'
import { type DBSchema, type IDBPDatabase, openDB } from 'idb'

const DB_NAME = 'page-agent-ext'
const DB_VERSION = 2

export const PERSISTED_TASK_REDACTION = '[task content not persisted]'

export interface SessionRecord {
	id: string
	task: string
	history: HistoricalEvent[]
	status: 'completed' | 'error' | 'stopped'
	createdAt: number
	requiresReentry: boolean
}

/** Session history is durable; user task text is intentionally memory-only. */
export function sanitizeSessionRecord(
	record: SessionRecord | Omit<SessionRecord, 'requiresReentry'>
): SessionRecord {
	const history = redactTaskFromHistory(record.history, record.task)
	return record.task === PERSISTED_TASK_REDACTION &&
		'requiresReentry' in record && record.requiresReentry && history === record.history
		? record as SessionRecord
		: { ...record, task: PERSISTED_TASK_REDACTION, history, requiresReentry: true }
}

function redactTaskFromHistory(history: HistoricalEvent[], task: string): HistoricalEvent[] {
	if (!task || task === PERSISTED_TASK_REDACTION) return history
	let changed = false
	const visit = (value: unknown): unknown => {
		if (typeof value === 'string' && value.includes(task)) {
			changed = true
			return value.split(task).join(PERSISTED_TASK_REDACTION)
		}
		if (Array.isArray(value)) return value.map((item) => visit(item))
		if (value && typeof value === 'object') {
			return Object.fromEntries(Object.entries(value).flatMap(([entryKey, entryValue]) => {
				if (entryKey === 'rawRequest' || entryKey === 'rawResponse') {
					changed = true
					return []
				}
				return [[entryKey, visit(entryValue)]]
			}))
		}
		return value
	}
	const sanitized = visit(history) as HistoricalEvent[]
	return changed ? sanitized : history
}

interface PageAgentDB extends DBSchema {
	sessions: {
		key: string
		value: SessionRecord
		indexes: { 'by-created': number }
	}
}

let dbPromise: Promise<IDBPDatabase<PageAgentDB>> | null = null

function getDB() {
	if (!dbPromise) {
		dbPromise = openDB<PageAgentDB>(DB_NAME, DB_VERSION, {
			upgrade(db, oldVersion, _newVersion, transaction) {
				if (oldVersion < 1) {
					const store = db.createObjectStore('sessions', { keyPath: 'id' })
					store.createIndex('by-created', 'createdAt')
				}
				if (oldVersion >= 1 && oldVersion < 2) {
					const store = transaction.objectStore('sessions')
					void store.openCursor().then(function redactLegacyTask(cursor): Promise<void> | void {
						if (!cursor) return
						return cursor.update(sanitizeSessionRecord(cursor.value)).then(() =>
							cursor.continue().then(redactLegacyTask)
						)
					})
				}
			},
		})
	}
	return dbPromise
}

export async function saveSession(
	session: Omit<SessionRecord, 'id' | 'createdAt' | 'requiresReentry'>
): Promise<SessionRecord> {
	const db = await getDB()
	const record = sanitizeSessionRecord({
		...session,
		id: crypto.randomUUID(),
		createdAt: Date.now(),
	})
	await db.put('sessions', record)
	return record
}

/** List sessions, newest first */
export async function listSessions(): Promise<SessionRecord[]> {
	const db = await getDB()
	const all = await db.getAllFromIndex('sessions', 'by-created')
	return all.reverse().map(sanitizeSessionRecord)
}

export async function getSession(id: string): Promise<SessionRecord | undefined> {
	const db = await getDB()
	const record = await db.get('sessions', id)
	return record ? sanitizeSessionRecord(record) : undefined
}

export async function deleteSession(id: string): Promise<void> {
	const db = await getDB()
	await db.delete('sessions', id)
}

export async function clearSessions(): Promise<void> {
	const db = await getDB()
	await db.clear('sessions')
}
