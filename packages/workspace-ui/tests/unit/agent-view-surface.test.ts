import { describe, expect, test } from 'bun:test'
import type { ChannelSummary } from '@adea-ai/types'

import { agentChatChannel, conversationStranded } from '../../src/agent-view-surface'

const channel = (overrides: Partial<ChannelSummary> & { id: string }): ChannelSummary => ({
  createdAt: '2026-12-01T00:00:00.000Z',
  isPrimaryProjectChannel: false,
  kind: 'direct_agent',
  lifecycleState: 'active',
  participants: [],
  sortOrder: 0,
  title: 'Chat',
  updatedAt: '2026-12-01T00:00:00.000Z',
  version: 1,
  visibility: 'participants',
  workspaceId: 'workspace-1',
  ...overrides,
})

describe('conversation page', () => {
  const base = {
    surface: 'conversation' as const,
    newConversation: false,
    selectedChannelId: 'c1',
    openedChannelId: null,
    channelsLoaded: true,
    channels: [channel({ id: 'c1' })],
  }
  const project = channel({
    id: 'p1',
    kind: 'project',
    projectId: 'project-1',
    isPrimaryProjectChannel: true,
    title: 'adea',
  })

  test('shows only with a conversation open or one being started', () => {
    expect(conversationStranded(base)).toBe(false)
    expect(conversationStranded({ ...base, selectedChannelId: null })).toBe(true)
    expect(conversationStranded({ ...base, selectedChannelId: null, newConversation: true })).toBe(
      false
    )
    expect(conversationStranded({ ...base, surface: 'agents', selectedChannelId: null })).toBe(
      false
    )
  })

  test('a selected conversation that is no longer listed counts as none once the list loads', () => {
    expect(conversationStranded({ ...base, channels: [] })).toBe(true)
    expect(conversationStranded({ ...base, channels: [], channelsLoaded: false })).toBe(false)
    expect(
      conversationStranded({
        ...base,
        channels: [channel({ id: 'c1', lifecycleState: 'archived' })],
      })
    ).toBe(true)
  })

  test('group conversations count as open like direct ones', () => {
    expect(
      conversationStranded({ ...base, channels: [channel({ id: 'c1', kind: 'group' })] })
    ).toBe(false)
  })

  // Regression: on launch, restore or a workspace switch the workspace picks its first project's
  // conversation on its own. Agent view does not list project conversations, so the page showed an
  // empty "Start the adea conversation" screen with nothing selected in the sidebar.
  test('a project conversation the workspace picked on its own shows the Agents page', () => {
    const picked = { ...base, selectedChannelId: 'p1', channels: [project] }
    expect(conversationStranded(picked)).toBe(true)
    expect(conversationStranded({ ...picked, openedChannelId: 'c1' })).toBe(true)
  })

  test('a project conversation the person opened (search, link, task) stays open', () => {
    expect(
      conversationStranded({
        ...base,
        selectedChannelId: 'p1',
        openedChannelId: 'p1',
        channels: [project],
      })
    ).toBe(false)
  })
})

describe('Open chat on an Agent card', () => {
  test('goes to the Agent’s main conversation, not its newest topic', () => {
    const channels = [
      channel({ id: 'topic', agentId: 'agent-1', createdAt: '2026-11-01T00:00:00.000Z' }),
      channel({
        id: 'main',
        agentId: 'agent-1',
        title: 'Direct conversation',
        createdAt: '2026-11-02T00:00:00.000Z',
      }),
      channel({
        id: 'later-main',
        agentId: 'agent-1',
        title: 'Direct conversation',
        createdAt: '2026-11-03T00:00:00.000Z',
        updatedAt: '2026-12-02T00:00:00.000Z',
      }),
      channel({ id: 'new', agentId: 'agent-1', updatedAt: '2026-12-01T00:00:00.000Z' }),
      channel({ id: 'other', agentId: 'agent-2' }),
      channel({ id: 'gone', agentId: 'agent-1', lifecycleState: 'archived' }),
      channel({ id: 'group', kind: 'group', agentId: 'agent-1' }),
    ]
    expect(agentChatChannel(channels, 'agent-1')?.id).toBe('main')
  })

  test('without a main conversation, goes to the Agent’s oldest direct conversation', () => {
    const channels = [
      channel({ id: 'second', agentId: 'agent-1', createdAt: '2026-11-02T00:00:00.000Z' }),
      channel({ id: 'first', agentId: 'agent-1', createdAt: '2026-11-01T00:00:00.000Z' }),
    ]
    expect(agentChatChannel(channels, 'agent-1')?.id).toBe('first')
  })

  test('finds nothing when the Agent has no conversation yet', () => {
    expect(agentChatChannel([channel({ id: 'other', agentId: 'agent-2' })], 'agent-1')).toBe(
      undefined
    )
  })
})
