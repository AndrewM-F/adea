import { describe, expect, test } from 'bun:test'

import { setChannelParticipants } from '../../src/conversations/channel-participants'
import { requireChannel } from '../../src/conversations/channel-access'
import {
  channelSummaries,
  channelSummaryFromParticipants,
} from '../../src/conversations/channel-summaries'
import type { ChannelRow } from '../../src/conversations/shared'
import {
  agents,
  channelParticipants,
  channels,
  groupAdmissions,
  groupAudienceGrants,
  groupEnlistmentGrants,
  legacyAudienceQuarantine,
  workspaceMemberships,
} from '../../src/schema'
import { compareByStableKey } from '../../src/stable-hash'
import {
  recordingDatabase,
  renderSql,
  stepOf,
  type Entry,
  type Statement,
} from '../fixtures/recording-database'

const WORKSPACE = '00000000-0000-4000-8000-000000000001'
const CHANNEL = '00000000-0000-4000-8000-000000000002'
const OWNER = '00000000-0000-4000-8000-000000000003'
const USER = (index: number) => `00000000-0000-4000-8000-${String(100 + index).padStart(12, '0')}`
const AGENT = (index: number) => `00000000-0000-4000-8000-${String(200 + index).padStart(12, '0')}`
const ISSUED = '2020-01-01T00:00:00.000Z'
const NOW = new Date('2026-01-01T00:00:00.000Z')

const baseChannel = () => ({
  agentId: null,
  archiveSource: 'individual',
  createdAt: NOW,
  createPayloadHash: null,
  id: CHANNEL,
  idempotencyKey: 'group-1',
  isPrimaryProjectChannel: false,
  kind: 'group',
  latestMessageSequence: 4,
  lifecycleState: 'active',
  projectId: null,
  sortOrder: 1,
  taskId: null,
  title: 'Group',
  updatedAt: NOW,
  version: 7,
  visibility: 'participants',
  workspaceId: WORKSPACE,
})

const rowsOf = (value: unknown) =>
  (Array.isArray(value) ? value : [value]) as Record<string, unknown>[]

const where = (statement: Statement) => {
  const step = stepOf(statement, 'where')
  return step ? renderSql(step.args[0]) : undefined
}

const valuesLength = (statement: Statement) => rowsOf(stepOf(statement, 'values')!.args[0]).length

/**
 * In-memory wire-level stand-in for the statements a roster replacement reads and writes. The
 * fake does not evaluate SQL: it records every statement and applies the table rows the helper
 * would observe from PostgreSQL, so the unit test pins statement shape, binding count, batching
 * and error ordering without a database. Real PostgreSQL behaviour is covered by the integration
 * suites.
 */
