import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { ApiClientError } from '@adea-ai/api-client'
import type { AgentSummary, ChannelSummary } from '@adea-ai/types'

const refusal = (status: number) =>
  new ApiClientError('Refused', status, { error: { code: 'refused', message: 'Refused' } } as never)
const lead = { id: 'octy', name: 'Octy', isWorkspaceLead: true, lifecycleState: 'active' }
const chat = (id: string) =>
  ({
    id,
    kind: 'direct_agent',
    agentId: 'octy',
    lifecycleState: 'active',
    title: 'Direct',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  }) as unknown as ChannelSummary

const client = {
  listWorkspaces: async () => [
    { id: 'wsp_1', name: 'Home' },
    { id: 'wsp_2', name: 'Work' },
  ],
  listAgents: mock(async (_workspace: string) => [lead] as unknown as AgentSummary[]),
  listChannels: mock(async (workspace: string) => [chat(`${workspace}-chat`)]),
  getReadState: mock(async (workspace: string) => ({
    readState: [{ channelId: `${workspace}-chat`, unreadCount: 2, manuallyUnread: true }],
  })),
  listMessages: mock(async (_workspace: string): Promise<unknown> => ({ messages: [] })),
}
let access: Record<string, string> = {}
const machines = mock(async (): Promise<unknown[]> => [])
void mock.module('../src/lib/remote-client', () => ({
  remoteClient: () => client,
  remoteUserId: async () => undefined,
}))
void mock.module('../src/lib/remote-relay', () => ({
  connectRemoteWorkspace: async ({ id }: { id: string }) => access[id] ?? 'connected',
}))
void mock.module('@adea-ai/workspace-ui/machine-relay', () => ({
  createAccountPeerLink: () => ({ machines }),
}))
const { loadRemoteBriefing, loadRemoteUsage } = await import('../src/lib/remote-home')
const { loadRemoteConversations } = await import('../src/lib/remote-chat')

beforeEach(() => {
  access = {}
})

describe('a read that failed is not an empty one', () => {
  test('the briefing', async () => {
    expect(await loadRemoteBriefing()).toEqual({ state: 'none' })
    client.listMessages.mockImplementation(async (workspace) => {
      if (workspace === 'wsp_1') throw refusal(503)
      return { messages: [] }
    })
    await expect(loadRemoteBriefing()).rejects.toThrow('Refused')
    access = { wsp_2: 'needs_approval' }
    expect(await loadRemoteBriefing()).toEqual({ state: 'locked' })
  })

  test('usage', async () => {
    expect(await loadRemoteUsage()).toEqual({ machines: [], locked: false })
    machines.mockImplementation(async () => Promise.reject(refusal(503)))
    await expect(loadRemoteUsage()).rejects.toThrow('Refused')
  })

  test('what a conversation list knew stays while a part of it fails', async () => {
    const before = await loadRemoteConversations()
    expect(before.map(({ title, unread }) => [title, unread])).toEqual([
      ['Octy · Direct', true],
      ['Octy · Direct', true],
    ])
    client.getReadState.mockImplementation(async () => Promise.reject(refusal(503)))
    client.listAgents.mockImplementation(async () => Promise.reject(refusal(503)))
    expect(await loadRemoteConversations()).toEqual(before)
  })
})
