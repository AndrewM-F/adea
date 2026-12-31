import { describe, expect, test } from 'bun:test'
import { ApiClientError } from '@adea-ai/api-client'
import type { AgentSummary, WorkspaceMemberSummary, WorkspaceSummary } from '@adea-ai/types'

import {
  agentCode,
  concurrentChangeNotice,
  foreignAgentSummaries,
  standingByKey,
  standingDetail,
  agentKey,
  applyDraft,
  audienceChoices,
  audienceDirectory,
  canManageGroup,
  describeAgents,
  describeHumans,
  emptyDraft,
  groupFailure,
  conflictAfterUnclearSave,
  humanKey,
  notOfferedNotes,
  participantLabel,
  participantLabelFrom,
  rebaseDraft,
  rosterChange,
  runGroupSave,
  StaleSaveError,
  toggleSelection,
  addPeopleDescription,
  groupAudienceCopy,
} from '../../src/group-audience-model'

const acme = '11111111-0000-4000-8000-0000000000a1'
const globex = '22222222-0000-4000-8000-0000000000b2'
const userA = '44444444-0000-4000-8000-0000000000d1'
const userB = '44444444-0000-4000-8000-0000000000d2'
const me = '44444444-0000-4000-8000-0000000000d9'
const ariaAcme = '55555555-0000-4000-8000-0000000000e1'
const ariaGlobex = '55555555-0000-4000-8000-0000000000e2'
const ariaAcmeTwin = '55555555-0000-4000-8000-0000000000e3'
const now = '2026-10-15T12:00:00.000Z'

const agent = (id: string, workspaceId: string, name = 'Aria', lifecycleState = 'active') =>
  ({
    createdAt: now,
    id,
    lifecycleState,
    name,
    presentationMetadata: {},
    profile: { id: 'p', state: 'available', version: '1' },
    updatedAt: now,
    workspaceId,
  }) as AgentSummary
const workspaces: WorkspaceSummary[] = [
  { id: acme, name: 'Acme' } as WorkspaceSummary,
  { id: globex, name: 'Globex' } as WorkspaceSummary,
]
const members: WorkspaceMemberSummary[] = [
  { displayName: 'Alex', role: 'member', userId: userA },
  { displayName: 'Alex', role: 'admin', userId: userB },
  { displayName: 'Me', role: 'owner', userId: me },
]
const choices = audienceChoices({
  agents: [
    agent(ariaAcme, acme),
    agent(ariaGlobex, globex),
    agent(ariaAcmeTwin, acme),
    agent('55555555-0000-4000-8000-0000000000e4', acme, 'Old', 'archived'),
  ],
  excludeUserId: me,
  members,
  workspaces,
})

