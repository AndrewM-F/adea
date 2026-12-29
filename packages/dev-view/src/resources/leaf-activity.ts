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

export type LeafActivityDetail = Readonly<{
  activity: LeafActivity
  need?: LeafNeed
  /** How many agents are working in this leaf's sessions right now. */
  running: number
}>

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

/** A live terminal and what the program in it last reported over OSC 7501 (`dev.terminal.list`). */
export type LeafTerminal = Readonly<{
  id: string
  runtimeSessionId: string
  state: string
  agentStatus?: Readonly<{ state: string; kind?: string; message?: string; app?: string }>
}>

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
  sessions: readonly LeafSession[],
  terminals: readonly LeafTerminal[] = []
): LeafActivity {
  return leafActivityDetail(runs, sessions, terminals).activity
}

/**
 * `leafActivity`, with what a leaf that needs the person is waiting for and how many agents are
 * working. A terminal program that reports `working` (OSC 7501) counts even when Adea did not
 * launch it as a harness run, and a bound terminal reporting `working` overrules a stale
 * `awaiting_input` run.
 */
export function leafActivityDetail(
  runs: readonly LeafRun[],
  sessions: readonly LeafSession[],
  terminals: readonly LeafTerminal[] = []
): LeafActivityDetail {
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
  const openTerminals = terminals.filter(
    (terminal) => open.has(terminal.runtimeSessionId) && terminal.state === 'running'
  )
  const terminalById = new Map(openTerminals.map((terminal) => [terminal.id, terminal]))
  const terminalWorking = (terminalId: string | undefined) =>
    terminalId !== undefined && terminalById.get(terminalId)?.agentStatus?.state === 'working'
  const runningAgents = new Set<string>()
  for (const latest of newest.values()) {
    if (!LIVE_STATES.has(latest.state)) continue
    const key = latest.terminalId ? `terminal:${latest.terminalId}` : `run:${agentOf(latest)}`
    if (
      RUNNING_STATES.has(latest.state) ||
      (latest.state === 'awaiting_input' && terminalWorking(latest.terminalId))
    )
      runningAgents.add(key)
  }
  for (const terminal of openTerminals)
    if (terminal.agentStatus?.state === 'working') runningAgents.add(`terminal:${terminal.id}`)
  const running = runningAgents.size
  let need: LeafNeed | undefined
  for (const run of runs) {
    const latest = newest.get(agentOf(run))
    if (!latest || !LIVE_STATES.has(latest.state)) continue
    if (run.state === 'awaiting_approval')
      return { activity: 'needs_you', need: 'approval', running }
    if (ATTENTION_STATES.has(run.state)) {
      if (!fresh.has(run.runtimeSessionId) && !terminalWorking(latest.terminalId)) need = 'reply'
    }
  }
  if (need) return { activity: 'needs_you', need, running }
  return { activity: running > 0 ? 'running' : 'idle', running }
}