function channelDatabase(options: {
  validUserIds: ReadonlySet<string>
  validAgentIds: ReadonlySet<string>
  quarantinedIds?: ReadonlySet<string>
  initialVersion?: number
}) {
  let channel = { ...baseChannel(), version: options.initialVersion ?? 7 }
  const ownerGrantId = `implicit:member:${OWNER}`
  let participants: Record<string, unknown>[] = [
    {
      agentId: null,
      channelId: CHANNEL,
      id: 'participant-owner',
      principalKind: 'user',
      userId: OWNER,
      workspaceId: WORKSPACE,
    },
  ]
  let audienceGrants: Record<string, unknown>[] = [
    {
      channelId: CHANNEL,
      createdAt: NOW,
      expiresAt: null,
      grantId: ownerGrantId,
      id: 'grant-owner',
      issuedAt: ISSUED,
      revision: 1,
      revokedAt: null,
      updatedAt: NOW,
      userId: OWNER,
      workspaceId: WORKSPACE,
    },
  ]
  let enlistmentGrants: Record<string, unknown>[] = []
  let admissions: Record<string, unknown>[] = [
    {
      agentId: null,
      authGrantId: ownerGrantId,
      authGroupId: CHANNEL,
      authRevision: 1,
      channelId: CHANNEL,
      createdAt: NOW,
      id: 'admission-owner',
      joinedAt: ISSUED,
      joinedSequence: 0,
      principalKind: 'user',
      updatedAt: NOW,
      userId: OWNER,
      workspaceId: WORKSPACE,
    },
  ]
  let syntheticId = 0

  const rows = (statement: Statement): unknown[] => {
    if (statement.op === 'select') {
      if (statement.table === workspaceMemberships) {
        const rendered = where(statement)
        const params = (rendered?.params ?? []).filter(
          (value): value is string => typeof value === 'string'
        )
        if (rendered?.sql.includes(' in (')) {
          return [...new Set(params.slice(1))]
            .filter((id) => options.validUserIds.has(id))
            .map((id) => ({ id }))
        }
        const userId = typeof rendered?.params[1] === 'string' ? rendered.params[1] : OWNER
        if (!options.validUserIds.has(userId)) return []
        return [{ id: userId, memberRole: null, projectId: null, role: 'owner', userId }]
      }
      if (statement.table === agents) {
        const rendered = where(statement)
        const params = (rendered?.params ?? []).filter(
          (value): value is string => typeof value === 'string'
        )
        return [...new Set(params.filter((id) => options.validAgentIds.has(id)))].map((id) => ({
          agentId: id,
          id,
          workspaceId: WORKSPACE,
        }))
      }
      if (statement.table === channels) return [channel]
      if (statement.table === channelParticipants) return participants
      if (statement.table === groupAdmissions) return admissions
      if (statement.table === groupAudienceGrants) return audienceGrants
      if (statement.table === groupEnlistmentGrants) return enlistmentGrants
      if (statement.table === legacyAudienceQuarantine) {
        const rendered = where(statement)
        const params = (rendered?.params ?? []).filter(
          (value): value is string => typeof value === 'string'
        )
        return params.some((id) => options.quarantinedIds?.has(id)) ? [{ id: 'quarantine' }] : []
      }
      return []
    }
    if (statement.op === 'insert') {
      const values = rowsOf(stepOf(statement, 'values')!.args[0])
      if (statement.table === channelParticipants) {
        participants = values.map((row) => ({ ...row, id: `participant-${++syntheticId}` }))
      } else if (statement.table === groupAudienceGrants) {
        audienceGrants.push(
          ...values.map((row) => ({ ...row, id: `audience-${++syntheticId}`, createdAt: NOW }))
        )
      } else if (statement.table === groupEnlistmentGrants) {
        enlistmentGrants.push(
          ...values.map((row) => ({ ...row, id: `enlistment-${++syntheticId}`, createdAt: NOW }))
        )
      } else if (statement.table === groupAdmissions) {
        admissions = values.map((row) => ({
          ...row,
          createdAt: NOW,
          id: `admission-${++syntheticId}`,
          updatedAt: NOW,
        }))
      }
      return []
    }
    if (statement.op === 'update') {
      if (statement.table === channels) {
        const changes = stepOf(statement, 'set')!.args[0] as Record<string, unknown>
        channel = { ...channel, ...changes } as typeof channel
        return [channel]
      }
      return []
    }
    if (statement.op === 'delete') {
      if (statement.table === channelParticipants) participants = []
      else if (statement.table === groupAdmissions) admissions = []
      return []
    }
    return []
  }
  return recordingDatabase(rows)
}

const statementsOf = (log: readonly Entry[]) =>
  log.filter(
    (entry): entry is Statement =>
      entry.op === 'select' ||
      entry.op === 'insert' ||
      entry.op === 'update' ||
      entry.op === 'delete'
  )

const counts = (log: readonly Entry[]) => {
  const result = { delete: 0, insert: 0, select: 0, total: 0, update: 0 }
  for (const statement of statementsOf(log)) {
    result.total += 1
    result[statement.op] += 1
  }
  return result
}

const writes = (log: readonly Entry[]) =>
  log.filter((entry) => entry.op === 'insert' || entry.op === 'update' || entry.op === 'delete')

const rosterFor = (users: number, agentsCount: number) => [
  { kind: 'user' as const, userId: OWNER },
  ...Array.from({ length: users }, (_, index) => ({
    kind: 'user' as const,
    userId: USER(index),
  })),
  ...Array.from({ length: agentsCount }, (_, index) => ({
    agentId: AGENT(index),
    kind: 'agent' as const,
  })),
]

