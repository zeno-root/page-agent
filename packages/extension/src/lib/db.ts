import type { HistoricalEvent } from '@page-agent/core'
import { type DBSchema, type IDBPDatabase, openDB } from 'idb'

const DB_NAME = 'page-agent-ext'
const DB_VERSION = 3

export const PERSISTED_TASK_REDACTION = '[task content not persisted]'
const PERSISTED_HISTORY_REDACTION = '[sensitive Discord session content not persisted]'

export interface SessionRecord {
	id: string
	task: string
	history: HistoricalEvent[]
	status: 'completed' | 'error' | 'stopped'
	createdAt: number
	sensitive: boolean
	requiresReentry: boolean
}

type LegacySessionRecord = Omit<SessionRecord, 'sensitive' | 'requiresReentry'> & {
	sensitive?: boolean
	requiresReentry?: boolean
}

/** Only explicitly sensitive sessions lose content; ordinary browser history remains compatible. */
export function sanitizeSessionRecord(record: LegacySessionRecord): SessionRecord {
	if (!isExplicitlySensitive(record)) {
		return { ...record, sensitive: false, requiresReentry: false }
	}
	return {
		id: record.id,
		task: PERSISTED_TASK_REDACTION,
		history: sanitizeSensitiveHistory(record.history),
		status: record.status,
		createdAt: record.createdAt,
		sensitive: true,
		requiresReentry: true,
	}
}

function isExplicitlySensitive(record: LegacySessionRecord): boolean {
	if (record.sensitive || record.requiresReentry || record.task === PERSISTED_TASK_REDACTION) return true
	const serialized = JSON.stringify(record.history)
	return serialized.includes('redacted for Discord mutation') ||
		serialized.includes('PAGE_AGENT_CONFIRMATION_') ||
		serialized.includes('discord_confirmation')
}

function sanitizeSensitiveHistory(history: HistoricalEvent[]): HistoricalEvent[] {
	return history.map((event): HistoricalEvent => {
		if (event.type === 'step') {
			return {
				type: 'step',
				stepIndex: event.stepIndex,
				reflection: Object.fromEntries(Object.keys(event.reflection).map((key) =>
					[key, PERSISTED_HISTORY_REDACTION]
				)),
				action: {
					name: event.action.name,
					input: PERSISTED_HISTORY_REDACTION,
					output: PERSISTED_HISTORY_REDACTION,
				},
				usage: event.usage,
			}
		}
		if (event.type === 'observation') {
			return { type: 'observation', content: PERSISTED_HISTORY_REDACTION }
		}
		if (event.type === 'retry') {
			return {
				type: 'retry', message: PERSISTED_HISTORY_REDACTION,
				attempt: event.attempt, maxAttempts: event.maxAttempts,
			}
		}
		if (event.type === 'error') {
			return { type: 'error', message: PERSISTED_HISTORY_REDACTION }
		}
		if (event.type === 'user_takeover') return { type: 'user_takeover' }
		return { type: 'error', message: PERSISTED_HISTORY_REDACTION }
	})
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
				if (oldVersion >= 1 && oldVersion < 3) {
					const store = transaction.objectStore('sessions')
					void store.openCursor().then(function migrateExplicitSensitive(cursor): Promise<void> | void {
						if (!cursor) return
						return cursor.update(sanitizeSessionRecord(cursor.value)).then(() =>
							cursor.continue().then(migrateExplicitSensitive)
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

/** List sessions, newest first. */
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
