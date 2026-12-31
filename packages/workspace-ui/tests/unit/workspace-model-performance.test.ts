// Regression bounds for the pure workspace model: large refreshes must classify each input once,
// parse each distinct activity timestamp once, order without per-comparison callbacks, and avoid
// rebuilding through whole-list filter/map/toSorted passes.
import { describe, expect, test } from 'bun:test'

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
  orderConversationsByActivity,
  projectReadState,
  projectWorkspaceNavigation,
  reconcileWorkspaceChannelSelection,
  type WorkspaceNavigation,
} from '../../src/workspace-model'

type Loose = Record<string, unknown>
const pad = (value: number, width = 4) => String(value).padStart(width, '0')

const TITLES = ['General', 'Alpha', 'Beta', 'Gamma', 'Design', 'Research', 'Operations']

function makeFixture(activityYear = 2050) {
  const projects: ProjectSummary[] = []
  for (let index = 0; index < 36; index += 1) {
    projects.push({
      accent: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      iconKey: `icon-${index % 9}`,
      id: `project-${pad(index)}`,
      lifecycleState: index >= 32 ? 'archived' : 'active',
      name: `${index % 7 === 0 ? 'Engineering' : index % 7 === 1 ? 'Marketing' : 'Project'} ${pad(index)}`,
      sortOrder: index % 11,
      sourceKind: 'manual',
      updatedAt: '2026-01-01T00:00:00.000Z',
      version: 1,
      visibility: 'workspace',
      workspaceId: 'workspace-1',
    })
  }
  const activeProjects = projects.filter((project) => project.lifecycleState === 'active')

  const channels: ChannelSummary[] = []
  for (let index = 0; index < 192; index += 1) {
    const project = activeProjects[index % activeProjects.length]!
    channels.push({
      createdAt: '2026-01-01T00:00:00.000Z',
      id: `project-channel-${pad(index)}`,
      isPrimaryProjectChannel: index % 6 === 0,
      kind: 'project',
      lifecycleState: index >= 180 ? 'archived' : 'active',
      participants: [],
      projectId: project.id,
      sortOrder: index % 6,
      title: `${TITLES[index % TITLES.length]} ${pad(index)}`,
      updatedAt: '2026-01-01T00:00:00.000Z',
      version: 1 + (index % 3),
      visibility: 'workspace',
      workspaceId: 'workspace-1',
    })
  }
  for (let index = 0; index < 160; index += 1) {
    channels.push({
      agentId: `agent-${pad(index % 48)}`,
      createdAt: '2026-01-01T00:00:00.000Z',
      id: `direct-${pad(index)}`,
      isPrimaryProjectChannel: false,
      kind: 'direct_agent',
      lifecycleState: index >= 148 ? 'archived' : 'active',
      participants: [],
      sortOrder: index % 4,
      title:
        index % 3 === 0
          ? 'Direct conversation'
          : `${TITLES[index % TITLES.length]} topic ${pad(index)}`,
      updatedAt: '2026-01-01T00:00:00.000Z',
      version: 1 + (index % 5),
      visibility: 'workspace',
      workspaceId: 'workspace-1',
    })
  }
  for (let index = 0; index < 100; index += 1) {
    channels.push({
      createdAt: '2026-01-01T00:00:00.000Z',
      id: `group-${pad(index)}`,
      isPrimaryProjectChannel: false,
      kind: 'group',
      lifecycleState: index >= 94 ? 'archived' : 'active',
      participants: [],
      sortOrder: index % 5,
      title: `${TITLES[index % TITLES.length]} group ${pad(index)}`,
      updatedAt: '2026-01-01T00:00:00.000Z',
      version: 1 + (index % 4),
      visibility: 'workspace',
      workspaceId: 'workspace-1',
    })
  }
  for (let index = 0; index < 24; index += 1) {
    channels.push({
      createdAt: '2026-01-01T00:00:00.000Z',
      id: `archived-${pad(index)}`,
      isPrimaryProjectChannel: false,
      kind: index % 2 === 0 ? 'project' : 'group',
      lifecycleState: 'archived',
      participants: [],
      ...(index % 2 === 0 ? { projectId: `project-${pad(index % 36)}` } : {}),
      sortOrder: 0,
      title: `Archived ${pad(index)}`,
      updatedAt: '2026-01-01T00:00:00.000Z',
      version: 1,
      visibility: 'workspace',
      workspaceId: 'workspace-1',
    })
  }

  const agents: AgentSummary[] = []
  for (let index = 0; index < 48; index += 1) {
    agents.push({
      createdAt: '2026-01-01T00:00:00.000Z',
      id: `agent-${pad(index)}`,
      isWorkspaceLead: index === 0,
      lifecycleState: 'active',
      name: `Agent ${pad(index)}`,
      presentationMetadata: {},
      profile: { id: 'engineer', state: 'available', version: '1' },
      updatedAt: '2026-01-01T00:00:00.000Z',
      workspaceId: 'workspace-1',
    })
  }

  const readStates: ChannelReadStateSummary[] = []
  const base = Date.UTC(activityYear, 0, 1)
  for (let index = 0; index < channels.length; index += 1) {
    const channel = channels[index]!
    const hasActivity = index % 17 !== 0
    readStates.push({
      channelId: channel.id,
      lastReadSequence: 0,
      ...(hasActivity
        ? {
            latestActivityAt: new Date(base + (index % 41) * 60_000).toISOString(),
          }
        : {}),
      latestTopLevelSequence: 0,
      manuallyUnread: index % 29 === 0,
      threads: [],
      threadUnreadCount: index % 11 === 0 ? 2 : 0,
      topLevelUnreadCount: index % 7 === 0 ? 1 : 0,
      unread: index % 7 === 0,
      workspaceId: 'workspace-1',
    })
  }

  const sessions: RoamSessionRow[] = []
  for (let index = 0; index < 120; index += 1) {
    const start = base + (index % 31) * 60_000 + ((index * 7) % 60) * 1000
    sessions.push({
      id: `session-${pad(index)}`,
      name: `Session ${pad(index)}`,
      parent: 'workspace-1',
      path: [],
      role: 'admin',
      main: 'main',
      status: 'idle',
      busy: 0,
      answeredAt: 0,
      madeAt: start - 300_000,
      touchedAt: start + (index % 5) * 120_000,
    } as unknown as RoamSessionRow)
  }
  return { projects, channels, agents, readStates, sessions }
}

