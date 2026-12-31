import { describe, expect, spyOn, test } from 'bun:test'

import type {
  AgentSummary,
  ChannelReadStateSummary,
  ChannelSummary,
  ProjectSummary,
} from '@adea-ai/types'
import type { RoamSessionRow } from '@adea-ai/types/roam/sessions'

import {
  agentViewConversations,
  listedConversations,
  neighbourConversation,
  orderConversationsByActivity,
  projectReadState,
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

const activityState = (
  channelId: string,
  minute?: number,
  extra: Partial<ChannelReadStateSummary> = {}
): ChannelReadStateSummary => ({
  channelId,
  lastReadSequence: 0,
  ...(minute === undefined
    ? {}
    : { latestActivityAt: new Date(Date.UTC(2026, 2, 1, 0, minute)).toISOString() }),
  latestTopLevelSequence: 0,
  manuallyUnread: false,
  threadUnreadCount: 0,
  threads: [],
  topLevelUnreadCount: 0,
  unread: false,
  workspaceId: 'workspace-1',
  ...extra,
})
const sessionAt = (id: string, minute: number): RoamSessionRow =>
  ({
    id,
    name: id,
    parent: 'workspace-1',
    path: [],
    role: 'admin',
    main: 'main',
    status: 'idle',
    busy: 0,
    answeredAt: 0,
    madeAt: 0,
    touchedAt: Date.UTC(2026, 2, 1, 0, minute),
  }) as RoamSessionRow
const listedIds = (listed: ReturnType<typeof listedConversations>) =>
  listed.map((entry) => `${entry.kind}:${entry.id}`)

const leadAgent = { id: 'lead', isWorkspaceLead: true } as unknown as AgentSummary
const otherAgent = { id: 'other', isWorkspaceLead: false } as unknown as AgentSummary
const agents = [leadAgent, otherAgent]

describe('Agent view conversation list projection', () => {
  const direct = [
    channel('lead-old', 'direct_agent', { agentId: 'lead' }),
    channel('other-new', 'direct_agent', { agentId: 'other' }),
    channel('lead-new', 'direct_agent', { agentId: 'lead' }),
    channel('other-tie', 'direct_agent', { agentId: 'other' }),
  ]
  const groups = [
    channel('group-new', 'group'),
    channel('group-tie', 'group'),
    channel('group-quiet', 'group'),
  ]
  const sessions = [
    sessionAt('session-tie', 20),
    sessionAt('session-new', 25),
    sessionAt('session-old', 5),
  ]
  const readState = [
    activityState('lead-old', 10),
    activityState('other-new', 40),
    activityState('lead-new', 50),
    activityState('other-tie', 20),
    activityState('group-new', 30),
    activityState('group-tie', 20),
    activityState('project-newer', 99),
  ]
  const navigation = { directAgentChannels: direct, groupChannels: groups, projects: [] }

  test('keeps lead conversations first, merges others with local sessions by activity, then groups', () => {
    const projection = projectReadState(readState)
    const ordered = agentViewConversations(navigation, agents, readState, projection.byChannel)
    expect(ids(ordered.direct)).toEqual(['lead-new', 'lead-old', 'other-new', 'other-tie'])
    expect(ids(ordered.group)).toEqual(['group-new', 'group-tie', 'group-quiet'])

    // Ties keep the direct conversation before a local session, as the former server order did.
    const listed = listedConversations(ordered, sessions, agents, readState, projection.byChannel)
    expect(listedIds(listed)).toEqual([
      'channel:lead-new',
      'channel:lead-old',
      'channel:other-new',
      'local:session-new',
      'channel:other-tie',
      'local:session-tie',
      'local:session-old',
      'channel:group-new',
      'channel:group-tie',
      'channel:group-quiet',
    ])
  })

  test('the indexed projection and the read-state lookup produce the same order', () => {
    const projection = projectReadState(readState)
    const ordered = agentViewConversations(navigation, agents, readState, projection.byChannel)
    const listed = listedConversations(ordered, sessions, agents, readState, projection.byChannel)

    const defaultOrdered = agentViewConversations(navigation, agents, readState)
    const defaultListed = listedConversations(defaultOrdered, sessions, agents, readState)
    expect(ids(defaultOrdered.direct)).toEqual(ids(ordered.direct))
    expect(ids(defaultOrdered.group)).toEqual(ids(ordered.group))
    expect(listedIds(defaultListed)).toEqual(listedIds(listed))
  })

  test('summarizes unread state in one pass and reuses parsed activity across unchanged records', () => {
    expect(projectReadState([]).hasUnread).toBe(false)
    expect(projectReadState([activityState('a')]).hasUnread).toBe(false)
    expect(
      projectReadState([activityState('a', undefined, { threadUnreadCount: 1 })]).hasUnread
    ).toBe(true)
    expect(
      projectReadState([activityState('a', undefined, { manuallyUnread: true })]).hasUnread
    ).toBe(true)

    // A mutable entry timestamp is never served stale from the cache.
    const mutable = activityState('lead-new', 50)
    const withMutable = [...readState.filter((state) => state.channelId !== 'lead-new'), mutable]
    const first = agentViewConversations(
      navigation,
      agents,
      withMutable,
      projectReadState(withMutable).byChannel
    )
    expect(ids(first.direct)[0]).toBe('lead-new')
    mutable.latestActivityAt = new Date(Date.UTC(2026, 2, 1, 0, 1)).toISOString()
    const stale = agentViewConversations(
      navigation,
      agents,
      withMutable,
      projectReadState(withMutable).byChannel
    )
    expect(ids(stale.direct)[0]).toBe('lead-old')
  })

  test('a full update parses only displayed channel timestamps and does not map or filter whole lists', () => {
    // Fresh records with timestamps not seen by earlier tests, so no cache can hide a parse.
    const coldReadState = readState.map((state) =>
      state.latestActivityAt
        ? { ...state, latestActivityAt: state.latestActivityAt.replace(/\.000Z$/, '.123Z') }
        : { ...state }
    )
    const displayed = new Set([...direct, ...groups].map(({ id }) => id))
    const uniqueDisplayedTimestamps = new Set(
      coldReadState
        .filter((state) => displayed.has(state.channelId) && state.latestActivityAt)
        .map((state) => state.latestActivityAt)
    )
    const parse = spyOn(Date, 'parse')
    const toSorted = spyOn(Array.prototype, 'toSorted')
    const sort = spyOn(Array.prototype, 'sort')
    const map = spyOn(Array.prototype, 'map')
    const filter = spyOn(Array.prototype, 'filter')
    try {
      const projection = projectReadState(coldReadState)
      const ordered = agentViewConversations(
        navigation,
        agents,
        coldReadState,
        projection.byChannel
      )
      const listed = listedConversations(
        ordered,
        sessions,
        agents,
        coldReadState,
        projection.byChannel
      )
      // Every displayed timestamp string is parsed once; the project summary, the quiet group,
      // identical timestamps and the second pass over the list are skipped.
      expect(parse.mock.calls).toHaveLength(uniqueDisplayedTimestamps.size)
      expect(parse.mock.calls).toHaveLength(5)
      expect(toSorted).not.toHaveBeenCalled()
      expect(sort.mock.contexts).toHaveLength(3)
      expect((sort.mock.contexts[0] as unknown[]).length).toBe(direct.length)
      expect((sort.mock.contexts[1] as unknown[]).length).toBe(groups.length)
      expect((sort.mock.contexts[2] as unknown[]).length).toBe(2 + sessions.length)
      for (const array of [
        coldReadState,
        direct,
        groups,
        sessions,
        ordered.direct,
        ordered.group,
        listed,
      ]) {
        expect(map.mock.contexts).not.toContain(array)
        expect(filter.mock.contexts).not.toContain(array)
      }

      // A refetched top-level list whose records are unchanged parses nothing new.
      parse.mockClear()
      const nextReadState = [...coldReadState]
      const nextProjection = projectReadState(nextReadState)
      const nextOrdered = agentViewConversations(
        { directAgentChannels: [...direct], groupChannels: [...groups], projects: [] },
        agents,
        nextReadState,
        nextProjection.byChannel
      )
      const changedSessions = [...sessions]
      changedSessions[0] = { ...sessions[0]!, touchedAt: sessions[0]!.touchedAt + 3_600_000 }
      listedConversations(
        nextOrdered,
        changedSessions,
        agents,
        nextReadState,
        nextProjection.byChannel
      )
      expect(parse.mock.calls).toHaveLength(0)

      // One changed read-state record reparses only that record.
      const deltaReadState = [...coldReadState]
      deltaReadState[0] = {
        ...activityState('lead-old', 70),
        latestActivityAt: new Date(Date.UTC(2026, 2, 1, 0, 70, 0, 124)).toISOString(),
      }
      const deltaProjection = projectReadState(deltaReadState)
      const deltaOrdered = agentViewConversations(
        navigation,
        agents,
        deltaReadState,
        deltaProjection.byChannel
      )
      const deltaListed = listedConversations(
        deltaOrdered,
        sessions,
        agents,
        deltaReadState,
        deltaProjection.byChannel
      )
      expect(parse.mock.calls).toHaveLength(1)
      expect(listedIds(deltaListed)[0]).toBe('channel:lead-old')

      // A session-only update reuses the ordered conversations and parses no timestamps.
      parse.mockClear()
      toSorted.mockClear()
      sort.mockClear()
      const sessionOnly = listedConversations(
        deltaOrdered,
        changedSessions,
        agents,
        deltaReadState,
        deltaProjection.byChannel
      )
      expect(parse.mock.calls).toHaveLength(0)
      expect(toSorted.mock.calls).toHaveLength(0)
      expect(sort.mock.contexts).toHaveLength(1)
      expect((sort.mock.contexts[0] as unknown[]).length).toBe(2 + sessions.length)
      expect(listedIds(sessionOnly).slice(0, 3)).toEqual([
        'channel:lead-old',
        'channel:lead-new',
        'local:session-tie',
      ])
    } finally {
      parse.mockRestore()
      toSorted.mockRestore()
      sort.mockRestore()
      map.mockRestore()
      filter.mockRestore()
    }
  })
})
