// Large, hermetic store fixture and measurement helpers for the local conversation store.
// The fixture is seeded through the real SQLite schema, then read through openLocalAgentStore.
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { projectChannelKey } from '../../shell/src/local-agent/project-conversations'
import { openLocalAgentStore, type LocalAgentStore } from '../../shell/src/local-agent/store'

export const PERF_WORKSPACE = 'wrk_personal'
export const PERF_STAMP = '2026-11-03T00:00:00.000Z'
export const PERF_SCOPE = {
  accountId: 'owner',
  workspaceId: PERF_WORKSPACE,
  runtimeNodeId: 'node',
} as const

export const PERF_FIXTURE = {
  projects: 1_000,
  projectChannels: 1_000,
  archivedProjectChannels: 20,
  directChannels: 60,
  groupChannels: 40,
  activeChannels: 1_080,
  totalChannels: 1_100,
  messages: 6_500,
  busyChannelId: 'ch-group-0000',
  busyMessages: 600,
  turns: 1_000,
  agents: 100,
  readStates: 900,
  groupAgents: 3,
} as const

export type StorePerformanceFixture = Readonly<{
  dir: string
  path: string
  store: LocalAgentStore
  counts: {
    messages: number
    addresses: number
    turns: number
    openRunningTurns: number
    openWaitingTurns: number
    liveTurnChannels: number
  }
  dispose(): void
}>

const channelId = (kind: 'project' | 'direct' | 'group', index: number) =>
  `ch-${kind}-${String(index).padStart(4, '0')}`

