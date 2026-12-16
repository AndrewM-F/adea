/*
 * Which idle sessions may be asked to sleep (adea#394). Pure data: no Solid, no DOM, no fetching.
 *
 * The client plans because it alone knows what is on screen; the host decides (session-sleep.ts in
 * the desktop shell rechecks every fact on its own records, adds the idle time, typing and other
 * machines' viewers, and refuses anything that moved). A candidate is a session that is not shown,
 * was used, is not asleep, and whose own agent finished its turn in a terminal with a conversation
 * the harness can reopen. Running, waiting-for-approval, second-agent, chat-only and
 * never-prompted sessions are never planned. The shape follows Orca's hibernation planner
 * (stablyai/orca b0b4b139, MIT); no code is copied.
 */

export type SleepPlanSession = Readonly<{
  id: string
  generation?: number
  /** `archived`, or the canonical lifecycle. */
  state: string
  hasActivity?: boolean
  sleeping?: boolean
}>

export type SleepPlanRun = Readonly<{
  id?: string
  runtimeSessionId: string
  state: string
  version?: number
  terminalId?: string
  /** The harness recorded its own conversation id, so the conversation can reopen. */
  resumable?: boolean
  alongside?: boolean
  startedAt?: string
  pendingApprovals?: number
}>

/** The exact identity a sleep request names; the host refuses it when anything moved. */
export type SleepCandidate = Readonly<{
  runtimeSessionId: string
  generation: number
  harnessRunId: string
  runVersion: number
}>

/** The most sessions one pass asks to sleep, so a long-idle workspace settles over a few polls. */
export const SLEEP_PLAN_BATCH = 4

const ACTIVE_RUN_STATES: ReadonlySet<string> = new Set([
  'resolving',
  'starting',
  'working',
  'awaiting_input',
  'awaiting_approval',
])

const ENDED_SESSION_STATES: ReadonlySet<string> = new Set([
  'archived',
  'completed',
  'failed',
  'cancelled',
])

/** Why a session cannot sleep now, in words a menu can show, or its candidate when it can. */
export function sleepCandidateFor(
  session: SleepPlanSession,
  runs: readonly SleepPlanRun[]
): SleepCandidate | Readonly<{ reason: string }> {
  if (ENDED_SESSION_STATES.has(session.state)) return { reason: 'The session has ended.' }
  if (session.sleeping) return { reason: 'The session is already asleep.' }
  if (session.hasActivity !== true) return { reason: 'Nothing was asked in this session yet.' }
  const own = runs.filter((run) => run.runtimeSessionId === session.id)
  const active = own.filter((run) => ACTIVE_RUN_STATES.has(run.state))
  if (active.length === 0) return { reason: 'No agent is running in this session.' }
  if (active.length > 1) return { reason: 'More than one agent is active in this session.' }
  const run = active[0]!
  if (run.alongside) return { reason: 'More than one agent is active in this session.' }
  if (run.state === 'awaiting_approval' || (run.pendingApprovals ?? 0) > 0)
    return { reason: 'The agent is waiting for your approval.' }
  if (run.state !== 'awaiting_input') return { reason: 'The agent is still working.' }
  if (!run.terminalId) return { reason: 'Only an agent running in a terminal can sleep.' }
  if (!run.resumable || !run.id || run.version === undefined)
    return { reason: 'This agent cannot reopen its conversation, so it stays awake.' }
  return {
    runtimeSessionId: session.id,
    generation: session.generation ?? 1,
    harnessRunId: run.id,
    runVersion: run.version,
  }
}

export function isSleepCandidate(
  value: SleepCandidate | Readonly<{ reason: string }>
): value is SleepCandidate {
  return 'harnessRunId' in value
}

/**
 * The sessions to ask the host to put to sleep this pass: candidates that are not shown and not
 * already being asked, at most `SLEEP_PLAN_BATCH`, in list order.
 */
export function planIdleSleep(input: {
  sessions: readonly SleepPlanSession[]
  runs: readonly SleepPlanRun[]
  shownSessionIds: ReadonlySet<string>
  inFlight: ReadonlySet<string>
  limit?: number
}): SleepCandidate[] {
  const limit = input.limit ?? SLEEP_PLAN_BATCH
  const planned: SleepCandidate[] = []
  for (const session of input.sessions) {
    if (planned.length >= limit) break
    if (input.shownSessionIds.has(session.id) || input.inFlight.has(session.id)) continue
    const candidate = sleepCandidateFor(session, input.runs)
    if (isSleepCandidate(candidate)) planned.push(candidate)
  }
  return planned
}
