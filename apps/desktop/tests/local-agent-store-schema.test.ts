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

  test('a long history gains its open-turn and dispatch indexes, and the lookups use them', () => {
    const path = storePath()
    openLocalAgentStore(path).close()
    const older = new Database(path)
    older.exec('PRAGMA foreign_keys = OFF')
    // A store from before turns were restored or indexed this way, with turns in it.
    older.exec('DROP INDEX IF EXISTS lead_turns_open')
    older.exec('DROP INDEX IF EXISTS lead_turns_by_dispatch')
    older.exec('ALTER TABLE lead_turns DROP COLUMN restored')
    const insert = older.query(
      `INSERT INTO lead_turns (intent_id, channel_id, message_id, status, admitted_at, created_seq)
         VALUES (?, 'c', ?, ?, '2026-01-01T00:00:00.000Z', ?)`
    )
    const states = [
      'completed',
      'failed',
      'cancelled',
      'running',
      'completed',
      'dispatch_pending',
      'timed_out',
    ]
    for (const [index, state] of states.entries())
      insert.run(
        `t${index}`,
        `m${index}`,
        JSON.stringify({ state, ...(index === 5 ? {} : { dispatchId: `d${index}` }) }),
        index + 1
      )
    older.close()

    const store = openLocalAgentStore(path)
    const db = new Database(path)
    const asked: string[] = []
    try {
      const open = () => store.openLeadTurns('c').map((turn) => turn.intentId)
      expect(open()).toEqual(['t3', 't5'])
      expect(store.leadTurnForDispatch('d4')?.intentId).toBe('t4')
      expect(store.leadTurnForDispatch('d5')).toBeUndefined()
      store.saveLeadTurnStatus('t3', { state: 'completed', dispatchId: 'd3' })
      store.saveLeadTurnStatus('t5', { state: 'running', dispatchId: 'd5' })
      expect(open()).toEqual(['t5'])
      expect(store.leadTurnForDispatch('d5')?.intentId).toBe('t5')

      // The plans of the statements the store itself runs.
      const query = Database.prototype.query
      Database.prototype.query = function (this: Database, sql: string) {
        asked.push(sql)
        return query.call(this, sql)
      } as typeof query
      try {
        store.openLeadTurns('c')
        store.openLeadTurns('c', 'agent')
        store.leadTurnForDispatch('d5')
      } finally {
        Database.prototype.query = query
      }
      expect(asked.map((sql) => plan(db, sql.replaceAll('?', "'c'")))).toEqual([
        expect.stringContaining('USING INDEX lead_turns_open'),
        expect.stringContaining('USING INDEX lead_turns_open'),
        expect.stringContaining('USING INDEX lead_turns_by_dispatch'),
      ])
    } finally {
      db.close()
      store.close()
    }
  })

  test("an agent's answer to a message is found without reading the channel", () => {
    const path = storePath()
    openLocalAgentStore(path).close()
    const older = new Database(path)
    older.exec('DROP INDEX messages_by_reply')
    older.close()

    const store = openLocalAgentStore(path)
    const db = new Database(path)
    const asked: string[] = []
    const query = Database.prototype.query
    Database.prototype.query = function (this: Database, sql: string) {
      asked.push(sql)
      return query.call(this, sql)
    } as typeof query
    try {
      store.agentReply('c', 'm', 'a')
    } finally {
      Database.prototype.query = query
    }
    try {
      expect(asked.map((sql) => plan(db, sql.replaceAll('?', "'c'")))).toEqual([
        expect.stringContaining('USING INDEX messages_by_reply'),
      ])
    } finally {
      db.close()
      store.close()
    }
  })
})