describe('audience choices', () => {
  test('list only the tenant’s active Agents and members other than the person asking', () => {
    expect(choices.humans.map(({ userId }) => userId)).toEqual([userA, userB])
    expect(choices.agents.map(({ agentId }) => agentId)).toEqual([
      ariaAcme,
      ariaGlobex,
      ariaAcmeTwin,
    ])
  })

  test('an agent that lives with a provider is offered only by whoever linked it, while it is linked', () => {
    const linked = (id: string, external: object) => ({
      ...agent(id, acme, id),
      external: {
        groups: true,
        ownerUserId: me,
        provider: 'grok_bot' as const,
        sharedContext: true,
        state: 'ready' as const,
        webhookSet: true,
        ...external,
      },
    })
    const offered = audienceChoices({
      agents: [
        linked('mine', {}),
        linked('theirs', { ownerUserId: userA }),
        linked('unlinked', { state: 'revoked' }),
        linked('direct-only', { groups: false }),
      ],
      currentUserId: me,
      members,
      workspaces,
    }).agents
    // Every one keeps its name for a group it is already in.
    expect(offered).toHaveLength(4)
    expect(offered.filter((choice) => !choice.notOffered).map(({ name }) => name)).toEqual(['mine'])
    // The others say why, unless they are in the group already.
    expect(notOfferedNotes(offered, new Set([agentKey('unlinked')]))).toEqual([
      'theirs can’t be added: only the person who linked it can add it.',
      'direct-only can’t be added: it can’t answer in a group yet.',
    ])
  })

  test('same-named people read differently by role and short id', () => {
    const labels = describeHumans(choices.humans).map(({ label }) => label)
    expect(new Set(labels).size).toBe(2)
    expect(labels[0]).toContain('Member')
    expect(labels[1]).toContain('Admin')
  })

  test('same-named Agents are told apart by workspace, and by short id when the workspace is the same', () => {
    const labels = describeAgents(choices.agents).map(({ label }) => label)
    expect(new Set(labels).size).toBe(3)
    expect(labels[1]).toBe('Aria · Globex')
    expect(labels[0]).toBe(`Aria · Acme · Agent ${ariaAcme}`)
    expect(labels[2]).toContain('Agent 55555555')
    expect(describeAgents(choices.agents)[0]!.label).not.toBe(
      describeAgents(choices.agents)[2]!.label
    )
  })

  test('an unnamed member keeps a short id so two never look the same', () => {
    const unnamed = audienceChoices({
      agents: [],
      members: [
        { displayName: null, role: 'member', userId: userA },
        { displayName: null, role: 'member', userId: userB },
      ],
      workspaces,
    })
    const labels = describeHumans(unnamed.humans).map(({ label }) => label)
    expect(new Set(labels).size).toBe(2)
  })

  test('a participant is named by identity: the person asking is You, strangers keep a short id', () => {
    expect(participantLabel({ kind: 'user', userId: me }, choices, me)).toBe('You')
    expect(participantLabel({ kind: 'user', userId: 'zzzz-unknown' }, choices, me)).toContain(
      'Member zzzzunkn'
    )
    expect(participantLabel({ agentId: ariaGlobex, kind: 'agent' }, choices)).toBe('Aria · Globex')
    expect(participantLabel({ agentId: 'ffff0000-unknown', kind: 'agent' }, choices)).toContain(
      'Another workspace'
    )
  })

  test('a directory resolves labels, roles and Agents exactly like the list helpers', () => {
    const directory = audienceDirectory(choices)
    const participants = [
      { kind: 'user' as const, userId: me },
      { kind: 'user' as const, userId: userA },
      { kind: 'user' as const, userId: 'ffff0000-unknown' },
      { kind: 'agent' as const, agentId: ariaAcme },
      { kind: 'agent' as const, agentId: ariaGlobex },
      { kind: 'agent' as const, agentId: 'ffff0000-unknown' },
    ]
    for (const participant of participants) {
      expect(participantLabelFrom(participant, directory, me)).toBe(
        participantLabel(participant, choices, me)
      )
      expect(participantLabelFrom(participant, directory)).toBe(
        participantLabel(participant, choices)
      )
    }
    expect(directory.humanByUserId.get(userA)?.role).toBe('member')
    expect(directory.humanByKey.get(humanKey(userB))?.label).toBe(
      describeHumans(choices.humans)[1]!.label
    )
    expect(directory.agentByAgentId.get(ariaGlobex)?.workspaceLabel).toBe('Globex')
    expect(directory.agentByKey.get(agentKey(ariaAcme))?.label).toBe(
      describeAgents(choices.agents)[0]!.label
    )
    expect(directory.labelByKey.get(agentKey(ariaGlobex))).toBe('Aria · Globex')
  })

  test('a directory keeps the first entry for duplicate keys, like the list scans it replaces', () => {
    const duplicated = audienceChoices({
      agents: [
        agent(ariaAcme, acme, 'First'),
        agent(ariaAcme, globex, 'Second'),
        agent(ariaGlobex, globex, 'Other'),
      ],
      members: [
        { displayName: 'First', role: 'member', userId: userA },
        { displayName: 'Second', role: 'owner', userId: userA },
        { displayName: 'Other', role: 'member', userId: userB },
      ],
      workspaces,
    })
    const directory = audienceDirectory(duplicated)
    expect(directory.humanByUserId.get(userA)?.displayName).toBe('First')
    expect(directory.humanByUserId.get(userA)?.role).toBe('member')
    expect(directory.agentByAgentId.get(ariaAcme)?.name).toBe('First')
    expect(directory.labelByKey.get(humanKey(userA))).toBe(
      describeHumans(duplicated.humans)[0]!.label
    )
    expect(directory.labelByKey.get(agentKey(ariaAcme))).toBe(
      describeAgents(duplicated.agents)[0]!.label
    )
  })

  test('a directory reads each list a bounded number of times and lookups scan nothing', () => {
    const reads = { agents: 0, humans: 0 }
    const counted = <T extends object>(items: T[], key: keyof typeof reads): T[] =>
      new Proxy(items, {
        get(target, property, receiver) {
          if (typeof property === 'string' && /^\d+$/.test(property)) reads[key] += 1
          return Reflect.get(target, property, receiver)
        },
      })
    const manyAgents = counted(
      Array.from({ length: 400 }, (_, i) => {
        const id = `66666666-0000-4000-8000-${String(i).padStart(12, '0')}`
        return {
          agentId: id,
          key: agentKey(id),
          kind: 'agent' as const,
          name: `Agent ${i}`,
          workspaceId: acme,
          workspaceLabel: 'Acme',
        }
      }),
      'agents'
    )
    const manyMembers = counted(
      Array.from({ length: 400 }, (_, i) => {
        const userId = `77777777-0000-4000-8000-${String(i).padStart(12, '0')}`
        return {
          displayName: `Person ${i}`,
          key: humanKey(userId),
          kind: 'human' as const,
          role: 'member' as const,
          userId,
        }
      }),
      'humans'
    )
    const directory = audienceDirectory({ agents: manyAgents, humans: manyMembers } as never)
    // The labeling pass is linear in each list; a per-row scan would be quadratic.
    expect(reads.agents).toBeLessThanOrEqual(400 * 12)
    expect(reads.humans).toBeLessThanOrEqual(400 * 12)
    const before = reads.agents + reads.humans
    for (let i = 0; i < 400; i += 1) {
      const userId = `77777777-0000-4000-8000-${String(i).padStart(12, '0')}`
      expect(directory.humanByKey.get(humanKey(userId))?.label).toContain(`Person ${i}`)
    }
    expect(reads.agents + reads.humans).toBe(before)
  })

  test('manage can read the person asking only from the workspace’s own member list', () => {
    expect(canManageGroup(members, me)).toBe(true)
    expect(canManageGroup(members, userA)).toBe(false)
    expect(canManageGroup(members, 'stranger')).toBe(false)
    expect(canManageGroup(members, undefined)).toBe(false)
  })
})

