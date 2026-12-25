import { describe, expect, test } from 'bun:test'

import type { AgentSummary, ChannelSummary, ProjectSummary } from '@adea-ai/types'

import {
  neighbourConversation,
  orderConversationsByActivity,
  projectWorkspaceNavigation,
  reconcileWorkspaceChannelSelection,
} from '../../src/workspace-model'
import { fuzzyMatcher, parseAgentMentions } from '../../src/workspace-text-match'

const project = (id: string, sortOrder: number): ProjectSummary => ({
  createdAt: '2026-01-01T00:00:00.000Z',
  iconKey: id,
  id,
  lifecycleState: 'active',
  name: id === 'engineering' ? 'Engineering' : 'Marketing',
  sortOrder,
  updatedAt: '2026-01-01T00:00:00.000Z',
  workspaceId: 'workspace-1',
})
const channel = (
  id: string,
  kind: ChannelSummary['kind'],
  options: Partial<ChannelSummary> = {}
): ChannelSummary => ({
  createdAt: '2026-01-01T00:00:00.000Z',
  id,
  isPrimaryProjectChannel: false,
  kind,
  lifecycleState: 'active',
  participants: [],
  sortOrder: 0,
  title: id,
  updatedAt: '2026-01-01T00:00:00.000Z',
  version: 1,
  visibility: 'workspace',
  workspaceId: 'workspace-1',
  ...options,
})

describe('conventional workspace projection', () => {
  test('makes Projects primary and hides a lone primary Channel label', () => {
    const navigation = projectWorkspaceNavigation(
      [project('marketing', 2), project('engineering', 1)],
      [
        channel('engineering-main', 'project', {
          isPrimaryProjectChannel: true,
          projectId: 'engineering',
        }),
        channel('marketing-main', 'project', {
          isPrimaryProjectChannel: true,
          projectId: 'marketing',
        }),
        channel('campaigns', 'project', { projectId: 'marketing', sortOrder: 1 }),
        channel('agent-dm', 'direct_agent', { agentId: 'agent-1' }),
        channel('group-1', 'group'),
      ]
    )

    expect(navigation.projects.map(({ project: summary }) => summary.id)).toEqual([
      'engineering',
      'marketing',
    ])
    expect(navigation.projects[0]?.visibleChannels).toEqual([])
    expect(navigation.projects[0]?.selectionChannelId).toBe('engineering-main')
    expect(navigation.projects[1]?.visibleChannels.map(({ id }) => id)).toEqual([
      'marketing-main',
      'campaigns',
    ])
    expect(navigation.directAgentChannels.map(({ id }) => id)).toEqual(['agent-dm'])
    expect(navigation.groupChannels.map(({ id }) => id)).toEqual(['group-1'])
  })

  test('preserves valid direct and group selections without issuing a channel change', () => {
    const channels = [
      channel('engineering-main', 'project', {
        isPrimaryProjectChannel: true,
        projectId: 'engineering',
      }),
      channel('agent-dm', 'direct_agent', { agentId: 'agent-1' }),
      channel('group-1', 'group'),
    ]
    const navigation = projectWorkspaceNavigation([project('engineering', 1)], channels)

    for (const selectedChannelId of ['agent-dm', 'group-1']) {
      expect(
        reconcileWorkspaceChannelSelection({
          channels,
          explicitSelection: null,
          navigation,
          selectedChannelId,
        })
      ).toEqual({ action: 'preserve', clearExplicitSelection: false })
    }
  })

  test('preserves a freshly created selection until it appears in the channel query', () => {
    const channels = [channel('agent-dm', 'direct_agent', { agentId: 'agent-1' })]
    const navigation = projectWorkspaceNavigation([], channels)

    expect(
      reconcileWorkspaceChannelSelection({
        channels,
        explicitSelection: 'new-group',
        navigation,
        selectedChannelId: 'new-group',
      })
    ).toEqual({ action: 'preserve', clearExplicitSelection: false })

    const refreshedChannels = [...channels, channel('new-group', 'group')]
    expect(
      reconcileWorkspaceChannelSelection({
        channels: refreshedChannels,
        explicitSelection: 'new-group',
        navigation: projectWorkspaceNavigation([], refreshedChannels),
        selectedChannelId: 'new-group',
      })
    ).toEqual({ action: 'preserve', clearExplicitSelection: true })
  })

  test('replaces a stale channel selection with the first available project selection', () => {
    const channels = [
      channel('engineering-main', 'project', {
        isPrimaryProjectChannel: true,
        projectId: 'engineering',
      }),
      channel('agent-dm', 'direct_agent', { agentId: 'agent-1' }),
    ]
    expect(
      reconcileWorkspaceChannelSelection({
        channels,
        explicitSelection: null,
        navigation: projectWorkspaceNavigation([project('engineering', 1)], channels),
        selectedChannelId: 'removed-channel',
      })
    ).toEqual({ action: 'select', channelId: 'engineering-main', projectId: 'engineering' })
  })

  test('distinguishes unavailable lists from settled empty lists', () => {
    const input = {
      explicitSelection: null,
      navigation: projectWorkspaceNavigation([], []),
      selectedChannelId: 'removed',
    }
    expect(reconcileWorkspaceChannelSelection({ ...input, channels: undefined })).toEqual({
      action: 'wait',
    })
    expect(reconcileWorkspaceChannelSelection({ ...input, channels: [] })).toEqual({
      action: 'clear',
    })
  })

  test('fuzzy-matches command palette destinations without changing navigation ownership', () => {
    expect(fuzzyMatcher('macr')('mark all conversations read')).toBe(true)
    expect(fuzzyMatcher('wset')('workspace settings')).toBe(true)
    expect(fuzzyMatcher('zz')('engineering')).toBe(false)
    // The same accent, typed as one code point and as two.
    expect(fuzzyMatcher('re\u0301sum')('r\u00e9sum\u00e9')).toBe(true)
  })

  test('maps typed Agent mentions onto canonical Agent principals', () => {
    const agent: AgentSummary = {
      createdAt: '2026-01-01T00:00:00.000Z',
      id: 'agent-1',
      lifecycleState: 'active',
      name: 'Ada Lovelace',
      presentationMetadata: {},
      profile: { id: 'engineer', state: 'available', version: '1' },
      updatedAt: '2026-01-01T00:00:00.000Z',
      workspaceId: 'workspace-1',
    }
    expect(parseAgentMentions('Please ask @Ada Lovelace and @unknown', [agent])).toEqual([
      { agentId: 'agent-1', kind: 'agent' },
    ])
  })

  test('a mention names only the Agent it spells, never one whose name it merely starts with', () => {
    const agents = ['Sam', 'Samantha', 'Octy', 'Octy Dev'].map(
      (name) => ({ id: name, name }) as AgentSummary
    )
    const named = (text: string) =>
      parseAgentMentions(text, agents).map((mention) => 'agentId' in mention && mention.agentId)
    expect(named('@Samantha please')).toEqual(['Samantha'])
    expect(named('@samantha and @SAM.')).toEqual(['Sam', 'Samantha'])
    expect(named('@Octy Dev, start')).toEqual(['Octy Dev'])
    expect(named('@Octy Develop it')).toEqual(['Octy'])
    expect(named('@Sampath or info@sam.dev')).toEqual([])
    expect(named('请@Octy看一下')).toEqual(['Octy'])
  })
})

