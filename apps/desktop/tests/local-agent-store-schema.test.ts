// The local conversation store's indexes: a lead turn is found by its message without a scan, a
// timeline page reads only its own messages, and the redundant channel index an older store made
// is dropped when it is opened.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openLocalAgentStore } from '../shell/src/local-agent/store'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
function storePath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'local-agent-store-'))
  directories.push(directory)
  return join(directory, 'store.db')
}

const indexes = (db: Database) =>
  (db.query("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map(
    (row) => row.name
  )
const plan = (db: Database, sql: string) =>
  (db.query(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
    .map((row) => row.detail)
    .join(' | ')

describe('local agent store schema', () => {
  test('an older store loses its redundant index and gains the lookup indexes on open', () => {
    const path = storePath()
    openLocalAgentStore(path).close()
    // What a store created before this change also held.
    const older = new Database(path)
    older.exec('CREATE INDEX messages_by_channel ON messages (channel_id, sequence)')
    older.close()

    openLocalAgentStore(path).close()
    const db = new Database(path)
    try {
      const names = indexes(db)
      expect(names).not.toContain('messages_by_channel')
      expect(names).toContain('lead_turns_by_message')
      expect(names).toContain('messages_by_thread')
      expect(plan(db, "SELECT * FROM lead_turns WHERE message_id = 'm'")).toContain(
        'USING INDEX lead_turns_by_message'
      )
      expect(
        plan(
          db,
          "SELECT * FROM messages WHERE channel_id = 'c' AND thread_root_message_id IS NULL AND sequence > 0 ORDER BY sequence LIMIT 5"
        )
      ).toContain('USING INDEX messages_by_thread')
      // Paging a channel by sequence alone still has an index: the UNIQUE (channel_id, sequence).
      expect(
        plan(db, "SELECT * FROM messages WHERE channel_id = 'c' AND sequence > 0 ORDER BY sequence")
      ).toMatch(/USING INDEX (sqlite_autoindex_messages_\d|messages_by_thread)/)
    } finally {
      db.close()
    }
    // Opening again is a no-op.
    openLocalAgentStore(path).close()
  })
})
