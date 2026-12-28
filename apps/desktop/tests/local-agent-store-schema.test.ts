// The local conversation store's indexes: a lead turn is found by its message without a scan, a
// timeline page reads only its own messages, and the redundant channel index an older store made
// is dropped when it is opened.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ProjectSummary, TaskSummary } from '../../../packages/types/src/index'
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
  test('one damaged task or project does not hide the others', () => {
    const path = storePath()
    const store = openLocalAgentStore(path)
    const at = '2026-12-01T00:00:00.000Z'
    for (const id of ['a', 'b', 'c', 'd']) {
      const row = { id, workspaceId: 'w', createdAt: at, sortOrder: 0, conversation: {} }
      store.insertTask(
        { ...row, conversation: { channelId: `chat-${id}` } } as unknown as TaskSummary,
        null
      )
      store.insertProject(row as unknown as ProjectSummary)
    }
    const db = new Database(path)
    for (const table of ['tasks', 'projects']) {
      db.exec(`UPDATE ${table} SET summary = '{"id":"b"' WHERE id = 'b'`)
      db.exec(`UPDATE ${table} SET summary = 'null' WHERE id = 'c'`)
    }
    db.close()
    expect(store.listTasks('w').map((task) => task.id)).toEqual(['a', 'd'])
    // What is left of a damaged project is still listed, so its chats stay in reach.
    expect(store.listProjects('w').map((project) => project.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(store.taskOfChannel('chat-d')?.id).toBe('d')
    expect(store.hasProject('w', 'b')).toBe(true)
    store.close()
  })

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

  test('a store from before turns had a host or memory a review opens with every row kept', () => {
    const path = storePath()
    openLocalAgentStore(path).close()
    const older = new Database(path)
    older.exec('DROP INDEX lead_turns_unfinished')
    for (const column of ['host', 'restored', 'prompt_sealed', 'delivery', 'agent_id'])
      older.exec(`ALTER TABLE lead_turns DROP COLUMN ${column}`)
    for (const column of ['status', 'revision', 'source_kind', 'source_channel_id', 'updated_at'])
      older.exec(`ALTER TABLE agent_memory DROP COLUMN ${column}`)
    // And something a newer Adea added, which this one leaves as it is.
    older.exec(`ALTER TABLE lead_turns ADD COLUMN newer TEXT DEFAULT 'kept'`)
    older.exec(`
      INSERT INTO channels (id, kind, title, version, lifecycle_state, visibility, sort_order, created_at,
          updated_at)
        VALUES ('c', 'direct_agent', 'Chat', 1, 'active', 'private', 0, '2026-01-01', '2026-01-01');
      INSERT INTO lead_turns (intent_id, channel_id, message_id, created_seq, status, admitted_at)
        VALUES ('i', 'c', 'm', 1, '{"state":"completed"}', '2026-01-01');
      INSERT INTO agent_memory (id, agent_id, text_sealed, created_at)
        VALUES ('f', 'a', '{}', '2026-01-01')`)
    older.close()

    const store = openLocalAgentStore(path)
    expect(store.leadTurn('i')).toMatchObject({ messageId: 'm', status: { state: 'completed' } })
    expect(store.agentMemory('a')).toMatchObject([{ id: 'f', status: 'active', revision: 1 }])
    store.close()
    const db = new Database(path)
    expect(db.query('SELECT newer FROM lead_turns').get()).toEqual({ newer: 'kept' })
    db.close()
  })

  test('an older store that another process opens at the same time still opens', () => {
    const path = storePath()
    openLocalAgentStore(path).close()
    const older = new Database(path)
    older.exec('ALTER TABLE lead_turns DROP COLUMN host')
    // The other process adds the missing column right after this one has looked for it, unless it
    // has to wait its turn.
    const { query } = Database.prototype
    let looked = 0
    const looking = spyOn(Database.prototype, 'query').mockImplementation(function (
      this: Database,
      sql: string
    ) {
      const statement = query.call(this, sql)
      if (this === older || !sql.includes('table_info(lead_turns)')) return statement
      const rows = statement.all()
      looked++
      try {
        older.exec('ALTER TABLE lead_turns ADD COLUMN host TEXT')
      } catch (error) {
        expect(error).toMatchObject({ code: 'SQLITE_BUSY' })
      }
      return { all: () => rows } as unknown as typeof statement
    } as typeof query)
    try {
      openLocalAgentStore(path).close()
    } finally {
      looking.mockRestore()
    }
    expect(looked).toBe(1)
    older.close()
  })

  test.skipIf(process.platform !== 'linux')(
    'a damaged store is not overwritten, and trying it again does not use up open files',
    () => {
      const path = storePath()
      const damaged = 'not a store '.repeat(1_000)
      writeFileSync(path, damaged)
      for (let attempt = 0; attempt < 5; attempt++)
        expect(() => openLocalAgentStore(path)).toThrow()
      const open = readdirSync('/proc/self/fd').filter((fd) => {
        try {
          return readlinkSync(`/proc/self/fd/${fd}`) === path
        } catch {
          return false
        }
      })
      expect(open).toEqual([])
      expect(readFileSync(path, 'utf8')).toBe(damaged)
    }
  )

  test('a long history gains its open-turn and dispatch indexes, and the lookups use them', () => {
    const path = storePath()
    openLocalAgentStore(path).close()
    const older = new Database(path)
    older.exec('PRAGMA foreign_keys = OFF')
    // A store from before turns were restored or indexed this way, with turns in it.
    older.exec('DROP INDEX IF EXISTS lead_turns_unfinished')
    older.exec('DROP INDEX IF EXISTS lead_turns_dispatched')
    older.exec('ALTER TABLE lead_turns DROP COLUMN restored')
    const insert = older.query(
      `INSERT INTO lead_turns (intent_id, channel_id, message_id, status, admitted_at, created_seq, host)
         VALUES (?, 'c', ?, ?, '2026-01-01T00:00:00.000Z', ?, 'pi-roam')`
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
        expect.stringContaining('USING INDEX lead_turns_unfinished'),
        expect.stringContaining('USING INDEX lead_turns_unfinished'),
        expect.stringContaining('USING INDEX lead_turns_dispatched'),
      ])
    } finally {
      db.close()
      store.close()
    }
  })

  test('a write waits for another process to finish its own', async () => {
    const path = storePath()
    const store = openLocalAgentStore(path)
    const scope = { workspaceId: 'w', accountId: 'a', runtimeNodeId: 'n' } as never
    const stamp = '2026-11-03T00:00:00.000Z'
    const task = { id: 'task', workspaceId: 'w', version: 1, createdAt: stamp } as never
    store.insertTask(task, null)
    const channel = {
      id: 'c',
      kind: 'project',
      title: 'Project',
      agentId: null,
      version: 1,
      lifecycleState: 'active',
      visibility: 'workspace',
      sortOrder: 0,
      createdAt: stamp,
      updatedAt: stamp,
      idempotencyKey: null,
    } as const
    // Another process, holding the write lock for a moment each time it is started.
    const script = URL.createObjectURL(
      new Blob([
        `import { Database } from 'bun:sqlite'
         const db = new Database(${JSON.stringify(path)})
         db.exec('BEGIN IMMEDIATE')
         postMessage('held')
         Bun.sleepSync(150)
         db.exec('COMMIT')
         db.close()`,
      ])
    )
    const held = () =>
      new Promise<void>((resolve) => {
        new Worker(script).addEventListener('message', () => resolve(), { once: true })
      })
    try {
      await held()
      expect(store.saveTask({ ...(task as object), version: 2 } as never, 1).version).toBe(2)
      await held()
      expect(store.insertProjectChannel(channel, { scope, projectId: 'p', primary: true }).id).toBe(
        'c'
      )
      const seed = new Database(path)
      seed.exec(`INSERT INTO external_agent_deliveries
        (delivery_key, agent_id, connection_id, purpose, claim, state, created_at, updated_at)
        VALUES ('d', 'a', 'x', 'message', 'claim', 'sent', '${stamp}', '${stamp}')`)
      seed.close()
      await held()
      expect(store.completeExternalReply('d', 'r', false, stamp)?.state).toBe('answered')
    } finally {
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

  test('a turn left open outside Pi Roam is over when the store opens; the others stay as they are', () => {
    const path = storePath()
    openLocalAgentStore(path).close()
    const older = new Database(path)
    older.exec('PRAGMA foreign_keys = OFF')
    const insert = older.query(
      `INSERT INTO lead_turns (intent_id, channel_id, message_id, status, admitted_at, created_seq, host)
         VALUES (?, 'c', ?, ?, '2026-01-01T00:00:00.000Z', ?, ?)`
    )
    const turns = [
      ['running', null],
      ['awaiting_input', 'machine-1'],
      ['running', 'pi-roam'],
      ['running', 'pi-roam:machine-1'],
      ['completed', null],
      ['timed_out', null],
    ] as const
    for (const [index, [state, host]] of turns.entries())
      insert.run(`t${index}`, `m${index}`, JSON.stringify({ state }), index + 1, host)
    older.close()
    const store = openLocalAgentStore(path)
    expect(turns.map((_, index) => store.leadTurn(`t${index}`)!.status.state)).toEqual([
      'cancelled',
      'cancelled',
      'running',
      'running',
      'completed',
      'timed_out',
    ])
    store.close()
  })

  test('what the Agent view asks again and again reads only unfinished turns', () => {
    const path = storePath()
    const store = openLocalAgentStore(path)
    const db = new Database(path)
    const asked: string[] = []
    const query = Database.prototype.query
    Database.prototype.query = function (this: Database, sql: string) {
      asked.push(sql)
      return query.call(this, sql)
    } as typeof query
    try {
      store.liveTurnChannels()
      store.runningLeadTurns()
      store.waitingLeadTurns()
    } finally {
      Database.prototype.query = query
    }
    try {
      const plans = asked.map((sql) => plan(db, sql.replaceAll('?', "'c'")))
      expect(plans).toHaveLength(3)
      for (const each of plans) expect(each).toContain('USING INDEX lead_turns_unfinished')
      // The next turn's place in the order, asked at every message sent.
      expect(plan(db, 'SELECT MAX(created_seq) AS s FROM lead_turns')).toContain(
        'USING COVERING INDEX lead_turns_by_sequence'
      )
    } finally {
      db.close()
      store.close()
    }
  })
})