export function createStorePerformanceFixture(): StorePerformanceFixture {
  const dir = mkdtempSync(join(tmpdir(), 'local-agent-store-perf-'))
  const path = join(dir, 'conversations.sqlite')
  const store = openLocalAgentStore(path)

  const db = new Database(path)
  db.exec('PRAGMA foreign_keys = ON')
  const projectInsert = db.query(
    'INSERT INTO projects (workspace_id, id, summary) VALUES (?, ?, ?)'
  )
  const channelInsert = db.query(
    `INSERT INTO channels (id, kind, title, agent_id, version, lifecycle_state, visibility,
       sort_order, created_at, updated_at, idempotency_key)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`
  )
  const bindingInsert = db.query(
    `INSERT INTO project_channel_bindings (channel_id, workspace_id, project_id, binding)
     VALUES (?, ?, ?, ?)`
  )
  const agentInsert = db.query(
    `INSERT INTO agents (id, name, role_summary, lifecycle_state, revision, sort_order,
       created_at, updated_at, idempotency_key)
     VALUES (?, ?, ?, 'active', 1, ?, ?, ?, ?)`
  )
  const groupAgentInsert = db.query(
    'INSERT INTO channel_agents (channel_id, agent_id, position) VALUES (?, ?, ?)'
  )
  const messageInsert = db.query(
    `INSERT INTO messages (id, channel_id, sequence, sender, body_sealed, body_status, mentions,
       reply_to_message_id, thread_root_message_id, version, deleted, deleted_at, edited_at,
       created_at, updated_at, idempotency_key)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, 1, ?, ?, NULL, ?, ?, ?)`
  )
  const addressInsert = db.query(
    'INSERT INTO message_addresses (message_id, channel_id, agent_ids) VALUES (?, ?, ?)'
  )
  const readInsert = db.query(
    `INSERT INTO read_state (channel_id, last_read_sequence, manually_unread, read_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`
  )
  const turnInsert = db.query(
    `INSERT INTO lead_turns (intent_id, channel_id, message_id, status, requested, admitted_at,
       created_seq, host, restored, agent_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
  )

  const projectChannels = Array.from({ length: PERF_FIXTURE.projectChannels }, (_, index) =>
    channelId('project', index)
  )
  const directChannels = Array.from({ length: PERF_FIXTURE.directChannels }, (_, index) =>
    channelId('direct', index)
  )
  const groupChannels = Array.from({ length: PERF_FIXTURE.groupChannels }, (_, index) =>
    channelId('group', index)
  )
  const allChannels = [...projectChannels, ...directChannels, ...groupChannels]

  let addresses = 0
  let messages = 0
  const sequences = new Map<string, number>()
  const lastMessage = new Map<string, { id: string; sequence: number }>()

  db.transaction(() => {
    for (let index = 0; index < PERF_FIXTURE.agents; index += 1) {
      const id = `agent-${String(index + 1).padStart(3, '0')}`
      agentInsert.run(
        id,
        `Agent ${index + 1}`,
        `Role ${index + 1}`,
        index,
        PERF_STAMP,
        PERF_STAMP,
        `agent-key:${index}`
      )
    }
    for (let index = 0; index < PERF_FIXTURE.projects; index += 1) {
      const projectId = `project-${String(index).padStart(4, '0')}`
      const summary = {
        id: projectId,
        workspaceId: PERF_WORKSPACE,
        name: `Project ${index}`,
        iconKey: 'folder',
        sourceKind: 'none',
        accent: null,
        lifecycleState: 'active',
        visibility: 'workspace',
        sortOrder: index,
        createdAt: PERF_STAMP,
        updatedAt: PERF_STAMP,
        version: 1,
      }
      projectInsert.run(PERF_WORKSPACE, projectId, JSON.stringify(summary))
    }
    const archivedFrom = PERF_FIXTURE.projectChannels - PERF_FIXTURE.archivedProjectChannels
    for (const [index, id] of projectChannels.entries()) {
      const projectId = `project-${String(index).padStart(4, '0')}`
      const lifecycle = index >= archivedFrom ? 'archived' : 'active'
      const binding = { scope: PERF_SCOPE, projectId, primary: true }
      channelInsert.run(
        id,
        'project',
        `Project ${index}`,
        null,
        lifecycle,
        'workspace',
        index,
        PERF_STAMP,
        PERF_STAMP,
        projectChannelKey(PERF_SCOPE, `primary:${projectId}`)
      )
      bindingInsert.run(id, PERF_WORKSPACE, projectId, JSON.stringify(binding))
    }
    for (const [index, id] of directChannels.entries()) {
      channelInsert.run(
        id,
        'direct_agent',
        `Direct ${index}`,
        'lead',
        'active',
        'participants',
        PERF_FIXTURE.projectChannels + index,
        PERF_STAMP,
        PERF_STAMP,
        index < 20 ? `direct:${index}` : null
      )
    }
    for (const [index, id] of groupChannels.entries()) {
      channelInsert.run(
        id,
        'group',
        `Group ${index}`,
        null,
        'active',
        'participants',
        PERF_FIXTURE.projectChannels + PERF_FIXTURE.directChannels + index,
        PERF_STAMP,
        PERF_STAMP,
        `group:${index}`
      )
      for (const [position, agentId] of ['lead', 'agent-001', 'agent-002'].entries())
        groupAgentInsert.run(id, agentId, position)
    }

    const insertMessage = (
      channel: string,
      sender: string,
      topLevel: boolean,
      deleted: boolean
    ) => {
      messages += 1
      const sequence = (sequences.get(channel) ?? 0) + 1
      sequences.set(channel, sequence)
      const id = `msg-${String(messages - 1).padStart(5, '0')}`
      const previous = lastMessage.get(channel)
      const threadRoot = topLevel || !previous ? null : previous.id
      const bodySealed = JSON.stringify({
        workspaceId: PERF_WORKSPACE,
        messageId: id,
        field: 'body',
        ckv: 1,
        nonce: 'n',
        ciphertext: `cipher-${messages}`,
      })
      const mentions =
        channel === PERF_FIXTURE.busyChannelId || messages % 9 !== 0
          ? '[]'
          : JSON.stringify([{ kind: 'agent', agentId: 'lead' }])
      messageInsert.run(
        id,
        channel,
        sequence,
        sender,
        bodySealed,
        mentions,
        threadRoot ? previous!.id : null,
        threadRoot,
        deleted ? 1 : 0,
        deleted ? PERF_STAMP : null,
        PERF_STAMP,
        PERF_STAMP,
        messages <= 500 ? `message-key:${messages}` : null
      )
      if (topLevel) lastMessage.set(channel, { id, sequence })
      if (channel.startsWith('ch-group-') && !deleted && addresses < 500 && messages % 5 === 0) {
        addressInsert.run(id, channel, JSON.stringify(['lead', 'agent-001']))
        addresses += 1
      }
      return { id, sequence }
    }

    for (let index = 0; index < PERF_FIXTURE.busyMessages; index += 1) {
      const sender =
        index % 7 === 0
          ? JSON.stringify({ kind: 'user', userId: 'u' })
          : JSON.stringify({ kind: 'agent', agentId: 'lead' })
      insertMessage(PERF_FIXTURE.busyChannelId, sender, true, false)
    }
    while (messages < PERF_FIXTURE.messages) {
      const channel = allChannels[messages % allChannels.length]!
      const sender =
        messages % 7 === 0
          ? JSON.stringify({ kind: 'user', userId: 'u' })
          : JSON.stringify({ kind: 'agent', agentId: messages % 11 === 0 ? 'agent-001' : 'lead' })
      const topLevel = channel === PERF_FIXTURE.busyChannelId || messages % 13 !== 0
      const deleted = channel !== PERF_FIXTURE.busyChannelId && messages % 97 === 0
      insertMessage(channel, sender, topLevel, deleted)
    }

    for (let index = 0; index < PERF_FIXTURE.readStates; index += 1) {
      const id = allChannels[index]!
      const sequence = sequences.get(id) ?? 0
      readInsert.run(
        id,
        index % 4 === 0 ? Math.max(0, sequence - 2) : sequence,
        index % 17 === 0 ? 1 : 0,
        PERF_STAMP,
        PERF_STAMP
      )
    }

    const states = [
      'running',
      'awaiting_input',
      'blocked',
      'prepared',
      'cancelling',
      'dispatch_pending',
    ]
    for (let index = 0; index < PERF_FIXTURE.turns; index += 1) {
      const channel = projectChannels[index]!
      const message = lastMessage.get(channel) ?? { id: 'missing', sequence: 0 }
      const open = index < 12
      const state = open ? states[index % states.length]! : index % 5 === 0 ? 'failed' : 'completed'
      const status = JSON.stringify({
        schemaVersion: 'adea-lead-turn/v1',
        intentId: `intent-${index}`,
        messageId: `host-${index}`,
        state,
        availability: 'available',
        ...(index < 100 ? { dispatchId: `dispatch-${index}` } : {}),
        updatedAt: PERF_STAMP,
      })
      turnInsert.run(
        `intent-${index}`,
        channel,
        message.id,
        status,
        index % 3 === 0
          ? JSON.stringify({
              agentProfileRevision: 2,
              requestedModelSelections: [{ modelId: 'm' }],
            })
          : null,
        PERF_STAMP,
        index + 1,
        open ? 'pi-roam' : index % 4 === 0 ? 'pi-roam' : null,
        index % 3 === 0 ? 'agent-001' : null
      )
    }
  })()

  db.close()
  return {
    dir,
    path,
    store,
    counts: {
      messages,
      addresses,
      turns: PERF_FIXTURE.turns,
      openRunningTurns: 6,
      openWaitingTurns: 2,
      liveTurnChannels: 4,
    },
    dispose() {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export type OperationCounts = Readonly<{ statements: number; rows: number; parses: number }>

/**
 * Counts statements prepared, rows read by `all`/`get`, and JSON.parse calls for one synchronous
 * store operation. Restoration happens in `finally`, so a failed assertion never leaks the wrap.
 */
export function measureOperation<T>(work: () => T): { result: T; counts: OperationCounts } {
  let statements = 0
  let rows = 0
  let parses = 0
  const originalQuery = Database.prototype.query
  const originalParse = JSON.parse
  Database.prototype.query = function (this: Database, sql: string) {
    statements += 1
    const statement = originalQuery.call(this, sql)
    return new Proxy(statement, {
      get(target, property) {
        if (property === 'all' || property === 'values') {
          return (...args: unknown[]) => {
            const result = (target[property] as (...values: unknown[]) => unknown[]).apply(
              target,
              args
            )
            rows += result.length
            return result
          }
        }
        if (property === 'get') {
          return (...args: unknown[]) => {
            const result = (target.get as (...values: unknown[]) => unknown).apply(target, args)
            if (result !== null && result !== undefined) rows += 1
            return result
          }
        }
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  } as typeof originalQuery
  JSON.parse = function (...args: Parameters<typeof JSON.parse>) {
    parses += 1
    return originalParse(...args)
  } as typeof JSON.parse
  try {
    return { result: work(), counts: { statements, rows, parses } }
  } finally {
    Database.prototype.query = originalQuery
    JSON.parse = originalParse
  }
}

export type WarmStats = Readonly<{
  median: number
  p95: number
  min: number
  max: number
  samples: number
}>

export function measureWarm(
  work: () => unknown,
  options: Readonly<{ warmup?: number; samples?: number }> = {}
): WarmStats {
  const warmup = options.warmup ?? 5
  const samples = options.samples ?? 30
  for (let index = 0; index < warmup; index += 1) work()
  const timings: number[] = []
  for (let index = 0; index < samples; index += 1) {
    const start = performance.now()
    work()
    timings.push(performance.now() - start)
  }
  timings.sort((left, right) => left - right)
  const at = (fraction: number) =>
    timings[Math.min(timings.length - 1, Math.floor(fraction * timings.length))]!
  return {
    median: at(0.5),
    p95: at(0.95),
    min: timings[0]!,
    max: timings.at(-1)!,
    samples,
  }
}

export function benchmarkStoreReadPaths(
  store: LocalAgentStore,
  options: Readonly<{ warmup?: number; samples?: number }> = {}
): Record<string, WarmStats> {
  const busy = PERF_FIXTURE.busyChannelId
  const message = 'msg-00599'
  const project = 'project-0000'
  const results: Record<string, WarmStats> = {}
  results['list.channels'] = measureWarm(() => store.listChannels(), options)
  results['list.directory'] = measureWarm(() => store.projectDirectory(PERF_WORKSPACE), options)
  results['list.projectDirectory'] = results['list.directory']!
  results['list.prefix'] = measureWarm(() => store.channelsByKeyPrefix('project:'), options)
  results['list.reads'] = measureWarm(() => store.channelReads(), options)
  results['list.combined'] = measureWarm(() => {
    store.projectDirectory(PERF_WORKSPACE)
    store.channelsByKeyPrefix('project:')
    store.listChannels()
    store.channelAgentsByChannel()
    store.channelReads()
    store.runningLeadTurns()
    store.waitingLeadTurns()
  }, options)
  results['read.page'] = measureWarm(
    () => store.listMessages(busy, { tail: true, limit: 50 }),
    options
  )
  results['read.message'] = measureWarm(() => store.message(message), options)
  results['read.leadTurn'] = measureWarm(() => store.leadTurn('intent-0'), options)
  results['search.like'] = measureWarm(() => {
    store.listChannels()
    store.listAgents()
  }, options)
  results['lead.open'] = measureWarm(() => store.openLeadTurns(project), options)
  results['lead.channel'] = measureWarm(() => store.channelLeadTurns(project, 20), options)
  results['lead.live'] = measureWarm(() => {
    store.liveTurnChannels()
    store.runningLeadTurns()
    store.waitingLeadTurns()
  }, options)
  return results
}

export function benchmarkStoreUpdatePaths(
  store: LocalAgentStore,
  options: Readonly<{ warmup?: number; samples?: number }> = {}
): Record<string, WarmStats> {
  const channel = 'ch-project-0000'
  let version = store.channel(channel)?.version ?? 1
  let messageVersion = store.message('msg-00000')?.version ?? 1
  let appended = 0
  const memoryId = `perf-bench-memory-${Date.now()}`
  store.insertAgentMemory({
    id: memoryId,
    agentId: 'agent-001',
    textSealed: {
      workspaceId: PERF_WORKSPACE,
      messageId: memoryId,
      field: 'body',
      ckv: 1,
      nonce: 'n',
      ciphertext: 'memory',
    } as never,
    sourceMessageId: null,
    createdAt: PERF_STAMP,
    idempotencyKey: null,
    status: 'active',
    revision: 1,
    sourceKind: 'user',
    sourceChannelId: null,
    sourceTaskId: null,
    updatedAt: PERF_STAMP,
  })
  let memoryRevision = 1
  return {
    'update.channel': measureWarm(() => {
      version = store.updateChannel(channel, version, { title: 'Project 0' }, PERF_STAMP).version
    }, options),
    'update.editMessage': measureWarm(() => {
      messageVersion = store.editMessage(
        'msg-00000',
        messageVersion,
        {
          workspaceId: PERF_WORKSPACE,
          messageId: 'msg-00000',
          field: 'body',
          ckv: 1,
          nonce: 'n',
          ciphertext: 'edited',
        } as never,
        PERF_STAMP
      ).version
    }, options),
    'update.appendMessage': measureWarm(() => {
      appended += 1
      store.appendMessage({
        id: `perf-append-${Date.now()}-${appended}`,
        channelId: channel,
        sender: { kind: 'agent', agentId: 'lead' },
        bodySealed: {
          workspaceId: PERF_WORKSPACE,
          messageId: `perf-append-${appended}`,
          field: 'body',
          ckv: 1,
          nonce: 'n',
          ciphertext: 'c',
        } as never,
        bodyStatus: null,
        mentions: [],
        replyToMessageId: null,
        threadRootMessageId: null,
        createdAt: PERF_STAMP,
        updatedAt: PERF_STAMP,
        idempotencyKey: null,
      })
    }, options),
    'update.reviseMemory': measureWarm(() => {
      memoryRevision += 1
      store.reviseAgentMemory(
        memoryId,
        'agent-001',
        memoryRevision - 1,
        { status: 'active' },
        PERF_STAMP
      )
    }, options),
  }
}

if (import.meta.main) {
  const fixture = createStorePerformanceFixture()
  try {
    const format = (entries: Record<string, WarmStats>) =>
      Object.entries(entries)
        .map(
          ([name, stats]) =>
            `${name.padEnd(24)} median=${stats.median.toFixed(3)}ms p95=${stats.p95.toFixed(3)}ms n=${stats.samples}`
        )
        .join('\n')
    console.log(format(benchmarkStoreReadPaths(fixture.store)))
    console.log(format(benchmarkStoreUpdatePaths(fixture.store)))
  } finally {
    fixture.dispose()
  }
}