describe('setChannelParticipants query construction', () => {
  test('validates, quarantines and writes a large roster in fixed statements', async () => {
    const small = channelDatabase({
      validAgentIds: new Set([AGENT(0)]),
      validUserIds: new Set([OWNER, USER(0), USER(1)]),
    })
    const smallRoster = rosterFor(2, 1)
    const smallResult = await setChannelParticipants(
      small.database,
      WORKSPACE,
      CHANNEL,
      { kind: 'user', userId: OWNER },
      smallRoster,
      7
    )
    const large = channelDatabase({
      validAgentIds: new Set(Array.from({ length: 4 }, (_, index) => AGENT(index))),
      validUserIds: new Set([OWNER, ...Array.from({ length: 16 }, (_, index) => USER(index))]),
    })
    const largeRoster = rosterFor(16, 4)
    const largeResult = await setChannelParticipants(
      large.database,
      WORKSPACE,
      CHANNEL,
      { kind: 'user', userId: OWNER },
      largeRoster,
      7
    )

    // The statement count is the same for 4 and 21 participants; only the bound values grow.
    expect(counts(large.log)).toEqual(counts(small.log))
    expect(counts(large.log)).toEqual({ delete: 2, insert: 4, select: 17, total: 24, update: 1 })
    expect(largeResult.version).toBe(8)
    expect(largeResult.participants).toEqual(largeRoster.toSorted(compareByStableKey))

    const statements = statementsOf(large.log)
    const quarantine = statements.find(
      (statement) => statement.op === 'select' && statement.table === legacyAudienceQuarantine
    )!
    const quarantineWhere = renderSql(stepOf(quarantine, 'where')!.args[0])
    expect(quarantineWhere.sql).toContain('"principal_id" in (')
    expect(quarantineWhere.sql.match(/principal_id/g)?.length).toBeLessThanOrEqual(2)
    expect(quarantineWhere.params.length).toBeLessThanOrEqual(largeRoster.length + 4)

    const insert = (table: unknown) =>
      statements.find((statement) => statement.op === 'insert' && statement.table === table)!
    expect(valuesLength(insert(channelParticipants))).toBe(largeRoster.length)
    expect(valuesLength(insert(groupAudienceGrants))).toBe(16)
    expect(valuesLength(insert(groupEnlistmentGrants))).toBe(4)
    expect(valuesLength(insert(groupAdmissions))).toBe(largeRoster.length)
    expect(largeResult.participants).toHaveLength(21)
    expect(smallResult.participants).toHaveLength(4)
    expect(large.log.some((entry) => entry.op === 'commit')).toBe(true)
  })

  test('deduplicates repeated participants before validation and writes', async () => {
    const owner = { kind: 'user' as const, userId: OWNER }
    const user = { kind: 'user' as const, userId: USER(0) }
    const agent = { agentId: AGENT(0), kind: 'agent' as const }
    const fixture = channelDatabase({
      validAgentIds: new Set([AGENT(0)]),
      validUserIds: new Set([OWNER, USER(0)]),
    })
    const result = await setChannelParticipants(
      fixture.database,
      WORKSPACE,
      CHANNEL,
      owner,
      [owner, user, { userId: USER(0), kind: 'user' }, agent, agent],
      7
    )
    expect(result.participants).toEqual([agent, owner, user].toSorted(compareByStableKey))
    const inserts = statementsOf(fixture.log).filter((entry) => entry.op === 'insert')
    const participantInsert = inserts.find((entry) => entry.table === channelParticipants)!
    expect(rowsOf(stepOf(participantInsert, 'values')!.args[0])).toHaveLength(3)
  })

  test('a missing or foreign participant fails before any mutation', async () => {
    const cases = [
      {
        error: 'Conversation participant unavailable',
        participants: [
          { kind: 'user' as const, userId: OWNER },
          { kind: 'user' as const, userId: USER(0) },
        ],
        validAgentIds: new Set<string>(),
        validUserIds: new Set([OWNER]),
      },
      {
        error: 'Agent unavailable',
        participants: [
          { kind: 'user' as const, userId: OWNER },
          { agentId: AGENT(0), kind: 'agent' as const },
        ],
        validAgentIds: new Set<string>(),
        validUserIds: new Set([OWNER]),
      },
      {
        error: 'Agent unavailable',
        participants: [
          { kind: 'user' as const, userId: OWNER },
          { agentId: AGENT(0), kind: 'agent' as const },
          { kind: 'user' as const, userId: USER(0) },
        ],
        validAgentIds: new Set<string>(),
        validUserIds: new Set([OWNER]),
      },
      {
        error: 'Conversation participant unavailable',
        participants: [
          { kind: 'user' as const, userId: OWNER },
          { kind: 'user' as const, userId: USER(0) },
          { agentId: AGENT(0), kind: 'agent' as const },
        ],
        validAgentIds: new Set<string>(),
        validUserIds: new Set([OWNER]),
      },
    ]
    for (const fixtureCase of cases) {
      const fixture = channelDatabase({
        validAgentIds: fixtureCase.validAgentIds,
        validUserIds: fixtureCase.validUserIds,
      })
      await expect(
        setChannelParticipants(
          fixture.database,
          WORKSPACE,
          CHANNEL,
          { kind: 'user', userId: OWNER },
          fixtureCase.participants,
          7
        )
      ).rejects.toThrow(fixtureCase.error)
      expect(writes(fixture.log)).toEqual([])
      expect(fixture.log.some((entry) => entry.op === 'rollback')).toBe(true)
    }
  })

  test('a quarantined participant fails closed before any mutation', async () => {
    const fixture = channelDatabase({
      quarantinedIds: new Set([USER(0)]),
      validAgentIds: new Set<string>(),
      validUserIds: new Set([OWNER, USER(0)]),
    })
    await expect(
      setChannelParticipants(
        fixture.database,
        WORKSPACE,
        CHANNEL,
        { kind: 'user', userId: OWNER },
        [
          { kind: 'user', userId: OWNER },
          { kind: 'user', userId: USER(0) },
        ],
        7
      )
    ).rejects.toThrow('Conversation participant unavailable')
    expect(writes(fixture.log)).toEqual([])
    expect(fixture.log.some((entry) => entry.op === 'rollback')).toBe(true)
  })

  test('a stale version is refused before validation or writes', async () => {
    const fixture = channelDatabase({
      validAgentIds: new Set<string>(),
      validUserIds: new Set([OWNER, USER(0)]),
    })
    await expect(
      setChannelParticipants(
        fixture.database,
        WORKSPACE,
        CHANNEL,
        { kind: 'user', userId: OWNER },
        [
          { kind: 'user', userId: OWNER },
          { kind: 'user', userId: USER(0) },
        ],
        6
      )
    ).rejects.toThrow('Channel version conflict')
    expect(writes(fixture.log)).toEqual([])
    expect(
      statementsOf(fixture.log).filter(
        (statement) =>
          statement.op === 'select' &&
          statement.table === workspaceMemberships &&
          where(statement)?.sql.includes(' in (')
      )
    ).toEqual([])
    expect(statementsOf(fixture.log).filter((statement) => statement.op === 'delete')).toEqual([])
  })
})