describe('selection', () => {
  test('toggle adds then removes by key', () => {
    expect(toggleSelection(toggleSelection([], 'a'), 'a')).toEqual([])
  })
})

describe('failures', () => {
  test('a stale version while managing keeps the changes and nothing was changed', () => {
    const failure = groupFailure(
      new ApiClientError('Channel version conflict', 409, 'conversation_conflict'),
      'manage'
    )
    expect(failure.kind).toBe('conflict')
    expect(failure.ambiguous).toBe(false)
    expect(failure.text).toContain('Your changes are kept')
  })

  test('a 404 is the uniform unavailable answer: revoked access or a wrong workspace, nothing else is said', () => {
    for (const operation of ['create', 'manage'] as const) {
      const failure = groupFailure(
        new ApiClientError('Workspace unavailable', 404, 'workspace_unavailable'),
        operation
      )
      expect(failure.kind).toBe('unavailable')
      expect(failure.retrySame).toBe(false)
      expect(failure.text).toContain('Nothing was changed')
    }
  })

  test('signed out is its own answer', () => {
    expect(
      groupFailure(new ApiClientError('x', 401, 'workspace_unavailable'), 'create').text
    ).toContain('signed out')
  })

  test('refused participants are named by identity, not by position', () => {
    const failure = groupFailure(
      new ApiClientError('rejected', 400, 'group_grant_rejected', undefined, [
        { participant: { kind: 'user', userId: userA }, reason: 'grant_revoked' },
        { participant: { agentId: ariaGlobex, kind: 'agent' }, reason: 'agent_inactive' },
        { reason: 'audience_requires_human' },
        { participant: { kind: 'user', userId: userB }, reason: 'a_reason_from_the_future' },
      ]),
      'create'
    )
    expect(failure.kind).toBe('rejected')
    expect(failure.perParticipant[humanKey(userA)]).toBe(
      'Access for this participant was withdrawn. Remove them, then add them again if they should come back.'
    )
    expect(failure.perParticipant[agentKey(ariaGlobex)]).toBe(
      'This Agent is not active, so it cannot join.'
    )
    expect(failure.perParticipant[humanKey(userB)]).toBe('The server refused this participant.')
    expect(failure.text).toContain('no group was created')
    expect(failure.text).toContain('at least one person')
    expect(failure.retrySame).toBe(false)
  })

  test('a lost response or a server error is ambiguous, and only an identical retry is safe', () => {
    for (const error of [new TypeError('Failed to fetch'), new ApiClientError('x', 503)]) {
      const failure = groupFailure(error, 'create')
      expect(failure.ambiguous).toBe(true)
      expect(failure.retrySame).toBe(true)
      expect(failure.text).toContain('not known whether')
    }
  })

  test('an idempotency conflict while creating is not a version conflict', () => {
    expect(
      groupFailure(new ApiClientError('Channel idempotency conflict', 409), 'create').text
    ).toContain('different details')
  })
})

