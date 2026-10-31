import { describe, expect, test } from 'bun:test'

import {
  buildSceneGraph,
  createSceneEntityRegistry,
  layoutSceneGraph,
  sceneEntityId,
  type SceneWorkspaceSnapshot,
} from '../src/scene-graph'

const WS = 'ws-1'

const agent = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  workspaceId: WS,
  name,
  lifecycleState: 'active' as const,
  profile: { state: 'available' as const },
  ...extra,
})
const direct = (id: string, agentId: string, title: string) => ({
  id,
  workspaceId: WS,
  kind: 'direct_agent' as const,
  title,
  lifecycleState: 'active' as const,
  agentId,
  participants: [
    { kind: 'user' as const, userId: 'user-1' },
    { kind: 'agent' as const, agentId },
  ],
})
const turn = (conversationId: string, intentId: string, state: string) => ({
  conversationId,
  turn: { intentId, state: state as never, availability: 'available' as const },
})

function snapshot(overrides: Partial<SceneWorkspaceSnapshot> = {}): SceneWorkspaceSnapshot {
  return {
    workspace: { id: WS, name: 'Home', scene: 'home' },
    runtime: 'online',
    agents: [
      agent('agent-octy', 'Octy', { isWorkspaceLead: true, characterRef: 'character:octy' }),
      agent('agent-writer', 'Writer'),
      agent('agent-floating', 'Floating'),
    ],
    conversations: [
      direct('conv-octy', 'agent-octy', 'Octy'),
      direct('conv-writer', 'agent-writer', 'Writer'),
      {
        id: 'conv-group',
        workspaceId: WS,
        kind: 'group',
        title: 'Launch',
        lifecycleState: 'active',
        participants: [
          { kind: 'agent', agentId: 'agent-octy' },
          { kind: 'agent', agentId: 'agent-writer' },
        ],
      },
    ],
    threads: [],
    turns: [turn('conv-group', 'int-2', 'running'), turn('conv-writer', 'int-1', 'completed')],
    childJobs: [
      {
        intentId: 'int-2',
        child: {
          delegationId: 'dlg-1',
          role: 'research',
          state: 'awaiting_input',
          awaitingInput: true,
        },
      },
    ],
    tasks: [],
    ...overrides,
  }
}

const areaOf = (layout: ReturnType<typeof layoutSceneGraph>, id: string) => {
  const placement = layout.placements.get(id as never)
  return placement?.kind === 'point' ? placement.areaId : undefined
}
const rectOf = (layout: ReturnType<typeof layoutSceneGraph>, id: string) => {
  const placement = layout.placements.get(id as never)
  return placement?.kind === 'area' ? placement.rect : undefined
}

