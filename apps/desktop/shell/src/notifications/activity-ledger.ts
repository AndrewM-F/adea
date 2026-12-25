// The persistent delivery record of background updates (adea#439): for each source event and each
// destination, whether it was actionable, quiet, deferred, sent or failed. One row per event and
// destination, claimed before anything is sent, so a replay after a reconnect or restart, or a
// second publisher racing the first, finds the row and stays silent. A failed send stays failed:
// only a row still waiting (actionable or deferred) can settle, and only once.
import { Database } from 'bun:sqlite'
import { mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'

import type {
  ActivityKind,
  ActivityLink,
  DeliveryReason,
  DeliveryStatus,
} from '@adea-ai/dev-view/chat/notifications'

export type ActivityDeliveryRecord = Readonly<{
  eventId: string
  destination: string
  scopeKey: string
  kind: ActivityKind
  agentId: string | null
  status: DeliveryStatus
  reason: DeliveryReason
  link: ActivityLink
  createdAt: number
  updatedAt: number
}>

export type ActivityLedger = Readonly<{
  /** Record a first decision. False when the event already has a row at this destination. */
  claim(record: Omit<ActivityDeliveryRecord, 'createdAt' | 'updatedAt'>): boolean
  /**
   * Settle a waiting row: sent, failed, or quiet when it may no longer be sent. False when it was
   * already settled or never claimed. The rows of one summary share one `at`.
   */
  settle(
    eventId: string,
    destination: string,
    status: 'sent' | 'failed' | 'quiet',
    reason?: DeliveryReason,
    at?: number
  ): boolean
  get(eventId: string, destination: string): ActivityDeliveryRecord | undefined
  /** Sends at this destination since `sinceMs`, for the coalescing bound; a summary is one send. */
  sentSince(destination: string, sinceMs: number): number
  /** Rows still waiting for quiet hours or the coalescing window to pass, oldest first. */
  deferred(destination: string, scopeKey: string): readonly ActivityDeliveryRecord[]
  /** Newest first: what happened and why, for history and diagnostics. */
  history(scopeKey: string, limit?: number): readonly ActivityDeliveryRecord[]
  /**
   * Forget rows older than `beforeMs`; deferred ones are kept until they settle. One still
   * actionable belongs to a run that ended between recording and sending.
   */
  prune(beforeMs: number): number
  close(): void
}>

const SCHEMA = `
CREATE TABLE IF NOT EXISTS activity_deliveries (
  event_id TEXT NOT NULL,
  destination TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  agent_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('actionable','quiet','deferred','sent','failed')),
  reason TEXT NOT NULL,
  link TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, destination)
);
CREATE INDEX IF NOT EXISTS activity_deliveries_waiting
  ON activity_deliveries (destination, scope_key, status, created_at);
CREATE INDEX IF NOT EXISTS activity_deliveries_sent
  ON activity_deliveries (destination, status, updated_at);
`

/** Ids and scope keys are bounded; anything longer is refused rather than stored. */
const MAX_KEY = 512

type Row = Record<string, string | number | null>

function linkOf(value: unknown): ActivityLink {
  try {
    const parsed = JSON.parse(String(value)) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as ActivityLink) : {}
  } catch {
    return {}
  }
}

