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
  /** The host says the harness can reopen this run's conversation in a terminal. */
  resumable?: boolean
  alongside?: boolean
  startedAt?: string
  pendingApprovals?: number
  /** The agent waits on a question of its own: shown as awaiting input, yet mid-turn. */
  pendingQuestion?: true
}>

/** The exact identity a sleep request names; the host refuses it when anything moved. */
export type SleepCandidate = Readonly<{
  runtimeSessionId: string
  generation: number
  harnessRunId: string
  runVersion: number
}>

/** The most sessions one pass puts to sleep, so a long-idle workspace settles over a few polls. */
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

/**
 * Why a session cannot sleep now, in words a menu can show. `busy`: its agent is in a turn, so
 * Sleep is shown but cannot be chosen until the turn ends.
 */
export type SleepRefusal = Readonly<{ reason: string; busy?: true }>

/**
 * The runs of each session, grouped once per run snapshot. Filtering the whole list for every
 * session made a scheduler pass sessions × runs (500 sessions × 2,000 runs).
 */
const runsBySessionCache = new WeakMap<
  readonly SleepPlanRun[],
  ReadonlyMap<string, SleepPlanRun[]>
>()
const noRuns: readonly SleepPlanRun[] = []

function runsBySession(runs: readonly SleepPlanRun[]): ReadonlyMap<string, SleepPlanRun[]> {
  const known = runsBySessionCache.get(runs)
  if (known) return known
  const grouped = new Map<string, SleepPlanRun[]>()
  for (const run of runs) {
    const sessionId = run.runtimeSessionId
    const own = grouped.get(sessionId)
    if (own) own.push(run)
    else grouped.set(sessionId, [run])
  }
  runsBySessionCache.set(runs, grouped)
  return grouped
}

/** Why a session cannot sleep now, or its candidate when it can, given only its own runs. */
function sleepCandidateFromOwnRuns(
  session: SleepPlanSession,
  own: readonly SleepPlanRun[]
): SleepCandidate | SleepRefusal {
  if (ENDED_SESSION_STATES.has(session.state)) return { reason: 'The session has ended.' }
  if (session.sleeping) return { reason: 'The session is already asleep.' }
  if (session.hasActivity !== true) return { reason: 'Nothing was asked in this session yet.' }
  const active = own.filter((run) => ACTIVE_RUN_STATES.has(run.state))
  if (active.length === 0) return { reason: 'No agent is running in this session.' }
  if (active.length > 1) return { reason: 'More than one agent is active in this session.' }
  const run = active[0]!
  if (run.alongside) return { reason: 'More than one agent is active in this session.' }
  // What the agent is cannot change within a turn: an agent that can never sleep is not shown as
  // one that is only busy now.
  if (!run.terminalId) return { reason: 'Only an agent running in a terminal can sleep.' }
  // `resumable` is the host's own rule (`reopensInTerminal` on its run list), the one its sleep
  // checks: an agent it would refuse is never offered Sleep.
  if (!run.resumable || !run.id || run.version === undefined)
    return { reason: 'This agent cannot reopen its conversation, so it stays awake.' }
  if (run.state === 'awaiting_approval' || (run.pendingApprovals ?? 0) > 0)
    return { reason: 'The agent is waiting for your approval.' }
  if (run.pendingQuestion) return { reason: 'The agent is waiting for your answer.' }
  if (run.state !== 'awaiting_input') return { reason: 'The agent is busy.', busy: true }
  return {
    runtimeSessionId: session.id,
    generation: session.generation ?? 1,
    harnessRunId: run.id,
    runVersion: run.version,
  }
}

/** Why a session cannot sleep now, or its candidate when it can. */
export function sleepCandidateFor(
  session: SleepPlanSession,
  runs: readonly SleepPlanRun[]
): SleepCandidate | SleepRefusal {
  return sleepCandidateFromOwnRuns(session, runsBySession(runs).get(session.id) ?? noRuns)
}

export function isSleepCandidate(value: SleepCandidate | SleepRefusal): value is SleepCandidate {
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
  const grouped = runsBySession(input.runs)
  const planned: SleepCandidate[] = []
  for (const session of input.sessions) {
    if (planned.length >= limit) break
    if (input.shownSessionIds.has(session.id) || input.inFlight.has(session.id)) continue
    const candidate = sleepCandidateFromOwnRuns(session, grouped.get(session.id) ?? noRuns)
    if (isSleepCandidate(candidate)) planned.push(candidate)
  }
  return planned
}
