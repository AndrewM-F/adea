import { describe, expect, test } from 'bun:test'

import {
  buildSceneGraph,
  childJobStatus,
  coalescePresentation,
  createSceneEntityRegistry,
  diffSceneGraph,
  leadTurnStatus,
  parseSceneEntityId,
  sceneEntityId,
  scenePresentation,
  taskStatus,
  type SceneEntity,
  type SceneWorkspaceSnapshot,
} from '../src/scene-graph'

const WS = 'ws-1'

function snapshot(overrides: Partial<SceneWorkspaceSnapshot> = {}): SceneWorkspaceSnapshot {
  return {
    workspace: { id: WS, name: 'Home', scene: 'home' },
    runtime: 'online',
    agents: [
      {
        id: 'agent-octy',
        workspaceId: WS,
        name: 'Octy',
        lifecycleState: 'active',
        isWorkspaceLead: true,
        characterRef: 'character:octy',
        profile: { state: 'available' },
      },
      {
        id: 'agent-researcher',
        workspaceId: WS,
        name: 'Researcher',
        lifecycleState: 'active',
        profile: { state: 'available' },
      },
    ],
    conversations: [
      {
        id: 'conv-direct',
        workspaceId: WS,
        kind: 'direct_agent',
        title: 'Octy',
        lifecycleState: 'active',
        agentId: 'agent-octy',
        participants: [
          { kind: 'user', userId: 'user-1' },
          { kind: 'agent', agentId: 'agent-octy' },
        ],
      },
      {
        id: 'conv-group',
        workspaceId: WS,
        kind: 'group',
        title: 'Launch',
        lifecycleState: 'active',
        participants: [
          { kind: 'agent', agentId: 'agent-octy' },
          { kind: 'agent', agentId: 'agent-researcher' },
        ],
      },
    ],
    threads: [{ conversationId: 'conv-direct', rootMessageId: 'msg-root', title: 'Plan' }],
    turns: [
      {
        conversationId: 'conv-direct',
        threadRootMessageId: 'msg-root',
        turn: {
          intentId: 'intent-1',
          state: 'running',
          availability: 'available',
          runtimeSessionId: 'session-1',
        },
      },
    ],
    childJobs: [
      {
        intentId: 'intent-1',
        child: {
          delegationId: 'dlg-1',
          role: 'researcher',
          state: 'running',
          awaitingInput: false,
        },
      },
    ],
    tasks: [
      {
        id: 'task-1',
        workspaceId: WS,
        title: 'Write brief',
        lifecycleState: 'queued',
        agentId: 'agent-researcher',
        conversation: { channelId: 'conv-group' },
      },
    ],
    ...overrides,
  }
}

const statusOf = (graph: ReturnType<typeof buildSceneGraph>, id: string) =>
  graph.byId.get(id as never)?.presentation.status

describe('scene entity ids', () => {
  test('are keyed by kind and backend id and round-trip', () => {
    const id = sceneEntityId('child_job', 'dlg_01')
    expect(id).toBe('child_job:dlg_01')
    expect(parseSceneEntityId(id)).toEqual({ kind: 'child_job', backendId: 'dlg_01' })
    expect(parseSceneEntityId('room:1')).toBeUndefined()
    expect(parseSceneEntityId('agent:')).toBeUndefined()
  })
})

