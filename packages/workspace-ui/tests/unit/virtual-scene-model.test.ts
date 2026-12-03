import { describe, expect, test } from 'bun:test'
import type { ApiLeadTurnStatus } from '@adea-ai/api-client'
import { buildSceneGraph, layoutSceneGraph } from '@adea-ai/app-core/scene-graph'
import type { AgentSummary, ChannelSummary } from '@adea-ai/types'

import {
  focusedConversations,
  sceneRuntime,
  virtualSceneInput,
  type VirtualSceneSources,
} from '../../src/virtual-scene-model'
import {
  agentViewConversations,
  DEFAULT_DIRECT_TITLE,
  projectWorkspaceNavigation,
} from '../../src/workspace-model'

/**
 * Spatial/list synchronization (M26.06, #27): Virtual view and Agent view are two representations
 * of one workspace. These tests drive both from the same conversation list and the same navigation
 * selector the Agent view sidebar renders, and check they agree after creates, renames, archives,
 * replays and a clean reload.
 */
const WS = 'ws-1'

const agent = (id: string, name: string, lead = false) =>
  ({
    id,
    workspaceId: WS,
    name,
    isWorkspaceLead: lead,
    lifecycleState: 'active',
    profile: { id: `profile-${id}`, state: 'available', version: '1' },
    createdAt: '2026-10-01T00:00:00.000Z',
    presentationMetadata: {},
  }) as unknown as AgentSummary

const channel = (
  id: string,
  kind: ChannelSummary['kind'],
  title: string,
  extra: Partial<ChannelSummary> = {}
) =>
  ({
    id,
    workspaceId: WS,
    kind,
    title,
    lifecycleState: 'active',
    sortOrder: 0,
    version: 1,
    participants: [],
    ...extra,
  }) as unknown as ChannelSummary

const leadTurn = (intentId: string, state: ApiLeadTurnStatus['state']) =>
  ({
    intentId,
    state,
    availability: 'available',
    messageId: `msg-${intentId}`,
  }) as ApiLeadTurnStatus

const agents = [agent('a-octy', 'Octy', true), agent('a-writer', 'Writer')]
const baseChannels = [
  channel('c-octy', 'direct_agent', 'Octy', { agentId: 'a-octy' }),
  channel('c-writer', 'direct_agent', 'Writer', { agentId: 'a-writer' }),
  channel('c-launch', 'group', 'Launch'),
  channel('c-beta', 'group', 'Beta'),
]

function sources(
  channels: readonly ChannelSummary[],
  overrides: Partial<VirtualSceneSources> = {}
): VirtualSceneSources {
  return {
    workspace: { id: WS, name: 'Home', scene: 'home' },
    agents,
    navigation: projectWorkspaceNavigation([], channels),
    readState: [],
    machineChoice: undefined,
    leadTurns: new Map(),
    childJobs: new Map(),
    ...overrides,
  }
}

type ReadState = VirtualSceneSources['readState']

/** What the Agent view sidebar lists, in order: the same selector the sidebar renders from. */
const sidebarIds = (channels: readonly ChannelSummary[], readState: ReadState = []) => {
  const listed = agentViewConversations(projectWorkspaceNavigation([], channels), agents, readState)
  return [...listed.direct, ...listed.group].map(({ id }) => id)
}

const activity = (entries: Record<string, string>): ReadState =>
  Object.entries(entries).map(([channelId, latestActivityAt]) => ({ channelId, latestActivityAt }))

/** The conversation areas the map draws, in layout order (row by row). */
const mapIds = (input: ReturnType<typeof virtualSceneInput>) => {
  const graph = buildSceneGraph(input.snapshot)
  const layout = layoutSceneGraph(graph, { conversationOrder: input.conversationOrder })
  return [...layout.placements.values()]
    .filter((placement) => placement.kind === 'area' && placement.entityId !== 'workspace:ws-1')
    .toSorted((a, b) =>
      a.kind === 'area' && b.kind === 'area' ? a.rect.y - b.rect.y || a.rect.x - b.rect.x : 0
    )
    .map((placement) => placement.entityId.slice('conversation:'.length))
}

const sessionScene = (runtimeSessionId: string) =>
  buildSceneGraph(
    virtualSceneInput(
      sources(baseChannels, {
        leadTurns: new Map([['c-octy', [{ ...leadTurn('int-1', 'running'), runtimeSessionId }]]]),
      })
    ).snapshot
  )