/** The pre-optimization derivation, kept only as the correctness oracle for the large fixture. */
const referenceCompareChannels = (left: ChannelSummary, right: ChannelSummary) =>
  left.sortOrder - right.sortOrder ||
  left.title.localeCompare(right.title) ||
  left.id.localeCompare(right.id)

function referenceProjectWorkspaceNavigation(
  projects: readonly ProjectSummary[],
  channels: readonly ChannelSummary[]
): WorkspaceNavigation {
  const activeChannels = channels.filter(({ lifecycleState }) => lifecycleState === 'active')
  const channelsByProject = new Map<string, ChannelSummary[]>()
  for (const channel of activeChannels) {
    if (channel.kind !== 'project' || !channel.projectId) continue
    const list = channelsByProject.get(channel.projectId)
    if (list) list.push(channel)
    else channelsByProject.set(channel.projectId, [channel])
  }
  const projectItems = [...projects]
    .filter(({ lifecycleState }) => lifecycleState === 'active')
    .toSorted(
      (left, right) =>
        left.sortOrder - right.sortOrder ||
        left.name.localeCompare(right.name) ||
        left.id.localeCompare(right.id)
    )
    .map((project) => {
      const projectChannels = (channelsByProject.get(project.id) ?? []).toSorted(
        referenceCompareChannels
      )
      const primaryChannel = projectChannels.find(
        ({ isPrimaryProjectChannel }) => isPrimaryProjectChannel
      )
      return Object.freeze({
        ...(primaryChannel ? { primaryChannel } : {}),
        project,
        ...(primaryChannel || projectChannels[0]
          ? { selectionChannelId: (primaryChannel ?? projectChannels[0])!.id }
          : {}),
        visibleChannels: Object.freeze(projectChannels.length > 1 ? projectChannels : []),
      })
    })
  return Object.freeze({
    directAgentChannels: Object.freeze(
      activeChannels
        .filter(({ kind }) => kind === 'direct_agent')
        .toSorted(referenceCompareChannels)
    ),
    groupChannels: Object.freeze(
      activeChannels.filter(({ kind }) => kind === 'group').toSorted(referenceCompareChannels)
    ),
    projects: Object.freeze(projectItems),
  })
}