describe('a manage save whose outcome is unknown', () => {
  test('says a retry is checked against the current version, not that it is the same request', () => {
    for (const error of [new TypeError('Failed to fetch'), new ApiClientError('x', 502)]) {
      const failure = groupFailure(error, 'manage')
      expect(failure.ambiguous).toBe(true)
      expect(failure.retrySame).toBe(false)
      expect(failure.text).toContain('current version')
      expect(failure.text).not.toContain('same request')
      expect(failure.text).not.toContain('second group')
    }
  })

  test('a create still retries the same request', () => {
    const failure = groupFailure(new TypeError('Failed to fetch'), 'create')
    expect(failure.retrySame).toBe(true)
    expect(failure.text).toContain('same request')
  })

  test('a conflict right after it is explained as possibly its own earlier save', () => {
    expect(conflictAfterUnclearSave.kind).toBe('conflict')
    expect(conflictAfterUnclearSave.text).toContain('earlier save may have gone through')
  })
})

describe('saving', () => {
  test('an answer that arrives after the workspace or account changed is dropped', async () => {
    let context = 'acme|me'
    const saved = await runGroupSave({
      context: () => context,
      operation: 'create',
      send: async () => {
        context = 'globex|me'
        return 'created'
      },
    })
    expect(saved).toEqual({ status: 'ignored' })
    context = 'acme|me'
    const failed = await runGroupSave({
      context: () => context,
      operation: 'create',
      send: async () => {
        context = 'acme|someone-else'
        throw new ApiClientError('x', 404)
      },
    })
    expect(failed).toEqual({ status: 'ignored' })
  })

  test('a send that finds the screen gone after waiting stops before anything is changed', async () => {
    let token = 'acme|me#0'
    let sent = 0
    const outcome = await runGroupSave({
      context: () => token,
      operation: 'create',
      send: async (stillHere) => {
        token = 'acme|me#1'
        if (!stillHere()) throw new StaleSaveError()
        sent += 1
        return 'created'
      },
    })
    expect(outcome).toEqual({ status: 'ignored' })
    expect(sent).toBe(0)
  })

  test('coming back to where a save started does not make its answer current again', async () => {
    let generation = 0
    const outcome = await runGroupSave({
      context: () => `acme|me#${generation}`,
      operation: 'manage',
      send: async () => {
        generation += 1
        return 'saved'
      },
    })
    expect(outcome).toEqual({ status: 'ignored' })
  })

  test('a stale-save error is never shown as a failure', async () => {
    const outcome = await runGroupSave({
      context: () => 'same',
      operation: 'create',
      send: async () => {
        throw new StaleSaveError()
      },
    })
    expect(outcome).toEqual({ status: 'ignored' })
  })

  test('a normal answer is returned as received', async () => {
    expect(
      await runGroupSave({ context: () => 'a', operation: 'manage', send: async () => 7 })
    ).toEqual({
      status: 'saved',
      value: 7,
    })
  })
})

