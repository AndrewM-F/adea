import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { ApiClientError } from '@adea-ai/api-client'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

const refusal = (status: number) =>
  new ApiClientError('Refused', status, { error: { code: 'refused', message: 'Refused' } } as never)
const requested = {
  kind: 'approval.requested',
  payload: {
    requestId: 'apr_1',
    prompt: 'Run it',
    effectDigest: `sha256:${'a'.repeat(64)}`,
    eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
  },
} as unknown as RuntimeEvent
const other = { kind: 'message.delta', payload: {} } as unknown as RuntimeEvent

type Member = { userId: string; role: string }
const members = mock(async (_workspace: string): Promise<{ members: Member[] }> => ({
  members: [{ userId: 'usr_me', role: 'owner' }],
}))

/** How many pages of events come before the request. */
let pagesBefore = 0
const channels = mock(async (_workspace: string) => [
  { id: 'chn_1', title: 'Launch', lifecycleState: 'active' },
])
const turns = mock(async (_workspace: string) => ({
  leadTurns: [{ state: 'awaiting_input', dispatchId: 'dsp_1', messageId: 'msg_1' }],
}))
const client = {
  listWorkspaces: async () => [
    { id: 'wsp_1', name: 'Home' },
    { id: 'wsp_2', name: 'Work' },
  ],
  listChannels: channels,
  getChannelLeadTurns: turns,
  listWorkspaceMembers: members,
  getLeadTurnStatus: async () => ({ leadTurn: { state: 'awaiting_input' } }),
  leadTurnEvents: () => ({
    events: async (afterSeq: number) => ({
      events: [afterSeq < pagesBefore ? other : requested],
      nextSeq: afterSeq + 1,
      complete: afterSeq >= pagesBefore,
    }),
  }),
}
void mock.module('../src/lib/remote-client', () => ({
  remoteClient: () => client,
  remoteUserId: async () => 'usr_me',
}))
void mock.module('../src/lib/remote-relay', () => ({
  connectRemoteWorkspace: async () => 'connected',
}))
const { loadRemoteApprovals } = await import('../src/lib/remote-approvals')

const allTurns = turns.getMockImplementation()!
const allChannels = channels.getMockImplementation()!
const allMembers = members.getMockImplementation()!
beforeEach(() => {
  pagesBefore = 0
  turns.mockImplementation(allTurns)
  channels.mockImplementation(allChannels)
  members.mockImplementation(allMembers)
})

describe('reading what waits for approval', () => {
  test('a request late in a long turn is found', async () => {
    pagesBefore = 60
    expect((await loadRemoteApprovals()).approvals).toHaveLength(2)
  })

  test('nothing waits only when every conversation answered', async () => {
    turns.mockImplementation(async (workspace) => {
      if (workspace === 'wsp_2') throw refusal(503)
      return { leadTurns: [] }
    })
    await expect(loadRemoteApprovals()).rejects.toThrow('Refused')
  })

  test('a workspace that fails leaves the requests of the others', async () => {
    channels.mockImplementation(async (workspace) => {
      if (workspace === 'wsp_2') throw refusal(503)
      return allChannels(workspace)
    })
    const { approvals } = await loadRemoteApprovals()
    expect(approvals.map(({ workspaceId }) => workspaceId)).toEqual(['wsp_1'])
  })

  test('a conversation deleted meanwhile holds nothing back', async () => {
    turns.mockImplementation(async () => {
      throw refusal(404)
    })
    expect((await loadRemoteApprovals()).approvals).toEqual([])
  })
  test('only what this person decides waits on them: in another’s workspace its owner does', async () => {
    members.mockImplementation(async (workspace) => ({
      members:
        workspace === 'wsp_2'
          ? [
              { userId: 'usr_boss', role: 'owner' },
              { userId: 'usr_me', role: 'admin' },
            ]
          : [{ userId: 'usr_me', role: 'owner' }],
    }))
    const { approvals, workspaces } = await loadRemoteApprovals()
    expect(approvals.map(({ workspaceId }) => workspaceId)).toEqual(['wsp_1'])
    expect(workspaces).toHaveLength(2)
  })

  test('members that cannot be read hide no request', async () => {
    members.mockImplementation(async () => {
      throw refusal(503)
    })
    expect((await loadRemoteApprovals()).approvals).toHaveLength(2)
  })
})