describe('buildSceneGraph', () => {
  test('maps the Agent view model to a containment graph', () => {
    const graph = buildSceneGraph(snapshot())
    expect(graph.entities.map((entity) => [entity.id, entity.parentId])).toEqual([
      ['workspace:ws-1', null],
      ['agent:agent-octy', 'workspace:ws-1'],
      ['agent:agent-researcher', 'workspace:ws-1'],
      ['task:task-1', 'agent:agent-researcher'],
      ['conversation:conv-direct', 'workspace:ws-1'],
      ['thread:msg-root', 'conversation:conv-direct'],
      ['turn:intent-1', 'thread:msg-root'],
      ['child_job:dlg-1', 'turn:intent-1'],
      ['conversation:conv-group', 'workspace:ws-1'],
    ])
    expect(graph.diagnostics).toEqual([])
    expect(graph.byId.get('agent:agent-octy')?.detail).toEqual({
      kind: 'agent',
      role: 'lead',
      appearance: { characterRef: 'character:octy', fallback: false },
    })
    expect(graph.byId.get('agent:agent-researcher')?.detail).toMatchObject({
      role: 'agent',
      appearance: { fallback: true },
    })
    expect(graph.byId.get('conversation:conv-group')?.links).toEqual([
      'agent:agent-octy',
      'agent:agent-researcher',
    ])
    expect(graph.byId.get('turn:intent-1')?.links).toEqual(['agent:agent-octy'])
    expect(graph.byId.get('task:task-1')?.links).toEqual(['conversation:conv-group'])
  })

  test('does not depend on input order (replay and clean load converge)', () => {
    const forward = buildSceneGraph(snapshot())
    const base = snapshot()
    const reversed = buildSceneGraph({
      ...base,
      agents: base.agents.toReversed(),
      conversations: base.conversations.toReversed(),
      tasks: base.tasks.toReversed(),
    })
    expect(reversed.entities).toEqual(forward.entities)
    expect(diffSceneGraph(forward, reversed)).toEqual([])
  })

  test('the runtime session is an attribute, not identity', () => {
    const before = buildSceneGraph(snapshot())
    const base = snapshot()
    const after = buildSceneGraph({
      ...base,
      turns: [{ ...base.turns[0]!, turn: { ...base.turns[0]!.turn, runtimeSessionId: 's-2' } }],
    })
    expect(diffSceneGraph(before, after).map((c) => [c.op, 'entity' in c && c.entity.id])).toEqual([
      ['update', 'turn:intent-1'],
    ])
  })

  test('aggregates live work up to the conversation, the agent and the workspace', () => {
    const graph = buildSceneGraph(snapshot())
    expect(statusOf(graph, 'child_job:dlg-1')).toBe('working')
    expect(statusOf(graph, 'turn:intent-1')).toBe('working')
    expect(statusOf(graph, 'thread:msg-root')).toBe('working')
    expect(statusOf(graph, 'conversation:conv-direct')).toBe('working')
    expect(statusOf(graph, 'conversation:conv-group')).toBe('idle')
    expect(statusOf(graph, 'agent:agent-octy')).toBe('working')
    expect(statusOf(graph, 'agent:agent-researcher')).toBe('queued')
    expect(statusOf(graph, 'workspace:ws-1')).toBe('working')
  })

  test('a child awaiting input raises its live turn and agent to awaiting input', () => {
    const base = snapshot()
    const graph = buildSceneGraph({
      ...base,
      childJobs: [
        { ...base.childJobs[0]!, child: { ...base.childJobs[0]!.child, awaitingInput: true } },
      ],
    })
    expect(statusOf(graph, 'child_job:dlg-1')).toBe('awaiting_input')
    expect(statusOf(graph, 'turn:intent-1')).toBe('awaiting_input')
    expect(statusOf(graph, 'agent:agent-octy')).toBe('awaiting_input')
  })

  test('an offline runtime dims live work without marking it failed', () => {
    const base = snapshot()
    const graph = buildSceneGraph({
      ...base,
      runtime: 'offline',
      tasks: [
        ...base.tasks,
        {
          id: 'task-done',
          workspaceId: WS,
          title: 'Done',
          lifecycleState: 'completed',
          conversation: {},
        },
      ],
    })
    expect(statusOf(graph, 'turn:intent-1')).toBe('offline')
    expect(statusOf(graph, 'child_job:dlg-1')).toBe('offline')
    expect(statusOf(graph, 'task:task-1')).toBe('offline')
    expect(statusOf(graph, 'task:task-done')).toBe('completed')
    expect(statusOf(graph, 'agent:agent-octy')).toBe('offline')
    expect(graph.entities.some((entity) => entity.presentation.status === 'error')).toBe(false)
  })

  test('keeps resting agent states ahead of activity', () => {
    const base = snapshot()
    const graph = buildSceneGraph({
      ...base,
      agents: [
        { ...base.agents[0]!, profile: { state: 'revoked' } },
        { ...base.agents[1]!, lifecycleState: 'configuration_error' },
      ],
    })
    expect(statusOf(graph, 'agent:agent-octy')).toBe('unavailable')
    expect(statusOf(graph, 'agent:agent-researcher')).toBe('error')
  })

  test('reports orphans, duplicates and foreign rows instead of dropping or dangling them', () => {
    const base = snapshot()
    const graph = buildSceneGraph({
      ...base,
      agents: [...base.agents, { ...base.agents[1]!, name: 'Copy' }],
      conversations: [
        ...base.conversations,
        { ...base.conversations[1]!, id: 'x', workspaceId: 'ws-2' },
      ],
      childJobs: [
        ...base.childJobs,
        {
          intentId: 'intent-missing',
          child: { ...base.childJobs[0]!.child, delegationId: 'dlg-2' },
        },
      ],
    })
    expect(graph.diagnostics.map((d) => [d.code, d.entityId])).toEqual([
      ['duplicate_id', 'agent:agent-researcher'],
      ['foreign_workspace', 'conversation:x'],
      ['orphaned', 'child_job:dlg-2'],
    ])
    expect(graph.byId.get('child_job:dlg-2')?.parentId).toBe('workspace:ws-1')
    expect(graph.byId.get('agent:agent-researcher')?.label).toBe('Researcher')
    expect(graph.byId.has('conversation:x')).toBe(false)
  })

  test('a turn whose thread is not loaded sits in its conversation', () => {
    const graph = buildSceneGraph(snapshot({ threads: [] }))
    expect(graph.byId.get('turn:intent-1')?.parentId).toBe('conversation:conv-direct')
    expect(graph.diagnostics).toEqual([])
  })
})