describe('roster drafts', () => {
  const roster = [
    { kind: 'user' as const, userId: me },
    { kind: 'user' as const, userId: userA },
    { agentId: ariaAcme, kind: 'agent' as const },
  ]
  const all = audienceChoices({
    agents: [agent(ariaAcme, acme), agent(ariaGlobex, globex)],
    members,
    workspaces,
  })

  test('applies removals and additions against the roster, once each', () => {
    const next = applyDraft(
      roster,
      {
        add: [humanKey(userB), agentKey(ariaGlobex), humanKey(userA)],
        remove: [agentKey(ariaAcme)],
      },
      all
    )
    expect(next).toEqual([
      { kind: 'user', userId: me },
      { kind: 'user', userId: userA },
      { kind: 'user', userId: userB },
      { agentId: ariaGlobex, kind: 'agent' },
    ])
  })

  test('a roster that moved re-bases the draft and drops what someone else already did', () => {
    const draft = { add: [humanKey(userB), agentKey(ariaGlobex)], remove: [humanKey(userA)] }
    const moved = [
      { kind: 'user' as const, userId: me },
      { kind: 'user' as const, userId: userB },
    ]
    const rebased = rebaseDraft(draft, moved, all)
    expect(rebased.draft).toEqual({ add: [agentKey(ariaGlobex)], remove: [] })
    expect(rebased.droppedAdds).toBe(0)
    expect(rosterChange(roster, moved, draft)).toEqual({
      joined: [humanKey(userB)],
      left: [humanKey(userA), agentKey(ariaAcme)],
      satisfied: [humanKey(userB), humanKey(userA)],
    })
  })

  test('an addition whose choice vanished is dropped and counted, never sent', () => {
    const rebased = rebaseDraft(
      { add: [agentKey(ariaGlobex)], remove: [] },
      roster,
      audienceChoices({ agents: [], members, workspaces })
    )
    expect(rebased.draft).toEqual(emptyDraft)
    expect(rebased.droppedAdds).toBe(1)
  })
})

describe('group standing and foreign Agents (#1178)', () => {
  const user = { kind: 'user' as const, userId: 'u1' }
  const base = {
    expiresAt: null,
    inForce: true,
    joinedAt: '2026-11-07T18:00:00.000Z',
    participant: user,
    state: 'effective' as const,
  }

  test('an effective member shows when access ends, or when they joined while it does not end', () => {
    expect(standingDetail(base)).toStartWith('joined ')
    expect(standingDetail(base)).not.toContain('access ends')
    const ending = standingDetail({ ...base, expiresAt: '2026-12-07T18:00:00.000Z' })
    expect(ending).toStartWith('access ends ')
    // A date only, short enough for a one-line sub-line: no time of day.
    expect(ending).not.toMatch(/\d{1,2}:\d{2}/)
  })

  test('an ended standing says why instead of a date', () => {
    expect(standingDetail({ ...base, inForce: false, state: 'revoked' })).toBe('access revoked')
    expect(standingDetail({ ...base, inForce: false, state: 'expired' })).toBe('access expired')
    expect(standingDetail({ ...base, inForce: false, state: 'not_yet_issued' })).toBe(
      'access not active yet'
    )
    expect(standingDetail(undefined)).toBeUndefined()
  })

  test('standing is keyed by the roster key of each member', () => {
    const enlisted = { ...base, participant: { agentId: 'a1', kind: 'agent' as const } }
    const map = standingByKey([base, enlisted])
    expect(map.get(humanKey('u1'))).toBe(base)
    expect(map.get(agentKey('a1'))).toBe(enlisted)
  })

  test('foreign candidates join the picker as active Agents, without duplicating known ones', () => {
    const known = [
      { id: 'a1', lifecycleState: 'active' as const, name: 'Helper', workspaceId: 'w1' },
    ]
    expect(
      foreignAgentSummaries(
        [
          { agentId: 'a1', name: 'Helper', workspaceId: 'w1' },
          { agentId: 'a2', name: 'Helper', workspaceId: 'w2' },
        ],
        known
      )
    ).toEqual([{ id: 'a2', lifecycleState: 'active', name: 'Helper', workspaceId: 'w2' }])
  })
})

describe('manage dialog wording', () => {
  test('a concurrent change names who joined and left, and always says the draft is kept', () => {
    expect(concurrentChangeNotice(['Sam'], [])).toBe(
      'Sam joined while you were editing. Your changes are kept.'
    )
    expect(concurrentChangeNotice(['Sam', 'Ana', 'Lee'], ['Alex'])).toBe(
      'Sam, Ana and Lee joined and Alex left while you were editing. Your changes are kept.'
    )
    expect(concurrentChangeNotice([], [])).toBe(
      'This group changed while you were editing. Your changes are kept.'
    )
  })

  test('an Agent code is the first four characters of its id', () => {
    expect(agentCode(ariaGlobex)).toBe('5555')
    expect(agentCode('9e2b0000-0000-4000-8000-000000000000')).toBe('9e2b')
  })
})

describe('adding people to a direct conversation', () => {
  test('a conversation in a project says it stays there as a group', () => {
    expect(addPeopleDescription({})).toBe(groupAudienceCopy.becomesGroup)
    expect(addPeopleDescription({ projectId: 'project' })).toBe(
      groupAudienceCopy.becomesGroupInProject
    )
  })
})
