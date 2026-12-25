/*
 * Idle sleep (adea#394), off unless the person chose a timeout in Settings. It runs for the whole
 * desktop workspace, not inside Dev view: a device run (2026-12-18) left the window on the Agent
 * view, and nothing slept, because the plan only ran on the Dev sidebar's run reads. On each tick
 * the sessions not on screen whose agent finished in a terminal are asked to sleep, a few at a
 * time. The host rechecks each one (the idle time, typing, viewers elsewhere, a turn that started
 * since) and refuses anything that moved, so a refusal here is expected and said nowhere.
 */
import type { Scope } from '@adea-ai/types/dev-runtime'
import { devOperationMetadataFor_dev_harness_runs } from '@adea-ai/types/dev-runtime-operation-metadata'

import { buildDevCommandFromMetadata } from '../browser/command-core'
import type { DevRuntimeService } from '../platform'
import { sessionsShownInWindows } from './shown-sessions'
import {
  planIdleSleep,
  SLEEP_PLAN_BATCH,
  type SleepPlanRun,
  type SleepPlanSession,
} from './sleep-planner'
import { noteIdleSessionsSlept, sessionSleepMinutes } from './sleep-preference'

export { showSessionHere } from './shown-sessions'

/** How often the plan runs. The shortest timeout Settings offers is 15 minutes. */
export const IDLE_SLEEP_TICK_MS = 60_000

type IdleSleepRuntime = Pick<DevRuntimeService, 'execute' | 'preferenceScope' | 'projection'>

/** The most run pages one pass reads (500 runs each). */
const RUN_PAGES_MAX = 4

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The scope's harness runs (`dev.harness.runs`), as the planner reads them; undefined when they
 * cannot be read. Read here rather than through the Dev sidebar's reads, which this would load.
 */
async function readRuns(
  runtime: IdleSleepRuntime,
  scope: Scope
): Promise<SleepPlanRun[] | undefined> {
  const runs: SleepPlanRun[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < RUN_PAGES_MAX; page += 1) {
    let value: unknown
    try {
      const reply = await runtime.execute(
        buildDevCommandFromMetadata(devOperationMetadataFor_dev_harness_runs, {
          scope,
          body: { limit: 500, ...(cursor === undefined ? {} : { cursor }) },
        })
      )
      value = reply.ok ? reply.value : undefined
    } catch {
      value = undefined
    }
    if (!isRecord(value) || !Array.isArray(value.items)) return page === 0 ? undefined : runs
    for (const item of value.items) {
      if (!isRecord(item)) continue
      if (typeof item.runtimeSessionId !== 'string' || typeof item.state !== 'string') continue
      runs.push({
        runtimeSessionId: item.runtimeSessionId,
        state: item.state,
        ...(typeof item.id === 'string' ? { id: item.id } : {}),
        ...(typeof item.version === 'number' ? { version: item.version } : {}),
        ...(typeof item.terminalId === 'string' ? { terminalId: item.terminalId } : {}),
        ...(item.alongside === true ? { alongside: true } : {}),
        // The host's own rule (the one its sleep checks), never a guess from the run's fields.
        ...(item.reopensInTerminal === true ? { resumable: true } : {}),
        ...(Array.isArray(item.pendingApprovals) && item.pendingApprovals.length > 0
          ? { pendingApprovals: item.pendingApprovals.length }
          : {}),
      })
    }
    const next = typeof value.nextCursor === 'string' ? value.nextCursor : undefined
    if (!next || seen.has(next)) break
    seen.add(next)
    cursor = next
  }
  return runs
}

/** The sessions of the workspace's projection, as the planner reads them. */
function planSessions(
  projection: Awaited<ReturnType<NonNullable<IdleSleepRuntime['projection']>>>
): SleepPlanSession[] {
  return projection.projects.flatMap((project) =>
    project.sessions.map((session) => ({
      id: session.id,
      state: session.state,
      ...(session.generation !== undefined ? { generation: session.generation } : {}),
      ...(session.hasActivity !== undefined ? { hasActivity: session.hasActivity } : {}),
      sleeping: session.sleep !== undefined,
    }))
  )
}

/**
 * One planning pass: reads the sessions and their runs, and asks the host to put the candidates
 * that are not shown to sleep. Resolves with how many it put to sleep.
 */
export async function sleepIdleSessions(input: {
  runtime: IdleSleepRuntime
  /** Sessions on screen in this window; those of the app's other windows are added here. */
  shownSessionIds: ReadonlySet<string>
  inFlight: Set<string>
  minutes?: number
}): Promise<number> {
  const minutes = input.minutes ?? sessionSleepMinutes()
  if (minutes === 0) return 0
  const scope: Scope | undefined = input.runtime.preferenceScope?.()
  if (!scope || !input.runtime.projection) return 0
  const [projection, runs, elsewhere] = await Promise.all([
    input.runtime.projection(scope).catch(() => undefined),
    readRuns(input.runtime, scope),
    sessionsShownInWindows().catch(() => []),
  ])
  if (!projection || !runs) return 0
  const planned = planIdleSleep({
    sessions: planSessions(projection),
    runs,
    shownSessionIds: new Set([...input.shownSessionIds, ...elsewhere]),
    inFlight: input.inFlight,
    // Every one that may: the host alone knows how long each was idle, so the ones it refuses must
    // not take the places of those after them, pass after pass.
    limit: Number.POSITIVE_INFINITY,
  })
  if (planned.length === 0) return 0
  const actions = await import('./sleep-actions')
  let slept = 0
  for (const candidate of planned) {
    if (slept >= SLEEP_PLAN_BATCH) break
    input.inFlight.add(candidate.runtimeSessionId)
    const result = await actions
      .sleepSession(input.runtime, scope, candidate, {
        reason: 'idle',
        idleAfterMs: minutes * 60_000,
      })
      .finally(() => input.inFlight.delete(candidate.runtimeSessionId))
    if (result.ok) slept += 1
  }
  if (slept > 0) noteIdleSessionsSlept()
  return slept
}

/** Runs `sleepIdleSessions` every tick until the returned stop runs. One pass at a time. */
export function startIdleSessionSleep(input: {
  runtime: IdleSleepRuntime
  shownSessionIds: () => ReadonlySet<string>
  tickMs?: number
}): () => void {
  const inFlight = new Set<string>()
  let running = false
  const tick = () => {
    if (running || sessionSleepMinutes() === 0) return
    running = true
    void sleepIdleSessions({
      runtime: input.runtime,
      shownSessionIds: input.shownSessionIds(),
      inFlight,
    })
      .catch(() => 0)
      .finally(() => {
        running = false
      })
  }
  const timer = setInterval(tick, input.tickMs ?? IDLE_SLEEP_TICK_MS)
  return () => clearInterval(timer)
}