const referenceOrder = (
  channels: readonly ChannelSummary[],
  readState: ReadonlyMap<string, Pick<ChannelReadStateSummary, 'latestActivityAt'>>,
  rank: (channel: ChannelSummary) => number = () => 0
) =>
  channels.toSorted(
    (left, right) =>
      rank(left) - rank(right) ||
      (Date.parse(readState.get(right.id)?.latestActivityAt ?? '') || 0) -
        (Date.parse(readState.get(left.id)?.latestActivityAt ?? '') || 0)
  )

const referenceListedRow = (channel: ChannelSummary) => ({
  kind: 'channel' as const,
  id: channel.id,
  channel,
})

function referenceListed(
  ordered: ReturnType<typeof agentViewConversations>,
  sessions: readonly RoamSessionRow[],
  agents: readonly Pick<AgentSummary, 'id' | 'isWorkspaceLead'>[],
  readState: ReadonlyMap<string, Pick<ChannelReadStateSummary, 'latestActivityAt'>>
) {
  const lead = new Set(agents.filter((agent) => agent.isWorkspaceLead).map(({ id }) => id))
  const others = [
    ...ordered.direct
      .filter(({ agentId }) => !lead.has(agentId ?? ''))
      .map((channel) => ({
        at: Date.parse(readState.get(channel.id)?.latestActivityAt ?? '') || 0,
        listed: referenceListedRow(channel),
      })),
    ...sessions.map((session) => ({
      at: Math.max(session.touchedAt, session.madeAt),
      listed: { kind: 'local' as const, id: session.id, session },
    })),
  ].toSorted((left, right) => right.at - left.at)
  return [
    ...ordered.direct.filter(({ agentId }) => lead.has(agentId ?? '')).map(referenceListedRow),
    ...others.map(({ listed }) => listed),
    ...ordered.group.map(referenceListedRow),
  ]
}

const listedKeys = (listed: ReturnType<typeof listedConversations>) =>
  listed.map((entry) => `${entry.kind}:${entry.id}`)

const navShape = (navigation: WorkspaceNavigation) => ({
  directAgentChannels: navigation.directAgentChannels.map(({ id }) => id),
  groupChannels: navigation.groupChannels.map(({ id }) => id),
  projects: navigation.projects.map((item) => ({
    primaryChannelId: item.primaryChannel?.id,
    projectId: item.project.id,
    selectionChannelId: item.selectionChannelId,
    visibleChannelIds: item.visibleChannels.map(({ id }) => id),
  })),
})

const referenceSelection = (input: {
  channels: readonly ChannelSummary[] | undefined
  explicitSelection: string | null
  navigation: WorkspaceNavigation
  selectedChannelId: string | null
}) => {
  if (!input.channels) return { action: 'wait' }
  if (input.selectedChannelId && input.channels.some(({ id }) => id === input.selectedChannelId)) {
    return {
      action: 'preserve',
      clearExplicitSelection: input.explicitSelection === input.selectedChannelId,
    }
  }
  if (input.selectedChannelId && input.selectedChannelId === input.explicitSelection) {
    return { action: 'preserve', clearExplicitSelection: false }
  }
  const firstProject = input.navigation.projects.find(
    ({ selectionChannelId }) => selectionChannelId
  )
  const channelId =
    firstProject?.selectionChannelId ??
    input.navigation.directAgentChannels[0]?.id ??
    input.navigation.groupChannels[0]?.id
  return channelId
    ? { action: 'select', channelId, projectId: firstProject?.project.id ?? null }
    : input.selectedChannelId
      ? { action: 'clear' }
      : { action: 'wait' }
}

