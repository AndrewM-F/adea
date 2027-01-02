// SQLite store hot paths on a large realistic fixture: bounded statements, parses and row reads,
// exact read-state/ordering/update contracts, and tenancy/damaged-row boundaries.
import { Database } from 'bun:sqlite'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  LocalStoreConflict,
  openLocalAgentStore,
  type LocalAgentStore,
} from '../shell/src/local-agent/store'
import {
  benchmarkStoreReadPaths,
  benchmarkStoreUpdatePaths,
  createStorePerformanceFixture,
  measureOperation,
  PERF_FIXTURE,
  PERF_STAMP,
  PERF_WORKSPACE,
  type StorePerformanceFixture,
} from './support/local-agent-store-benchmark'

const STAMP = '2026-11-03T00:00:00.000Z'
const LATER = '2026-11-04T00:00:00.000Z'
const dirs: string[] = []
const stores: LocalAgentStore[] = []

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempStorePath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'local-agent-store-test-'))
  dirs.push(dir)
  return join(dir, 'store.sqlite')
}

function smallStore(): { store: LocalAgentStore; path: string } {
  const path = tempStorePath()
  const store = openLocalAgentStore(path)
  stores.push(store)
  return { store, path }
}

function channel(
  store: LocalAgentStore,
  id: string,
  options: Readonly<{
    kind?: 'direct_agent' | 'group' | 'project'
    sortOrder?: number
    createdAt?: string
    lifecycle?: 'active' | 'archived'
    key?: string | null
  }> = {}
) {
  store.insertChannel({
    id,
    kind: options.kind ?? 'direct_agent',
    title: id,
    agentId: options.kind === 'group' || options.kind === 'project' ? null : 'lead',
    version: 1,
    lifecycleState: options.lifecycle ?? 'active',
    visibility: options.kind === 'group' ? 'participants' : 'workspace',
    sortOrder: options.sortOrder ?? 0,
    createdAt: options.createdAt ?? STAMP,
    updatedAt: options.createdAt ?? STAMP,
    idempotencyKey: options.key ?? null,
  })
}

function sealed(id: string, field = 'body', text = id) {
  return {
    workspaceId: PERF_WORKSPACE,
    messageId: id,
    field,
    ckv: 1,
    nonce: 'n',
    ciphertext: text,
  } as const
}

function message(
  store: LocalAgentStore,
  channelId: string,
  id: string,
  options: Readonly<{
    user?: boolean
    createdAt?: string
    threadRoot?: string
  }> = {}
) {
  return store.appendMessage({
    id,
    channelId,
    sender: options.user ? { kind: 'user', userId: 'u' } : { kind: 'agent', agentId: 'lead' },
    bodySealed: sealed(id),
    bodyStatus: null,
    mentions: [],
    replyToMessageId: options.threadRoot ?? null,
    threadRootMessageId: options.threadRoot ?? null,
    createdAt: options.createdAt ?? STAMP,
    updatedAt: options.createdAt ?? STAMP,
    idempotencyKey: null,
  })
}

function conflicts(work: () => unknown, code: 'NOT_FOUND' | 'VERSION_CONFLICT') {
  try {
    work()
  } catch (error) {
    expect(error).toBeInstanceOf(LocalStoreConflict)
    expect((error as LocalStoreConflict).code).toBe(code)
    return
  }
  throw new Error(`expected ${code}`)
}