const at = (latestActivityAt: string) => ({ latestActivityAt })
const ids = (channels: readonly ChannelSummary[]) => channels.map((entry) => entry.id)

describe('conversation order', () => {
  test('newest activity first, quiet and unknown conversations last in the given order', () => {
    const channels = [
      channel('quiet-a', 'group'),
      channel('old', 'group'),
      channel('new', 'group'),
      channel('quiet-b', 'direct_agent'),
    ]
    const state = new Map([
      ['old', at('2026-02-01T00:00:00.000Z')],
      ['new', at('2026-03-01T00:00:00.000Z')],
      ['quiet-a', {}],
    ])
    expect(ids(orderConversationsByActivity(channels, state))).toEqual([
      'new',
      'old',
      'quiet-a',
      'quiet-b',
    ])
  })

  test('a rank lifts a class above activity and the input is not modified', () => {
    const channels = [channel('busy', 'direct_agent'), channel('lead', 'direct_agent')]
    const state = new Map([['busy', at('2026-03-01T00:00:00.000Z')]])
    const lifted = orderConversationsByActivity(channels, state, (entry) =>
      entry.id === 'lead' ? 0 : 1
    )
    expect(ids(lifted)).toEqual(['lead', 'busy'])
    expect(ids(channels)).toEqual(['busy', 'lead'])
  })
})

describe('neighbourConversation', () => {
  const shown = ['one', 'two', 'three'].map((id) => channel(id, 'direct_agent'))

  test('moves one row at a time through the shown list and wraps at its ends', () => {
    expect(neighbourConversation(shown, 'one', 1)?.id).toBe('two')
    expect(neighbourConversation(shown, 'three', 1)?.id).toBe('one')
    expect(neighbourConversation(shown, 'one', -1)?.id).toBe('three')
  })

  test('starts at the near end when the open conversation is not in the list', () => {
    expect(neighbourConversation(shown, null, 1)?.id).toBe('one')
    expect(neighbourConversation(shown, 'a project conversation', -1)?.id).toBe('three')
    expect(neighbourConversation([], null, 1)).toBeUndefined()
  })
})