describe('presentation mapping', () => {
  test('is versioned and keeps animation apart from domain state', () => {
    expect(scenePresentation('awaiting_input')).toEqual({
      version: 1,
      status: 'awaiting_input',
      animation: 'wait',
      indicator: 'pulse',
      tone: 'attention',
    })
  })

  test('separates runtime unavailability from failure and from input requests', () => {
    expect(leadTurnStatus({ state: 'running', availability: 'unavailable' })).toBe('unavailable')
    expect(leadTurnStatus({ state: 'unknown', availability: 'available' })).toBe('unavailable')
    expect(
      leadTurnStatus({
        state: 'blocked',
        availability: 'available',
        reasonCode: 'FUNDING_CONFIRMATION_REQUIRED',
      })
    ).toBe('awaiting_input')
    expect(
      leadTurnStatus({ state: 'blocked', availability: 'available', reasonCode: 'MODEL_NOT_READY' })
    ).toBe('unavailable')
    expect(leadTurnStatus({ state: 'timed_out', availability: 'available' })).toBe('error')
    expect(childJobStatus({ state: 'manual_intervention', awaitingInput: false })).toBe(
      'awaiting_input'
    )
    expect(childJobStatus({ state: 'dispatched', awaitingInput: false })).toBe('queued')
    expect(taskStatus('in_review')).toBe('awaiting_input')
  })

  test('coalesces flapping progress but shows urgent and terminal changes at once', () => {
    const first = coalescePresentation(undefined, 'working', 0)
    expect(first).toEqual({ status: 'working', since: 0 })
    expect(coalescePresentation(first, 'queued', 100)).toBe(first)
    expect(coalescePresentation(first, 'queued', 800)).toEqual({ status: 'queued', since: 800 })
    expect(coalescePresentation(first, 'awaiting_input', 100)).toEqual({
      status: 'awaiting_input',
      since: 100,
    })
    expect(coalescePresentation(first, 'completed', 100)).toEqual({
      status: 'completed',
      since: 100,
    })
  })
})

