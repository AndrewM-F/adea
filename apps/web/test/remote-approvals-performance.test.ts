// Correctness, authorization, cleanup and operation bounds for the remote approvals read and
// projection hot paths: each turn's events are validated once, unchanged refreshes reuse rows and
// arrays, changed fields invalidate only their row, and stale rows are dropped on refusal/sign-out.
import { beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { ApiClientError } from '@adea-ai/api-client'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

const DIGEST = `sha256:${'a'.repeat(64)}`
const DIGEST_ALT = `sha256:${'b'.repeat(64)}`

const refusal = (status: number) =>
  new ApiClientError('Refused', status, { error: { code: 'refused', message: 'Refused' } } as never)

type Page = Readonly<{
  fromSeq: number
  nextSeq: number
  complete: boolean
  events: readonly RuntimeEvent[]
}>

type TurnFixture = Readonly<{
  intentId: string
  dispatchId: string
  state: string
  messageId?: string
  statusState?: string
  failStatus?: unknown
  failEvents?: unknown
  pages?: readonly Page[]
}>

type ChannelFixture = Readonly<{
  id: string
  title: string
  lifecycleState?: string
  fail?: unknown
  turns: readonly TurnFixture[]
}>

type WorkspaceFixture = Readonly<{
  id: string
  name: string
  isPersonal?: boolean
  deletionPending?: boolean
  access?: 'connected' | 'needs_approval' | 'no_machine'
  failChannels?: unknown
  channels: readonly ChannelFixture[]
  nodes?: readonly Readonly<{
    controlPlaneRuntimeNodeRefId: string
    displayName: string
    pairingState: string
  }>[]
  members?: readonly Readonly<{ userId: string; role: string }>[]
}>

let fixture: readonly WorkspaceFixture[] = []
let failListWorkspaces: unknown
let answerFailure: unknown
let lastAnswer: Readonly<{ workspaceId: string; input: unknown }> | undefined
const calls = {
  listChannels: 0,
  getChannelLeadTurns: 0,
  getLeadTurnStatus: 0,
  leadTurnEvents: 0,
  listWorkspaceMembers: 0,
  listRuntimeNodes: 0,
  answerLeadApproval: 0,
}

const workspaceOf = (id: string) => fixture.find((workspace) => workspace.id === id)
const findChannel = (id: string) => {
  for (const workspace of fixture)
    for (const channel of workspace.channels) if (channel.id === id) return channel
  return undefined
}
const findTurn = (field: 'intentId' | 'dispatchId', value: string) => {
  for (const workspace of fixture)
    for (const channel of workspace.channels)
      for (const turn of channel.turns) if (turn[field] === value) return turn
  return undefined
}

const client = {
  listWorkspaces: async () => {
    if (failListWorkspaces) throw failListWorkspaces
    return fixture.map((workspace) => ({
      id: workspace.id,
      name: workspace.name,
      ...(workspace.isPersonal === undefined ? {} : { isPersonal: workspace.isPersonal }),
      ...(workspace.deletionPending ? { deletionPending: true } : {}),
    }))
  },
  listChannels: async (workspaceId: string) => {
    calls.listChannels += 1
    const workspace = workspaceOf(workspaceId)
    if (workspace?.failChannels) throw workspace.failChannels
    return (workspace?.channels ?? []).map((channel) => ({
      id: channel.id,
      title: channel.title,
      lifecycleState: channel.lifecycleState ?? 'active',
    }))
  },
  getChannelLeadTurns: async (_workspaceId: string, channelId: string) => {
    calls.getChannelLeadTurns += 1
    const channel = findChannel(channelId)
    if (channel?.fail) throw channel.fail
    return {
      leadTurns: (channel?.turns ?? []).map((turn) => ({
        state: turn.state,
        dispatchId: turn.dispatchId,
        intentId: turn.intentId,
        messageId: turn.messageId ?? `msg_${turn.dispatchId}`,
      })),
    }
  },
  getLeadTurnStatus: async (_workspaceId: string, intentId: string) => {
    calls.getLeadTurnStatus += 1
    const turn = findTurn('intentId', intentId)
    if (turn?.failStatus) throw turn.failStatus
    return { leadTurn: { state: turn?.statusState ?? turn?.state ?? 'running' } }
  },
  leadTurnEvents: (_workspaceId: string, input: { dispatchId: string }) => {
    calls.leadTurnEvents += 1
    const turn = findTurn('dispatchId', input.dispatchId)
    if (!turn?.pages) return undefined
    return {
      events: async (afterSeq: number) => {
        if (turn.failEvents) throw turn.failEvents
        const page = turn.pages!.find((entry) => entry.fromSeq === afterSeq)
        if (!page) return { events: [], nextSeq: afterSeq, complete: true }
        return { events: page.events, nextSeq: page.nextSeq, complete: page.complete }
      },
    }
  },
  listWorkspaceMembers: async (workspaceId: string) => {
    calls.listWorkspaceMembers += 1
    return {
      members: workspaceOf(workspaceId)?.members ?? [{ userId: 'usr_me', role: 'owner' }],
    }
  },
  listRuntimeNodes: async (workspaceId: string) => {
    calls.listRuntimeNodes += 1
    return { nodes: workspaceOf(workspaceId)?.nodes ?? [] }
  },
  answerLeadApproval: async (workspaceId: string, input: unknown) => {
    calls.answerLeadApproval += 1
    lastAnswer = { workspaceId, input }
    if (answerFailure) throw answerFailure
    return { ok: true }
  },
}

void mock.module('../src/lib/remote-client', () => ({
  remoteClient: () => client,
  remoteUserId: async () => 'usr_me',
}))
void mock.module('../src/lib/remote-relay', () => ({
  connectRemoteWorkspace: async (workspace: { id: string }) =>
    workspaceOf(workspace.id)?.access ?? 'connected',
}))

const {
  decideRemoteApproval,
  loadRemoteApprovals,
  remoteApprovals,
  sortWorkspaceStatuses,
  workspaceTurns,
} = await import('../src/lib/remote-approvals')

const delta = (text: string): RuntimeEvent =>
  ({ kind: 'message.delta', payload: { text } }) as unknown as RuntimeEvent

const requested = (requestId: string, extra: Record<string, unknown> = {}): RuntimeEvent =>
  ({
    kind: 'approval.requested',
    payload: {
      requestId,
      prompt: `Run ${requestId}`,
      effectDigest: DIGEST,
      eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
      ...extra,
    },
  }) as unknown as RuntimeEvent

const resolved = (requestId: string): RuntimeEvent =>
  ({ kind: 'approval.resolved', payload: { requestId } }) as unknown as RuntimeEvent

const expired = (requestId: string): RuntimeEvent =>
  ({ kind: 'approval.expired', payload: { requestId } }) as unknown as RuntimeEvent

const page = (events: readonly RuntimeEvent[]): readonly Page[] => [
  { fromSeq: 0, nextSeq: events.length, complete: true, events },
]

const awaitingTurn = (
  id: string,
  events: readonly RuntimeEvent[],
  extra: Partial<TurnFixture> = {}
): TurnFixture => ({
  intentId: `intent_${id}`,
  dispatchId: `dsp_${id}`,
  state: 'awaiting_input',
  pages: page(events),
  ...extra,
})

const activeChannel = (
  id: string,
  turns: readonly TurnFixture[],
  extra: Partial<ChannelFixture> = {}
): ChannelFixture => ({
  id,
  title: `Channel ${id}`,
  turns,
  ...extra,
})

const makeFieldsFixture = (prompt = 'Run apr', extra: Record<string, unknown> = {}) => {
  fixture = [
    {
      id: 'w_fields',
      name: 'Fields',
      channels: [
        activeChannel('chn_fields', [
          awaitingTurn('turn_fields', [
            delta('prose'),
            requested('apr_fields', { prompt, ...extra }),
          ]),
        ]),
      ],
    },
    {
      id: 'w_stay',
      name: 'Stay',
      channels: [activeChannel('chn_stay', [awaitingTurn('turn_stay', [requested('apr_stay')])])],
    },
  ]
}

const withApprovalsFixture = (
  ids: readonly string[],
  workspaceIds: readonly string[] = ['w_list']
) => {
  fixture = workspaceIds.map((id) => ({
    id,
    name: id === 'w_list' ? 'List' : id === 'w_second' ? 'Second' : id,
    channels: [
      activeChannel(`chn_${id}`, [
        awaitingTurn(
          `turn_${id}`,
          ids.map((approvalId) => requested(`${id}_${approvalId}`))
        ),
      ]),
    ],
  }))
}

const projectionEventsFor = (id: string) => [
  ...Array.from({ length: 80 }, (_, index) => delta(`${id}-${index}`)),
  requested(`${id}_1`),
  requested(`${id}_old`),
  resolved(`${id}_old`),
  requested(`${id}_2`),
]

beforeEach(() => {
  fixture = []
  failListWorkspaces = undefined
  answerFailure = undefined
  lastAnswer = undefined
  for (const key of Object.keys(calls) as Array<keyof typeof calls>) calls[key] = 0
})

describe('remote approvals reads', () => {
  test('projects exact requests, machine names and statuses without leaking payload fields', async () => {
    const machineApproval = requested('apr_machine', {
      prompt: 'Commit changes on a machine: "fix"',
      recommendation: { decision: 'allow', reason: 'It only writes a new branch.' },
      standingRule: {
        tool: 'octy-machines',
        action: 'dev.git.commit',
        scope: 'machine:node_ab12',
        label: 'Commit changes on this machine',
        short: 'commit changes here',
      },
    })
    const secretApproval = requested('apr_secret', {
      prompt: 'Use the token',
      secret: 'do-not-leak',
    })
    fixture = [
      {
        id: 'w_home',
        name: 'Home',
        isPersonal: true,
        channels: [
          activeChannel('chn_archived', [], { lifecycleState: 'archived' }),
          activeChannel('chn_live', [
            { intentId: 'int_run', dispatchId: 'dsp_run', state: 'running' },
            awaitingTurn('turn_a', [
              delta('prose'),
              machineApproval,
              requested('apr_settled'),
              resolved('apr_settled'),
              requested('apr_expired'),
              expired('apr_expired'),
              requested('apr_bad_digest', { effectDigest: 'sha256:short' }),
              requested('apr_ineligible', { eligibility: { eligible: false } }),
              requested('apr_plain', { prompt: 'Plain request' }),
              secretApproval,
            ]),
            awaitingTurn('turn_b', [requested('apr_machine', { prompt: 'Another request' })]),
          ]),
        ],
        nodes: [
          {
            controlPlaneRuntimeNodeRefId: 'NODE_AB12',
            displayName: '  Studio   Mac  ',
            pairingState: 'paired',
          },
        ],
      },
      {
        id: 'w_admin',
        name: 'Work',
        channels: [
          activeChannel('chn_admin', [awaitingTurn('turn_admin', [requested('apr_admin')])]),
        ],
        members: [
          { userId: 'usr_boss', role: 'owner' },
          { userId: 'usr_me', role: 'admin' },
        ],
      },
      {
        id: 'w_owner',
        name: 'Studio',
        channels: [
          activeChannel('chn_owner', [awaitingTurn('turn_owner', [requested('apr_owner')])]),
        ],
      },
      {
        id: 'w_none',
        name: 'No machine',
        access: 'no_machine',
        channels: [activeChannel('chn_none', [awaitingTurn('turn_none', [requested('apr_none')])])],
      },
      {
        id: 'w_deleted',
        name: 'Deleted',
        deletionPending: true,
        channels: [
          activeChannel('chn_deleted', [awaitingTurn('turn_deleted', [requested('apr_deleted')])]),
        ],
      },
    ]

    const read = await loadRemoteApprovals()

    expect(read.approvals.map((row) => row.approvalId)).toEqual([
      'apr_machine',
      'apr_plain',
      'apr_secret',
      'apr_machine',
      'apr_owner',
    ])
    const machine = read.approvals[0]!
    expect(machine.prompt).toBe('Commit changes on Studio Mac: "fix"')
    expect(machine).toMatchObject({
      workspaceId: 'w_home',
      workspaceName: 'Home',
      channelId: 'chn_live',
      channelTitle: 'Channel chn_live',
      dispatchId: 'dsp_turn_a',
      approvalId: 'apr_machine',
      effectDigest: DIGEST,
      recommendation: 'Recommended: allow. It only writes a new branch.',
      proposal: {
        tool: 'octy-machines',
        action: 'dev.git.commit',
        scope: 'machine:node_ab12',
        label: 'Commit changes on this machine',
        short: 'commit changes here',
      },
    })
    expect('secret' in read.approvals[2]!).toBe(false)
    expect('secret' in machine).toBe(false)
    expect(
      read.workspaces.map(({ workspaceId, workspaceName, isPersonal, access }) => ({
        workspaceId,
        workspaceName,
        isPersonal,
        access,
      }))
    ).toEqual([
      { workspaceId: 'w_home', workspaceName: 'Home', isPersonal: true, access: 'connected' },
      {
        workspaceId: 'w_none',
        workspaceName: 'No machine',
        isPersonal: false,
        access: 'no_machine',
      },
      { workspaceId: 'w_owner', workspaceName: 'Studio', isPersonal: false, access: 'connected' },
      { workspaceId: 'w_admin', workspaceName: 'Work', isPersonal: false, access: 'connected' },
    ])
    // Archived and deleted channels/workspaces are never read; machine names and members are read
    // only where an approval needs them, once per workspace.
    expect(calls.listChannels).toBe(3)
    expect(calls.getChannelLeadTurns).toBe(3)
    expect(calls.listRuntimeNodes).toBe(1)
    expect(calls.listWorkspaceMembers).toBe(2)
    expect(calls.answerLeadApproval).toBe(0)
  })

  test('unchanged refresh reuses rows and arrays; changed fields invalidate only their row', async () => {
    makeFieldsFixture()
    const first = await loadRemoteApprovals()
    expect(first.approvals.map((row) => row.approvalId)).toEqual(['apr_fields', 'apr_stay'])
    const stayRow = first.approvals[1]!
    const fieldsRow = first.approvals[0]!
    const stayStatus = first.workspaces.find((row) => row.workspaceId === 'w_stay')!
    const fieldsStatus = first.workspaces.find((row) => row.workspaceId === 'w_fields')!

    // Fresh objects with the same content still reuse every row and both lists.
    makeFieldsFixture()
    const unchanged = await loadRemoteApprovals()
    expect(unchanged.approvals).toBe(first.approvals)
    expect(unchanged.workspaces).toBe(first.workspaces)
    expect(unchanged.approvals[0]).toBe(fieldsRow)
    expect(unchanged.approvals[1]).toBe(stayRow)
    expect(unchanged.workspaces.find((row) => row.workspaceId === 'w_stay')).toBe(stayStatus)
    expect(unchanged.workspaces.find((row) => row.workspaceId === 'w_fields')).toBe(fieldsStatus)

    const variants: Array<[string, () => void, string?]> = [
      ['prompt', () => makeFieldsFixture('Run updated')],
      ['digest', () => makeFieldsFixture('Run apr', { effectDigest: DIGEST_ALT })],
      [
        'recommendation',
        () =>
          makeFieldsFixture('Run apr', { recommendation: { decision: 'allow', reason: 'Safe.' } }),
      ],
      [
        'proposal',
        () =>
          makeFieldsFixture('Run apr', {
            standingRule: {
              tool: 'octy-machines',
              action: 'dev.git.commit',
              scope: 'machine:node_ab12',
              label: 'Commit changes on this machine',
              short: 'commit changes here',
            },
          }),
      ],
      [
        'workspace name',
        () => {
          fixture = fixture.map((workspace) =>
            workspace.id === 'w_fields' ? { ...workspace, name: 'Renamed' } : workspace
          )
        },
      ],
      [
        'channel title',
        () => {
          fixture = fixture.map((workspace) => ({
            ...workspace,
            channels: workspace.channels.map((channel) =>
              channel.id === 'chn_fields' ? { ...channel, title: 'Renamed channel' } : channel
            ),
          }))
        },
      ],
      [
        'status access',
        () => {
          fixture = fixture.map((workspace) =>
            workspace.id === 'w_fields' ? { ...workspace, access: 'needs_approval' } : workspace
          )
        },
      ],
    ]

    let previous = unchanged
    for (const [name, change] of variants) {
      makeFieldsFixture()
      change()
      const next = await loadRemoteApprovals()
      if (name === 'status access') {
        // A workspace that no longer connects drops its approval row but keeps other rows.
        expect(next.approvals.map((row) => row.approvalId)).toEqual(['apr_stay'])
        expect(next.approvals[0]).toBe(
          previous.approvals.find((row) => row.approvalId === 'apr_stay')
        )
        expect(next.workspaces.find((row) => row.workspaceId === 'w_fields')?.access).toBe(
          'needs_approval'
        )
        expect(next.workspaces.find((row) => row.workspaceId === 'w_fields')).not.toBe(
          previous.workspaces.find((row) => row.workspaceId === 'w_fields')
        )
      } else {
        const changed = next.approvals.find((row) => row.approvalId === 'apr_fields')!
        expect(changed).not.toBe(previous.approvals.find((row) => row.approvalId === 'apr_fields'))
        expect(changed.prompt).toBe(name === 'prompt' ? 'Run updated' : 'Run apr')
        if (name === 'digest') expect(changed.effectDigest).toBe(DIGEST_ALT)
        if (name === 'recommendation')
          expect(changed.recommendation).toBe('Recommended: allow. Safe.')
        if (name === 'proposal') expect(changed.proposal?.short).toBe('commit changes here')
        if (name === 'workspace name') expect(changed.workspaceName).toBe('Renamed')
        if (name === 'channel title') expect(changed.channelTitle).toBe('Renamed channel')
        // The unrelated workspace keeps its row and status object.
        expect(next.approvals.find((row) => row.approvalId === 'apr_stay')).toBe(
          previous.approvals.find((row) => row.approvalId === 'apr_stay')
        )
        expect(next.workspaces.find((row) => row.workspaceId === 'w_stay')).toBe(
          previous.workspaces.find((row) => row.workspaceId === 'w_stay')
        )
      }
      const settled = await loadRemoteApprovals()
      expect(settled.approvals).toBe(next.approvals)
      expect(settled.workspaces).toBe(next.workspaces)
      previous = next
    }
  })

  test('removed, reordered and added rows keep unaffected identities and drop stale rows', async () => {
    withApprovalsFixture(['a', 'b', 'c'], ['w_list', 'w_second'])
    const first = await loadRemoteApprovals()
    const rowA = first.approvals[0]!
    const rowB = first.approvals[1]!
    const rowC = first.approvals[2]!

    // Remove b: a and c keep their objects. Reorder c, a: both keep their objects.
    withApprovalsFixture(['a', 'c'], ['w_list', 'w_second'])
    const removed = await loadRemoteApprovals()
    expect(removed.approvals).not.toBe(first.approvals)
    expect(removed.approvals.map((row) => row.approvalId)).toEqual([
      'w_list_a',
      'w_list_c',
      'w_second_a',
      'w_second_c',
    ])
    expect(removed.approvals[0]).toBe(rowA)
    expect(removed.approvals[1]).toBe(rowC)
    expect(rowB).toBeDefined()

    withApprovalsFixture(['c', 'a'], ['w_list', 'w_second'])
    const reordered = await loadRemoteApprovals()
    expect(reordered.approvals.map((row) => row.approvalId)).toEqual([
      'w_list_c',
      'w_list_a',
      'w_second_c',
      'w_second_a',
    ])
    expect(reordered.approvals[0]).toBe(rowC)
    expect(reordered.approvals[1]).toBe(rowA)

    // A new workspace adds one status and its row; existing rows and statuses stay.
    withApprovalsFixture(['c', 'a'], ['w_list', 'w_second', 'w_third'])
    const added = await loadRemoteApprovals()
    expect(added.approvals.find((row) => row.approvalId === 'w_list_c')).toBe(rowC)
    expect(added.workspaces.find((row) => row.workspaceId === 'w_list')).toBe(
      reordered.workspaces.find((row) => row.workspaceId === 'w_list')
    )
    expect(added.workspaces.map((row) => row.workspaceId)).toEqual([
      'w_list',
      'w_second',
      'w_third',
    ])
  })

  test('refusal and sign-out drop stale rows; fallback reads still surface approvals and unread', async () => {
    const fixtureFor = () => {
      fixture = [
        {
          id: 'w_drop',
          name: 'Drop',
          channels: [
            activeChannel('chn_drop', [awaitingTurn('turn_drop', [requested('apr_drop')])]),
          ],
        },
        {
          id: 'w_keep',
          name: 'Keep',
          channels: [
            activeChannel('chn_keep', [awaitingTurn('turn_keep', [requested('apr_keep')])]),
          ],
        },
      ]
    }

    fixtureFor()
    const first = await loadRemoteApprovals()
    const droppedRow = first.approvals.find((row) => row.workspaceId === 'w_drop')!
    const keepRow = first.approvals.find((row) => row.workspaceId === 'w_keep')!
    const droppedStatus = first.workspaces.find((row) => row.workspaceId === 'w_drop')!

    // A refused workspace (403) is dropped, while the other workspace's row is still reused.
    fixture = fixture.map((workspace) =>
      workspace.id === 'w_drop' ? { ...workspace, failChannels: refusal(403) } : workspace
    )
    const refused = await loadRemoteApprovals()
    expect(refused.approvals.map((row) => row.approvalId)).toEqual(['apr_keep'])
    expect(refused.approvals[0]).toBe(keepRow)
    expect(refused.workspaces.find((row) => row.workspaceId === 'w_drop')).toBe(droppedStatus)
    expect(droppedRow).toBeDefined()

    // Restoring the workspace builds a new row (its old cache entry was dropped), not a stale one.
    fixtureFor()
    const restored = await loadRemoteApprovals()
    expect(restored.approvals.find((row) => row.workspaceId === 'w_drop')).not.toBe(droppedRow)
    expect(restored.approvals.find((row) => row.workspaceId === 'w_keep')).toBe(keepRow)
    const restoredStatus = restored.workspaces.find((row) => row.workspaceId === 'w_drop')!

    // A signed-out read rejects and clears the projection cache, so the next read is fresh.
    failListWorkspaces = refusal(401)
    await expect(loadRemoteApprovals()).rejects.toThrow('Signed out')
    failListWorkspaces = undefined
    const afterSignIn = await loadRemoteApprovals()
    expect(afterSignIn.approvals.find((row) => row.workspaceId === 'w_drop')).not.toBe(
      restored.approvals.find((row) => row.workspaceId === 'w_drop')
    )
    expect(afterSignIn.workspaces.find((row) => row.workspaceId === 'w_drop')).not.toBe(
      restoredStatus
    )

    // A turn status that rejects still reads its events; an events failure marks the read unread
    // without dropping the other turn's approval.
    fixture = [
      {
        id: 'w_fallback',
        name: 'Fallback',
        isPersonal: true,
        channels: [
          activeChannel('chn_fallback', [
            awaitingTurn('turn_status_fail', [requested('apr_status_fail')], {
              failStatus: new Error('busy'),
            }),
            awaitingTurn('turn_events_fail', [requested('apr_events_fail')], {
              failEvents: new Error('offline'),
            }),
          ]),
        ],
      },
    ]
    const fallback = await loadRemoteApprovals()
    expect(fallback.approvals.map((row) => row.approvalId)).toEqual(['apr_status_fail'])
    expect(fallback.unread).toBe(true)
  })

  test('decisions send only the contract fields and propagate refusals', async () => {
    const approval = {
      workspaceId: 'w_decide',
      workspaceName: 'Decide',
      channelId: 'chn_decide',
      channelTitle: 'Channel',
      dispatchId: 'dsp_decide',
      approvalId: 'apr_decide',
      prompt: 'Run it',
      effectDigest: DIGEST,
    }
    const result = await decideRemoteApproval(approval, 'approve')
    expect(result).toEqual({ ok: true })
    expect(lastAnswer).toEqual({
      workspaceId: 'w_decide',
      input: {
        dispatchId: 'dsp_decide',
        approvalId: 'apr_decide',
        effectDigest: DIGEST,
        decision: 'approve',
      },
    })
    const refusalError = refusal(409)
    answerFailure = refusalError
    await expect(decideRemoteApproval(approval, 'deny')).rejects.toBe(refusalError)
    expect(calls.answerLeadApproval).toBe(2)
    expect(lastAnswer?.input).toEqual({
      dispatchId: 'dsp_decide',
      approvalId: 'apr_decide',
      effectDigest: DIGEST,
      decision: 'deny',
    })
  })
})

describe('operation bounds', () => {
  test('loading large turns validates each approval event once and never copies JSON', async () => {
    const deltaCount = 60
    const turnEvents = (id: string) => {
      const events: RuntimeEvent[] = []
      for (let index = 0; index < deltaCount; index += 1) events.push(delta(`${id}-${index}`))
      events.push(requested(`${id}_a`))
      events.push(requested(`${id}_settled`))
      events.push(resolved(`${id}_settled`))
      events.push(requested(`${id}_b`, { recommendation: { decision: 'allow', reason: 'Safe.' } }))
      events.push(requested(`${id}_expired`))
      events.push(expired(`${id}_expired`))
      return events
    }

    let kindReads = 0
    let payloadReads = 0
    const instrument = (event: RuntimeEvent): RuntimeEvent => {
      const rawPayload = (event as unknown as { payload?: unknown }).payload
      const payload =
        rawPayload && typeof rawPayload === 'object'
          ? new Proxy(rawPayload as Record<string, unknown>, {
              get(target, property, receiver) {
                payloadReads += 1
                return Reflect.get(target, property, receiver)
              },
            })
          : rawPayload
      return new Proxy(event as unknown as Record<PropertyKey, unknown>, {
        get(target, property, receiver) {
          if (property === 'kind') kindReads += 1
          if (property === 'payload') return payload
          return Reflect.get(target, property, receiver)
        },
      }) as unknown as RuntimeEvent
    }

    let totalEvents = 0
    const relevantPerTurn = 6
    let turnCount = 0
    fixture = Array.from({ length: 4 }, (_workspace, workspaceIndex) => ({
      id: `w_scan_${workspaceIndex}`,
      name: `Scan ${workspaceIndex}`,
      channels: Array.from({ length: 2 }, (_channel, channelIndex) => {
        const id = `scan_${workspaceIndex}_${channelIndex}`
        const events = turnEvents(id).map(instrument)
        totalEvents += events.length
        turnCount += 1
        return activeChannel(`chn_${id}`, [
          { intentId: `intent_run_${id}`, dispatchId: `dsp_run_${id}`, state: 'running' },
          awaitingTurn(`turn_${id}`, events),
        ])
      }),
    }))

    let jsonCalls = 0
    const originalParse = JSON.parse
    const originalStringify = JSON.stringify
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      jsonCalls += 1
      return originalParse(...args)
    }) as never
    JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
      jsonCalls += 1
      return originalStringify(...args)
    }) as never
    try {
      const read = await loadRemoteApprovals()
      expect(read.approvals).toHaveLength(turnCount * 2)
    } finally {
      JSON.parse = originalParse
      JSON.stringify = originalStringify
    }

    expect(jsonCalls).toBe(0)
    // Baseline read every prose event again for each of three checks; the cached path reads each
    // event once while copying and lets the shared parser read only the lifecycle events.
    expect(kindReads).toBeLessThanOrEqual(totalEvents + turnCount * (relevantPerTurn * 3 + 2))
    expect(kindReads).toBeLessThan(totalEvents * 2)
    expect(payloadReads).toBeLessThan(totalEvents * 4)
    expect(calls.listRuntimeNodes).toBe(0)
    expect(calls.listWorkspaceMembers).toBe(4)
  })

  test('changing only the read order resorts statuses while an unchanged refresh skips sorting', async () => {
    fixture = [
      {
        id: 'w_sort_b',
        name: 'Beta',
        channels: [
          activeChannel('chn_sort_b', [awaitingTurn('turn_sort_b', [requested('apr_b')])]),
        ],
      },
      {
        id: 'w_sort_a',
        name: 'Alpha',
        channels: [
          activeChannel('chn_sort_a', [awaitingTurn('turn_sort_a', [requested('apr_a')])]),
        ],
      },
    ]
    const localeSpy = spyOn(String.prototype, 'localeCompare')
    try {
      const first = await loadRemoteApprovals()
      expect(first.workspaces.map((row) => row.workspaceId)).toEqual(['w_sort_a', 'w_sort_b'])
      expect(first.workspaces.map((row) => row.workspaceName)).toEqual(['Alpha', 'Beta'])
      expect(localeSpy.mock.calls.length).toBeGreaterThan(0)

      const callsBeforeRefresh = localeSpy.mock.calls.length
      const unchanged = await loadRemoteApprovals()
      expect(unchanged.workspaces).toBe(first.workspaces)
      expect(unchanged.approvals).toBe(first.approvals)
      expect(localeSpy.mock.calls.length).toBe(callsBeforeRefresh)

      // A changed read order still sorts and reuses the sorted list when its rows are unchanged.
      const rowsByWorkspace = new Map(first.workspaces.map((row) => [row.workspaceId, row]))
      const sorted = sortWorkspaceStatuses(first.workspaces.toReversed())
      expect(sorted.map((row) => row.workspaceId)).toEqual(['w_sort_a', 'w_sort_b'])
      expect(sorted[0]).toBe(rowsByWorkspace.get('w_sort_a'))
      expect(sorted[1]).toBe(rowsByWorkspace.get('w_sort_b'))
    } finally {
      localeSpy.mockRestore()
    }
  })

  test('projection validates relevant events once and keeps order across repeated turns', () => {
    let kindReads = 0
    let payloadReads = 0
    const instrument = (event: RuntimeEvent): RuntimeEvent => {
      const rawPayload = (event as unknown as { payload?: unknown }).payload
      const payload =
        rawPayload && typeof rawPayload === 'object'
          ? new Proxy(rawPayload as Record<string, unknown>, {
              get(target, property, receiver) {
                payloadReads += 1
                return Reflect.get(target, property, receiver)
              },
            })
          : rawPayload
      return new Proxy(event as unknown as Record<PropertyKey, unknown>, {
        get(target, property, receiver) {
          if (property === 'kind') kindReads += 1
          if (property === 'payload') return payload
          return Reflect.get(target, property, receiver)
        },
      }) as unknown as RuntimeEvent
    }
    const events = projectionEventsFor('p').map(instrument)
    const turn = {
      workspace: { id: 'w_projection', name: 'Projection' },
      channel: { id: 'chn_projection', title: 'Channel' },
      dispatchId: 'dsp_projection',
      events,
    }
    const rows = remoteApprovals([
      turn,
      { ...turn, dispatchId: 'dsp_projection_2', events: events.slice() },
    ])
    expect(rows.map((row) => row.approvalId)).toEqual(['p_1', 'p_2', 'p_1', 'p_2'])
    // One pass over prose to select lifecycle events, then the shared parser's passes over only
    // those 4 lifecycle events per turn (two turns); prose is never read again.
    expect(kindReads).toBeLessThanOrEqual(2 * (events.length + 4 * 4))
    expect(kindReads).toBeLessThan(events.length * 3)
    expect(payloadReads).toBeLessThan(events.length * 2)
  })

  test('workspaceTurns preserves turn order and marks unread on a failed turn read', async () => {
    fixture = [
      {
        id: 'w_turns',
        name: 'Turns',
        channels: [
          activeChannel('chn_turns_1', [
            awaitingTurn('turn_ok', [requested('apr_ok')]),
            awaitingTurn('turn_read_fail', [], { failEvents: new Error('offline') }),
            { intentId: 'intent_run', dispatchId: 'dsp_run', state: 'running' },
          ]),
        ],
      },
    ]
    const read = await workspaceTurns({ id: 'w_turns', name: 'Turns' })
    expect(read.unread).toBe(true)
    expect(read.failure).toBeUndefined()
    expect(read.turns.map((turn) => turn.dispatchId)).toEqual([
      'dsp_turn_ok',
      'dsp_turn_read_fail',
      'dsp_run',
    ])
    expect(read.turns[0]!.events).toHaveLength(1)
    expect(read.turns[1]!.events).toEqual([])
    expect(read.turns[2]!.events).toEqual([])
    expect(remoteApprovals(read.turns).map((row) => row.approvalId)).toEqual(['apr_ok'])
  })
})

