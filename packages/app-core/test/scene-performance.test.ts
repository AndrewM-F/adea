import { describe, expect, test } from 'bun:test'

import {
  buildSceneGraph,
  createSceneEntityRegistry,
  diffSceneGraph,
  layoutSceneGraph,
  type SceneWorkspaceSnapshot,
} from '../src/scene-graph'
import { cpuBoundMs } from '../../types/tests/support/cpu-time'

/**
 * The scene's initial performance budget (M26.06, #27), measured on the pure graph, layout and
 * registry path every renderer goes through. The workload is a large workspace, well past what one
 * person keeps open: 60 agents, 200 conversations, 6 recent turns per conversation and 3 child jobs
 * per live turn (about 2,000 entities). Budgets are the slowest acceptable time on a CI runner, kept
 * about 10x above a developer laptop's measurement so they catch a complexity regression (an O(n^2)
 * walk) rather than noise. PERF.md records the measured baselines.
 */
export const SCENE_BUDGET = Object.freeze({
  /** A clean load: snapshot to graph to layout. */
  fullBuildMs: 250,
  /** One read-model change: rebuild, diff, and apply to the registry. */
  incrementalMs: 120,
  /** Live handles never exceed the entities of the workspace on screen. */
  maxEntities: 2_500,
})

const AGENTS = 60
const CONVERSATIONS = 200
const TURNS_PER_CONVERSATION = 6
const CHILDREN_PER_LIVE_TURN = 3

const id = (prefix: string, n: number) => `${prefix}-${String(n).padStart(4, '0')}`

function workload(workspaceId: string, runningTurn = 'running'): SceneWorkspaceSnapshot {
  const agents = Array.from({ length: AGENTS }, (_, n) => ({
    id: id(`${workspaceId}-agent`, n),
    workspaceId,
    name: `Agent ${n}`,
    lifecycleState: 'active' as const,
    isWorkspaceLead: n === 0,
    ...(n % 3 === 0 ? {} : { characterRef: `character:${n}` }),
    profile: { state: 'available' as const },
  }))
  const conversations = Array.from({ length: CONVERSATIONS }, (_, n) => {
    const agentId = agents[n % AGENTS]!.id
    return n < AGENTS
      ? {
          id: id(`${workspaceId}-conv`, n),
          workspaceId,
          kind: 'direct_agent' as const,
          title: `Direct ${n}`,
          lifecycleState: 'active' as const,
          agentId,
          participants: [{ kind: 'agent' as const, agentId }],
        }
      : {
          id: id(`${workspaceId}-conv`, n),
          workspaceId,
          kind: 'group' as const,
          title: `Group ${n}`,
          lifecycleState: 'active' as const,
          participants: [
            { kind: 'agent' as const, agentId },
            { kind: 'agent' as const, agentId: agents[(n + 1) % AGENTS]!.id },
          ],
        }
  })
  const turns: SceneWorkspaceSnapshot['turns'][number][] = []
  const childJobs: SceneWorkspaceSnapshot['childJobs'][number][] = []
  conversations.forEach((conversation, c) => {
    for (let t = 0; t < TURNS_PER_CONVERSATION; t++) {
      const intentId = id(`${workspaceId}-int-${c}`, t)
      const live = t === 0
      turns.push({
        conversationId: conversation.id,
        turn: {
          intentId,
          state: (live ? runningTurn : 'completed') as never,
          availability: 'available',
        },
      })
      if (live)
        for (let j = 0; j < CHILDREN_PER_LIVE_TURN; j++)
          childJobs.push({
            intentId,
            child: {
              delegationId: id(`${intentId}-dlg`, j),
              role: 'worker',
              state: 'running',
              awaitingInput: false,
            },
          })
    }
  })
  return {
    workspace: { id: workspaceId, name: workspaceId, scene: 'work' },
    runtime: 'online',
    agents,
    conversations,
    threads: [],
    turns,
    childJobs,
    tasks: [],
  }
}

// The cost of the work itself, not the time a loaded runner keeps the process waiting for a CPU.
const time = cpuBoundMs
/** The best of a few runs, so a single GC pause on a shared runner does not fail the budget. */
const best = (runs: number, run: () => void) =>
  Math.min(...Array.from({ length: runs }, () => time(run)))

