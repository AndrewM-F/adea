import { describe, expect, test } from 'bun:test'
import type { UserPrincipalRef } from '@adea-ai/types'
import { getTableColumns } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pg-proxy'

import type { AgentHqDatabase } from '../../src/connection'
import {
  listReadStateForUser,
  markAllChannelsRead,
  markChannelReadState,
  markThreadReadState,
} from '../../src/read-state'
import { groupAdmissions, groupAudienceGrants, groupSharingGrants } from '../../src/schema'

const WORKSPACE = '00000000-0000-4000-8000-000000000001'
const USER = '00000000-0000-4000-8000-000000000002'
const CHANNEL_A = '00000000-0000-4000-8000-000000000003'
const GROUP_CHANNEL = '00000000-0000-4000-8000-000000000005'
const HIDDEN_PROJECT = '00000000-0000-4000-8000-000000000006'
const TOP_MESSAGE = '00000000-0000-4000-8000-000000000007'
const ROOT_A = '00000000-0000-4000-8000-000000000008'
const ROOT_B = '00000000-0000-4000-8000-000000000009'
const REPLY = '00000000-0000-4000-8000-000000000010'
const EVENT = '00000000-0000-4000-8000-000000000011'
const NOW = '2026-01-01T00:00:00.000Z'
const GRANT_ID = 'grant-read-state'
const PRINCIPAL: UserPrincipalRef = { kind: 'user', userId: USER }

type Query = { method: string; params: readonly unknown[]; sql: string }
type Handler = (query: Query) => unknown[]