describe('channel row projection and access', () => {
  test('ordinary rows retain their input order and only their own sorted participants', async () => {
    const first = { ...baseChannel(), kind: 'direct', id: CHANNEL } as ChannelRow
    const second = { ...first, id: 'channel-two', title: 'Second' }
    const third = { ...first, id: 'channel-three', title: 'Empty' }
    const participant = (channelId: string, userId: string) =>
      ({
        id: userId,
        channelId,
        workspaceId: WORKSPACE,
        principalKind: 'user',
        userId,
        agentId: null,
        createdAt: NOW,
      }) as typeof channelParticipants.$inferSelect
    const a = participant(first.id, USER(1))
    const b = participant(first.id, USER(0))
    const c = {
      ...participant(second.id, OWNER),
      principalKind: 'agent',
      agentId: AGENT(0),
      userId: null,
    } as typeof channelParticipants.$inferSelect
    const fixture = recordingDatabase((statement) =>
      statement.table === channelParticipants ? [a, c, b] : []
    )
    const summaries = await channelSummaries(fixture.database, WORKSPACE, [second, third, first])
    expect(summaries.map((row) => row.id)).toEqual([second.id, third.id, first.id])
    expect(summaries[0]?.participants).toEqual([{ kind: 'agent', agentId: AGENT(0) }])
    expect(summaries[1]?.participants).toEqual([])
    expect(summaries[2]?.participants).toEqual([
      { kind: 'user', userId: USER(0) },
      { kind: 'user', userId: USER(1) },
    ])
    expect(channelSummaryFromParticipants(first, [a, b])).toEqual(summaries[2])
    expect(Object.isFrozen(summaries[2])).toBe(true)
    expect(Object.isFrozen(summaries[2]?.participants)).toBe(true)
    const reads = statementsOf(fixture.log)
    expect(reads).toHaveLength(1)
    const condition = where(reads[0]!)!
    expect(condition.params).toEqual([WORKSPACE, second.id, third.id, first.id])
  })

  test('read access does not lock and archived access must explicitly opt in', async () => {
    const row = { ...baseChannel(), lifecycleState: 'archived' } as ChannelRow
    const fixture = recordingDatabase((statement) => {
      const condition = where(statement)
      return condition?.params.includes('active') ? [] : [row]
    })
    await expect(requireChannel(fixture.database, WORKSPACE, CHANNEL)).rejects.toThrow(
      'Channel unavailable'
    )
    const restored = await requireChannel(fixture.database, WORKSPACE, CHANNEL, {
      includeArchived: true,
    })
    expect(restored).toEqual(row)
    const reads = statementsOf(fixture.log)
    expect(reads).toHaveLength(2)
    expect(reads.every((statement) => stepOf(statement, 'for') === undefined)).toBe(true)
    expect(where(reads[1]!)?.params).toEqual([CHANNEL, WORKSPACE])
  })
})
