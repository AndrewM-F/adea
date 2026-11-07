import type { SceneEntity, SceneEntityKind } from './graph'
import type { SceneEntityBinding } from './registry'

/**
 * Where a spatial frame's time goes (M26.06, #27). The four areas the issue names map to phases:
 *
 * - `update`: read model to scene. `update.build`, `update.layout`, `update.diff`, `update.apply`,
 *   and the renderer binding per entity kind (`update.create:<kind>`, `update.update:<kind>`,
 *   `update.dispose:<kind>`).
 * - `conversation_list`: projecting and drawing the conversation list beside the scene.
 * - `asset`: loading, decoding and placing scene assets.
 * - `animation`: per-frame animation and mixer work.
 *
 * Adea measures `update` and `conversation_list` itself. The Agent Sim engine reports `asset` and
 * `animation` in `ScenePerformanceReport.milestones.phasesMs` (`@adea-ai/spatial`), which
 * `record` takes as-is, so one report ranks every hot spot.
 */
export type SceneProfileArea = 'update' | 'conversation_list' | 'asset' | 'animation'

export type SceneProfilePhase = Readonly<{
  phase: string
  area: SceneProfileArea
  count: number
  totalMs: number
  maxMs: number
  /** Mean time per call. */
  meanMs: number
}>

export type SceneProfileReport = Readonly<{
  /** Every phase, slowest total first. */
  phases: readonly SceneProfilePhase[]
  /** Total time per area. */
  areas: Readonly<Record<SceneProfileArea, number>>
}>

export type SceneProfiler = Readonly<{
  /** Times `run` under `phase` and returns its result; a throw is timed and rethrown. */
  measure<T>(phase: string, run: () => T): T
  /** Adds an externally measured duration, such as an engine's `phasesMs` entry. */
  record(phase: string, ms: number): void
  report(): SceneProfileReport
  /** The `limit` phases with the largest total time: the place to look first. */
  hotSpots(limit?: number): readonly SceneProfilePhase[]
  reset(): void
}>

const AREAS: readonly SceneProfileArea[] = ['update', 'conversation_list', 'asset', 'animation']

/** A phase's area is the text before its first `.`; anything unrecognised counts as `update`. */
export function sceneProfileArea(phase: string): SceneProfileArea {
  const head = phase.split('.', 1)[0] as SceneProfileArea
  return AREAS.includes(head) ? head : 'update'
}

export function createSceneProfiler(now: () => number = () => performance.now()): SceneProfiler {
  const phases = new Map<string, { count: number; totalMs: number; maxMs: number }>()
  const record = (phase: string, ms: number) => {
    if (!Number.isFinite(ms) || ms < 0) return
    const entry = phases.get(phase) ?? { count: 0, totalMs: 0, maxMs: 0 }
    entry.count += 1
    entry.totalMs += ms
    entry.maxMs = Math.max(entry.maxMs, ms)
    phases.set(phase, entry)
  }
  const report = (): SceneProfileReport => {
    const areas = { update: 0, conversation_list: 0, asset: 0, animation: 0 }
    const rows = [...phases].map(([phase, entry]) => {
      const area = sceneProfileArea(phase)
      areas[area] += entry.totalMs
      return Object.freeze({
        phase,
        area,
        count: entry.count,
        totalMs: entry.totalMs,
        maxMs: entry.maxMs,
        meanMs: entry.totalMs / entry.count,
      })
    })
    return Object.freeze({
      phases: rows.toSorted((a, b) => b.totalMs - a.totalMs || a.phase.localeCompare(b.phase)),
      areas: Object.freeze(areas),
    })
  }
  return Object.freeze({
    measure<T>(phase: string, run: () => T): T {
      const start = now()
      try {
        return run()
      } finally {
        record(phase, now() - start)
      }
    },
    record,
    report,
    hotSpots: (limit = 5) => report().phases.slice(0, limit),
    reset: () => phases.clear(),
  })
}

const kind = (entity: SceneEntity): SceneEntityKind => entity.detail.kind

/**
 * Wraps a renderer binding so each create, update and dispose is timed per entity kind: a slow
 * kind (say, agents loading characters) shows up by name rather than as one opaque apply.
 */
export function profiledSceneBinding<Handle>(
  binding: SceneEntityBinding<Handle>,
  profiler: SceneProfiler
): SceneEntityBinding<Handle> {
  return {
    create: (entity) =>
      profiler.measure(`update.create:${kind(entity)}`, () => binding.create(entity)),
    update: (handle, entity, previous) =>
      profiler.measure(`update.update:${kind(entity)}`, () =>
        binding.update(handle, entity, previous)
      ),
    dispose: (handle, entity) =>
      profiler.measure(`update.dispose:${kind(entity)}`, () => binding.dispose(handle, entity)),
  }
}
