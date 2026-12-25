/*
 * Pure sidebar-leaf activity (ADR 0011): one worktree leaf summarizes the
 * harness runs of the runtime sessions bound to it. "Needs you" is not a
 * session field — it is observed on the run (`awaiting_input` /
 * `awaiting_approval`), exactly as the Activity pane reads it — so the leaf
 * reuses the activity model's state sets rather than inventing its own.
 */
import type { HarnessRun, RuntimeSession } from '@adea-ai/types/dev-runtime'

import { ATTENTION_STATES, RUNNING_STATES } from './activity-model'

export type LeafActivity = 'needs_you' | 'running' | 'idle'

/** Session states with nothing left to do: none of their runs asks for the person. */
const ENDED_SESSION_STATES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
  'archived',
])

const LIVE_STATES: ReadonlySet<HarnessRun['state']> = new Set([
  ...ATTENTION_STATES,
  ...RUNNING_STATES,
])

type LeafRun = Pick<HarnessRun, 'runtimeSessionId' | 'state'> &
  Partial<Pick<HarnessRun, 'id' | 'startedAt' | 'terminalId' | 'alongside'>>

type LeafSession = Pick<RuntimeSession, 'id'> & Readonly<{ state?: string; hasActivity?: boolean }>

/**
 * The agent a run belongs to: a newer run supersedes an older one of the same agent only. An agent
 * launched alongside runs in its own terminal, beside the session's own agent.
 */
const agentOf = (run: LeafRun): string =>
  run.alongside ? `${run.runtimeSessionId}\n${run.terminalId ?? run.id}` : run.runtimeSessionId

/** What a leaf that needs the person is waiting for: a reply, or an approval. */
export type LeafNeed = 'reply' | 'approval'

/**
 * The activity of a leaf whose sessions are `sessions`: `needs_you` when any
 * of their runs waits on the user, else `running` when any is
 * resolving/starting/working, else `idle`. An agent whose newest run has
 * ended (the host lists runs newest first; `startedAt` decides when both carry
 * it) is done: an older run of it still listed as waiting does not make it
 * need you. Ended sessions, runs of other sessions, and terminal and unknown
 * run states never count as activity.
 *
 * An agent waiting for input in a session with no activity yet (`hasActivity: false`) is the
 * default agent every new session starts, ready for its first message: that is idle, not a
 * request. It used to mark every new session "1 needs you". An approval always needs the person.
 */
export function leafActivity(
  runs: readonly LeafRun[],
  sessions: readonly LeafSession[]
): LeafActivity {
  return leafActivityDetail(runs, sessions).activity
}

/** `leafActivity`, with what a leaf that needs the person is waiting for. */
export function leafActivityDetail(
  runs: readonly LeafRun[],
  sessions: readonly LeafSession[]
): Readonly<{ activity: LeafActivity; need?: LeafNeed }> {
  const live = sessions.filter(
    (session) => session.state === undefined || !ENDED_SESSION_STATES.has(session.state)
  )
  const open = new Set(live.map((session) => session.id))
  const fresh = new Set(
    live.filter((session) => session.hasActivity === false).map((session) => session.id)
  )
  const newest = new Map<string, LeafRun>()
  for (const run of runs) {
    if (!open.has(run.runtimeSessionId)) continue
    const agent = agentOf(run)
    const seen = newest.get(agent)
    if (!seen || (run.startedAt && seen.startedAt && run.startedAt > seen.startedAt))
      newest.set(agent, run)
  }
  let running = false
  let need: LeafNeed | undefined
  for (const run of runs) {
    const latest = newest.get(agentOf(run))
    if (!latest || !LIVE_STATES.has(latest.state)) continue
    if (run.state === 'awaiting_approval') return { activity: 'needs_you', need: 'approval' }
    if (ATTENTION_STATES.has(run.state)) {
      if (!fresh.has(run.runtimeSessionId)) need = 'reply'
    } else if (RUNNING_STATES.has(run.state)) running = true
  }
  if (need) return { activity: 'needs_you', need }
  return { activity: running ? 'running' : 'idle' }
}
