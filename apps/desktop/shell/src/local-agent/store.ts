// This machine's own conversation store: channels, messages, lead turns and read state, in a
// SQLite file under the app data directory. It is the source of truth for the personal workspace's
// Agent view, so conversations work with no account and no network. Message bodies are stored only
// sealed (under this machine's content key), exactly as the hosted store keeps them, so a signed-in
// machine can later copy them to Adea without ever holding plaintext there.
import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Scope } from '../../../../../packages/types/src/dev-runtime'

import type {
  ChannelSummary,
  ConversationParticipantRef,
  MessageBodyStatus,
  MessageSenderRef,
  ProjectSummary,
  SealedMessageBody,
  TaskSummary,
} from '../../../../../packages/types/src/index'

export type ProjectChannelBinding = Readonly<{ scope: Scope; projectId: string; primary: boolean }>

export type StoredChannel = Readonly<{
  id: string
  kind: ChannelSummary['kind']
  title: string
  agentId: string | null
  version: number
  lifecycleState: ChannelSummary['lifecycleState']
  visibility: ChannelSummary['visibility']
  sortOrder: number
  createdAt: string
  updatedAt: string
  /** The key the creating request carried, so a repeat converges on one channel. */
  idempotencyKey: string | null
}>

export type StoredMessage = Readonly<{
  id: string
  channelId: string
  sequence: number
  sender: MessageSenderRef
  bodySealed: SealedMessageBody | null
  bodyStatus: MessageBodyStatus | null
  mentions: readonly ConversationParticipantRef[]
  replyToMessageId: string | null
  threadRootMessageId: string | null
  version: number
  deleted: boolean
  deletedAt: string | null
  editedAt: string | null
  createdAt: string
  updatedAt: string
  idempotencyKey: string | null
}>

export type StoredLeadTurn = Readonly<{
  intentId: string
  channelId: string
  messageId: string
  /** The product projection the client reads (`ApiLeadTurnStatus`), kept as JSON. */
  status: Record<string, unknown>
  /** The requested model picks and Mode the turn was composed with, if any. */
  requested: Record<string, unknown> | null
  /**
   * The directly paired machine the turn runs on, or null for this machine's own host. Fixed at
   * admission: the turn continues and publishes there even after the person picks another host.
   */
  host?: string | null
  /** History imported from a Home backup carries no execution authority. */
  restored?: boolean
  admittedAt: string
}>

