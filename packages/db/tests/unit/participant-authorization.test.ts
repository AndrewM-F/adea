import { describe, expect, test } from 'bun:test'

import {
  requireActiveAgent,
  requireGroupAgentSender,
  requireGroupMutationStanding,
  requireGroupSender,
  requireGroupUserAdmission,
  requireMembership,
  validateParticipants,
  validateSender,
} from '../../src/conversations/participant-authorization'
import {
  agents,
  channels,
  groupAdmissions,
  groupAudienceGrants,
  groupEnlistmentGrants,
  workspaceMemberships,
} from '../../src/schema'
import {
  recordingDatabase,
  renderSql,
  stepOf,
  type Entry,
  type Statement,
} from '../fixtures/recording-database'

const WORKSPACE = '00000000-0000-4000-8000-000000000001'
const OTHER = '00000000-0000-4000-8000-000000000002'
const CHANNEL = '00000000-0000-4000-8000-000000000003'
const USER = '00000000-0000-4000-8000-0000000000ab'
const AGENT = '00000000-0000-4000-8000-0000000000cd'
const user = { kind: 'user' as const, userId: USER }
const agent = { kind: 'agent' as const, agentId: AGENT }
const ISSUED = '2020-01-01T00:00:00.000Z'
const statements = (log: Entry[]) =>
  log.filter((entry): entry is Statement => entry.op === 'select')
const params = (statement: Statement) => renderSql(stepOf(statement, 'where')!.args[0]).params
const where = (statement: Statement) => renderSql(stepOf(statement, 'where')!.args[0]).sql

type Options = {
  member?: boolean
  agentActive?: boolean
  agentHome?: string
  admission?: 'user' | 'agent' | 'absent'
  grant?: 'effective' | 'expired' | 'revoked' | 'wrong-revision'
}

/** A statement recorder, not a SQL emulator. Only exact addressed rows are returned; real database
 * transactions, standing and revocation serialization remain covered by the PostgreSQL suites. */
function fixture(options: Options = {}) {
  const agentHome = options.agentHome ?? WORKSPACE
  const kind = options.admission ?? 'user'
  const grantId = `grant:${kind}`
  const timestamp = new Date(ISSUED)
  const grant = {
    channelId: CHANNEL,
    workspaceId: WORKSPACE,
    grantId,
    revision: options.grant === 'wrong-revision' ? 2 : 1,
    issuedAt: ISSUED,
    expiresAt: options.grant === 'expired' ? '2021-01-01T00:00:00.000Z' : null,
    revokedAt: options.grant === 'revoked' ? '2021-01-01T00:00:00.000Z' : null,
  }
  return recordingDatabase((statement) => {
    const addressed = params(statement).map((value) =>
      typeof value === 'string' ? value.toLowerCase() : value
    )
    if (statement.table === workspaceMemberships)
      return options.member !== false && addressed.includes(WORKSPACE) && addressed.includes(USER)
        ? [{ id: USER }]
        : []
    if (statement.table === agents) {
      if (!addressed.includes(AGENT)) return []
      if (addressed.includes('active') && options.agentActive === false) return []
      if (addressed.includes(WORKSPACE) && agentHome !== WORKSPACE) return []
      return [{ id: AGENT, agentId: AGENT, workspaceId: agentHome }]
    }
    if (statement.table === channels) return [{ id: CHANNEL }]
    if (statement.table === groupAdmissions)
      return kind === 'absent'
        ? []
        : [
            {
              id: 'admission',
              workspaceId: WORKSPACE,
              channelId: CHANNEL,
              authGroupId: CHANNEL,
              authGrantId: grantId,
              authRevision: 1,
              principalKind: kind,
              userId: kind === 'user' ? USER : null,
              agentId: kind === 'agent' ? AGENT : null,
              joinedAt: ISSUED,
              joinedSequence: 1,
              createdAt: timestamp,
              updatedAt: timestamp,
            },
          ]
    if (statement.table === groupAudienceGrants)
      return kind === 'user' ? [{ ...grant, userId: USER }] : []
    if (statement.table === groupEnlistmentGrants)
      return kind === 'agent' ? [{ ...grant, agentId: AGENT }] : []
    return []
  })
}