describe('scene performance budget (#27)', () => {
  const large = workload('ws-large')

  test('a clean load of a large workspace builds and lays out within budget', () => {
    let entities = 0
    const ms = best(3, () => {
      const graph = buildSceneGraph(large)
      layoutSceneGraph(graph)
      entities = graph.entities.length
    })
    expect(entities).toBeGreaterThan(2_000)
    expect(entities).toBeLessThanOrEqual(SCENE_BUDGET.maxEntities)
    expect(ms).toBeLessThan(SCENE_BUDGET.fullBuildMs)
  })

  test('one status change rebuilds, diffs and applies within budget, touching only what changed', () => {
    let creates = 0
    let updates = 0
    const registry = createSceneEntityRegistry<number>({
      create: () => ++creates,
      update: () => void ++updates,
      dispose: () => {},
    })
    registry.apply(buildSceneGraph(large))
    creates = 0
    // The first conversation's live turn starts waiting on the person.
    const next = {
      ...large,
      turns: large.turns.map((input, index) =>
        index === 0
          ? { ...input, turn: { ...input.turn, state: 'awaiting_input' as const } }
          : input
      ),
    }
    // Flip the turn back and forth so every run is one real status change, and keep the best run,
    // as the clean load does, so one GC pause or a busy shared runner does not fail the budget.
    const runs: { ms: number; creates: number; updates: number }[] = []
    for (let run = 0; run < 5; run += 1) {
      const snapshot = run % 2 === 0 ? next : large
      creates = 0
      updates = 0
      const ms = time(() => {
        const graph = buildSceneGraph(snapshot)
        layoutSceneGraph(graph)
        registry.apply(graph)
      })
      runs.push({ ms, creates, updates })
    }
    for (const run of runs) {
      expect(run.creates).toBe(0)
      // The turn, its conversation, the commons and the agent running it change presentation.
      expect(run.updates).toBeGreaterThan(0)
      expect(run.updates).toBeLessThanOrEqual(4)
    }
    expect(Math.min(...runs.map((run) => run.ms))).toBeLessThan(SCENE_BUDGET.incrementalMs)
  })

  test('repeated workspace switches keep live handles bounded and dispose every handle', () => {
    const live = new Set<number>()
    let next = 0
    const registry = createSceneEntityRegistry<number>({
      create: () => {
        const handle = ++next
        live.add(handle)
        return handle
      },
      update: () => {},
      dispose: (handle) => void live.delete(handle),
    })
    const a = buildSceneGraph(workload('ws-a'))
    const b = buildSceneGraph(workload('ws-b'))
    for (let round = 0; round < 10; round++) {
      registry.apply(round % 2 === 0 ? a : b)
      expect(registry.size).toBe((round % 2 === 0 ? a : b).entities.length)
      expect(live.size).toBe(registry.size)
    }
    registry.clear()
    expect(registry.size).toBe(0)
    expect(live.size).toBe(0)
    expect(registry.diagnostics).toEqual([])
  })

  test('replaying the same state is free: an unchanged graph produces no changes', () => {
    const graph = buildSceneGraph(large)
    expect(diffSceneGraph(graph, buildSceneGraph(large))).toEqual([])
  })

  test('agents without a direct conversation all gather in the commons in linear time', () => {
    // 20,000 agents in one area: grouping by copying the area's list on every append took ~1 s.
    const agents = Array.from({ length: 20_000 }, (_, n) => ({
      id: id('ws-commons-agent', n),
      workspaceId: 'ws-commons',
      name: `Agent ${n}`,
      lifecycleState: 'active' as const,
      isWorkspaceLead: n === 0,
      profile: { state: 'available' as const },
    }))
    const snapshot: SceneWorkspaceSnapshot = {
      ...workload('ws-commons'),
      agents,
      conversations: [],
      turns: [],
      childJobs: [],
    }
    let placed = 0
    const ms = best(3, () => {
      placed = layoutSceneGraph(buildSceneGraph(snapshot)).placements.size
    })
    expect(placed).toBeGreaterThan(20_000)
    expect(ms).toBeLessThan(400)
  })
})