export type StoredReadState = Readonly<{
  channelId: string
  lastReadSequence: number
  manuallyUnread: boolean
  readAt: string | null
  updatedAt: string | null
}>

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  summary TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, id)
);
-- The local Home's task board. A task is kept whole as its product summary, like a project; the
-- creating request's key makes a repeated create converge on one task.
CREATE TABLE IF NOT EXISTS tasks (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  summary TEXT NOT NULL,
  idempotency_key TEXT,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, idempotency_key)
);
-- What each keyed task write did, recorded with the write itself, so a retried command (its
-- response lost) gets the same answer instead of a version conflict, as on Adea.
CREATE TABLE IF NOT EXISTS task_mutations (
  workspace_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  task_id TEXT NOT NULL,
  command TEXT NOT NULL,
  result TEXT NOT NULL,
  PRIMARY KEY (workspace_id, idempotency_key)
);
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  agent_id TEXT,
  version INTEGER NOT NULL,
  lifecycle_state TEXT NOT NULL,
  visibility TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  idempotency_key TEXT UNIQUE
);
CREATE TABLE IF NOT EXISTS project_channel_bindings (
  channel_id TEXT PRIMARY KEY REFERENCES channels(id),
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  binding TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS project_channel_owners ON project_channel_bindings (workspace_id, project_id);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels(id),
  sequence INTEGER NOT NULL,
  sender TEXT NOT NULL,
  body_sealed TEXT,
  body_status TEXT,
  mentions TEXT NOT NULL,
  reply_to_message_id TEXT,
  thread_root_message_id TEXT,
  version INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT,
  edited_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  idempotency_key TEXT,
  UNIQUE (channel_id, sequence),
  UNIQUE (channel_id, idempotency_key)
);
-- A page of the main timeline or of one thread: channel, thread root (NULL for the timeline), then
-- order. Paging by channel and sequence alone uses the UNIQUE (channel_id, sequence) index, which
-- is why the older messages_by_channel index on the same columns is dropped below.
CREATE INDEX IF NOT EXISTS messages_by_thread ON messages (channel_id, thread_root_message_id, sequence);
DROP INDEX IF EXISTS messages_by_channel;
CREATE TABLE IF NOT EXISTS lead_turns (
  intent_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels(id),
  message_id TEXT NOT NULL,
  status TEXT NOT NULL,
  requested TEXT,
  admitted_at TEXT NOT NULL,
  created_seq INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS lead_turns_by_channel ON lead_turns (channel_id, created_seq);
CREATE INDEX IF NOT EXISTS lead_turns_by_message ON lead_turns (message_id);
CREATE TABLE IF NOT EXISTS restored_home_history (
  workspace_id TEXT PRIMARY KEY,
  seal TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS read_state (
  channel_id TEXT PRIMARY KEY REFERENCES channels(id),
  last_read_sequence INTEGER NOT NULL,
  manually_unread INTEGER NOT NULL DEFAULT 0,
  read_at TEXT,
  updated_at TEXT
);
`

type Row = Record<string, unknown>

const channelOf = (row: Row): StoredChannel => ({
  id: row.id as string,
  kind: row.kind as StoredChannel['kind'],
  title: row.title as string,
  agentId: (row.agent_id as string | null) ?? null,
  version: row.version as number,
  lifecycleState: row.lifecycle_state as StoredChannel['lifecycleState'],
  visibility: row.visibility as StoredChannel['visibility'],
  sortOrder: row.sort_order as number,
  createdAt: row.created_at as string,
  updatedAt: row.updated_at as string,
  idempotencyKey: (row.idempotency_key as string | null) ?? null,
})

const messageOf = (row: Row): StoredMessage => ({
  id: row.id as string,
  channelId: row.channel_id as string,
  sequence: row.sequence as number,
  sender: JSON.parse(row.sender as string) as MessageSenderRef,
  bodySealed: row.body_sealed ? (JSON.parse(row.body_sealed as string) as SealedMessageBody) : null,
  bodyStatus: row.body_status ? (JSON.parse(row.body_status as string) as MessageBodyStatus) : null,
  mentions: JSON.parse(row.mentions as string) as ConversationParticipantRef[],
  replyToMessageId: (row.reply_to_message_id as string | null) ?? null,
  threadRootMessageId: (row.thread_root_message_id as string | null) ?? null,
  version: row.version as number,
  deleted: row.deleted === 1,
  deletedAt: (row.deleted_at as string | null) ?? null,
  editedAt: (row.edited_at as string | null) ?? null,
  createdAt: row.created_at as string,
  updatedAt: row.updated_at as string,
  idempotencyKey: (row.idempotency_key as string | null) ?? null,
})

const turnOf = (row: Row): StoredLeadTurn => ({
  intentId: row.intent_id as string,
  channelId: row.channel_id as string,
  messageId: row.message_id as string,
  status: JSON.parse(row.status as string) as Record<string, unknown>,
  requested: row.requested
    ? (JSON.parse(row.requested as string) as Record<string, unknown>)
    : null,
  host: (row.host as string | null | undefined) ?? null,
  admittedAt: row.admitted_at as string,
  ...(row.restored === 1 ? { restored: true } : {}),
})

export class LocalStoreConflict extends Error {
  constructor(readonly code: 'VERSION_CONFLICT' | 'NOT_FOUND') {
    super(code)
    this.name = 'LocalStoreConflict'
  }
}

/** Opens (and creates) the store at `path`; `:memory:` keeps it in memory for tests. */
export function openLocalAgentStore(path: string) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new Database(path)
  // Another process (the CLI, a second window) may hold a write briefly: wait rather than fail.
  db.exec('PRAGMA busy_timeout = 2000')
  db.exec('PRAGMA journal_mode = WAL')
  // With WAL, NORMAL syncs at checkpoints, not on every commit; a power loss can drop the last
  // commits but never corrupts the file.
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec(SCHEMA)
  // Stores from before turns could run on a directly paired machine: their turns ran here.
  const columns = db.query('PRAGMA table_info(lead_turns)').all() as Row[]
  if (!columns.some((column) => column.name === 'host'))
    db.exec('ALTER TABLE lead_turns ADD COLUMN host TEXT')
  if (!columns.some((column) => column.name === 'restored'))
    db.exec('ALTER TABLE lead_turns ADD COLUMN restored INTEGER NOT NULL DEFAULT 0')

  const one = (sql: string, ...params: (string | number | null)[]) =>
    db.query(sql).get(...params) as Row | null
  const all = (sql: string, ...params: (string | number | null)[]) =>
    db.query(sql).all(...params) as Row[]

  return {
    close: () => db.close(),
    /** Runs `work` as one transaction: one commit for many writes, and no interleaved writer. */
    transaction<T>(work: () => T): T {
      return db.transaction(work).immediate()
    },

    homeBackupRows(workspaceId: string, limit: number) {
      return db.transaction(() => {
        const channels = all(
          `SELECT channels.* FROM channels LEFT JOIN project_channel_bindings AS binding
           ON channels.id = binding.channel_id
           WHERE channels.kind <> 'project' OR binding.workspace_id = ?
           ORDER BY sort_order, created_at LIMIT ?`,
          workspaceId,
          limit
        ).map(channelOf)
        const messages = all(
          `SELECT messages.* FROM messages JOIN channels ON messages.channel_id = channels.id
           LEFT JOIN project_channel_bindings AS binding ON channels.id = binding.channel_id
           WHERE channels.kind <> 'project' OR binding.workspace_id = ?
           ORDER BY channel_id, sequence LIMIT ?`,
          workspaceId,
          limit
        ).map(messageOf)
        const turns = all('SELECT * FROM lead_turns ORDER BY created_seq LIMIT ?', limit).map(
          turnOf
        )
        return { channels, messages, turns }
      })()
    },
    hasHomeBackupData(workspaceId: string): boolean {
      return Boolean(
        one(`SELECT 1 FROM channels LIMIT 1`) ||
        one('SELECT 1 FROM projects WHERE workspace_id = ? LIMIT 1', workspaceId) ||
        one('SELECT 1 FROM tasks WHERE workspace_id = ? LIMIT 1', workspaceId) ||
        this.restoredHomeHistory(workspaceId)
      )
    },
    restoredHomeHistory(workspaceId: string): string | undefined {
      return one('SELECT seal FROM restored_home_history WHERE workspace_id = ?', workspaceId)
        ?.seal as string | undefined
    },
    insertRestoredHomeHistory(workspaceId: string, seal: string): void {
      db.query('INSERT INTO restored_home_history (workspace_id, seal) VALUES (?, ?)').run(
        workspaceId,
        seal
      )
    },

    // Product metadata only. Core remains the authority for repository bindings and sessions.
    listProjects(workspaceId: string): ProjectSummary[] {
      return all('SELECT summary FROM projects WHERE workspace_id = ? AND deleted = 0', workspaceId)
        .map((row) => JSON.parse(row.summary as string) as ProjectSummary)
        .toSorted((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id))
    },
    project(
      workspaceId: string,
      id: string
    ): { summary: ProjectSummary; deleted: boolean } | undefined {
      const row = one(
        'SELECT summary, deleted FROM projects WHERE workspace_id = ? AND id = ?',
        workspaceId,
        id
      )
      return row
        ? {
            summary: JSON.parse(row.summary as string) as ProjectSummary,
            deleted: Boolean(row.deleted),
          }
        : undefined
    },
    insertProject(project: ProjectSummary): void {
      db.query('INSERT INTO projects (workspace_id, id, summary) VALUES (?, ?, ?)').run(
        project.workspaceId,
        project.id,
        JSON.stringify(project)
      )
    },
    saveProject(project: ProjectSummary, deleted = false): void {
      db.query(
        'UPDATE projects SET summary = ?, deleted = ? WHERE workspace_id = ? AND id = ?'
      ).run(JSON.stringify(project), Number(deleted), project.workspaceId, project.id)
    },

    // ---- tasks ----------------------------------------------------------------------------
    listTasks(workspaceId: string): TaskSummary[] {
      return all('SELECT summary FROM tasks WHERE workspace_id = ?', workspaceId)
        .map((row) => JSON.parse(row.summary as string) as TaskSummary)
        .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    },
    task(workspaceId: string, id: string): TaskSummary | undefined {
      const row = one(
        'SELECT summary FROM tasks WHERE workspace_id = ? AND id = ?',
        workspaceId,
        id
      )
      return row ? (JSON.parse(row.summary as string) as TaskSummary) : undefined
    },
    taskByKey(workspaceId: string, key: string): TaskSummary | undefined {
      const row = one(
        'SELECT summary FROM tasks WHERE workspace_id = ? AND idempotency_key = ?',
        workspaceId,
        key
      )
      return row ? (JSON.parse(row.summary as string) as TaskSummary) : undefined
    },
    insertTask(task: TaskSummary, idempotencyKey: string | null): TaskSummary {
      db.query(
        'INSERT INTO tasks (workspace_id, id, summary, idempotency_key) VALUES (?, ?, ?, ?)'
      ).run(task.workspaceId, task.id, JSON.stringify(task), idempotencyKey)
      return task
    },
    /** What the keyed task write `key` did, if it ran. */
    taskMutation(
      workspaceId: string,
      key: string
    ): { taskId: string; command: string; result: TaskSummary } | undefined {
      const row = one(
        'SELECT task_id, command, result FROM task_mutations WHERE workspace_id = ? AND idempotency_key = ?',
        workspaceId,
        key
      )
      return row
        ? {
            taskId: row.task_id as string,
            command: row.command as string,
            result: JSON.parse(row.result as string) as TaskSummary,
          }
        : undefined
    },
    /**
     * Replaces a task whose stored version is still `expectedVersion`, and records the write's
     * `receipt` in the same transaction.
     */
    saveTask(
      task: TaskSummary,
      expectedVersion: number,
      receipt?: Readonly<{ key: string; command: string }>
    ): TaskSummary {
      return db.transaction(() => {
        const current = this.task(task.workspaceId, task.id)
        if (!current) throw new LocalStoreConflict('NOT_FOUND')
        if (current.version !== expectedVersion) throw new LocalStoreConflict('VERSION_CONFLICT')
        db.query('UPDATE tasks SET summary = ? WHERE workspace_id = ? AND id = ?').run(
          JSON.stringify(task),
          task.workspaceId,
          task.id
        )
        if (receipt)
          db.query(
            'INSERT INTO task_mutations (workspace_id, idempotency_key, task_id, command, result) VALUES (?, ?, ?, ?, ?)'
          ).run(task.workspaceId, receipt.key, task.id, receipt.command, JSON.stringify(task))
        return task
      })()
    },

    projectChannelBinding(channelId: string): ProjectChannelBinding | undefined {
      const row = one(
        'SELECT binding FROM project_channel_bindings WHERE channel_id = ?',
        channelId
      )
      return row ? (JSON.parse(row.binding as string) as ProjectChannelBinding) : undefined
    },
    projectChannelOwner(workspaceId: string, projectId: string): Scope | undefined {
      const row = one(
        'SELECT binding FROM project_channel_bindings WHERE workspace_id = ? AND project_id = ? LIMIT 1',
        workspaceId,
        projectId
      )
      return row ? (JSON.parse(row.binding as string) as ProjectChannelBinding).scope : undefined
    },
    insertProjectChannel(channel: StoredChannel, binding: ProjectChannelBinding): StoredChannel {
      return db.transaction(() => {
        const owner = this.projectChannelOwner(binding.scope.workspaceId, binding.projectId)
        if (
          owner &&
          (owner.accountId !== binding.scope.accountId ||
            owner.runtimeNodeId !== binding.scope.runtimeNodeId)
        )
          throw new LocalStoreConflict('VERSION_CONFLICT')
        this.insertChannel(channel)
        db.query(
          'INSERT INTO project_channel_bindings (channel_id, workspace_id, project_id, binding) VALUES (?, ?, ?, ?)'
        ).run(channel.id, binding.scope.workspaceId, binding.projectId, JSON.stringify(binding))
        return channel
      })()
    },

    // ---- channels -------------------------------------------------------------------------
    listChannels(): StoredChannel[] {
      return all(
        'SELECT * FROM channels WHERE lifecycle_state = ? ORDER BY sort_order, created_at',
        'active'
      ).map(channelOf)
    },
    channel(id: string): StoredChannel | undefined {
      const row = one('SELECT * FROM channels WHERE id = ?', id)
      return row ? channelOf(row) : undefined
    },
    channelByKey(key: string): StoredChannel | undefined {
      const row = one('SELECT * FROM channels WHERE idempotency_key = ?', key)
      return row ? channelOf(row) : undefined
    },
    insertChannel(channel: StoredChannel): StoredChannel {
      db.query(
        `INSERT INTO channels (id, kind, title, agent_id, version, lifecycle_state, visibility,
           sort_order, created_at, updated_at, idempotency_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        channel.id,
        channel.kind,
        channel.title,
        channel.agentId,
        channel.version,
        channel.lifecycleState,
        channel.visibility,
        channel.sortOrder,
        channel.createdAt,
        channel.updatedAt,
        channel.idempotencyKey
      )
      return channel
    },
    updateChannel(
      id: string,
      expectedVersion: number,
      patch: Partial<Pick<StoredChannel, 'title' | 'visibility' | 'lifecycleState'>>,
      now: string
    ): StoredChannel {
      const current = this.channel(id)
      if (!current) throw new LocalStoreConflict('NOT_FOUND')
      if (current.version !== expectedVersion) throw new LocalStoreConflict('VERSION_CONFLICT')
      const next = { ...current, ...patch, version: current.version + 1, updatedAt: now }
      db.query(
        `UPDATE channels SET title = ?, visibility = ?, lifecycle_state = ?, version = ?,
           updated_at = ? WHERE id = ?`
      ).run(next.title, next.visibility, next.lifecycleState, next.version, next.updatedAt, id)
      return next
    },

    // ---- messages -------------------------------------------------------------------------
    messageByKey(channelId: string, key: string): StoredMessage | undefined {
      const row = one(
        'SELECT * FROM messages WHERE channel_id = ? AND idempotency_key = ?',
        channelId,
        key
      )
      return row ? messageOf(row) : undefined
    },
    message(id: string): StoredMessage | undefined {
      const row = one('SELECT * FROM messages WHERE id = ?', id)
      return row ? messageOf(row) : undefined
    },
    latestSequence(channelId: string): number {
      return (
        (one('SELECT MAX(sequence) AS s FROM messages WHERE channel_id = ?', channelId)?.s as
          | number
          | null) ?? 0
      )
    },
    insertRestoredMessage(message: StoredMessage): void {
      db.query(
        `INSERT INTO messages (id, channel_id, sequence, sender, body_sealed, body_status,
           mentions, reply_to_message_id, thread_root_message_id, version, deleted, deleted_at,
           edited_at, created_at, updated_at, idempotency_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        message.id,
        message.channelId,
        message.sequence,
        JSON.stringify(message.sender),
        message.bodySealed ? JSON.stringify(message.bodySealed) : null,
        null,
        JSON.stringify(message.mentions),
        message.replyToMessageId,
        message.threadRootMessageId,
        message.version,
        Number(message.deleted),
        message.deletedAt,
        message.editedAt,
        message.createdAt,
        message.updatedAt,
        null
      )
    },
    /** Appends a message at the channel's next sequence. */
    appendMessage(
      message: Omit<StoredMessage, 'sequence' | 'version' | 'deleted' | 'deletedAt' | 'editedAt'>
    ): StoredMessage {
      // One immediate transaction: the next sequence is read and taken under the same write lock
      // (another process sharing the file cannot take it in between), and the append commits once.
      return db
        .transaction(() => {
          const sequence = this.latestSequence(message.channelId) + 1
          db.query(
            `INSERT INTO messages (id, channel_id, sequence, sender, body_sealed, body_status, mentions,
           reply_to_message_id, thread_root_message_id, version, created_at, updated_at,
           idempotency_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
          ).run(
            message.id,
            message.channelId,
            sequence,
            JSON.stringify(message.sender),
            message.bodySealed ? JSON.stringify(message.bodySealed) : null,
            message.bodyStatus ? JSON.stringify(message.bodyStatus) : null,
            JSON.stringify(message.mentions),
            message.replyToMessageId,
            message.threadRootMessageId,
            message.createdAt,
            message.updatedAt,
            message.idempotencyKey
          )
          db.query('UPDATE channels SET updated_at = ? WHERE id = ?').run(
            message.updatedAt,
            message.channelId
          )
          return this.message(message.id)!
        })
        .immediate()
    },
    /**
     * How many of the first `limit` top-level messages after `afterSequence` are unread: not
     * deleted and not the person's own. Counted in SQL, so no row is decoded.
     */
    unreadCount(channelId: string, afterSequence: number, limit: number): number {
      return (
        (one(
          `SELECT COUNT(*) AS n FROM (
             SELECT deleted, sender FROM messages
             WHERE channel_id = ? AND thread_root_message_id IS NULL AND sequence > ?
             ORDER BY sequence ASC LIMIT ?
           ) WHERE deleted = 0 AND json_extract(sender, '$.kind') IS NOT 'user'`,
          channelId,
          afterSequence,
          limit
        )?.n as number | null) ?? 0
      )
    },
    /** A page of a channel's messages, ascending: forward, backward from a sequence, or the tail. */
    listMessages(
      channelId: string,
      page: Readonly<{
        afterSequence?: number
        beforeSequence?: number
        tail?: boolean
        limit: number
        threadRootMessageId?: string
      }>
    ): Readonly<{ messages: StoredMessage[]; more: boolean }> {
      const thread = page.threadRootMessageId
      const threadSql = thread
        ? 'AND (thread_root_message_id = ? OR id = ?)'
        : 'AND thread_root_message_id IS NULL'
      const threadParams = thread ? [thread, thread] : []
      const take = page.limit + 1
      let rows: Row[]
      if (page.beforeSequence !== undefined || page.tail) {
        rows = all(
          `SELECT * FROM messages WHERE channel_id = ? ${threadSql} ${
            page.beforeSequence !== undefined ? 'AND sequence < ?' : ''
          } ORDER BY sequence DESC LIMIT ?`,
          channelId,
          ...threadParams,
          ...(page.beforeSequence !== undefined ? [page.beforeSequence] : []),
          take
        )
        const more = rows.length > page.limit
        return { messages: rows.slice(0, page.limit).toReversed().map(messageOf), more }
      }
      rows = all(
        `SELECT * FROM messages WHERE channel_id = ? ${threadSql} AND sequence > ?
         ORDER BY sequence ASC LIMIT ?`,
        channelId,
        ...threadParams,
        page.afterSequence ?? 0,
        take
      )
      return { messages: rows.slice(0, page.limit).map(messageOf), more: rows.length > page.limit }
    },
    editMessage(
      id: string,
      expectedVersion: number,
      bodySealed: SealedMessageBody,
      now: string
    ): StoredMessage {
      const current = this.message(id)
      if (!current) throw new LocalStoreConflict('NOT_FOUND')
      if (current.version !== expectedVersion) throw new LocalStoreConflict('VERSION_CONFLICT')
      db.query(
        `UPDATE messages SET body_sealed = ?, version = version + 1, edited_at = ?, updated_at = ?
         WHERE id = ?`
      ).run(JSON.stringify(bodySealed), now, now, id)
      return this.message(id)!
    },
    deleteMessage(id: string, expectedVersion: number, now: string): StoredMessage {
      const current = this.message(id)
      if (!current) throw new LocalStoreConflict('NOT_FOUND')
      if (current.version !== expectedVersion) throw new LocalStoreConflict('VERSION_CONFLICT')
      db.query(
        `UPDATE messages SET deleted = 1, deleted_at = ?, body_sealed = NULL, body_status = NULL,
           version = version + 1, updated_at = ? WHERE id = ?`
      ).run(now, now, id)
      return this.message(id)!
    },

    // ---- lead turns -----------------------------------------------------------------------
    leadTurn(intentId: string): StoredLeadTurn | undefined {
      const row = one('SELECT * FROM lead_turns WHERE intent_id = ?', intentId)
      return row ? turnOf(row) : undefined
    },
    leadTurnForMessage(messageId: string): StoredLeadTurn | undefined {
      const row = one('SELECT * FROM lead_turns WHERE message_id = ?', messageId)
      return row ? turnOf(row) : undefined
    },
    /** The turn a host dispatched as `dispatchId`, as its status recorded it. */
    leadTurnForDispatch(dispatchId: string): StoredLeadTurn | undefined {
      const row = one(
        "SELECT * FROM lead_turns WHERE json_extract(status, '$.dispatchId') = ?",
        dispatchId
      )
      return row ? turnOf(row) : undefined
    },
    /** The channel's turns, newest first. */
    channelLeadTurns(channelId: string, limit: number): StoredLeadTurn[] {
      return all(
        'SELECT * FROM lead_turns WHERE channel_id = ? ORDER BY created_seq DESC LIMIT ?',
        channelId,
        limit
      ).map(turnOf)
    },
    insertLeadTurn(turn: StoredLeadTurn): StoredLeadTurn {
      const next = (one('SELECT MAX(created_seq) AS s FROM lead_turns')?.s as number | null) ?? 0
      db.query(
        `INSERT INTO lead_turns (intent_id, channel_id, message_id, status, requested, admitted_at,
           created_seq, host, restored) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        turn.intentId,
        turn.channelId,
        turn.messageId,
        JSON.stringify(turn.status),
        turn.requested ? JSON.stringify(turn.requested) : null,
        turn.admittedAt,
        next + 1,
        turn.host ?? null,
        Number(turn.restored === true)
      )
      return turn
    },
    saveLeadTurnStatus(intentId: string, status: Record<string, unknown>): void {
      db.query('UPDATE lead_turns SET status = ? WHERE intent_id = ?').run(
        JSON.stringify(status),
        intentId
      )
    },

    // ---- read state -----------------------------------------------------------------------
    readState(channelId: string): StoredReadState {
      const row = one('SELECT * FROM read_state WHERE channel_id = ?', channelId)
      return row
        ? {
            channelId,
            lastReadSequence: row.last_read_sequence as number,
            manuallyUnread: row.manually_unread === 1,
            readAt: (row.read_at as string | null) ?? null,
            updatedAt: (row.updated_at as string | null) ?? null,
          }
        : { channelId, lastReadSequence: 0, manuallyUnread: false, readAt: null, updatedAt: null }
    },
    saveReadState(state: StoredReadState): void {
      db.query(
        `INSERT INTO read_state (channel_id, last_read_sequence, manually_unread, read_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (channel_id) DO UPDATE SET last_read_sequence = excluded.last_read_sequence,
           manually_unread = excluded.manually_unread, read_at = excluded.read_at,
           updated_at = excluded.updated_at`
      ).run(
        state.channelId,
        state.lastReadSequence,
        state.manuallyUnread ? 1 : 0,
        state.readAt,
        state.updatedAt
      )
    },
  }
}

export type LocalAgentStore = ReturnType<typeof openLocalAgentStore>