describe('the local agent store on a realistic large fixture', () => {
  let fixture: StorePerformanceFixture
  beforeAll(() => {
    fixture = createStorePerformanceFixture()
  })
  afterAll(() => {
    fixture.dispose()
  })

  test('list, read, search and lead-turn operations stay within SQL, row and parse bounds', () => {
    const store = fixture.store

    const listed = measureOperation(() => store.listChannels())
    expect(listed.result).toHaveLength(PERF_FIXTURE.activeChannels)
    expect(listed.counts).toEqual({ statements: 1, rows: PERF_FIXTURE.activeChannels, parses: 0 })
    expect(listed.result.every((entry) => entry.lifecycleState === 'active')).toBe(true)

    const directory = measureOperation(() => store.projectDirectory(PERF_WORKSPACE))
    expect(directory.result.bindings.size).toBe(PERF_FIXTURE.projectChannels)
    expect(directory.result.owners.size).toBe(PERF_FIXTURE.projectChannels)
    expect(directory.result.projects.size).toBe(PERF_FIXTURE.projects)
    expect(directory.result.listed).toHaveLength(PERF_FIXTURE.projects)
    expect(directory.counts.statements).toBeLessThanOrEqual(2)
    expect(directory.counts.rows).toBeLessThanOrEqual(
      PERF_FIXTURE.projectChannels + PERF_FIXTURE.projects
    )
    expect(directory.counts.parses).toBeLessThanOrEqual(
      PERF_FIXTURE.projectChannels + PERF_FIXTURE.projects
    )

    const prefixed = measureOperation(() => store.channelsByKeyPrefix('project:'))
    expect(prefixed.result).toHaveLength(PERF_FIXTURE.projectChannels)
    expect(prefixed.counts).toEqual({
      statements: 1,
      rows: PERF_FIXTURE.projectChannels,
      parses: 0,
    })

    const groupAgents = measureOperation(() => store.channelAgentsByChannel())
    expect(groupAgents.result.size).toBe(PERF_FIXTURE.groupChannels)
    expect([...groupAgents.result.values()].every((agents) => agents.length === 3)).toBe(true)
    expect(groupAgents.counts).toEqual({
      statements: 1,
      rows: PERF_FIXTURE.groupChannels * PERF_FIXTURE.groupAgents,
      parses: 0,
    })

    const reads = measureOperation(() => store.channelReads())
    expect(reads.result.size).toBe(PERF_FIXTURE.totalChannels)
    expect(reads.counts).toEqual({ statements: 1, rows: PERF_FIXTURE.totalChannels, parses: 0 })
    const busyRead = reads.result.get(PERF_FIXTURE.busyChannelId)!
    expect(busyRead).toMatchObject({
      lastReadSequence: 0,
      latestSequence: 605,
      latestActivityAt: PERF_STAMP,
      unread: 85,
      manuallyUnread: false,
    })

    const oneRead = measureOperation(() => store.channelReads(PERF_FIXTURE.busyChannelId))
    expect(oneRead.result.get(PERF_FIXTURE.busyChannelId)).toEqual(busyRead)
    expect(oneRead.counts.statements).toBe(1)
    expect(oneRead.counts.rows).toBe(1)
    expect(oneRead.counts.parses).toBe(0)

    const page = measureOperation(() =>
      store.listMessages(PERF_FIXTURE.busyChannelId, { tail: true, limit: 50 })
    )
    expect(page.result.messages).toHaveLength(50)
    expect(page.result.more).toBe(true)
    expect(page.result.messages[0]!.sequence).toBe(556)
    expect(page.result.messages.at(-1)!.sequence).toBe(605)
    expect(page.result.messages[0]!.mentions).toEqual([])
    expect(page.counts).toEqual({ statements: 1, rows: 51, parses: 100 })

    const point = measureOperation(() => store.message('msg-00599'))
    expect(point.result?.id).toBe('msg-00599')
    expect(point.counts).toEqual({ statements: 1, rows: 1, parses: 2 })

    const search = measureOperation(() => {
      store.listChannels()
      store.listAgents()
    })
    expect(search.counts).toEqual({
      statements: 2,
      rows: PERF_FIXTURE.activeChannels + PERF_FIXTURE.agents,
      parses: 0,
    })

    const turn = measureOperation(() => store.leadTurn('intent-0'))
    expect(turn.result?.intentId).toBe('intent-0')
    expect(turn.counts.statements).toBe(1)
    expect(turn.counts.rows).toBe(1)

    const channelTurns = measureOperation(() => store.channelLeadTurns('ch-project-0000', 20))
    expect(channelTurns.result.map((entry) => entry.intentId)).toEqual(['intent-0'])
    expect(channelTurns.counts.statements).toBe(1)

    const openTurns = measureOperation(() => store.openLeadTurns('ch-project-0000'))
    expect(openTurns.result.map((entry) => entry.intentId)).toEqual(['intent-0'])
    expect(openTurns.counts.statements).toBe(1)

    const turnMessageId = channelTurns.result[0]!.messageId
    const byMessage = measureOperation(() => store.leadTurnForMessage(turnMessageId))
    expect(byMessage.result?.intentId).toBe('intent-0')
    expect(byMessage.counts.statements).toBe(1)
    const messageTurns = measureOperation(() => store.messageLeadTurns(turnMessageId))
    expect(messageTurns.result.map((entry) => entry.intentId)).toEqual(['intent-0'])
    expect(messageTurns.counts.statements).toBe(1)
    const byDispatch = measureOperation(() => store.leadTurnForDispatch('dispatch-0'))
    expect(byDispatch.result?.intentId).toBe('intent-0')
    expect(byDispatch.counts.statements).toBe(1)

    const live = measureOperation(() => store.liveTurnChannels())
    expect(live.result.size).toBe(fixture.counts.liveTurnChannels)
    expect(live.counts.statements).toBe(1)
    const running = measureOperation(() => store.runningLeadTurns())
    expect(running.result).toHaveLength(fixture.counts.openRunningTurns)
    expect(running.counts.statements).toBe(1)
    const waiting = measureOperation(() => store.waitingLeadTurns())
    expect(waiting.result).toHaveLength(fixture.counts.openWaitingTurns)
    expect(waiting.counts.statements).toBe(1)

    const listPath = () => {
      store.projectDirectory(PERF_WORKSPACE)
      store.channelsByKeyPrefix('project:')
      store.listChannels()
      store.channelAgentsByChannel()
      store.channelReads()
      store.runningLeadTurns()
      store.waitingLeadTurns()
    }
    const first = measureOperation(listPath)
    const second = measureOperation(listPath)
    expect(second.counts).toEqual(first.counts)
    expect(first.counts.statements).toBeLessThanOrEqual(8)
    expect(first.counts.rows).toBeLessThanOrEqual(
      PERF_FIXTURE.projectChannels * 2 +
        PERF_FIXTURE.projects +
        PERF_FIXTURE.activeChannels +
        PERF_FIXTURE.groupChannels * PERF_FIXTURE.groupAgents +
        PERF_FIXTURE.totalChannels +
        fixture.counts.openRunningTurns +
        fixture.counts.openWaitingTurns
    )
    expect(first.counts.parses).toBeLessThanOrEqual(
      PERF_FIXTURE.projectChannels + PERF_FIXTURE.projects
    )
  })

  test('unchanged repeats have stable results and statement/parse counts', () => {
    const store = fixture.store
    const list = () =>
      JSON.stringify({
        channels: store.listChannels(),
        directory: [...store.projectDirectory(PERF_WORKSPACE).listed],
        prefix: store.channelsByKeyPrefix('project:'),
        agents: store.listAgents(),
        reads: [...store.channelReads()],
      })
    const first = measureOperation(list)
    const again = measureOperation(list)
    expect(again.result).toBe(first.result)
    expect(again.counts).toEqual(first.counts)
    expect(first.counts.statements).toBeLessThanOrEqual(6)
    expect(first.counts.parses).toBeLessThanOrEqual(
      PERF_FIXTURE.projects + PERF_FIXTURE.projectChannels
    )
    const page = () =>
      JSON.stringify(store.listMessages(PERF_FIXTURE.busyChannelId, { tail: true, limit: 50 }))
    const pageFirst = measureOperation(page)
    const pageAgain = measureOperation(page)
    expect(pageAgain.result).toBe(pageFirst.result)
    expect(pageAgain.counts).toEqual(pageFirst.counts)
    expect(pageAgain.counts).toEqual({ statements: 1, rows: 51, parses: 100 })
  })

  test('warm median and p95 stay within a generous bound across the hot paths', () => {
    const stats = benchmarkStoreReadPaths(fixture.store, { warmup: 3, samples: 12 })
    for (const [name, value] of Object.entries(stats)) {
      expect(Number.isFinite(value.median), name).toBe(true)
      expect(Number.isFinite(value.p95), name).toBe(true)
      expect(value.median, name).toBeGreaterThan(0)
      expect(value.p95, name).toBeLessThan(250)
    }
  })
})