const assertGrantLocks = (log: Entry[]) => {
  const reads = statements(log).filter(({ table }) =>
    [groupAdmissions, groupAudienceGrants, groupEnlistmentGrants].includes(table as never)
  )
  expect(reads.map(({ table }) => table)).toEqual([
    groupAdmissions,
    groupAudienceGrants,
    groupEnlistmentGrants,
  ])
  for (const read of reads) {
    expect(params(read)).toContain(WORKSPACE)
    expect(params(read)).toContain(CHANNEL)
    expect(stepOf(read, 'for')?.args).toEqual(['update'])
  }
}

describe('participant standing on the conversation boundary', () => {
  test('membership and active Agent checks bind the exact workspace and fail closed', async () => {
    const allowed = fixture()
    await requireMembership(allowed.database, WORKSPACE, user)
    await requireActiveAgent(allowed.database, WORKSPACE, AGENT)
    const [membership, active] = statements(allowed.log)
    expect(params(membership!)).toEqual([WORKSPACE, USER])
    expect(params(active!)).toEqual([AGENT, WORKSPACE, 'active'])
    expect(stepOf(membership!, 'limit')?.args).toEqual([1])
    expect(stepOf(active!, 'limit')?.args).toEqual([1])
    await expect(
      requireMembership(fixture({ member: false }).database, WORKSPACE, user)
    ).rejects.toThrow('Channel unavailable')
    await expect(
      requireActiveAgent(fixture({ agentActive: false }).database, WORKSPACE, AGENT)
    ).rejects.toThrow('Agent unavailable')
    await expect(
      requireActiveAgent(fixture({ agentHome: OTHER }).database, WORKSPACE, AGENT)
    ).rejects.toThrow('Agent unavailable')
  })

  test('empty, single-kind and mixed participant validation preserve scope, case and first-error order', async () => {
    const empty = fixture()
    await validateParticipants(empty.database, WORKSPACE, [])
    expect(empty.log).toEqual([])
    const single = fixture()
    await validateParticipants(single.database, WORKSPACE, [user])
    await validateParticipants(single.database, WORKSPACE, [agent])
    expect(statements(single.log).map(({ table }) => table)).toEqual([workspaceMemberships, agents])
    await expect(
      validateParticipants(fixture({ member: false }).database, WORKSPACE, [user])
    ).rejects.toThrow('Conversation participant unavailable')
    await expect(
      validateParticipants(fixture({ agentActive: false }).database, WORKSPACE, [agent])
    ).rejects.toThrow('Agent unavailable')
    const mixed = fixture()
    await validateParticipants(mixed.database, WORKSPACE, [
      user,
      { kind: 'agent', agentId: AGENT.toUpperCase() },
    ])
    const [members, active] = statements(mixed.log)
    expect(params(members!)).toEqual([WORKSPACE, USER])
    expect(params(active!)).toEqual([AGENT.toUpperCase(), WORKSPACE, 'active'])
    expect(where(members!)).toContain(' in (')
    expect(where(active!)).toContain(' in (')
    const userOnly = fixture()
    await validateParticipants(userOnly.database, WORKSPACE, [
      user,
      { kind: 'user', userId: USER.toUpperCase() },
    ])
    expect(statements(userOnly.log).map(({ table }) => table)).toEqual([workspaceMemberships])
    const agentOnly = fixture()
    await validateParticipants(agentOnly.database, WORKSPACE, [
      agent,
      { kind: 'agent', agentId: AGENT.toUpperCase() },
    ])
    expect(statements(agentOnly.log).map(({ table }) => table)).toEqual([agents])
    const missing = fixture({ member: false, agentActive: false })
    await expect(validateParticipants(missing.database, WORKSPACE, [user, agent])).rejects.toThrow(
      'Conversation participant unavailable'
    )
    await expect(validateParticipants(missing.database, WORKSPACE, [agent, user])).rejects.toThrow(
      'Agent unavailable'
    )
  })

  test('ordinary sender validation keeps user, Agent and system policies distinct', async () => {
    const allowed = fixture()
    await validateSender(allowed.database, WORKSPACE, user)
    await validateSender(allowed.database, WORKSPACE, agent)
    expect(statements(allowed.log).map(({ table }) => table)).toEqual([
      workspaceMemberships,
      agents,
    ])
    const system = fixture()
    await validateSender(system.database, WORKSPACE, { kind: 'system', systemId: 'runtime' })
    await expect(
      validateSender(system.database, WORKSPACE, { kind: 'system', systemId: '  ' })
    ).rejects.toThrow('Message sender invalid')
    expect(system.log).toEqual([])
    await expect(
      validateSender(fixture({ member: false }).database, WORKSPACE, user)
    ).rejects.toThrow('Conversation participant unavailable')
    await expect(
      validateSender(fixture({ agentActive: false }).database, WORKSPACE, agent)
    ).rejects.toThrow('Agent unavailable')
  })

  test('foreign Agent senders require active registry state and exact effective enlistment', async () => {
    const allowed = fixture({ admission: 'agent', agentHome: OTHER })
    await requireGroupAgentSender(allowed.database, WORKSPACE, CHANNEL, AGENT)
    expect(params(statements(allowed.log)[0]!)).toEqual([AGENT, 'active'])
    assertGrantLocks(allowed.log)
    const inactive = fixture({ admission: 'agent', agentActive: false })
    await expect(
      requireGroupAgentSender(inactive.database, WORKSPACE, CHANNEL, AGENT)
    ).rejects.toThrow('Agent unavailable')
    expect(statements(inactive.log).map(({ table }) => table)).toEqual([agents])
    for (const grant of ['expired', 'revoked', 'wrong-revision'] as const) {
      const denied = fixture({ admission: 'agent', grant, agentHome: OTHER })
      await expect(
        requireGroupAgentSender(denied.database, WORKSPACE, CHANNEL, AGENT)
      ).rejects.toThrow('Channel unavailable')
      assertGrantLocks(denied.log)
    }
    await expect(
      requireGroupAgentSender(fixture({ admission: 'absent' }).database, WORKSPACE, CHANNEL, AGENT)
    ).rejects.toThrow('Channel unavailable')
  })

  test('fenced senders bypass only the already verified user admission, not membership or Agent standing', async () => {
    const live = fixture()
    await requireGroupSender(live.database, WORKSPACE, CHANNEL, user, false)
    assertGrantLocks(live.log)
    const withheld = fixture({ grant: 'revoked' })
    await expect(
      requireGroupSender(withheld.database, WORKSPACE, CHANNEL, user, false)
    ).rejects.toThrow('Channel unavailable')
    const fenced = fixture({ grant: 'revoked' })
    await requireGroupSender(fenced.database, WORKSPACE, CHANNEL, user, true)
    expect(statements(fenced.log).map(({ table }) => table)).toEqual([workspaceMemberships])
    await expect(
      requireGroupSender(fixture({ member: false }).database, WORKSPACE, CHANNEL, user, true)
    ).rejects.toThrow('Conversation participant unavailable')
    const foreign = fixture({ admission: 'agent', agentHome: OTHER })
    await requireGroupSender(foreign.database, WORKSPACE, CHANNEL, agent, true)
    assertGrantLocks(foreign.log)
    await expect(
      requireGroupSender(
        fixture({ admission: 'agent', grant: 'revoked' }).database,
        WORKSPACE,
        CHANNEL,
        agent,
        true
      )
    ).rejects.toThrow('Channel unavailable')
    const system = fixture()
    await requireGroupSender(
      system.database,
      WORKSPACE,
      CHANNEL,
      { kind: 'system', systemId: 'runtime' },
      false
    )
    expect(system.log).toEqual([])
  })

  test('user mutation locks the channel before grants and refuses absent or expired standing', async () => {
    const allowed = fixture()
    await requireGroupMutationStanding(allowed.database, WORKSPACE, CHANNEL, user)
    const channel = statements(allowed.log)[0]!
    expect(channel.table).toBe(channels)
    expect(params(channel)).toEqual([CHANNEL, WORKSPACE])
    expect(stepOf(channel, 'for')?.args).toEqual(['update'])
    assertGrantLocks(allowed.log)
    for (const options of [
      { admission: 'absent' as const },
      { grant: 'expired' as const },
      { grant: 'wrong-revision' as const },
    ]) {
      const denied = fixture(options)
      await expect(
        requireGroupMutationStanding(denied.database, WORKSPACE, CHANNEL, user)
      ).rejects.toThrow('Channel unavailable')
      expect(statements(denied.log)[0]?.table).toBe(channels)
      assertGrantLocks(denied.log)
      await expect(
        requireGroupUserAdmission(denied.database, WORKSPACE, CHANNEL, USER)
      ).rejects.toThrow('Channel unavailable')
    }
  })
})
