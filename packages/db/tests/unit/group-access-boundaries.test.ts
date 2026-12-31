import { describe, expect, test } from 'bun:test'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'

import type { AgentHqTransaction } from '../../src/connection'
import {
  admissionInForceCondition,
  groupChannelIdsInForce,
  GroupCreationError,
  loadGroupRosters,
  requireAgentEnlistmentSource,
  requireGroupMembership,
  resolveGroupLeadAgentId,
} from '../../src/group-participation-store'
import { inReadSnapshot } from '../../src/transactions'

const NOW = '2026-10-08T12:00:00.000Z'
const ISSUED = '2026-10-01T00:00:00.000Z'
const HOST = 'wsp_host'
const SOURCE = 'wsp_source'
const GROUP = 'grp_1'
const ME = { kind: 'user', userId: 'usr_me' } as const

/** Answers each select with the next prepared rows, and records what was locked and asked. */
function database(...answers: (readonly unknown[])[]) {
  const seen = { locks: [] as string[], predicates: [] as SQL[], selects: 0 }
  const db = {
    select: () => {
      const rows = answers[seen.selects++] ?? []
      const query: Record<string, unknown> & PromiseLike<unknown> = Object.assign(
        Promise.resolve(rows),
        {
          from: () => query,
          innerJoin: () => query,
          leftJoin: () => query,
          limit: () => query,
          orderBy: () => query,
          for: (strength: string) => {
            seen.locks.push(strength)
            return query
          },
          where: (predicate: SQL) => {
            seen.predicates.push(predicate)
            return query
          },
        }
      )
      return query
    },
  }
  return { db: db as unknown as AgentHqTransaction, seen }
}

const enlist = (answers: (readonly unknown[])[], claimed = SOURCE, barrier = {}) => {
  const { db, seen } = database(...answers)
  return {
    seen,
    result: requireAgentEnlistmentSource(db, 3, 'agt_doc', claimed, ME, barrier),
  }
}

const reasonOf = async (answers: (readonly unknown[])[], claimed?: string) => {
  const error = await enlist(answers, claimed).result.catch((failure: unknown) => failure)
  expect(error).toBeInstanceOf(GroupCreationError)
  return (error as GroupCreationError).rejections
}

const membership = (role: string, deletionPending: Date | null = null) => [
  { deletionPending, role },
]

describe('enlisting an Agent from the workspace it lives in', () => {
  const agent = { lifecycleState: 'active', workspaceId: SOURCE }

  test('an admin there may enlist it, and the authority and the Agent are locked in that order', async () => {
    const steps: string[] = []
    const { result, seen } = enlist([[agent], membership('admin'), [agent]], SOURCE, {
      afterAgentLock: async () => void steps.push(`agent after ${seen.locks.length} locks`),
      afterSourceAuthorityLocks: async () =>
        void steps.push(`authority after ${seen.locks.length} locks`),
    })
    await expect(result).resolves.toBeUndefined()
    expect(steps).toEqual(['authority after 1 locks', 'agent after 2 locks'])
    expect(seen.locks).toEqual(['share', 'share'])
  })

  test('an unknown Agent and one the person has no say over read the same', async () => {
    for (const answers of [
      [[]],
      [[agent], []],
      [[agent], membership('member')],
      [[agent], membership('owner', new Date(NOW))],
      // It moved or went away between the first read and the lock.
      [[agent], membership('owner'), []],
      [[agent], membership('owner'), [{ ...agent, workspaceId: HOST }]],
    ])
      await expect(enlist(answers).result).rejects.toThrow(/^Agent unavailable$/)
  })

  test('someone allowed to know is told why it cannot join', async () => {
    const participant = { agentId: 'agt_doc', kind: 'agent' }
    expect(
      await reasonOf([[agent], membership('owner'), [{ ...agent, lifecycleState: 'archived' }]])
    ).toEqual([{ candidateIndex: 3, participant, reason: 'agent_inactive', scope: 'candidate' }])
    expect(await reasonOf([[agent], membership('owner'), [agent]], HOST)).toEqual([
      { candidateIndex: 3, participant, reason: 'grant_workspace_mismatch', scope: 'candidate' },
    ])
  })
})

test('a group is closed to someone outside its workspace', async () => {
  await expect(requireGroupMembership(database([]).db, HOST, ME)).rejects.toThrow(
    'Channel unavailable'
  )
  const { db, seen } = database([{ id: 'membership' }])
  await expect(requireGroupMembership(db, HOST, ME)).resolves.toBeUndefined()
  expect(new PgDialect().sqlToQuery(seen.predicates[0]!).params).toEqual([HOST, 'usr_me'])
})

const groupsIn = (rows: readonly unknown[], options: object) => {
  const { db, seen } = database(rows)
  return { result: groupChannelIdsInForce(db, 'usr_me', NOW, HOST, options), seen }
}

const asked = async (channelIds: string[]) => {
  const { result, seen } = groupsIn([], { channelIds, limit: 10 })
  expect((await result).size).toBe(0)
  return new PgDialect().sqlToQuery(seen.predicates[0]!)
}