const bumpCount = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1)

describe('workspace model equivalence and operation bounds', () => {
  test('matches the previous derivation across build, refresh, channel and agent updates', () => {
    const fixture = makeFixture(2050)
    const { projects, channels, agents, readStates, sessions } = fixture

    const nav = projectWorkspaceNavigation(projects, channels)
    const referenceNav = referenceProjectWorkspaceNavigation(projects, channels)
    expect(navShape(nav)).toEqual(navShape(referenceNav))
    expect(nav.directAgentChannels).toEqual(referenceNav.directAgentChannels)
    expect(nav.groupChannels).toEqual(referenceNav.groupChannels)
    expect(nav.projects.map(({ project }) => project)).toEqual(
      referenceNav.projects.map(({ project }) => project)
    )

    const projection = projectReadState(readStates)
    const ordered = agentViewConversations(nav, agents, readStates, projection.byChannel)
    const referenceOrdered = {
      direct: referenceOrder(nav.directAgentChannels, projection.byChannel, (channel) =>
        agents.some((agent) => agent.isWorkspaceLead && agent.id === channel.agentId) ? 0 : 1
      ),
      group: referenceOrder(nav.groupChannels, projection.byChannel),
    }
    expect(ordered.direct.map(({ id }) => id)).toEqual(referenceOrdered.direct.map(({ id }) => id))
    expect(ordered.group.map(({ id }) => id)).toEqual(referenceOrdered.group.map(({ id }) => id))

    const listed = listedConversations(ordered, sessions, agents, readStates, projection.byChannel)
    expect(listedKeys(listed)).toEqual(
      listedKeys(referenceListed(ordered, sessions, agents, projection.byChannel))
    )

    // Unchanged refresh: same values in fresh rows and arrays.
    const refreshed = {
      projects: projects.map((row) => ({ ...row })),
      channels: channels.map((row) => ({ ...row })),
      agents: agents.map((row) => ({ ...row })),
      readStates: readStates.map((row) => ({ ...row })),
      sessions: sessions.map((row) => ({ ...row })),
    }
    const refreshedNav = projectWorkspaceNavigation(refreshed.projects, refreshed.channels)
    const refreshedProjection = projectReadState(refreshed.readStates)
    const refreshedOrdered = agentViewConversations(
      refreshedNav,
      refreshed.agents,
      refreshed.readStates,
      refreshedProjection.byChannel
    )
    const refreshedListed = listedConversations(
      refreshedOrdered,
      refreshed.sessions,
      refreshed.agents,
      refreshed.readStates,
      refreshedProjection.byChannel
    )
    expect(navShape(refreshedNav)).toEqual(navShape(nav))
    expect(listedKeys(refreshedListed)).toEqual(listedKeys(listed))

    // Channel update: rename and reorder one direct conversation, archive one group.
    const updatedChannels = channels.map((row) => ({ ...row }))
    const directIndex = updatedChannels.findIndex(({ id }) => id === 'direct-0005')
    updatedChannels[directIndex] = {
      ...updatedChannels[directIndex]!,
      sortOrder: 99,
      title: 'Renamed topic',
      version: updatedChannels[directIndex]!.version + 1,
    }
    const groupIndex = updatedChannels.findIndex(({ id }) => id === 'group-0004')
    updatedChannels[groupIndex] = {
      ...updatedChannels[groupIndex]!,
      lifecycleState: 'archived',
      version: updatedChannels[groupIndex]!.version + 1,
    }
    const updatedNav = projectWorkspaceNavigation(projects, updatedChannels)
    const updatedReferenceNav = referenceProjectWorkspaceNavigation(projects, updatedChannels)
    expect(navShape(updatedNav)).toEqual(navShape(updatedReferenceNav))

    // Activity update: one newer read-state record changes direct and merged order.
    const updatedReadStates = readStates.map((row) => ({ ...row }))
    const stateIndex = updatedReadStates.findIndex(({ channelId }) => channelId === 'direct-0005')
    updatedReadStates[stateIndex] = {
      ...updatedReadStates[stateIndex]!,
      latestActivityAt: new Date(Date.UTC(2051, 0, 1)).toISOString(),
    }
    const updatedProjection = projectReadState(updatedReadStates)
    const updatedOrdered = agentViewConversations(
      updatedNav,
      agents,
      updatedReadStates,
      updatedProjection.byChannel
    )
    const updatedReferenceDirect = referenceOrder(
      updatedNav.directAgentChannels,
      updatedProjection.byChannel,
      (channel) =>
        agents.some((agent) => agent.isWorkspaceLead && agent.id === channel.agentId) ? 0 : 1
    )
    expect(updatedOrdered.direct.map(({ id }) => id)).toEqual(
      updatedReferenceDirect.map(({ id }) => id)
    )
    expect(
      listedKeys(
        listedConversations(
          updatedOrdered,
          sessions,
          agents,
          updatedReadStates,
          updatedProjection.byChannel
        )
      )
    ).toEqual(
      listedKeys(
        referenceListed(
          { direct: updatedReferenceDirect, group: updatedOrdered.group },
          sessions,
          agents,
          updatedProjection.byChannel
        )
      )
    )

    // Agent update: the workspace lead flag moves to another Agent.
    const updatedAgents = agents.map((agent) => ({ ...agent }))
    updatedAgents[0] = { ...updatedAgents[0]!, isWorkspaceLead: false }
    updatedAgents[3] = { ...updatedAgents[3]!, isWorkspaceLead: true }
    const agentOrdered = agentViewConversations(
      updatedNav,
      updatedAgents,
      updatedReadStates,
      updatedProjection.byChannel
    )
    const referenceAgentDirect = referenceOrder(
      updatedNav.directAgentChannels,
      updatedProjection.byChannel,
      (channel) =>
        updatedAgents.some((agent) => agent.isWorkspaceLead && agent.id === channel.agentId) ? 0 : 1
    )
    expect(agentOrdered.direct.map(({ id }) => id)).toEqual(
      referenceAgentDirect.map(({ id }) => id)
    )
    expect(
      listedKeys(
        listedConversations(
          agentOrdered,
          sessions,
          updatedAgents,
          updatedReadStates,
          updatedProjection.byChannel
        )
      )
    ).toEqual(
      listedKeys(
        referenceListed(
          { direct: referenceAgentDirect, group: agentOrdered.group },
          sessions,
          updatedAgents,
          updatedProjection.byChannel
        )
      )
    )

    // Selection decisions preserve identical outcomes.
    const selections = [
      { channels, explicitSelection: null, navigation: nav, selectedChannelId: 'direct-0005' },
      { channels, explicitSelection: null, navigation: nav, selectedChannelId: 'group-0099' },
      { channels, explicitSelection: null, navigation: nav, selectedChannelId: 'missing' },
      { channels: undefined, explicitSelection: null, navigation: nav, selectedChannelId: 'x' },
      { channels: [], explicitSelection: null, navigation: nav, selectedChannelId: 'missing' },
      { channels, explicitSelection: 'fresh', navigation: nav, selectedChannelId: 'fresh' },
    ]
    for (const input of selections) {
      expect(reconcileWorkspaceChannelSelection(input)).toEqual(referenceSelection(input))
    }
  })

  test('a large refresh scans inputs once, skips whole-list filter/map/toSorted and parses timestamps once', () => {
    const fixture = makeFixture(2061)
    const counts = {
      arrayIndexReads: new Map<string, number>(),
      arrayLengthReads: new Map<string, number>(),
      propertyReads: new Map<string, number>(),
      parses: 0,
      arrayCalls: new Map<string, number>(),
      sortContexts: [] as unknown[],
    }
    let active = false
    const trackArray = <T extends Loose>(name: string, rows: T[]) =>
      new Proxy(rows, {
        get(target, property, receiver) {
          if (active) {
            if (typeof property === 'string' && /^\d+$/.test(property))
              bumpCount(counts.arrayIndexReads, name)
            else if (property === 'length') bumpCount(counts.arrayLengthReads, name)
          }
          return Reflect.get(target, property, receiver)
        },
      }) as unknown as T[]
    const trackRows = <T extends Loose>(name: string, rows: T[]) =>
      rows.map(
        (row) =>
          new Proxy(row, {
            get(target, property, receiver) {
              if (active) bumpCount(counts.propertyReads, `${name}.${String(property)}`)
              return Reflect.get(target, property, receiver)
            },
          }) as T
      )

    const projects = trackArray(
      'projects',
      trackRows('project', fixture.projects as unknown as Loose[])
    ) as unknown as ProjectSummary[]
    const channels = trackArray(
      'channels',
      trackRows('channel', fixture.channels as unknown as Loose[])
    ) as unknown as ChannelSummary[]
    const agents = trackArray(
      'agents',
      trackRows('agent', fixture.agents as unknown as Loose[])
    ) as unknown as AgentSummary[]
    const readStates = trackArray(
      'readStates',
      trackRows('state', fixture.readStates as unknown as Loose[])
    ) as unknown as ChannelReadStateSummary[]
    const sessions = trackArray(
      'sessions',
      trackRows('session', fixture.sessions as unknown as Loose[])
    ) as unknown as RoamSessionRow[]

    const originalMethods = new Map<string, unknown>()
    const trackedMethods = ['filter', 'map', 'toSorted', 'sort', 'some', 'find', 'slice', 'concat']
    for (const name of trackedMethods) {
      const original = (Array.prototype as unknown as Loose)[name]
      originalMethods.set(name, original)
      ;(Array.prototype as unknown as Loose)[name] = function (this: unknown, ...args: unknown[]) {
        if (active) {
          bumpCount(counts.arrayCalls, name)
          if (name === 'sort') {
            counts.sortContexts.push(this)
            const compare = args[0]
            if (typeof compare === 'function') {
              args[0] = (left: unknown, right: unknown) => compare(left, right)
            }
          }
        }
        return (original as (...values: unknown[]) => unknown).apply(this, args)
      }
    }
    const originalParse = Date.parse
    Date.parse = ((...args: Parameters<typeof Date.parse>) => {
      if (active) counts.parses += 1
      return originalParse(...args)
    }) as typeof Date.parse

    const resetCounts = () => {
      counts.arrayIndexReads.clear()
      counts.arrayLengthReads.clear()
      counts.propertyReads.clear()
      counts.parses = 0
      counts.arrayCalls.clear()
      counts.sortContexts.length = 0
    }

    let nav!: WorkspaceNavigation
    let projection!: ReturnType<typeof projectReadState>
    let ordered!: ReturnType<typeof agentViewConversations>
    let decision!: ReturnType<typeof reconcileWorkspaceChannelSelection>
    const displayed = new Set(
      fixture.channels
        .filter((channel) => channel.lifecycleState === 'active')
        .filter((channel) => channel.kind === 'direct_agent' || channel.kind === 'group')
        .map(({ id }) => id)
    )
    const displayedTimestamps = new Set(
      fixture.readStates
        .filter((state) => displayed.has(state.channelId) && state.latestActivityAt)
        .map(({ latestActivityAt }) => latestActivityAt)
    )

    try {
      // Build pipeline.
      active = true
      nav = projectWorkspaceNavigation(projects, channels)
      projection = projectReadState(readStates)
      ordered = agentViewConversations(nav, agents, readStates, projection.byChannel)
      listedConversations(ordered, sessions, agents, readStates, projection.byChannel)
      active = false

      expect(counts.arrayIndexReads.get('channels')).toBe(fixture.channels.length)
      expect(counts.arrayLengthReads.get('channels')).toBe(1)
      expect(counts.arrayIndexReads.get('projects')).toBe(fixture.projects.length)
      expect(counts.arrayLengthReads.get('projects')).toBe(1)
      expect(counts.arrayIndexReads.get('readStates')).toBeLessThanOrEqual(
        fixture.readStates.length
      )
      expect(counts.arrayIndexReads.get('sessions')).toBeLessThanOrEqual(fixture.sessions.length)
      expect(counts.arrayIndexReads.get('agents')).toBeLessThanOrEqual(2 * fixture.agents.length)
      // Classification reads each channel's lifecycle and kind once; sorting never reads input
      // array order again.
      expect(counts.propertyReads.get('channel.lifecycleState')).toBe(fixture.channels.length)
      expect(counts.propertyReads.get('channel.kind')).toBeLessThanOrEqual(fixture.channels.length)
      expect(counts.propertyReads.get('project.lifecycleState')).toBe(fixture.projects.length)
      // Each distinct displayed timestamp parses once, even across fresh equal records; quiet
      // channels and project channels are not parsed here.
      expect(counts.parses).toBe(displayedTimestamps.size)
      expect(counts.parses).toBeLessThan(displayed.size)
      for (const name of ['filter', 'map', 'toSorted'])
        expect(counts.arrayCalls.get(name)).toBeUndefined()
      expect(counts.arrayCalls.get('some')).toBeUndefined()
      expect(counts.arrayCalls.get('find')).toBeUndefined()
      expect(counts.arrayCalls.get('slice')).toBeUndefined()
      expect(counts.arrayCalls.get('concat')).toBeUndefined()
      const activeProjectCount = fixture.projects.filter(
        (project) => project.lifecycleState === 'active'
      ).length
      expect(counts.arrayCalls.get('sort')).toBeLessThanOrEqual(activeProjectCount + 7)
      const inputs = [projects, channels, agents, readStates, sessions]
      for (const context of counts.sortContexts) expect(inputs).not.toContain(context)

      // Unchanged refresh with fresh equal records parses nothing and scans each input once.
      const refreshed = {
        projects: fixture.projects.map((row) => ({ ...row })),
        channels: fixture.channels.map((row) => ({ ...row })),
        agents: fixture.agents.map((row) => ({ ...row })),
        readStates: fixture.readStates.map((row) => ({ ...row })),
        sessions: fixture.sessions.map((row) => ({ ...row })),
      }
      const freshReadStates = trackArray(
        'freshReadStates',
        trackRows('freshState', refreshed.readStates as unknown as Loose[])
      ) as unknown as ChannelReadStateSummary[]
      const freshChannels = trackArray(
        'freshChannels',
        trackRows('freshChannel', refreshed.channels as unknown as Loose[])
      ) as unknown as ChannelSummary[]
      const freshProjects = trackArray(
        'freshProjects',
        trackRows('freshProject', refreshed.projects as unknown as Loose[])
      ) as unknown as ProjectSummary[]
      resetCounts()
      active = true
      const refreshedNav = projectWorkspaceNavigation(freshProjects, freshChannels)
      const refreshedProjection = projectReadState(freshReadStates)
      const refreshedOrdered = agentViewConversations(
        refreshedNav,
        agents,
        freshReadStates,
        refreshedProjection.byChannel
      )
      listedConversations(
        refreshedOrdered,
        sessions,
        agents,
        freshReadStates,
        refreshedProjection.byChannel
      )
      active = false
      expect(counts.parses).toBe(0)
      expect(counts.arrayIndexReads.get('freshChannels')).toBe(fixture.channels.length)
      expect(counts.arrayIndexReads.get('freshProjects')).toBe(fixture.projects.length)
      expect(counts.arrayCalls.get('filter')).toBeUndefined()
      expect(counts.arrayCalls.get('map')).toBeUndefined()
      expect(counts.arrayCalls.get('toSorted')).toBeUndefined()

      // Standalone ordering computes rank once per row rather than once per comparison.
      let rankCalls = 0
      resetCounts()
      active = true
      const ranked = orderConversationsByActivity(
        [...nav.directAgentChannels, ...nav.groupChannels],
        projection.byChannel,
        () => {
          rankCalls += 1
          return 0
        }
      )
      active = false
      expect(ranked).toHaveLength(nav.directAgentChannels.length + nav.groupChannels.length)
      expect(rankCalls).toBe(ranked.length)

      // Selection scans channel IDs at most once, stopping at the selected row.
      const trackedForSelection = trackArray(
        'selectionChannels',
        trackRows('selectionChannel', fixture.channels as unknown as Loose[])
      ) as unknown as ChannelSummary[]
      resetCounts()
      active = true
      decision = reconcileWorkspaceChannelSelection({
        channels: trackedForSelection,
        explicitSelection: null,
        navigation: nav,
        selectedChannelId: 'direct-0005',
      })
      active = false
      expect(decision.action).toBe('preserve')
      expect(counts.arrayIndexReads.get('selectionChannels')).toBeLessThan(fixture.channels.length)
      expect(counts.arrayCalls.get('some')).toBeUndefined()
      expect(counts.arrayCalls.get('find')).toBeUndefined()

      // A stale selection scans the list once and picks the first project selection.
      resetCounts()
      active = true
      decision = reconcileWorkspaceChannelSelection({
        channels: trackedForSelection,
        explicitSelection: null,
        navigation: nav,
        selectedChannelId: 'removed-channel',
      })
      active = false
      expect(decision.action).toBe('select')
      expect(counts.arrayIndexReads.get('selectionChannels')).toBe(fixture.channels.length)
      expect(counts.arrayCalls.get('some')).toBeUndefined()

      // Channel update shares row objects; only the replaced rows add no extra scans or parses.
      const updatedChannels = fixture.channels.map((row) => row)
      const changedIndex = updatedChannels.findIndex(({ id }) => id === 'direct-0005')
      updatedChannels[changedIndex] = {
        ...updatedChannels[changedIndex]!,
        title: 'Renamed topic',
        version: updatedChannels[changedIndex]!.version + 1,
      }
      const updateTracked = trackArray(
        'updateChannels',
        trackRows('updateChannel', updatedChannels as unknown as Loose[])
      ) as unknown as ChannelSummary[]
      resetCounts()
      active = true
      const updateNav = projectWorkspaceNavigation(projects, updateTracked)
      const updateOrdered = agentViewConversations(
        updateNav,
        agents,
        readStates,
        projection.byChannel
      )
      listedConversations(updateOrdered, sessions, agents, readStates, projection.byChannel)
      active = false
      expect(counts.arrayIndexReads.get('updateChannels')).toBe(fixture.channels.length)
      expect(counts.parses).toBe(0)
      expect(counts.arrayCalls.get('filter')).toBeUndefined()
      expect(counts.arrayCalls.get('map')).toBeUndefined()
      expect(counts.arrayCalls.get('toSorted')).toBeUndefined()

      // Agent update reads the Agent list once per projection pass and parses no timestamps.
      const updatedAgents = fixture.agents.map((row) => ({ ...row }))
      updatedAgents[2] = { ...updatedAgents[2]!, isWorkspaceLead: true, name: 'Second lead' }
      const agentTracked = trackArray(
        'updateAgents',
        trackRows('updateAgent', updatedAgents as unknown as Loose[])
      ) as unknown as AgentSummary[]
      resetCounts()
      active = true
      const updateAgentOrder = agentViewConversations(
        updateNav,
        agentTracked,
        readStates,
        projection.byChannel
      )
      listedConversations(
        updateAgentOrder,
        sessions,
        agentTracked,
        readStates,
        projection.byChannel
      )
      active = false
      expect(counts.parses).toBe(0)
      expect(counts.arrayIndexReads.get('updateAgents')).toBeLessThanOrEqual(
        2 * fixture.agents.length
      )
      expect(counts.arrayCalls.get('filter')).toBeUndefined()
      expect(counts.arrayCalls.get('map')).toBeUndefined()
      expect(counts.arrayCalls.get('toSorted')).toBeUndefined()
    } finally {
      active = false
      for (const name of trackedMethods) {
        ;(Array.prototype as unknown as Loose)[name] = originalMethods.get(name)
      }
      Date.parse = originalParse
    }
  })
})