/** Real Drizzle SQL/row mapping over an in-memory driver; transactions reuse the same proxy. */
function proxyDatabase(handler: Handler) {
  const statements: Query[] = []
  const remote = drizzle(async (sql, params, method) => {
    const query: Query = {
      method: method ?? 'all',
      params: params ?? [],
      sql: sql.replace(/\s+/g, ' ').trim(),
    }
    statements.push(query)
    return { rows: handler(query) }
  })
  const transaction = () =>
    new Proxy(remote, {
      get(target, property) {
        if (property === 'transaction')
          return async (callback: (inner: unknown) => Promise<unknown>) => callback(transaction())
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  return { database: transaction() as AgentHqDatabase, statements }
}

const columnsOf = (table: Parameters<typeof getTableColumns>[0]) =>
  Object.values(getTableColumns(table))
const wire = (table: Parameters<typeof getTableColumns>[0], values: Record<string, unknown>) =>
  columnsOf(table).map((column) => values[column.name] ?? null)
const nullWire = (table: Parameters<typeof getTableColumns>[0]) => columnsOf(table).map(() => null)

function groupRows(joinedSequence = 5) {
  const admission = wire(groupAdmissions, {
    id: '00000000-0000-4000-8000-000000000021',
    workspace_id: WORKSPACE,
    channel_id: GROUP_CHANNEL,
    principal_kind: 'user',
    user_id: USER,
    joined_sequence: joinedSequence,
    joined_at: NOW,
    auth_group_id: GROUP_CHANNEL,
    auth_grant_id: GRANT_ID,
    auth_revision: 1,
    created_at: NOW,
    updated_at: NOW,
  })
  const grant = wire(groupAudienceGrants, {
    id: '00000000-0000-4000-8000-000000000022',
    workspace_id: WORKSPACE,
    channel_id: GROUP_CHANNEL,
    grant_id: GRANT_ID,
    revision: 1,
    user_id: USER,
    issued_at: '2020-01-01T00:00:00.000Z',
    expires_at: null,
    revoked_at: null,
    created_at: NOW,
    updated_at: NOW,
  })
  const sharing = nullWire(groupSharingGrants)
  return { admission, grant, sharing }
}

const isScope = (sql: string) =>
  sql.includes('"app"."workspace_memberships"') && sql.includes('"app"."project_members"')
const isGroupHistory = (sql: string) =>
  sql.includes('from "app"."group_admissions"') && sql.includes('"app"."group_sharing_grants"')
const isGroupInForce = (sql: string) =>
  sql.includes('from "app"."group_admissions"') && !sql.includes('"app"."group_sharing_grants"')
const isListChannels = (sql: string) =>
  sql.includes('coalesce("unread_top_level_has_reply", false)')
const isListThreads = (sql: string) => sql.includes('thread_aggregate.last_read_sequence')

const channelListRow = (overrides: Record<number, unknown> = {}) =>
  [CHANNEL_A, false, '2', '5', false, null, NOW, TOP_MESSAGE, null, '3', null].map(
    (value, index) => (index in overrides ? overrides[index] : value)
  )

const emptyListAfterMark = (query: Query) => {
  if (isScope(query.sql)) return [[null, null, 'member']]
  if (isGroupHistory(query.sql)) return []
  if (isListChannels(query.sql)) return []
  if (isListThreads(query.sql)) return []
  return undefined
}

describe('read state list read', () => {
  test('maps threads, activity and unread state in one fixed set of statements', async () => {
    const { database, statements } = proxyDatabase((query) => {
      if (isScope(query.sql)) return [[null, HIDDEN_PROJECT, 'member']]
      if (isGroupHistory(query.sql)) return []
      if (isListChannels(query.sql)) return [channelListRow()]
      if (isListThreads(query.sql)) {
        return [
          [CHANNEL_A, '0', '5', false, null, ROOT_B, null, ROOT_B, '1', null],
          [CHANNEL_A, '9', '7', true, NOW, ROOT_A, null, ROOT_A, '2', NOW],
        ]
      }
      throw new Error(`unexpected query: ${query.sql}`)
    })

    const state = await listReadStateForUser(database, WORKSPACE, PRINCIPAL)
    expect(statements).toHaveLength(4)
    const channelQuery = statements.find((query) => isListChannels(query.sql))!
    expect(channelQuery.sql).toContain('"app"."channels"."workspace_id" = $')
    expect(channelQuery.sql).toContain('"app"."channels"."project_id" not in')
    expect(channelQuery.sql).not.toContain(HIDDEN_PROJECT)
    expect(channelQuery.params).toContain(HIDDEN_PROJECT)
    expect(channelQuery.params).toContain(WORKSPACE)
    expect(channelQuery.params).toContain(USER)
    const threadQuery = statements.find((query) => isListThreads(query.sql))!
    expect(threadQuery.sql).toContain('"app"."messages"."workspace_id" = $')
    expect(threadQuery.params).toContain(WORKSPACE)
    expect(threadQuery.params).toContain(USER)

    expect(state).toHaveLength(1)
    expect(state[0]).toMatchObject({
      channelId: CHANNEL_A,
      latestTopLevelSequence: 5,
      latestActivityAt: NOW,
      lastReadSequence: 2,
      manuallyUnread: false,
      threadUnreadCount: 4,
      topLevelUnreadCount: 3,
      unread: true,
      workspaceId: WORKSPACE,
    })
    expect(state[0]!.threads).toEqual([
      {
        lastReadSequence: 7,
        latestSequence: 7,
        manuallyUnread: true,
        readAt: NOW,
        threadRootMessageId: ROOT_A,
        unreadCount: 2,
        updatedAt: NOW,
      },
      {
        lastReadSequence: 0,
        latestSequence: 5,
        manuallyUnread: false,
        threadRootMessageId: ROOT_B,
        unreadCount: 1,
      },
    ])
    expect(Object.isFrozen(state)).toBe(true)
    expect(Object.isFrozen(state[0])).toBe(true)
    expect(Object.isFrozen(state[0]!.threads)).toBe(true)
  })

  test('keeps the statement count fixed as rows grow and names groups in bound maps', async () => {
    const manyChannels = Array.from({ length: 64 }, (_, index) => {
      const suffix = (0x100 + index).toString(16).padStart(12, '0')
      return `00000000-0000-4000-8000-${suffix}`
    })
    const manyThreads = manyChannels.flatMap((channelId, index) => {
      const suffix = (0x200 + index).toString(16).padStart(12, '0')
      const root = `00000000-0000-4000-8000-${suffix}`
      return [[channelId, '0', '1', false, null, root, null, root, '1', null]]
    })
    const { admission, grant, sharing } = groupRows(5)
    const { database, statements } = proxyDatabase((query) => {
      if (isScope(query.sql)) return [[null, null, 'member']]
      if (isGroupHistory(query.sql)) return [[...admission, ...grant, ...sharing]]
      if (isListChannels(query.sql))
        return manyChannels.map((channelId) => [
          channelId,
          false,
          null,
          '0',
          false,
          null,
          null,
          null,
          null,
          '0',
          null,
        ])
      if (isListThreads(query.sql)) return manyThreads
      throw new Error(`unexpected query: ${query.sql}`)
    })

    const state = await listReadStateForUser(database, WORKSPACE, PRINCIPAL)
    expect(statements).toHaveLength(4)
    expect(state).toHaveLength(manyChannels.length)
    expect(state.flatMap((entry) => entry.threads)).toHaveLength(manyThreads.length)
    for (const query of statements.filter(
      (entry) => isListChannels(entry.sql) || isListThreads(entry.sql)
    )) {
      expect(query.sql).toContain('with "read_state_scope"')
      expect(query.sql).toContain('"history_thresholds"')
      expect(query.sql).toContain('"summary_thresholds"')
      expect(query.sql).not.toContain(GROUP_CHANNEL)
      const maps = query.params
        .filter((value): value is string => typeof value === 'string')
        .map((value) => {
          try {
            return JSON.parse(value) as Record<string, number>
          } catch {
            return null
          }
        })
        .filter((value): value is Record<string, number> => value !== null)
      expect(maps.some((map) => map[GROUP_CHANNEL] === 5)).toBe(true)
    }
  })

  test('rejects an oversized changed-conversation set before opening a read', async () => {
    let calls = 0
    const { database } = proxyDatabase(() => {
      calls += 1
      return []
    })
    expect(() =>
      listReadStateForUser(database, WORKSPACE, PRINCIPAL, {
        channelIds: Array.from({ length: 257 }, () => CHANNEL_A),
      })
    ).toThrow(RangeError)
    await expect(
      listReadStateForUser(database, WORKSPACE, PRINCIPAL, { channelIds: [] })
    ).resolves.toEqual([])
    expect(calls).toBe(0)
  })
})

describe('read state marks', () => {
  test('channel read writes once, then leaves an unchanged repeat without writes', async () => {
    let existing: unknown[] = ['2', false, null]
    const { database, statements } = proxyDatabase((query) => {
      if (isScope(query.sql)) return [[null, null, 'member']]
      if (query.sql.includes('select "kind" from "app"."channels"')) return [['project']]
      if (
        query.sql.includes('from "app"."messages"') &&
        query.sql.includes('order by "app"."messages"."sequence" desc limit')
      )
        return [[REPLY, null, '7', null]]
      if (
        query.sql.includes('from "app"."channel_read_states"') &&
        query.sql.includes('"last_read_sequence"') &&
        query.sql.includes('limit')
      )
        return [existing]
      if (query.sql.startsWith('insert into "app"."channel_read_states"')) {
        existing = ['7', false, null]
        return []
      }
      if (query.sql.includes('insert into "app"."workspace_event_sequences"')) return [[1]]
      if (query.sql.includes('insert into "app"."workspace_events"')) return [[EVENT, NOW, 1]]
      if (query.sql.includes('insert into "app"."workspace_event_dispatches"')) return []
      const after = emptyListAfterMark(query)
      if (after) return after
      throw new Error(`unexpected query: ${query.sql}`)
    })

    await markChannelReadState(database, WORKSPACE, CHANNEL_A, PRINCIPAL, 'read')
    const gate = statements.find((query) =>
      query.sql.includes('select "kind" from "app"."channels"')
    )!
    expect(gate.sql).toContain('"app"."channels"."id" = $')
    expect(gate.sql).toContain('"app"."channels"."workspace_id" = $')
    expect(gate.params).toContain(CHANNEL_A)
    expect(gate.params).toContain(WORKSPACE)
    expect(gate.params).toContain(USER)
    const write = statements.find((query) =>
      query.sql.startsWith('insert into "app"."channel_read_states"')
    )!
    expect(write.sql.toLowerCase()).toContain('on conflict')
    expect(write.sql.toLowerCase()).toContain('greatest(')
    expect(write.params).toContain(WORKSPACE)
    expect(write.params).toContain(USER)
    expect(write.params).toContain(CHANNEL_A)
    expect(
      statements.some((query) => query.sql.includes('insert into "app"."workspace_events"'))
    ).toBe(true)
    const afterFirst = statements.length

    await markChannelReadState(database, WORKSPACE, CHANNEL_A, PRINCIPAL, 'read')
    const repeatStatements = statements.slice(afterFirst)
    expect(repeatStatements).toHaveLength(8)
    expect(
      repeatStatements.some(
        (query) =>
          query.sql.startsWith('insert into "app"."channel_read_states"') ||
          query.sql.includes('insert into "app"."workspace_events"')
      )
    ).toBe(false)
  })

  test('a group mark checks only the target channel and fails closed before locking', async () => {
    const { database, statements } = proxyDatabase((query) => {
      if (isScope(query.sql)) return [[null, null, 'member']]
      if (query.sql.includes('select "kind" from "app"."channels"')) return [['group']]
      if (isGroupInForce(query.sql)) return []
      throw new Error(`unexpected query: ${query.sql}`)
    })
    await expect(
      markChannelReadState(database, WORKSPACE, GROUP_CHANNEL, PRINCIPAL, 'read')
    ).rejects.toThrow('Read state unavailable')
    expect(statements).toHaveLength(3)
    const gate = statements.find((query) => isGroupInForce(query.sql))!
    expect(gate.sql).toContain('"app"."group_admissions"."channel_id"')
    expect(gate.sql).toContain('"app"."group_admissions"."workspace_id" = $')
    expect(gate.sql).toContain('"app"."group_admissions"."user_id" = $')
    expect(gate.params).toContain(GROUP_CHANNEL)
    expect(gate.params).toContain(USER)
    expect(gate.params).toContain(WORKSPACE)
    expect(statements.some((query) => query.sql.includes('for update'))).toBe(false)
  })

  test('thread read checks the root scope and leaves an unchanged repeat without writes', async () => {
    const { database, statements } = proxyDatabase((query) => {
      if (isScope(query.sql)) return [[null, null, 'member']]
      if (query.sql.includes('select "kind" from "app"."channels"')) return [['project']]
      if (
        query.sql.includes('from "app"."messages"') &&
        query.sql.includes('select "id", "reply_to_message_id", "thread_root_message_id"')
      )
        return [[ROOT_A, null, null]]
      if (
        query.sql.includes('from "app"."messages"') &&
        query.sql.includes('order by "app"."messages"."sequence" desc limit')
      )
        return [[REPLY, null, '9', ROOT_A]]
      if (
        query.sql.includes('from "app"."thread_read_states"') &&
        query.sql.includes('"last_read_sequence"') &&
        query.sql.includes('limit')
      )
        return [['9', false, null]]
      const after = emptyListAfterMark(query)
      if (after) return after
      throw new Error(`unexpected query: ${query.sql}`)
    })

    await markThreadReadState(database, WORKSPACE, CHANNEL_A, ROOT_A, PRINCIPAL, 'read')
    const rootQuery = statements.find((query) =>
      query.sql.includes('select "id", "reply_to_message_id", "thread_root_message_id"')
    )!
    expect(rootQuery.sql).toContain('"app"."messages"."workspace_id" = $')
    expect(rootQuery.sql).toContain('"app"."messages"."channel_id" = $')
    expect(rootQuery.sql).toContain('"app"."messages"."thread_root_message_id" is null')
    expect(rootQuery.params).toContain(WORKSPACE)
    expect(rootQuery.params).toContain(CHANNEL_A)
    expect(rootQuery.params).toContain(ROOT_A)
    expect(statements).toHaveLength(9)
    expect(
      statements.some(
        (query) =>
          query.sql.startsWith('insert into "app"."thread_read_states"') ||
          query.sql.includes('insert into "app"."workspace_events"')
      )
    ).toBe(false)
  })
})

describe('read state mark-all', () => {
  test('writes every changed channel in one compact statement with bounded parameters', async () => {
    for (const channelCount of [1, 200]) {
      const channelIds = Array.from({ length: channelCount }, (_, index) => {
        const suffix = (0x300 + index).toString(16).padStart(12, '0')
        return `00000000-0000-4000-8000-${suffix}`
      })
      const { database, statements } = proxyDatabase((query) => {
        if (isScope(query.sql)) return [[null, null, 'member']]
        if (isGroupInForce(query.sql)) return []
        if (isGroupHistory(query.sql)) return []
        if (
          query.sql.startsWith('select "id" from "app"."channels"') &&
          query.sql.includes('order by "app"."channels"."id" asc')
        )
          return channelIds.map((id) => [id])
        if (query.sql.includes('from "app"."channels"') && query.sql.includes('for update'))
          return []
        if (
          !isListChannels(query.sql) &&
          query.sql.includes('case when "app"."channels"."kind" <> \'group\'') &&
          query.sql.includes('left join "app"."channel_read_states"')
        )
          return channelIds.map((id) => [id, '0', null, null])
        if (
          query.sql.includes('from (select "app"."messages"."channel_id"') &&
          query.sql.includes('"thread_frontiers"')
        )
          return []
        if (
          query.sql.startsWith('insert into "app"."channel_read_states"') &&
          query.sql.includes('jsonb_array_elements')
        )
          return []
        if (query.sql.includes('insert into "app"."workspace_event_sequences"')) return [[1]]
        if (query.sql.includes('insert into "app"."workspace_events"')) return [[EVENT, NOW, 1]]
        if (query.sql.includes('insert into "app"."workspace_event_dispatches"')) return []
        const after = emptyListAfterMark(query)
        if (after) return after
        throw new Error(`unexpected query: ${query.sql}`)
      })

      await markAllChannelsRead(database, WORKSPACE, PRINCIPAL)
      expect(statements).toHaveLength(15)
      expect(Math.max(...statements.map((query) => query.params.length))).toBeLessThanOrEqual(10)
      const write = statements.find((query) =>
        query.sql.startsWith('insert into "app"."channel_read_states"')
      )!
      expect(write.sql).toContain('jsonb_array_elements')
      expect(write.sql.toLowerCase()).toContain('on conflict (workspace_id, user_id, channel_id)')
      expect(write.sql).toContain('"app"."channel_read_states"."version" + 1')
      expect(write.params.length).toBeLessThanOrEqual(6)
      const rowsParam = write.params.find(
        (value): value is string => typeof value === 'string' && value.startsWith('[[')
      )
      expect(rowsParam).toBeDefined()
      expect(JSON.parse(rowsParam!)).toEqual(channelIds.map((id) => [id, 0]))
      for (const id of channelIds) expect(write.sql).not.toContain(id)
    }
  })

  test('an unchanged repeat writes nothing and keeps the group cap in one bound map', async () => {
    const { admission, grant, sharing } = groupRows(0)
    let channelExisting: unknown[] | null = null
    const { database, statements } = proxyDatabase((query) => {
      if (isScope(query.sql)) return [[null, null, 'member']]
      if (
        query.sql.includes('select "id", "lifecycle_state" from "app"."channels"') &&
        query.sql.includes('for update')
      )
        return [[GROUP_CHANNEL, 'active']]
      if (query.sql.includes('from "app"."group_admissions"') && query.sql.includes('for update'))
        return [admission]
      if (
        query.sql.includes('from "app"."group_audience_grants"') &&
        query.sql.includes('for update')
      )
        return [grant]
      if (
        query.sql.includes('from "app"."group_sharing_grants"') &&
        query.sql.includes('for update')
      )
        return []
      if (isGroupInForce(query.sql)) return [[...admission, ...grant]]
      if (isGroupHistory(query.sql)) return [[...admission, ...grant, ...sharing]]
      if (
        query.sql.startsWith('select "id" from "app"."channels"') &&
        query.sql.includes('order by "app"."channels"."id" asc')
      )
        return [[GROUP_CHANNEL]]
      if (
        !isListChannels(query.sql) &&
        query.sql.includes('case when "app"."channels"."kind" <> \'group\'') &&
        query.sql.includes('left join "app"."channel_read_states"')
      )
        return [[GROUP_CHANNEL, '0', ...(channelExisting ?? [null, null])]]
      if (
        query.sql.includes('from (select "app"."messages"."channel_id"') &&
        query.sql.includes('"thread_frontiers"')
      )
        return []
      if (
        query.sql.startsWith('insert into "app"."channel_read_states"') &&
        query.sql.includes('jsonb_array_elements')
      ) {
        channelExisting = ['0', false]
        return []
      }
      if (query.sql.includes('insert into "app"."workspace_event_sequences"')) return [[1]]
      if (query.sql.includes('insert into "app"."workspace_events"')) return [[EVENT, NOW, 1]]
      if (query.sql.includes('insert into "app"."workspace_event_dispatches"')) return []
      const after = emptyListAfterMark(query)
      if (after) return after
      throw new Error(`unexpected query: ${query.sql}`)
    })

    await markAllChannelsRead(database, WORKSPACE, PRINCIPAL)
    const write = statements.find((query) =>
      query.sql.startsWith('insert into "app"."channel_read_states"')
    )!
    expect(write.sql).not.toContain(GROUP_CHANNEL)
    expect(write.sql).not.toContain(' when excluded.channel_id = ')
    expect(write.sql).toContain('coalesce((')
    const capMap = write.params.find(
      (value): value is string => typeof value === 'string' && value.startsWith('{"')
    )
    expect(capMap).toBeDefined()
    expect(JSON.parse(capMap!)).toEqual({ [GROUP_CHANNEL]: 0 })
    expect(write.params.length).toBeLessThanOrEqual(6)
    const afterFirst = statements.length

    channelExisting = ['0', false]
    await markAllChannelsRead(database, WORKSPACE, PRINCIPAL)
    expect(statements.length).toBe(afterFirst + 14)
    expect(statements.slice(afterFirst).some((query) => query.sql.startsWith('insert into '))).toBe(
      false
    )
  })
})