test('a refresh finishing after sign-out cannot seed the next session’s projection cache', async () => {
  withApprovalsFixture(['apr_delayed'])
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const members = client.listWorkspaceMembers
  const pending = spyOn(client, 'listWorkspaceMembers').mockImplementationOnce(async (id) => {
    entered.resolve()
    await release.promise
    return members(id)
  })
  try {
    const oldRead = loadRemoteApprovals()
    await entered.promise
    failListWorkspaces = refusal(401)
    await expect(loadRemoteApprovals()).rejects.toThrow('Signed out')
    failListWorkspaces = undefined
    release.resolve()
    const old = await oldRead
    const fresh = await loadRemoteApprovals()
    expect(fresh.approvals).toEqual(old.approvals)
    expect(fresh.approvals).toHaveLength(1)
    expect(fresh.approvals[0]).not.toBe(old.approvals[0])
    expect(fresh.workspaces[0]).not.toBe(old.workspaces[0])
  } finally {
    release.resolve()
    pending.mockRestore()
  }
})

test('late old 401 leaves current generation and concurrent current reads intact', async () => {
  withApprovalsFixture(['apr_benign_generation'])
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const listSpy = spyOn(client, 'listWorkspaces').mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    throw refusal(401)
  })
  try {
    const oldRead = loadRemoteApprovals()
    const oldError = oldRead.catch((error) => error)
    await entered.promise
    failListWorkspaces = refusal(401)
    await expect(loadRemoteApprovals()).rejects.toThrow('Signed out')
    failListWorkspaces = undefined
    const [current, currentConcurrent] = await Promise.all([
      loadRemoteApprovals(),
      loadRemoteApprovals(),
    ])
    expect(current.approvals).toHaveLength(1)
    expect(currentConcurrent.approvals).toBe(current.approvals)
    expect(currentConcurrent.workspaces).toBe(current.workspaces)
    release.resolve()
    expect((await oldError).message).toBe('Signed out')
    const latest = await loadRemoteApprovals()
    expect(latest.approvals).toBe(current.approvals)
    expect(latest.workspaces).toBe(current.workspaces)
  } finally {
    release.resolve()
    listSpy.mockRestore()
  }
})
