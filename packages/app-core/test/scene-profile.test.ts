import { describe, expect, test } from 'bun:test'

import {
  buildSceneGraph,
  createSceneEntityRegistry,
  createSceneProfiler,
  profiledSceneBinding,
  sceneProfileArea,
  type SceneWorkspaceSnapshot,
} from '../src/scene-graph'

/** A clock the test advances by hand, so durations are exact. */
function manualClock() {
  let t = 0
  return { now: () => t, advance: (ms: number) => void (t += ms) }
}

const snapshot: SceneWorkspaceSnapshot = {
  workspace: { id: 'ws', name: 'Home', scene: 'home' },
  runtime: 'online',
  agents: [
    {
      id: 'a-1',
      workspaceId: 'ws',
      name: 'Octy',
      lifecycleState: 'active',
      isWorkspaceLead: true,
      profile: { state: 'available' },
    } as never,
  ],
  conversations: [
    {
      id: 'c-1',
      workspaceId: 'ws',
      kind: 'direct_agent',
      title: 'Octy',
      lifecycleState: 'active',
      agentId: 'a-1',
      participants: [{ kind: 'agent', agentId: 'a-1' }],
    } as never,
  ],
  threads: [],
  turns: [
    {
      conversationId: 'c-1',
      turn: { intentId: 'i-1', state: 'running', availability: 'available' } as never,
    },
  ],
  childJobs: [],
  tasks: [],
}

describe('scene profiler (#27)', () => {
  test('ranks phases by total time and sums each area', () => {
    const clock = manualClock()
    const profiler = createSceneProfiler(clock.now)
    profiler.measure('update.build', () => clock.advance(2))
    profiler.measure('update.build', () => clock.advance(4))
    profiler.measure('conversation_list.project', () => clock.advance(1))
    // An engine's own phases, as ScenePerformanceReport.milestones.phasesMs carries them.
    profiler.record('asset.load:floor.glb', 30)
    profiler.record('animation.mixers', 3)

    const [top, second] = profiler.hotSpots(2)
    expect(top).toMatchObject({ phase: 'asset.load:floor.glb', area: 'asset', totalMs: 30 })
    expect(second).toMatchObject({
      phase: 'update.build',
      area: 'update',
      count: 2,
      totalMs: 6,
      maxMs: 4,
      meanMs: 3,
    })
    expect(profiler.report().areas).toEqual({
      update: 6,
      conversation_list: 1,
      asset: 30,
      animation: 3,
    })
  })

  test('times a throwing phase and rethrows; ignores nonsense durations', () => {
    const clock = manualClock()
    const profiler = createSceneProfiler(clock.now)
    expect(() =>
      profiler.measure('update.apply', () => {
        clock.advance(5)
        throw new Error('binding failed')
      })
    ).toThrow('binding failed')
    profiler.record('update.apply', Number.NaN)
    profiler.record('update.apply', -1)
    expect(profiler.report().phases).toEqual([
      { phase: 'update.apply', area: 'update', count: 1, totalMs: 5, maxMs: 5, meanMs: 5 },
    ])
    profiler.reset()
    expect(profiler.report().phases).toEqual([])
  })

  test('a profiled binding names the entity kind that is slow', () => {
    const clock = manualClock()
    const profiler = createSceneProfiler(clock.now)
    const registry = createSceneEntityRegistry(
      profiledSceneBinding(
        {
          // Agents are the expensive kind here, like a character that loads its model.
          create: (entity) => clock.advance(entity.detail.kind === 'agent' ? 40 : 1),
          update: () => clock.advance(1),
          dispose: () => clock.advance(1),
        },
        profiler
      )
    )
    registry.apply(buildSceneGraph(snapshot))
    registry.clear()
    expect(profiler.hotSpots(1)[0]).toMatchObject({ phase: 'update.create:agent', totalMs: 40 })
    const phases = profiler.report().phases.map(({ phase }) => phase)
    expect(phases).toContain('update.create:turn')
    expect(phases).toContain('update.dispose:agent')
  })

  test('phase names map to the four areas', () => {
    expect(sceneProfileArea('asset.decode')).toBe('asset')
    expect(sceneProfileArea('animation')).toBe('animation')
    expect(sceneProfileArea('conversation_list.render')).toBe('conversation_list')
    expect(sceneProfileArea('something-else')).toBe('update')
  })
})