function recordOf(row: Row): ActivityDeliveryRecord {
  return {
    eventId: String(row.event_id),
    destination: String(row.destination),
    scopeKey: String(row.scope_key),
    kind: String(row.kind) as ActivityKind,
    agentId: row.agent_id === null ? null : String(row.agent_id),
    status: String(row.status) as DeliveryStatus,
    reason: String(row.reason) as DeliveryReason,
    link: linkOf(row.link),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

function openDatabase(path: string): Database {
  const db = new Database(path)
  try {
    // The CLI or a second shell may hold a write briefly: wait rather than fail.
    db.exec('PRAGMA busy_timeout = 2000')
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
    db.exec(SCHEMA)
    // Damaged pages open without a word and then fail every read and write.
    const check = db.query('PRAGMA quick_check(1)').get() as Row | null
    if (check?.quick_check !== 'ok')
      throw Object.assign(new Error('activity ledger is damaged'), { code: 'SQLITE_CORRUPT' })
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function isDamaged(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^SQLITE_(?:CORRUPT|NOTADB)/.test(code)
}

export function openActivityLedger(
  path: string,
  now: () => number = () => Date.now()
): ActivityLedger {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  let db: Database
  try {
    db = openDatabase(path)
  } catch (error) {
    if (!isDamaged(error)) throw error
    // A damaged record is set aside and a new one started, or no update would arrive again.
    renameSync(path, `${path}.corrupt-${now()}`)
    for (const suffix of ['-wal', '-shm']) rmSync(`${path}${suffix}`, { force: true })
    db = openDatabase(path)
  }

  return {
    claim(record) {
      if (
        !record.eventId ||
        record.eventId.length > MAX_KEY ||
        record.scopeKey.length > MAX_KEY ||
        record.destination.length > 64
      )
        return false
      const stamp = now()
      const result = db
        .query(
          `INSERT OR IGNORE INTO activity_deliveries
             (event_id, destination, scope_key, kind, agent_id, status, reason, link, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          record.eventId,
          record.destination,
          record.scopeKey,
          record.kind,
          record.agentId,
          record.status,
          record.reason,
          JSON.stringify(record.link),
          stamp,
          stamp
        )
      return result.changes > 0
    },
    settle(eventId, destination, status, reason, at = now()) {
      const result = db
        .query(
          `UPDATE activity_deliveries
              SET status = ?, reason = COALESCE(?, reason), updated_at = ?
            WHERE event_id = ? AND destination = ? AND status IN ('actionable', 'deferred')`
        )
        .run(status, reason ?? null, at, eventId, destination)
      return result.changes > 0
    },
    get(eventId, destination) {
      const row = db
        .query('SELECT * FROM activity_deliveries WHERE event_id = ? AND destination = ?')
        .get(eventId, destination) as Row | null
      return row ? recordOf(row) : undefined
    },
    sentSince(destination, sinceMs) {
      const row = db
        .query(
          `SELECT COUNT(DISTINCT CASE reason WHEN 'summary' THEN 'summary:' || updated_at
                                 ELSE 'event:' || event_id END) AS n
             FROM activity_deliveries
            WHERE destination = ? AND status = 'sent' AND updated_at >= ?`
        )
        .get(destination, sinceMs) as Row | null
      return Number(row?.n ?? 0)
    },
    deferred(destination, scopeKey) {
      return (
        db
          .query(
            `SELECT * FROM activity_deliveries
              WHERE destination = ? AND scope_key = ? AND status = 'deferred'
              ORDER BY created_at LIMIT 500`
          )
          .all(destination, scopeKey) as Row[]
      ).map(recordOf)
    },
    history(scopeKey, limit = 100) {
      return (
        db
          .query(
            `SELECT * FROM activity_deliveries WHERE scope_key = ?
              ORDER BY updated_at DESC, created_at DESC LIMIT ?`
          )
          .all(scopeKey, Math.max(1, Math.min(limit, 500))) as Row[]
      ).map(recordOf)
    },
    prune(beforeMs) {
      return db
        .query(
          `DELETE FROM activity_deliveries
            WHERE updated_at < ? AND status <> 'deferred'`
        )
        .run(beforeMs).changes
    },
    close() {
      db.close()
    },
  }
}

const rowKey = (eventId: string, destination: string) => JSON.stringify([eventId, destination])

function readOr<T>(from: () => T, otherwise: T): T {
  try {
    return from()
  } catch {
    return otherwise
  }
}

/**
 * The same record, with one kept in memory for this run behind it: a row the file refuses is
 * claimed there, and a row the file will not settle is remembered as settled, so an update still
 * goes out, and once.
 */
export function withMemoryFallback(
  ledger: ActivityLedger,
  now: () => number = () => Date.now()
): Pick<ActivityLedger, 'claim' | 'settle' | 'get' | 'sentSince' | 'deferred'> {
  let memory: ActivityLedger | undefined
  const settled = new Map<string, Pick<ActivityDeliveryRecord, 'status' | 'reason'>>()

  return {
    claim(record) {
      try {
        return ledger.claim(record)
      } catch {
        memory ??= openActivityLedger(':memory:', now)
        return memory.claim(record)
      }
    },
    settle(eventId, destination, status, reason, at) {
      if (memory?.settle(eventId, destination, status, reason, at)) return true
      try {
        return ledger.settle(eventId, destination, status, reason, at)
      } catch {
        const id = rowKey(eventId, destination)
        if (settled.has(id)) return false
        settled.set(id, { status, reason: reason ?? 'summary' })
        return true
      }
    },
    get(eventId, destination) {
      const row =
        memory?.get(eventId, destination) ??
        readOr(() => ledger.get(eventId, destination), undefined)
      return row && { ...row, ...settled.get(rowKey(eventId, destination)) }
    },
    sentSince: (destination, sinceMs) =>
      readOr(() => ledger.sentSince(destination, sinceMs), 0) +
      (memory?.sentSince(destination, sinceMs) ?? 0),
    deferred: (destination, scopeKey) =>
      [
        ...readOr(() => ledger.deferred(destination, scopeKey), []),
        ...(memory?.deferred(destination, scopeKey) ?? []),
      ].filter((row) => !settled.has(rowKey(row.eventId, row.destination))),
  }
}
