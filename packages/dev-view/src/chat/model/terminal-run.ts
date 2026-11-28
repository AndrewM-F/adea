import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

/**
 * A session whose harness was launched into a terminal (New session and ⌘⌥T start the CLI as the
 * program of a PTY, `attachTerminal`) has no structured driver: nothing streams its replies and
 * nothing takes chat input for it, and a CLI that never reports its state over OSC 7501 (Claude
 * Code) leaves the last lifecycle fact at `session.starting` for as long as it runs. Chat reads
 * that run from the session's own events instead of waiting on a "preparing" that never ends.
 */
export type SessionTerminalRun = Readonly<{ harnessRunId: string; terminalId?: string }>

const RUN_ENDED_KINDS: ReadonlySet<string> = new Set([
  'run.completed',
  'run.failed',
  'run.cancelled',
  'run.disconnected',
])
const SESSION_ENDED_KINDS: ReadonlySet<string> = new Set([
  'session.completed',
  'session.failed',
  'session.cancelled',
  'session.disconnected',
])

function payloadOf(event: RuntimeEvent): Record<string, unknown> | undefined {
  return event.payload !== null && typeof event.payload === 'object'
    ? (event.payload as Record<string, unknown>)
    : undefined
}

function sequenceOf(event: RuntimeEvent): bigint {
  try {
    return BigInt(event.seq)
  } catch {
    return -1n
  }
}

/**
 * The session's newest run in this generation when it runs in a terminal and has not ended, else
 * undefined (no run yet, a structured run, or one that finished). One pass in any order: the
 * newest `run.created` names the run, and only that run's facts count.
 */
export function sessionTerminalRun(
  events: readonly RuntimeEvent[],
  identity: Readonly<{ runtimeSessionId: string; generation: number }>
): SessionTerminalRun | undefined {
  let newest: { harnessRunId: string; seq: bigint } | undefined
  const terminals = new Map<string, string | undefined>()
  const ended = new Set<string>()
  for (const event of events) {
    if (
      event.runtimeSessionId !== identity.runtimeSessionId ||
      event.generation !== identity.generation
    )
      continue
    const payload = payloadOf(event)
    const harnessRunId =
      typeof payload?.harnessRunId === 'string' ? payload.harnessRunId : event.harnessRunId
    if (!harnessRunId) continue
    if (event.kind === 'run.created') {
      const seq = sequenceOf(event)
      if (!newest || seq > newest.seq) newest = { harnessRunId, seq }
    }
    if (event.kind === 'run.created' || event.kind === 'run.starting') {
      const terminalId = typeof payload?.terminalId === 'string' ? payload.terminalId : undefined
      if (payload?.transport === 'pty_process' || terminalId)
        terminals.set(harnessRunId, terminalId ?? terminals.get(harnessRunId))
    }
    if (RUN_ENDED_KINDS.has(event.kind) || SESSION_ENDED_KINDS.has(event.kind))
      ended.add(harnessRunId)
  }
  if (!newest || !terminals.has(newest.harnessRunId) || ended.has(newest.harnessRunId))
    return undefined
  const terminalId = terminals.get(newest.harnessRunId)
  return { harnessRunId: newest.harnessRunId, ...(terminalId ? { terminalId } : {}) }
}

/**
 * Whether the session's newest run in this generation has ended: a `run.*` or `session.*` end fact
 * names it. The session's lifecycle stays `active` after its harness exits on its own (a CLI killed
 * in its terminal, or gone with the app), so the lifecycle alone would keep chat "Working" next to
 * the "Session disconnected" line. The newest `run.created` names the run; without one in the
 * window, the run of the newest event that names any.
 */
export function sessionRunEnded(
  events: readonly RuntimeEvent[],
  identity: Readonly<{ runtimeSessionId: string; generation: number }>
): boolean {
  let created: { harnessRunId: string; seq: bigint } | undefined
  let latest: { harnessRunId: string; seq: bigint } | undefined
  const ended = new Set<string>()
  for (const event of events) {
    if (
      event.runtimeSessionId !== identity.runtimeSessionId ||
      event.generation !== identity.generation
    )
      continue
    const payload = payloadOf(event)
    const harnessRunId =
      typeof payload?.harnessRunId === 'string' ? payload.harnessRunId : event.harnessRunId
    if (!harnessRunId) continue
    const seq = sequenceOf(event)
    if (event.kind === 'run.created' && (!created || seq > created.seq))
      created = { harnessRunId, seq }
    if (!latest || seq > latest.seq) latest = { harnessRunId, seq }
    if (RUN_ENDED_KINDS.has(event.kind) || SESSION_ENDED_KINDS.has(event.kind))
      ended.add(harnessRunId)
  }
  const run = created ?? latest
  return run !== undefined && ended.has(run.harnessRunId)
}