describe('a bounded read of the groups a person is in', () => {
  test('refuses to answer in part when there are more groups than its bound', async () => {
    await expect(groupsIn([{}, {}], { limit: 2 }).result).rejects.toThrow('exceeds its bound')
    for (const limit of [0, -1, 1.5, Number.NaN])
      await expect(groupsIn([], { limit }).result).rejects.toThrow('positive safe integer')
  })

  test('asks only for the channels it was given, and for none when given none', async () => {
    expect((await asked(['grp_1', 'grp_2'])).params).toEqual(
      expect.arrayContaining(['grp_1', 'grp_2'])
    )
    expect((await asked([])).sql).toContain('false')
  })
})

type Agent = { id: string; isWorkspaceLead: boolean; runsOnDevice: boolean; workspaceId: string }

const worker = (id: string, workspaceId = HOST, runsOnDevice = true): Agent => ({
  id,
  isWorkspaceLead: false,
  runsOnDevice,
  workspaceId,
})

const lead = (id: string, workspaceId: string): Agent => ({
  id,
  isWorkspaceLead: true,
  runsOnDevice: true,
  workspaceId,
})

const enlistment = (agentId: string) => ({
  agentId,
  channelId: GROUP,
  expiresAt: null,
  grantId: `gra_${agentId}`,
  issuedAt: ISSUED,
  revision: 1,
  revokedAt: null,
})

const admission = (agentId: string) => ({
  agentId,
  authGrantId: `gra_${agentId}`,
  authGroupId: GROUP,
  authRevision: 1,
  channelId: GROUP,
  joinedAt: NOW,
  joinedSequence: 1,
  principalKind: 'agent',
  userId: null,
})

const answer = (agents: Agent[], askedAgentId?: string) => {
  const ids = agents.map(({ id }) => id)
  const { db } = database(ids.map(admission), [], ids.map(enlistment), agents, agents)
  return resolveGroupLeadAgentId(db, HOST, GROUP, NOW, { askedAgentId })
}

describe('the lead of a group', () => {
  test('is its own workspace’s lead, even beside another workspace’s', async () => {
    expect(await answer([lead('foreign', SOURCE), lead('own', HOST)])).toBe('own')
  })

  test('is a single visiting lead, but two of them leave no one to answer', async () => {
    expect(await answer([lead('foreign', SOURCE), worker('helper')])).toBe('foreign')
    expect(await answer([lead('foreign', SOURCE), lead('second', 'wsp_third')])).toBeNull()
  })

  test('is the Agent the person asked, only when it is this workspace’s and can run', async () => {
    const own = lead('own', HOST)
    expect(await answer([own, worker('helper')], 'helper')).toBe('helper')
    expect(await answer([own, worker('helper', SOURCE)], 'helper')).toBe('own')
    expect(await answer([own, worker('helper', HOST, false)], 'helper')).toBe('own')
    expect(await answer([own], 'not-in-the-group')).toBe('own')
  })
})

const inSnapshot = async (
  read: (transaction: AgentHqTransaction, seen: { selects: number }) => Promise<void>
) => {
  const { db, seen } = database()
  await inReadSnapshot(
    { transaction: (operation: (tx: unknown) => unknown) => operation(db) } as never,
    (transaction) => read(transaction, seen)
  )
}

describe('rosters inside one read snapshot', () => {
  test('are read once for the same groups, whatever order they are asked in', async () => {
    await inSnapshot(async (transaction, seen) => {
      const rosters = await loadGroupRosters(transaction, HOST, ['a', 'b'])
      const { selects } = seen
      expect(selects).toBeGreaterThan(0)
      expect(await loadGroupRosters(transaction, HOST, ['b', 'a', 'a'])).toBe(rosters)
      expect(seen.selects).toBe(selects)
      expect([...rosters]).toEqual([
        ['a', []],
        ['b', []],
      ])
    })
  })

  test('are read afresh for other groups, another workspace, and a write that locks them', async () => {
    await inSnapshot(async (transaction) => {
      const rosters = await loadGroupRosters(transaction, HOST, ['a'])
      for (const again of [
        loadGroupRosters(transaction, HOST, ['b']),
        loadGroupRosters(transaction, SOURCE, ['a']),
        loadGroupRosters(transaction, HOST, ['a'], { forUpdate: true }),
      ])
        expect(await again).not.toBe(rosters)
    })
  })
})

test('the in-force condition holds a grant to its person or Agent, revision and time', () => {
  const dialect = new PgDialect()
  const user = dialect.sqlToQuery(admissionInForceCondition('user', '2026-10-08T14:00:00+02:00'))
  const agent = dialect.sqlToQuery(admissionInForceCondition('agent', NOW))
  expect(user.sql).toContain('"group_audience_grants"."user_id" = ')
  expect(agent.sql).toContain('"group_enlistment_grants"."agent_id" = ')
  for (const { params, sql } of [user, agent]) {
    expect(sql).toContain('"revoked_at" is null')
    expect(sql).toMatch(/"revision" = .*"auth_revision"/)
    // Both the issue and the expiry are compared with the same canonical instant.
    expect(params.filter((value) => value === NOW)).toHaveLength(2)
  }
})