describe('local agent store update contracts and statement bounds', () => {
  test('each write returns the stored row and keeps failure/rollback semantics', () => {
    const fixture = createStorePerformanceFixture()
    try {
      const { store } = fixture

      const appendedId = 'perf-appended-1'
      const appended = measureOperation(() =>
        store.appendMessage({
          id: appendedId,
          channelId: 'ch-project-0500',
          sender: { kind: 'agent', agentId: 'lead' },
          bodySealed: sealed(appendedId),
          bodyStatus: null,
          mentions: [],
          replyToMessageId: null,
          threadRootMessageId: null,
          createdAt: LATER,
          updatedAt: LATER,
          idempotencyKey: null,
        })
      )
      expect(appended.counts.statements).toBeLessThanOrEqual(3)
      expect(appended.counts.rows).toBe(1)
      expect(appended.result).toEqual(store.message(appendedId))
      expect(store.channel('ch-project-0500')?.updatedAt).toBe(LATER)
      expect(appended.result.sequence).toBe(store.latestSequence('ch-project-0500'))

      const updatedAt = store.channel('ch-project-0500')!.updatedAt
      expect(() =>
        store.appendMessage({
          id: appendedId,
          channelId: 'ch-project-0500',
          sender: { kind: 'agent', agentId: 'lead' },
          bodySealed: sealed(appendedId),
          bodyStatus: null,
          mentions: [],
          replyToMessageId: null,
          threadRootMessageId: null,
          createdAt: '2026-11-05T00:00:00.000Z',
          updatedAt: '2026-11-05T00:00:00.000Z',
          idempotencyKey: null,
        })
      ).toThrow()
      expect(store.message(appendedId)?.createdAt).toBe(LATER)
      expect(store.channel('ch-project-0500')?.updatedAt).toBe(updatedAt)
      expect(store.latestSequence('ch-project-0500')).toBe(appended.result.sequence)

      const edited = measureOperation(() =>
        store.editMessage('msg-00000', 1, sealed('msg-00000', 'body', 'edited'), LATER)
      )
      expect(edited.counts.statements).toBeLessThanOrEqual(1)
      expect(edited.counts.rows).toBe(1)
      expect(edited.result).toEqual(store.message('msg-00000'))
      expect(edited.result).toMatchObject({
        id: 'msg-00000',
        version: 2,
        editedAt: LATER,
        updatedAt: LATER,
      })
      expect(edited.result.bodySealed).toEqual(sealed('msg-00000', 'body', 'edited'))
      conflicts(
        () => store.editMessage('msg-00000', 1, sealed('msg-00000'), LATER),
        'VERSION_CONFLICT'
      )
      conflicts(
        () => store.editMessage('missing-message', 1, sealed('missing-message'), LATER),
        'NOT_FOUND'
      )

      const deleted = measureOperation(() => store.deleteMessage('msg-00001', 1, LATER))
      expect(deleted.counts.statements).toBeLessThanOrEqual(1)
      expect(deleted.counts.rows).toBe(1)
      expect(deleted.result).toEqual(store.message('msg-00001'))
      expect(deleted.result).toMatchObject({
        id: 'msg-00001',
        version: 2,
        deleted: true,
        deletedAt: LATER,
        bodySealed: null,
        bodyStatus: null,
      })
      conflicts(() => store.deleteMessage('msg-00001', 1, LATER), 'VERSION_CONFLICT')

      const channelUpdated = measureOperation(() =>
        store.updateChannel(
          'ch-direct-0000',
          1,
          { title: 'Renamed', visibility: 'workspace' },
          LATER
        )
      )
      expect(channelUpdated.counts.statements).toBeLessThanOrEqual(1)
      expect(channelUpdated.counts.rows).toBe(1)
      expect(channelUpdated.result).toEqual(store.channel('ch-direct-0000'))
      expect(channelUpdated.result).toMatchObject({
        id: 'ch-direct-0000',
        title: 'Renamed',
        visibility: 'workspace',
        version: 2,
        updatedAt: LATER,
      })
      conflicts(
        () => store.updateChannel('ch-direct-0000', 1, { title: 'Stale' }, LATER),
        'VERSION_CONFLICT'
      )
      conflicts(
        () => store.updateChannel('missing-channel', 1, { title: 'Gone' }, LATER),
        'NOT_FOUND'
      )

      const agentUpdated = measureOperation(() =>
        store.updateAgent(
          'agent-001',
          1,
          { name: 'Renamed agent', roleSummary: null, lifecycleState: 'draft' },
          LATER
        )
      )
      expect(agentUpdated.counts.statements).toBeLessThanOrEqual(1)
      expect(agentUpdated.counts.rows).toBe(1)
      expect(agentUpdated.result).toEqual(store.agent('agent-001'))
      expect(agentUpdated.result).toMatchObject({
        id: 'agent-001',
        name: 'Renamed agent',
        roleSummary: null,
        lifecycleState: 'draft',
        revision: 2,
        updatedAt: LATER,
      })
      conflicts(
        () => store.updateAgent('agent-001', 1, { name: 'Stale' }, LATER),
        'VERSION_CONFLICT'
      )
      conflicts(() => store.updateAgent('missing-agent', 1, { name: 'Gone' }, LATER), 'NOT_FOUND')

      const profile = measureOperation(() =>
        store.insertAgentProfile('agent-002', 0, sealed('profile-1'), LATER)
      )
      expect(profile.counts.statements).toBeLessThanOrEqual(1)
      expect(profile.counts.rows).toBe(1)
      expect(profile.result).toEqual(store.agentProfile('agent-002'))
      expect(profile.result).toMatchObject({ agentId: 'agent-002', revision: 1, createdAt: LATER })
      conflicts(
        () => store.insertAgentProfile('agent-002', 0, sealed('profile-2'), LATER),
        'VERSION_CONFLICT'
      )

      const memory = {
        id: 'perf-memory',
        agentId: 'agent-001',
        textSealed: sealed('perf-memory', 'body', 'fact'),
        sourceMessageId: null,
        createdAt: STAMP,
        idempotencyKey: null,
        status: 'active' as const,
        revision: 1,
        sourceKind: 'user' as const,
        sourceChannelId: null,
        sourceTaskId: null,
        updatedAt: STAMP,
      }
      store.insertAgentMemory(memory)
      const revised = measureOperation(() =>
        store.reviseAgentMemory(
          memory.id,
          memory.agentId,
          1,
          { status: 'pending', textSealed: sealed('perf-memory', 'body', 'changed') },
          LATER
        )
      )
      expect(revised.counts.statements).toBeLessThanOrEqual(1)
      expect(revised.counts.rows).toBe(1)
      expect(revised.result).toEqual(store.agentMemoryEntry(memory.id))
      expect(revised.result).toMatchObject({
        id: memory.id,
        status: 'pending',
        revision: 2,
        updatedAt: LATER,
      })
      expect(
        store.reviseAgentMemory(memory.id, 'agent-002', 2, { status: 'active' }, LATER)
      ).toBeUndefined()
      expect(
        store.reviseAgentMemory(memory.id, memory.agentId, 1, { status: 'active' }, LATER)
      ).toBeUndefined()
      expect(store.agentMemoryEntry(memory.id)).toEqual(revised.result)

      const kept = measureOperation(() =>
        store.keepLeadTurnPrompt('intent-0', sealed('prompt-0', 'prompt'), { groupSeen: 2 })
      )
      expect(kept.counts.statements).toBeLessThanOrEqual(1)
      expect(kept.counts.rows).toBe(1)
      expect(kept.result).toEqual(store.leadTurn('intent-0'))
      expect(kept.result?.promptSealed).toEqual(sealed('prompt-0', 'prompt'))
      expect(kept.result?.delivery).toEqual({ groupSeen: 2 })
      const keptAgain = measureOperation(() =>
        store.keepLeadTurnPrompt('intent-0', sealed('other', 'prompt'), { groupSeen: 9 })
      )
      expect(keptAgain.counts.statements).toBeLessThanOrEqual(2)
      expect(keptAgain.result).toEqual(kept.result)

      const group = measureOperation(() =>
        store.insertGroupChannel(
          {
            id: 'perf-new-group',
            kind: 'group',
            title: 'New group',
            agentId: null,
            version: 1,
            lifecycleState: 'active',
            visibility: 'participants',
            sortOrder: 9_999,
            createdAt: LATER,
            updatedAt: LATER,
            idempotencyKey: 'group:perf-new',
          },
          ['lead', 'agent-001', 'agent-002']
        )
      )
      expect(group.counts.statements).toBeLessThanOrEqual(2)
      expect(store.channelAgents('perf-new-group')).toEqual(['lead', 'agent-001', 'agent-002'])

      const savedRead = measureOperation(() =>
        store.saveReadState({
          channelId: 'ch-direct-0000',
          lastReadSequence: 4,
          manuallyUnread: true,
          readAt: LATER,
          updatedAt: LATER,
        })
      )
      expect(savedRead.counts.statements).toBe(1)
      expect(store.readState('ch-direct-0000')).toEqual({
        channelId: 'ch-direct-0000',
        lastReadSequence: 4,
        manuallyUnread: true,
        readAt: LATER,
        updatedAt: LATER,
      })

      const updateStats = benchmarkStoreUpdatePaths(store, { warmup: 1, samples: 4 })
      for (const [name, stats] of Object.entries(updateStats)) {
        expect(Number.isFinite(stats.median), name).toBe(true)
        expect(stats.p95, name).toBeLessThan(250)
      }
    } finally {
      fixture.dispose()
    }
  })
})

