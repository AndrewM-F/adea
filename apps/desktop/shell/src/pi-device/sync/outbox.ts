// The desktop's queue of sync writes Adea has not appended yet, in SQLite
// (components/pi-sync/<cpWorkspaceId>.outbox.sqlite, owner-only). Each row is a sealed, signed log
// entry and, for a put, its sealed object blob: the same ciphertext Adea will hold. No path, name,
// key or plaintext byte is written here. A write that was sent but whose answer was lost (a crash,
// the network dropping) is resent from here as the same entry on the next round, so it lands once
// and never comes back as a conflict copy of itself.
import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import type { DeviceSyncOutboxStore, QueuedSyncWrite } from '@adea-ai/api-client/device-sync'

import { setAsideStore } from '../../store-good-copy'

export function piSyncOutboxPath(dataDir: string, controlPlaneWorkspaceId: string): string {
  return join(dataDir, 'components', 'pi-sync', `${controlPlaneWorkspaceId}.outbox.sqlite`)
}

type Row = { entry_id: string; record: string; blob: Uint8Array | null }

export type PiSyncOutbox = DeviceSyncOutboxStore & Readonly<{ close(): void }>

function openQueue(path: string): Database {
  const db = new Database(path, { create: true, strict: true })
  try {
    chmodSync(path, 0o600)
    db.run('PRAGMA journal_mode = WAL')
    db.run('PRAGMA synchronous = FULL')
    db.run(`CREATE TABLE IF NOT EXISTS outbox (
      position INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id TEXT NOT NULL UNIQUE,
      record TEXT NOT NULL,
      blob BLOB
    )`)
    // Damaged pages open without a word and then fail every read and write.
    const check = db.query<{ quick_check: string }, []>('PRAGMA quick_check(1)').get()
    if (check?.quick_check !== 'ok')
      throw Object.assign(new Error('the sync queue is damaged'), { code: 'SQLITE_CORRUPT' })
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

/**
 * Opens the queue. A damaged one is set aside and starts empty, so it never stops sync: a file whose
 * write was not appended still differs from the log, so the next round sends it again.
 */
function openQueueOrNew(path: string): Database {
  try {
    return openQueue(path)
  } catch (error) {
    const { code } = error as { code?: unknown }
    if (typeof code !== 'string' || !/^SQLITE_(?:CORRUPT|NOTADB)/.test(code)) throw error
    console.warn(`[pi-sync] the queue is damaged; moved to ${basename(setAsideStore(path))}`)
    return openQueue(path)
  }
}

export function openPiSyncOutbox(path: string): PiSyncOutbox {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = openQueueOrNew(path)
  const list = db.query<Row, []>('SELECT entry_id, record, blob FROM outbox ORDER BY position')
  const update = db.query('UPDATE outbox SET record = $record, blob = $blob WHERE entry_id = $id')
  const insert = db.query(
    'INSERT INTO outbox (entry_id, record, blob) VALUES ($id, $record, $blob)'
  )
  const drop = db.query('DELETE FROM outbox WHERE entry_id = $id')
  const dropRelated = db.transaction((entryId: string, relatedEntryIds: readonly string[]) => {
    for (const id of [entryId, ...relatedEntryIds]) drop.run({ id })
  })
  const exists = db.query<{ one: number }, { id: string }>(
    'SELECT 1 AS one FROM outbox WHERE entry_id = $id'
  )
  const save = db.transaction((write: QueuedSyncWrite) => {
    const { object, ...rest } = write
    const record = JSON.stringify({
      ...rest,
      ...(object
        ? { object: { objectId: object.objectId, ciphertextSha256: object.ciphertextSha256 } }
        : {}),
    })
    const values = { id: write.entryId, record, blob: object?.blob ?? null }
    // An update keeps the write's place in the queue.
    if (update.run(values).changes === 0) insert.run(values)
  })
  const land = db.transaction((entryId: string, original: QueuedSyncWrite) => {
    // An original the person already dismissed has nothing to record on.
    if (exists.get({ id: original.entryId })) save(original)
    drop.run({ id: entryId })
  })
  return {
    async list() {
      return list.all().map((row) => {
        const record = JSON.parse(row.record) as Omit<QueuedSyncWrite, 'object'> & {
          object?: { objectId: string; ciphertextSha256: string }
        }
        const { object, ...rest } = record
        return object && row.blob
          ? { ...rest, object: { ...object, blob: new Uint8Array(row.blob) } }
          : rest
      })
    },
    async save(write) {
      save(write)
    },
    async drop(entryId, relatedEntryIds = []) {
      dropRelated(entryId, relatedEntryIds)
    },
    async land(entryId, original) {
      land(entryId, original)
    },
    close: () => db.close(),
  }
}