function recordingRegistry() {
  const log: string[] = []
  const live = new Set<string>()
  const registry = createSceneEntityRegistry<{ id: string }>({
    create(entity: SceneEntity) {
      log.push(`create ${entity.id}`)
      live.add(entity.id)
      return { id: entity.id }
    },
    update(handle, entity) {
      log.push(`update ${handle.id} ${entity.presentation.status}`)
    },
    dispose(handle) {
      log.push(`dispose ${handle.id}`)
      live.delete(handle.id)
    },
  })
  return { registry, log, live }
}

describe('scene entity registry', () => {
  test('creates, updates, replaces and removes from read-model changes', () => {
    const { registry, log, live } = recordingRegistry()
    registry.apply(buildSceneGraph(snapshot()))
    expect(registry.size).toBe(9)
    log.length = 0

    const base = snapshot()
    registry.apply(
      buildSceneGraph({
        ...base,
        tasks: [{ ...base.tasks[0]!, agentId: 'agent-octy' }],
        childJobs: [],
        turns: [{ ...base.turns[0]!, turn: { ...base.turns[0]!.turn, state: 'completed' } }],
      })
    )
    expect(log).toContain('dispose child_job:dlg-1')
    expect(log).toContain('dispose task:task-1')
    expect(log).toContain('create task:task-1')
    expect(log).toContain('update turn:intent-1 completed')
    expect(live.has('child_job:dlg-1')).toBe(false)
    expect(registry.size).toBe(8)
  })

  test('a workspace switch disposes everything before building the next workspace', () => {
    const { registry, log, live } = recordingRegistry()
    registry.apply(buildSceneGraph(snapshot()))
    log.length = 0
    registry.apply(
      buildSceneGraph({
        ...snapshot({
          agents: [],
          conversations: [],
          threads: [],
          turns: [],
          childJobs: [],
          tasks: [],
        }),
        workspace: { id: 'ws-2', name: 'Work', scene: 'work' },
      })
    )
    const firstCreate = log.findIndex((line) => line.startsWith('create'))
    expect(log.slice(0, firstCreate).every((line) => line.startsWith('dispose'))).toBe(true)
    expect(log[firstCreate - 1]).toBe('dispose workspace:ws-1')
    expect([...live]).toEqual(['workspace:ws-2'])
  })

  test('clear releases every handle even when a dispose throws', () => {
    const disposed: string[] = []
    const registry = createSceneEntityRegistry<string>({
      create: (entity) => entity.id,
      update: () => {},
      dispose: (handle) => {
        disposed.push(handle)
        if (handle === 'task:task-1') throw new Error('leak')
      },
    })
    registry.apply(buildSceneGraph(snapshot()))
    registry.clear()
    expect(registry.size).toBe(0)
    expect(disposed).toHaveLength(9)
    expect(registry.diagnostics.map((d) => [d.code, d.entityId])).toEqual([
      ['dispose_failed', 'task:task-1'],
    ])
  })

  test('the same entity data built in another key order is not an update', () => {
    const { registry, log } = recordingRegistry()
    const graph = buildSceneGraph(snapshot())
    registry.apply(graph)
    log.length = 0
    const reordered = {
      ...graph,
      entities: graph.entities.map((entity) => ({
        ...entity,
        presentation: Object.fromEntries(
          Object.entries(entity.presentation).toReversed()
        ) as typeof entity.presentation,
      })),
    }
    registry.apply(reordered)
    expect(log).toEqual([])
  })

  test('keeps only the most recent binding errors', () => {
    const registry = createSceneEntityRegistry<string>({
      create: () => {
        throw new Error('broken')
      },
      update: () => {},
      dispose: () => {},
    })
    for (let round = 0; round < 40; round += 1) {
      registry.apply(buildSceneGraph(snapshot()))
      registry.clear()
    }
    expect(registry.diagnostics.length).toBeLessThanOrEqual(200)
  })
})
