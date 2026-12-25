import { describe, it, mock } from 'bun:test'
import assert from 'node:assert/strict'
import { ApiClientError } from '@adea-ai/api-client'
import type { AgentSummary, ChannelReadStateSummary, ChannelSummary } from '@adea-ai/types'

const refusal = (status: number) =>
  new ApiClientError('Refused', status, { error: { code: 'refused', message: 'Refused' } } as never)
const client = {
  updateChannel: mock(
    async (_workspace: string, _channel: string, _input: unknown, version: number) => {
      if (version !== 7) throw refusal(412)
    }
  ),
  archiveChannel: mock(async (_workspace: string, _channel: string, _version: number) => {}),
  getChannel: mock(async () => ({ channel: channel('a', '2026-11-13T01:00:00Z', { version: 7 }) })),
  getReadState: mock(async () => ({
    readState: [{ channelId: 'a', latestTopLevelSequence: 12 }],
  })),
  setChannelReadState: mock(async () => {}),
}
void mock.module('../src/lib/remote-client', () => ({ remoteClient: () => client }))

const {
  deleteRemoteConversation,
  remoteAgents,
  remoteConversations,
  renameRemoteConversation,
  setRemoteConversationUnread,
} = await import('../src/lib/remote-chat')

function channel(
  id: string,
  updatedAt: string,
  extra: Partial<ChannelSummary> = {}
): ChannelSummary {
  return {
    createdAt: updatedAt,
    id,
    isPrimaryProjectChannel: false,
    kind: 'direct_agent',
    lifecycleState: 'active',
    participants: [],
    sortOrder: 0,
    title: `Chat ${id}`,
    updatedAt,
    version: 1,
    visibility: 'participants',
    workspaceId: 'wsp_1',
    ...extra,
  }
}

describe('remoteConversations', () => {
  it('lists active conversations across workspaces, most recent first', () => {
    const list = remoteConversations([
      {
        workspace: { id: 'wsp_1', name: 'Home' },
        channels: [
          channel('a', '2026-11-13T01:00:00Z'),
          channel('b', '2026-11-13T03:00:00Z', { lifecycleState: 'archived' }),
        ],
      },
      {
        workspace: { id: 'wsp_2', name: 'Adea' },
        channels: [channel('c', '2026-11-13T02:00:00Z', { kind: 'group', workspaceId: 'wsp_2' })],
      },
    ])
    assert.deepEqual(
      list.map((entry) => [entry.channelId, entry.workspaceName, entry.kind]),
      [
        ['c', 'Adea', 'group'],
        ['a', 'Home', 'direct_agent'],
      ]
    )
  })

  it('calls a one-to-one conversation by its agent, and keeps the title a rename starts from', () => {
    const [plain, named, unknown] = remoteConversations([
      {
        workspace: { id: 'wsp_1', name: 'Home' },
        agents: [{ id: 'octy', name: 'Octy' } as AgentSummary],
        channels: [
          channel('a', '2026-11-13T03:00:00Z', { agentId: 'octy', title: 'Direct conversation' }),
          channel('b', '2026-11-13T02:00:00Z', { agentId: 'octy', title: 'Release' }),
          channel('c', '2026-11-13T01:00:00Z', { agentId: 'gone', title: 'Old notes' }),
        ],
      },
    ])
    assert.deepEqual(
      [plain?.title, named?.title, unknown?.title],
      ['Octy', 'Octy · Release', 'Old notes']
    )
    assert.equal(named?.savedTitle, 'Release')
  })

  it('says which are unread, and reads as nothing unread without a read state', () => {
    const channels = [channel('a', '2026-11-13T01:00:00Z'), channel('b', '2026-11-13T02:00:00Z')]
    const readState = [{ channelId: 'a', unread: true } as ChannelReadStateSummary]
    const workspace = { id: 'wsp_1', name: 'Home' }
    const unread = (list: ReturnType<typeof remoteConversations>) =>
      list.filter((entry) => entry.unread).map((entry) => entry.channelId)
    assert.deepEqual(unread(remoteConversations([{ workspace, channels, readState }])), ['a'])
    assert.deepEqual(unread(remoteConversations([{ workspace, channels }])), [])
  })
})

const agent = (id: string, extra: Partial<AgentSummary> = {}) =>
  ({ id, name: id, lifecycleState: 'active', ...extra }) as AgentSummary

describe('remoteAgents', () => {
  it('puts the lead first with its conversation, and leaves out who cannot be talked to', () => {
    const list = remoteAgents(
      { id: 'wsp_1', name: 'Home' },
      [
        agent('scout'),
        agent('octy', { isWorkspaceLead: true }),
        agent('old', { lifecycleState: 'archived' }),
        agent('unlinked', { external: { state: 'revoked' } as AgentSummary['external'] }),
      ],
      [channel('a', '2026-11-13T01:00:00Z', { agentId: 'octy' })]
    )
    assert.deepEqual(
      list.map((entry) => [entry.agent.id, entry.channelId]),
      [
        ['octy', 'a'],
        ['scout', undefined],
      ]
    )
  })
})

describe('changing a conversation', () => {
  const [conversation] = remoteConversations([
    {
      workspace: { id: 'wsp_1', name: 'Home' },
      channels: [channel('a', '2026-11-13T01:00:00Z')],
    },
  ])

  it('renames at the version the server has when the list is behind', async () => {
    await renameRemoteConversation(conversation!, 'New name')
    assert.deepEqual(
      client.updateChannel.mock.calls.map((call) => call[3]),
      [1, 7]
    )
  })

  it('does not try again when the change is not allowed', async () => {
    client.archiveChannel.mockImplementation(async () => Promise.reject(refusal(403)))
    await assert.rejects(deleteRemoteConversation(conversation!))
    assert.equal(client.archiveChannel.mock.calls.length, 1)
  })

  it('marks read up to the newest message', async () => {
    await setRemoteConversationUnread(conversation!, false)
    assert.deepEqual(client.setChannelReadState.mock.calls.at(-1) as unknown[], [
      'wsp_1',
      'a',
      { action: 'read', lastReadSequence: 12 },
    ])
  })
})
