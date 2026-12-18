// Session sleep (adea#394): the host's recheck before an idle agent's terminal is ended.
//
// The client plans (it knows which sessions are on screen); the host decides. A sleep request
// names the exact session generation, run id and run version the client planned on, and this
// check runs again on the host's own records in the same tick as the commit, so anything that
// moved in between (a new turn, an approval, typing, a second agent, a viewer on another machine,
// a relaunch) cancels the sleep instead of ending live work. Only a terminal agent that finished
// its turn and can reopen its conversation natively sleeps: the run is `awaiting_input` after a
// finished prompt, its program reported nothing blocking, and the harness recorded its own
// conversation id. Everything else in the session (other shells, dev servers, the worktree, the
// transcript) is left as it is. The planner's shape follows Orca's hibernation planner and pane
// eligibility (stablyai/orca b0b4b139, MIT); no code is copied.
import type {
  DevError,
  HarnessRun,
  RuntimeSession,
} from '../../../../../../packages/types/src/dev-runtime'

/** Why a run ended when its session went to sleep (its `run.cancelled` detail). */
export const SESSION_SLEEPING =
  'The session went to sleep to free memory; its agent resumes when opened'

/** The shortest idle time an `idle` sleep accepts (the setting's floor). */
export const SLEEP_IDLE_MIN_MS = 60_000

export type SessionSleepFacts = Readonly<{
  session: RuntimeSession
  /** The run the request names, as the host holds it now. */
  run: HarnessRun | undefined
  expected: Readonly<{ generation: number; harnessRunId: string; runVersion: number }>
  reason: 'idle' | 'manual'
  /** For an `idle` sleep: how long the session must have been quiet. */
  idleAfterMs?: number
  now: number
  /** The newest of the run's last status change and the last line typed into the session. */
  lastActivityAt: number | undefined
  /** Other runs of the session still active (a second agent alongside, a child). */
  otherActiveRuns: number
  /** Whether the run's terminal still has its process (`undefined`: Core cannot be asked). */
  terminalAlive: boolean | undefined
  /** What the program in the terminal last reported about itself (OSC 7501). */
  terminalStatus: 'idle' | 'working' | 'done' | 'blocked' | 'error' | undefined
  /** Viewers of the session's terminals on other machines (paired or mobile). */
  externalViewers: number
  /** A structured (ACP / stream) connection of the session is open. */
  structuredLaneOpen: boolean
  /** The harness can reopen this run's conversation in a terminal. */
  resumable: boolean
}>

type Refusal = Readonly<{ code: DevError['code']; message: string }>

const refuse = (code: DevError['code'], message: string): Refusal => ({ code, message })

/** Why this session must not sleep now, or `undefined` when it may. */
export function sessionSleepRefusal(facts: SessionSleepFacts): Refusal | undefined {
  const { session, run, expected } = facts
  if (session.archived) return refuse('invalid_state', 'an archived session does not sleep')
  if (session.sleep) return refuse('invalid_state', 'the session is already asleep')
  if (session.generation !== expected.generation)
    return refuse('stale_generation', 'the session changed since it was planned to sleep')
  if (!run || run.runtimeSessionId !== session.id)
    return refuse('not_found', 'the agent run is not this session’s')
  // A turn that started since the plan moves the run: say what the person can act on.
  if (
    run.id === expected.harnessRunId &&
    run.version !== expected.runVersion &&
    run.state !== 'awaiting_input'
  )
    return refuse('stale_version', 'the agent is busy')
  if (run.id !== expected.harnessRunId || run.version !== expected.runVersion)
    return refuse('stale_version', 'the agent changed since the session was planned to sleep')
  if (run.alongside === true)
    return refuse('invalid_state', 'only the session’s own agent puts it to sleep')
  if (run.state !== 'awaiting_input')
    return refuse(
      'invalid_state',
      run.state === 'awaiting_approval'
        ? 'the agent is waiting for an approval'
        : 'the agent has not finished its turn'
    )
  if ((run.pendingApprovals?.length ?? 0) > 0)
    return refuse('invalid_state', 'the agent is waiting for an approval')
  if (session.hasActivity !== true)
    return refuse('invalid_state', 'nothing was asked in the session yet')
  if (facts.otherActiveRuns > 0)
    return refuse('invalid_state', 'another agent in the session is still active')
  if (run.terminalId === undefined)
    return refuse('capability_unavailable', 'only an agent running in a terminal sleeps')
  if (facts.terminalAlive !== true)
    return refuse('invalid_state', 'the agent’s terminal cannot be confirmed running')
  if (facts.terminalStatus === 'working' || facts.terminalStatus === 'blocked')
    return refuse('invalid_state', 'the agent reported it is still busy or waiting on you')
  if (facts.structuredLaneOpen)
    return refuse('invalid_state', 'the session has an open chat connection')
  if (facts.externalViewers > 0)
    return refuse('invalid_state', 'the session is open on another machine')
  if (!facts.resumable)
    return refuse('capability_unavailable', 'this agent cannot reopen its conversation')
  if (facts.reason === 'idle') {
    const after = facts.idleAfterMs ?? 0
    if (after < SLEEP_IDLE_MIN_MS)
      return refuse('invalid_state', 'an idle sleep needs an idle time of a minute or more')
    if (facts.lastActivityAt === undefined || facts.now - facts.lastActivityAt < after)
      return refuse('invalid_state', 'the session was used recently')
  }
  return undefined
}