const machine = (state: 'online' | 'offline') =>
  ({
    runtimeNodeId: 'n',
    deviceId: 'd',
    name: 'Desk',
    manager: true,
    state,
    lastSeenAt: null,
  }) as const

describe('Virtual view and Agent view list the same conversations (#24, #27)', () => {
  test('the map draws exactly the sidebar conversations, in the sidebar order', () => {
    expect(mapIds(virtualSceneInput(sources(baseChannels)))).toEqual(sidebarIds(baseChannels))
    expect(sidebarIds(baseChannels)).toEqual(['c-octy', 'c-writer', 'c-beta', 'c-launch'])
  })

  test('follows the sidebar as activity reorders it, with the lead first', () => {
    const readState = activity({
      'c-writer': '2026-11-07T10:00:00.000Z',
      'c-octy': '2026-11-01T10:00:00.000Z',
      'c-launch': '2026-11-07T09:00:00.000Z',
      'c-beta': '2026-11-02T09:00:00.000Z',
    })
    const input = virtualSceneInput(sources(baseChannels, { readState }))
    expect(sidebarIds(baseChannels, readState)).toEqual([
      'c-octy',
      'c-writer',
      'c-launch',
      'c-beta',
    ])
    expect(mapIds(input)).toEqual(sidebarIds(baseChannels, readState))

    // New activity in Beta moves it up in both views; identities stay the same.
    const later = activity({
      'c-writer': '2026-11-07T10:00:00.000Z',
      'c-octy': '2026-11-01T10:00:00.000Z',
      'c-launch': '2026-11-07T09:00:00.000Z',
      'c-beta': '2026-11-07T11:00:00.000Z',
    })
    const moved = virtualSceneInput(sources(baseChannels, { readState: later }))
    expect(mapIds(moved)).toEqual(['c-octy', 'c-writer', 'c-beta', 'c-launch'])
    expect([...buildSceneGraph(moved.snapshot).byId.keys()]).toEqual([
      ...buildSceneGraph(input.snapshot).byId.keys(),
    ])
  })

  test('names each area as the sidebar names its row', () => {
    const channels = [
      channel('c-octy', 'direct_agent', DEFAULT_DIRECT_TITLE, { agentId: 'a-octy' }),
      channel('c-writer', 'direct_agent', 'Release notes', { agentId: 'a-writer' }),
      channel('c-orphan', 'direct_agent', DEFAULT_DIRECT_TITLE, { agentId: 'a-gone' }),
      channel('c-launch', 'group', 'Launch'),
    ]
    const graph = buildSceneGraph(virtualSceneInput(sources(channels)).snapshot)
    const label = (id: string) => graph.byId.get(`conversation:${id}` as never)?.label
    expect(label('c-octy')).toBe('Octy')
    expect(label('c-writer')).toBe('Writer · Release notes')
    expect(label('c-orphan')).toBe('Agent')
    expect(label('c-launch')).toBe('Launch')
    // A renamed agent renames its area in place.
    const renamed = buildSceneGraph(
      virtualSceneInput(
        sources(channels, {
          agents: [agent('a-octy', 'Octavia', true), agent('a-writer', 'Writer')],
        })
      ).snapshot
    )
    expect(renamed.byId.get('conversation:c-octy' as never)?.label).toBe('Octavia')
    expect(renamed.byId.get('conversation:c-octy' as never)?.id).toBe('conversation:c-octy')
  })

  test('create, rename and archive converge in both views', () => {
    const created = [...baseChannels, channel('c-alpha', 'group', 'Alpha')]
    expect(mapIds(virtualSceneInput(sources(created)))).toEqual(sidebarIds(created))

    const renamed = created.map((c) => (c.id === 'c-beta' ? { ...c, title: 'Zeta' } : c))
    const input = virtualSceneInput(sources(renamed))
    expect(mapIds(input)).toEqual(sidebarIds(renamed))
    expect(buildSceneGraph(input.snapshot).byId.get('conversation:c-beta' as never)?.label).toBe(
      'Zeta'
    )

    const archived = renamed.map((c) =>
      c.id === 'c-launch' ? { ...c, lifecycleState: 'archived' as const } : c
    )
    expect(mapIds(virtualSceneInput(sources(archived)))).toEqual(sidebarIds(archived))
    expect(sidebarIds(archived)).not.toContain('c-launch')
  })

  test('keeps the conversation and agent identity Agent view uses', () => {
    const graph = buildSceneGraph(virtualSceneInput(sources(baseChannels)).snapshot)
    for (const id of sidebarIds(baseChannels))
      expect(graph.byId.get(`conversation:${id}` as never)?.backendId).toBe(id)
    expect(graph.byId.get('agent:a-octy' as never)?.detail).toMatchObject({ role: 'lead' })
  })

  test("never draws another workspace's conversation or turns for unlisted ones", () => {
    const foreign = channel('c-foreign', 'group', 'Elsewhere', { workspaceId: 'ws-2' })
    const input = virtualSceneInput(
      sources([...baseChannels, foreign], {
        leadTurns: new Map([
          ['c-foreign', [leadTurn('int-x', 'running')]],
          ['c-archived', [leadTurn('int-y', 'running')]],
        ]),
      })
    )
    expect(input.snapshot.conversations.map(({ id }) => id)).not.toContain('c-foreign')
    expect(input.snapshot.turns).toEqual([])
    expect(buildSceneGraph(input.snapshot).diagnostics).toEqual([])
  })

  test('replayed reads and a clean reload produce the same scene', () => {
    const turnsA = new Map([
      ['c-octy', [leadTurn('int-2', 'running'), leadTurn('int-1', 'completed')]],
    ])
    // A replay: the read arrives in another order, the conversation list re-sorted, the same turn
    // listed by a second refresh; a clean reload reads them once.
    const replay = virtualSceneInput(
      sources(baseChannels.toReversed(), {
        leadTurns: new Map([
          ['c-octy', [leadTurn('int-2', 'running'), leadTurn('int-1', 'completed')]],
        ]),
      })
    )
    const reload = virtualSceneInput(sources(baseChannels, { leadTurns: turnsA }))
    expect(buildSceneGraph(replay.snapshot)).toEqual(buildSceneGraph(reload.snapshot))
    expect(replay.turnOrder).toEqual(reload.turnOrder)
  })

  test('a missed live update recovers from the durable read, not from scene state', () => {
    // The map saw the turn running; the completion delta never arrived. The next current-state read
    // says completed, and the scene equals a fresh load of that read.
    const stale = buildSceneGraph(
      virtualSceneInput(
        sources(baseChannels, { leadTurns: new Map([['c-octy', [leadTurn('int-1', 'running')]]]) })
      ).snapshot
    )
    const current = virtualSceneInput(
      sources(baseChannels, { leadTurns: new Map([['c-octy', [leadTurn('int-1', 'completed')]]]) })
    )
    const recovered = buildSceneGraph(current.snapshot)
    expect(stale.byId.get('turn:int-1' as never)?.presentation.status).toBe('working')
    expect(recovered.byId.get('turn:int-1' as never)?.presentation.status).toBe('completed')
    expect(recovered).toEqual(buildSceneGraph(structuredClone(current.snapshot)))
  })

  test('a turn changing its runtime session keeps the same scene identity', () => {
    const first = sessionScene('session-1')
    const second = sessionScene('session-2')
    expect([...first.byId.keys()]).toEqual([...second.byId.keys()])
    expect(second.byId.get('turn:int-1' as never)?.detail).toEqual({
      kind: 'turn',
      runtimeSessionId: 'session-2',
    })
  })
})

describe('sceneRuntime', () => {
  test('reads the machine Agent view resolved to run Octy', () => {
    expect(sceneRuntime(undefined)).toBe('unknown')
    expect(sceneRuntime({ machine: machine('online'), reason: 'last_used' })).toBe('online')
    expect(sceneRuntime({ machine: machine('offline'), reason: 'chosen' })).toBe('offline')
    expect(sceneRuntime({ machine: null, reason: 'no_machine' })).toBe('offline')
  })
})

describe('focusedConversations', () => {
  test("reads the open conversation and the lead's own, each once", () => {
    const navigation = projectWorkspaceNavigation([], baseChannels)
    expect(focusedConversations(navigation, agents, 'c-launch')).toEqual(['c-launch', 'c-octy'])
    expect(focusedConversations(navigation, agents, 'c-octy')).toEqual(['c-octy'])
    expect(focusedConversations(navigation, agents, 'c-gone')).toEqual(['c-octy'])
    expect(focusedConversations(navigation, [], null)).toEqual([])
  })
})