describe('read state and message decoders on damaged or unusual rows', () => {
  test('channelReads counts the first 100 top-level messages with exact deleted/user/damaged rules', () => {
    const { store, path } = smallStore()
    for (const id of ['c1', 'c2', 'c3']) channel(store, id)
    channel(store, 'archived', { lifecycle: 'archived' })

    message(store, 'c1', 'u1', { user: true, createdAt: '2026-11-03T00:00:01.000Z' })
    const root = message(store, 'c1', 'a1', { createdAt: '2026-11-03T00:00:02.000Z' })
    const deleted = message(store, 'c1', 'd1', { createdAt: '2026-11-03T00:00:03.000Z' })
    store.deleteMessage(deleted.id, deleted.version, STAMP)
    message(store, 'c1', 'r1', {
      threadRoot: root.id,
      createdAt: '2026-11-03T00:00:04.000Z',
    })
    message(store, 'c1', 'a2', { createdAt: '2026-11-03T00:00:05.000Z' })
    message(store, 'c1', 'bad1', { createdAt: '2026-11-03T00:00:06.000Z' })
    message(store, 'c1', 'bad2', { createdAt: '2026-11-03T00:00:07.000Z' })

    for (let index = 1; index <= 130; index += 1) {
      const id = `c3-${String(index).padStart(3, '0')}`
      message(store, 'c3', id, {
        user: index % 2 === 0,
        createdAt: STAMP,
      })
    }
    store.deleteMessage('c3-021', 1, STAMP)
    store.saveReadState({
      channelId: 'c3',
      lastReadSequence: 10,
      manuallyUnread: false,
      readAt: STAMP,
      updatedAt: STAMP,
    })

    const raw = new Database(path)
    raw.query('UPDATE messages SET sender = ? WHERE id = ?').run('{', 'bad1')
    raw.query('UPDATE messages SET sender = ? WHERE id = ?').run('{}', 'bad2')
    raw.close()

    const reads = store.channelReads()
    expect(reads.size).toBe(4)
    expect(reads.get('c1')).toEqual({
      channelId: 'c1',
      lastReadSequence: 0,
      manuallyUnread: false,
      readAt: null,
      updatedAt: null,
      latestSequence: 7,
      latestActivityAt: '2026-11-03T00:00:07.000Z',
      unread: 4,
    })
    expect(reads.get('c2')).toEqual({
      channelId: 'c2',
      lastReadSequence: 0,
      manuallyUnread: false,
      readAt: null,
      updatedAt: null,
      latestSequence: 0,
      unread: 0,
    })
    expect(reads.get('c3')).toMatchObject({
      lastReadSequence: 10,
      latestSequence: 130,
      unread: 49,
    })
    expect(reads.get('archived')).toMatchObject({ channelId: 'archived', latestSequence: 0 })
    expect(store.channelReads('c1').get('c1')).toEqual(reads.get('c1'))
    expect(store.channelReads('c1').size).toBe(1)
    expect(store.channelReads('missing').size).toBe(0)
  })

  test('message decoding preserves seals and handles damaged JSON without failing', () => {
    const { store, path } = smallStore()
    channel(store, 'c1')
    const sealedBody = sealed('m1')
    const appended = message(store, 'c1', 'm1')
    expect(appended.bodySealed).toEqual(sealedBody)
    expect(appended.mentions).toEqual([])
    const raw = new Database(path)
    raw.query('UPDATE messages SET sender = ?, mentions = ? WHERE id = ?').run('{', '[', 'm1')
    raw.close()
    const decoded = store.message('m1')!
    expect(decoded.sender).toEqual({ kind: 'system', systemId: 'unreadable' })
    expect(decoded.mentions).toEqual([])
    expect(decoded.bodySealed).toEqual(sealedBody)
    expect(store.listMessages('c1', { limit: 10 }).messages[0]).toEqual(decoded)
  })
})