describe('layoutSceneGraph (#24, #25)', () => {
  test('lays conversations out in the sidebar order, after the commons', () => {
    const graph = buildSceneGraph(snapshot())
    const layout = layoutSceneGraph(graph, {
      conversationOrder: ['conv-group', 'conv-octy', 'conv-writer'],
      columns: 2,
    })
    const commons = rectOf(layout, 'workspace:ws-1')!
    const group = rectOf(layout, 'conversation:conv-group')!
    const octy = rectOf(layout, 'conversation:conv-octy')!
    const writer = rectOf(layout, 'conversation:conv-writer')!
    expect([commons.x < group.x, commons.y === group.y]).toEqual([true, true])
    expect(octy.y).toBeGreaterThan(group.y)
    expect(writer.x).toBeGreaterThan(octy.x)
    expect(layout.width).toBeGreaterThanOrEqual(group.x + group.width)
    expect(layout.height).toBeGreaterThanOrEqual(writer.y + writer.height)
  })

  test('places the lead in the commons and each agent in its own 1:1 conversation', () => {
    const layout = layoutSceneGraph(buildSceneGraph(snapshot()))
    expect(areaOf(layout, 'agent:agent-octy')).toBe('workspace:ws-1')
    expect(areaOf(layout, 'agent:agent-writer')).toBe('conversation:conv-writer')
    // An agent with no 1:1 conversation stands in the commons, after the lead.
    expect(areaOf(layout, 'agent:agent-floating')).toBe('workspace:ws-1')
    const lead = layout.placements.get('agent:agent-octy' as never)
    const floating = layout.placements.get('agent:agent-floating' as never)
    expect(lead?.kind === 'point' && floating?.kind === 'point' && lead.at.x < floating.at.x).toBe(
      true
    )
  })

  test('is a pure function of contents: a shuffled snapshot lays out identically', () => {
    const base = snapshot()
    const forward = layoutSceneGraph(buildSceneGraph(base), { turnOrder: ['int-2', 'int-1'] })
    const shuffled = layoutSceneGraph(
      buildSceneGraph({
        ...base,
        agents: base.agents.toReversed(),
        conversations: base.conversations.toReversed(),
        turns: base.turns.toReversed(),
      }),
      { turnOrder: ['int-2', 'int-1'] }
    )
    expect([...shuffled.placements.entries()].toSorted()).toEqual(
      [...forward.placements.entries()].toSorted()
    )
    expect(shuffled.routes).toEqual(forward.routes)
  })

  test("routes run from the agent running a live turn to the turn's marker (#489)", () => {
    const layout = layoutSceneGraph(buildSceneGraph(snapshot()))
    // int-2 runs in the group with no agent of its own: the lead runs it, and its child job waits.
    expect(layout.routes).toEqual([
      {
        id: sceneEntityId('turn', 'int-2'),
        from: sceneEntityId('agent', 'agent-octy'),
        to: sceneEntityId('turn', 'int-2'),
        status: 'awaiting_input',
        lead: true,
      },
    ])
    expect(areaOf(layout, 'turn:int-2')).toBe('conversation:conv-group')
    expect(areaOf(layout, 'child_job:dlg-1')).toBe('conversation:conv-group')
    // A completed turn keeps its marker but no route.
    expect(areaOf(layout, 'turn:int-1')).toBe('conversation:conv-writer')
  })

  test('caps markers per area and counts the live work it does not show', () => {
    const turns = Array.from({ length: 9 }, (_, index) =>
      turn(
        'conv-group',
        `int-${String(index).padStart(2, '0')}`,
        index < 7 ? 'running' : 'completed'
      )
    )
    const order = turns.map(({ turn: { intentId } }) => intentId)
    const layout = layoutSceneGraph(buildSceneGraph(snapshot({ turns, childJobs: [] })), {
      turnOrder: order,
      maxMarkersPerArea: 4,
    })
    const shown = order.filter((id) => layout.placements.has(`turn:${id}` as never))
    expect(shown).toEqual(order.slice(0, 4))
    const area = layout.placements.get('conversation:conv-group' as never)
    expect(area?.kind === 'area' && area.overflow).toBe(3)
  })

  test('a move changes placement only: the registry keeps the same handle', () => {
    const created: string[] = []
    const registry = createSceneEntityRegistry<string>({
      create: (entity) => (created.push(entity.id), entity.id),
      update: () => {},
      dispose: () => {},
    })
    const before = buildSceneGraph(snapshot())
    registry.apply(before)
    const writerBefore = layoutSceneGraph(before).placements.get('agent:agent-writer' as never)
    // The writer's 1:1 conversation is archived away from the sidebar: the agent moves to the
    // commons without being recreated, and its identity does not change.
    const after = buildSceneGraph(
      snapshot({ conversations: snapshot().conversations.filter(({ id }) => id !== 'conv-writer') })
    )
    created.length = 0
    const changes = registry.apply(after)
    const writerAfter = layoutSceneGraph(after).placements.get('agent:agent-writer' as never)
    expect(writerBefore).not.toEqual(writerAfter)
    expect(created).not.toContain('agent:agent-writer')
    expect(
      changes.some(
        (change) => change.op === 'remove' && change.previous.id === 'conversation:conv-writer'
      )
    ).toBe(true)
  })
})