describe('ordering, tenancy and damaged ownership boundaries', () => {
  test('JavaScript channel/agent ordering matches SQLite BINARY ORDER BY including unicode ties', () => {
    const { store, path } = smallStore()
    channel(store, 'order-z', { sortOrder: 0, createdAt: 'z', key: 'p:z' })
    channel(store, 'order-bmp', { sortOrder: 0, createdAt: '\uE000', key: 'p:bmp' })
    channel(store, 'order-emoji', { sortOrder: 0, createdAt: '\u{1F600}', key: 'p:emoji' })
    channel(store, 'order-a', { sortOrder: 0, createdAt: 'a', key: 'p:a' })
    channel(store, 'order-first', { sortOrder: -1, createdAt: 'zzz', key: 'p:first' })
    channel(store, 'order-archived', {
      sortOrder: 1,
      createdAt: 'a',
      lifecycle: 'archived',
      key: 'p:archived',
    })
    const raw = new Database(path)
    raw.exec(`
      INSERT INTO agents (id, name, role_summary, lifecycle_state, revision, sort_order, created_at, updated_at, idempotency_key)
      VALUES
        ('agent-z', 'z', NULL, 'active', 1, 0, 'z', 'z', NULL),
        ('agent-bmp', 'bmp', NULL, 'active', 1, 0, '\uE000', 'z', NULL),
        ('agent-emoji', 'emoji', NULL, 'active', 1, 0, '\u{1F600}', 'z', NULL),
        ('agent-a', 'a', NULL, 'draft', 1, 0, 'a', 'z', NULL),
        ('agent-archived', 'archived', NULL, 'archived', 1, -1, 'a', 'z', NULL)
    `)
    const expectedChannels = (
      raw
        .query(
          "SELECT id FROM channels WHERE lifecycle_state = 'active' ORDER BY sort_order, created_at"
        )
        .all() as { id: string }[]
    ).map((row) => row.id)
    const expectedPrefix = (
      raw
        .query(
          "SELECT id FROM channels WHERE substr(idempotency_key, 1, 2) = 'p:' ORDER BY sort_order, created_at"
        )
        .all() as { id: string }[]
    ).map((row) => row.id)
    const expectedAgents = (
      raw
        .query(
          "SELECT id FROM agents WHERE lifecycle_state IN ('active', 'draft') ORDER BY sort_order, created_at"
        )
        .all() as { id: string }[]
    ).map((row) => row.id)
    raw.close()

    expect(store.listChannels().map((entry) => entry.id)).toEqual(expectedChannels)
    expect(store.channelsByKeyPrefix('p:').map((entry) => entry.id)).toEqual(expectedPrefix)
    expect(store.listAgents().map((entry) => entry.id)).toEqual(expectedAgents)
    expect(store.listChannels().map((entry) => entry.id)).not.toContain('order-archived')
    expect(store.channelsByKeyPrefix('p:').map((entry) => entry.id)).toContain('order-archived')
    expect(store.listAgents().map((entry) => entry.id)).not.toContain('agent-archived')
  })

  test('project directory and task readers keep workspaces apart and never trust damaged rows', () => {
    const { store, path } = smallStore()
    const raw = new Database(path)
    raw.exec(`
      INSERT INTO projects (workspace_id, id, summary, deleted) VALUES
        ('wA', 'pa', '{"id":"pa","workspaceId":"wA","name":"A","iconKey":"folder","sourceKind":"none","accent":null,"lifecycleState":"active","visibility":"workspace","sortOrder":0,"createdAt":"${STAMP}","updatedAt":"${STAMP}","version":1}', 0),
        ('wA', 'pc', '{"id":"pc","workspaceId":"wA","name":"C","iconKey":"folder","sourceKind":"none","accent":null,"lifecycleState":"active","visibility":"workspace","sortOrder":1,"createdAt":"${STAMP}","updatedAt":"${STAMP}","version":1}', 0),
        ('wA', 'pd', '{', 0),
        ('wA', 'pdel', '{"id":"pdel","workspaceId":"wA","name":"Deleted","iconKey":"folder","sourceKind":"none","accent":null,"lifecycleState":"active","visibility":"workspace","sortOrder":2,"createdAt":"${STAMP}","updatedAt":"${STAMP}","version":1}', 1),
        ('wB', 'pb', '{"id":"pb","workspaceId":"wB","name":"B","iconKey":"folder","sourceKind":"none","accent":null,"lifecycleState":"active","visibility":"workspace","sortOrder":0,"createdAt":"${STAMP}","updatedAt":"${STAMP}","version":1}', 0)
    `)
    raw.exec(`
      INSERT INTO channels (id, kind, title, agent_id, version, lifecycle_state, visibility, sort_order, created_at, updated_at, idempotency_key) VALUES
        ('ca', 'project', 'A', NULL, 1, 'active', 'workspace', 0, '${STAMP}', '${STAMP}', 'project:a'),
        ('cb', 'project', 'B', NULL, 1, 'active', 'workspace', 1, '${STAMP}', '${STAMP}', 'project:b'),
        ('cc', 'project', 'C', NULL, 1, 'active', 'workspace', 2, '${STAMP}', '${STAMP}', 'project:c'),
        ('cd', 'project', 'D', NULL, 1, 'active', 'workspace', 3, '${STAMP}', '${STAMP}', 'project:d'),
        ('ce', 'project', 'E', NULL, 1, 'active', 'workspace', 4, '${STAMP}', '${STAMP}', 'project:e')
    `)
    raw.exec(`
      INSERT INTO project_channel_bindings (channel_id, workspace_id, project_id, binding) VALUES
        ('ca', 'wA', 'pa', '{"scope":{"accountId":"a","workspaceId":"wA","runtimeNodeId":"n"},"projectId":"pa","primary":true}'),
        ('cb', 'wB', 'pb', '{"scope":{"accountId":"b","workspaceId":"wB","runtimeNodeId":"n"},"projectId":"pb","primary":true}'),
        ('cc', 'wA', 'pc', '{"scope":{"accountId":"a","workspaceId":"wA","runtimeNodeId":"n"},"projectId":"pc","primary":true}'),
        ('cd', 'wA', 'pd', '{')
    `)
    raw.exec(`
      INSERT INTO tasks (workspace_id, id, summary, idempotency_key) VALUES
        ('wA', 't-damaged', '{', NULL),
        ('wA', 't-job', '{"id":"t-job","workspaceId":"wA","createdAt":"${STAMP}","job":true,"projectId":"pc","conversation":{"channelId":"ca"}}', NULL),
        ('wA', 't-chat', '{"id":"t-chat","workspaceId":"wA","createdAt":"${STAMP}","projectId":"pc","conversation":{"channelId":"ca"}}', NULL),
        ('wA', 't-later', '{"id":"t-later","workspaceId":"wA","createdAt":"${STAMP}","projectId":"pc","conversation":{"channelId":"ca"}}', NULL),
        ('wB', 't-other', '{"id":"t-other","workspaceId":"wB","createdAt":"${STAMP}","projectId":"pc","conversation":{"channelId":"ca"}}', NULL)
    `)
    raw.close()

    const directory = store.projectDirectory('wA')
    expect(directory.bindings.size).toBe(3)
    expect(directory.bindings.get('ca')?.projectId).toBe('pa')
    expect(directory.bindings.get('cb')?.projectId).toBe('pb')
    expect(directory.bindings.has('cd')).toBe(false)
    expect([...directory.owners.keys()].toSorted()).toEqual(['pa', 'pc', 'pd'])
    expect(directory.owners.get('pa')).toEqual({
      accountId: 'a',
      workspaceId: 'wA',
      runtimeNodeId: 'n',
    })
    expect(directory.owners.get('pd')).toEqual({
      accountId: '',
      workspaceId: 'wA',
      runtimeNodeId: '',
    })
    expect(directory.projects.has('pb')).toBe(false)
    expect(directory.projects.get('pd')?.summary).toMatchObject({
      id: 'pd',
      workspaceId: 'wA',
      name: 'Local project pd',
      iconKey: 'folder',
    })
    expect(directory.listed.map((project) => project.id)).toEqual(['pa', 'pd', 'pc'])

    expect(store.projectChannelOwner('wA', 'pd')).toEqual({
      accountId: '',
      workspaceId: 'wA',
      runtimeNodeId: '',
    })
    expect(store.projectChannelOwner('wA', 'pb')).toBeUndefined()
    expect(store.projectChannelBinding('cd')).toBeUndefined()
    expect(store.listTasks('wA').map((task) => task.id)).toEqual(['t-chat', 't-job', 't-later'])
    expect(store.taskOfChannel('ca')?.id).toBe('t-chat')
    expect(store.projectInUse('wA', 'pc')).toBe(true)
    expect(store.projectInUse('wB', 'pa')).toBe(false)
    expect(store.projectInUse('wA', 'pa')).toBe(false)
    expect(store.projectInUse('wA', 'pd')).toBe(false)
    expect(store.projectChannelBinding('ca')).toEqual({
      scope: { accountId: 'a', workspaceId: 'wA', runtimeNodeId: 'n' },
      projectId: 'pa',
      primary: true,
    })
  })
})
