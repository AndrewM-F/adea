import type { HarnessRun, RuntimeEvent } from '@adea-ai/types/dev-runtime'

import type { ConversationLaunchInput } from './types'
import { windowChange } from './window-transition'

/**
 * A session whose harness was launched into a terminal (New session and ⌘⌥T start the CLI as the
 * program of a PTY, `attachTerminal`) has no structured driver: nothing streams its replies and
 * nothing takes chat input for it, and a CLI that never reports its state over OSC 7501 (Claude
 * Code) leaves the last lifecycle fact at `session.starting` for as long as it runs. Chat reads
 * that run from the session's own events instead of waiting on a "preparing" that never ends.
 */
export type SessionTerminalRun = Readonly<{
  harnessRunId: string
  terminalId?: string
  /**
   * The host follows this harness's own session log (a `terminal.transcript_reference` fact names
   * the run): its messages, tool calls and replies arrive as the run's events, so chat draws them
   * as for a structured run and only types the person's messages into the TUI.
   */
  transcript?: string
  /** The installation, model and reasoning level the run was launched with, from its `run.created`. */
  installationId?: string
  modelId?: string
  effort?: string
  /**
   * What the harness says it runs on now (`run.settings_observed`, read from its own session log):
   * the model and level after a `/model` or `/effort` typed in its TUI, or the harness's own
   * defaults for a run launched without them. Newer than the launch facts whenever present.
   */
  observedModelId?: string
  observedEffort?: string
}>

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

/**
 * Which session a chat shows, and for which pane. A session can run more than one agent: the
 * session's own run, and runs launched alongside it into other panes of the session (a second
 * agent in a split). With `terminalId` the chat is that pane's: only the runs bound to that
 * terminal count. Without it the chat is the session's own: runs launched alongside it do not.
 */
export type SessionRunIdentity = Readonly<{
  runtimeSessionId: string
  generation: number
  terminalId?: string
}>

/**
 * The host's own records of the session's runs (`dev.harness.runs`). The host replays only the
 * newest events of a session to a stream that opens (500), so in a long conversation a run's
 * `run.created` and `run.starting` are no longer in the window a chat opened after an app restart
 * reads: the records name the run, its terminal and its launch where the window cannot.
 */
export type SessionRunRecord = Pick<
  HarnessRun,
  'id' | 'runtimeSessionId' | 'state' | 'installationId'
> &
  Partial<Pick<HarnessRun, 'terminalId' | 'modelId' | 'effort' | 'alongside' | 'startedAt'>>

/** Run states whose harness still runs. */
const LIVE_RUN_STATES: ReadonlySet<string> = new Set([
  'resolving',
  'starting',
  'working',
  'awaiting_input',
  'awaiting_approval',
])

function runIdOf(event: RuntimeEvent): string | undefined {
  const payload = payloadOf(event)
  return typeof payload?.harnessRunId === 'string' ? payload.harnessRunId : event.harnessRunId
}

/**
 * The runs of the session's generation a chat with this identity shows, as a test on a run id:
 * with a terminal, the runs bound to it (`run.created` / `run.starting` name it); without one,
 * every run not launched alongside the session's own (`run.created` says `alongside`). A run whose
 * `run.created` left the window counts for the session's own chat and for no pane's.
 */
export function sessionRunScope(
  events: readonly RuntimeEvent[],
  identity: SessionRunIdentity,
  records: readonly SessionRunRecord[] = []
): (harnessRunId: string) => boolean {
  const bound = new Set<string>()
  const alongside = new Set<string>()
  // The host's records say the same for a run whose facts left the window.
  for (const record of records) {
    if (record.runtimeSessionId !== identity.runtimeSessionId) continue
    if (identity.terminalId !== undefined && record.terminalId === identity.terminalId)
      bound.add(record.id)
    if (record.alongside === true) alongside.add(record.id)
  }
  for (const event of events) {
    if (
      event.runtimeSessionId !== identity.runtimeSessionId ||
      event.generation !== identity.generation ||
      (event.kind !== 'run.created' && event.kind !== 'run.starting')
    )
      continue
    const harnessRunId = runIdOf(event)
    if (!harnessRunId) continue
    const payload = payloadOf(event)
    if (identity.terminalId !== undefined && payload?.terminalId === identity.terminalId)
      bound.add(harnessRunId)
    if (event.kind === 'run.created' && payload?.alongside === true) alongside.add(harnessRunId)
  }
  return identity.terminalId !== undefined
    ? (harnessRunId) => bound.has(harnessRunId)
    : (harnessRunId) => !alongside.has(harnessRunId)
}

/**
 * The events a chat with this identity draws: the session's own facts (no run named) and the
 * events of the runs it shows (`sessionRunScope`), so two agents' conversations in one session
 * never mix. The same array when nothing is left out.
 */
export function sessionRunEvents(
  events: readonly RuntimeEvent[],
  identity: SessionRunIdentity,
  records: readonly SessionRunRecord[] = []
): readonly RuntimeEvent[] {
  const shows = sessionRunScope(events, identity, records)
  const kept = events.filter((event) => {
    const harnessRunId = runIdOf(event)
    return harnessRunId === undefined || shows(harnessRunId)
  })
  return kept.length === events.length ? events : kept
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
  identity: SessionRunIdentity,
  records: readonly SessionRunRecord[] = []
): SessionTerminalRun | undefined {
  let newest: { harnessRunId: string; seq: bigint; payload?: Record<string, unknown> } | undefined
  const terminals = new Map<string, string | undefined>()
  const ended = new Set<string>()
  const transcripts = new Map<string, string>()
  // Runs whose events include ones read from the harness's own log (`source: 'native'`).
  const native = new Set<string>()
  const observed = new Map<string, { seq: bigint; modelId?: string; effort?: string }>()
  const shows = sessionRunScope(events, identity, records)
  for (const event of events) {
    if (
      event.runtimeSessionId !== identity.runtimeSessionId ||
      event.generation !== identity.generation
    )
      continue
    const payload = payloadOf(event)
    const harnessRunId =
      typeof payload?.harnessRunId === 'string' ? payload.harnessRunId : event.harnessRunId
    if (!harnessRunId || !shows(harnessRunId)) continue
    if (event.kind === 'run.created') {
      const seq = sequenceOf(event)
      if (!newest || seq > newest.seq)
        newest = { harnessRunId, seq, ...(payload ? { payload } : {}) }
    }
    if (event.kind === 'run.created' || event.kind === 'run.starting') {
      const terminalId = typeof payload?.terminalId === 'string' ? payload.terminalId : undefined
      if (payload?.transport === 'pty_process' || terminalId)
        terminals.set(harnessRunId, terminalId ?? terminals.get(harnessRunId))
    }
    if (event.kind === 'terminal.transcript_reference' && typeof payload?.format === 'string')
      transcripts.set(harnessRunId, payload.format)
    if (event.source === 'native') native.add(harnessRunId)
    if (event.kind === 'run.settings_observed') {
      const seq = sequenceOf(event)
      const previous = observed.get(harnessRunId)
      if (!previous || seq > previous.seq)
        observed.set(harnessRunId, {
          seq,
          ...(typeof payload?.modelId === 'string' ? { modelId: payload.modelId } : {}),
          ...(typeof payload?.effort === 'string' ? { effort: payload.effort } : {}),
        })
    }
    if (RUN_ENDED_KINDS.has(event.kind) || SESSION_ENDED_KINDS.has(event.kind))
      ended.add(harnessRunId)
  }
  if (!newest) {
    const record = newestLiveRecord(records, identity, shows)
    if (!record?.terminalId || ended.has(record.id)) return undefined
    const now = observed.get(record.id)
    // The reference fact is recorded once per run; events the host read from the harness's own
    // log say the same once it has left the window.
    const transcript = transcripts.get(record.id) ?? (native.has(record.id) ? 'native' : undefined)
    return {
      harnessRunId: record.id,
      terminalId: record.terminalId,
      ...(transcript ? { transcript } : {}),
      installationId: record.installationId,
      ...(record.modelId !== undefined ? { modelId: record.modelId } : {}),
      ...(record.effort !== undefined ? { effort: record.effort } : {}),
      ...(now?.modelId !== undefined ? { observedModelId: now.modelId } : {}),
      ...(now?.effort !== undefined ? { observedEffort: now.effort } : {}),
    }
  }
  if (!terminals.has(newest.harnessRunId) || ended.has(newest.harnessRunId)) return undefined
  const terminalId = terminals.get(newest.harnessRunId)
  const transcript = transcripts.get(newest.harnessRunId)
  const facts = newest.payload
  const now = observed.get(newest.harnessRunId)
  return {
    harnessRunId: newest.harnessRunId,
    ...(terminalId ? { terminalId } : {}),
    ...(transcript ? { transcript } : {}),
    ...(typeof facts?.installationId === 'string' ? { installationId: facts.installationId } : {}),
    ...(typeof facts?.modelId === 'string' ? { modelId: facts.modelId } : {}),
    ...(typeof facts?.effort === 'string' ? { effort: facts.effort } : {}),
    ...(now?.modelId !== undefined ? { observedModelId: now.modelId } : {}),
    ...(now?.effort !== undefined ? { observedEffort: now.effort } : {}),
  }
}

/** The newest record of a live run this chat shows, by when it started. */
function newestLiveRecord(
  records: readonly SessionRunRecord[],
  identity: SessionRunIdentity,
  shows: (harnessRunId: string) => boolean
): SessionRunRecord | undefined {
  let newest: SessionRunRecord | undefined
  for (const record of records) {
    if (record.runtimeSessionId !== identity.runtimeSessionId || !shows(record.id)) continue
    if (!LIVE_RUN_STATES.has(record.state)) continue
    if (!newest || (record.startedAt ?? '') > (newest.startedAt ?? '')) newest = record
  }
  return newest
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
  identity: SessionRunIdentity
): boolean {
  let created: { harnessRunId: string; seq: bigint } | undefined
  let latest: { harnessRunId: string; seq: bigint } | undefined
  const ended = new Set<string>()
  const shows = sessionRunScope(events, identity)
  for (const event of events) {
    if (
      event.runtimeSessionId !== identity.runtimeSessionId ||
      event.generation !== identity.generation
    )
      continue
    const payload = payloadOf(event)
    const harnessRunId =
      typeof payload?.harnessRunId === 'string' ? payload.harnessRunId : event.harnessRunId
    if (!harnessRunId || !shows(harnessRunId)) continue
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

/** How to start the harness of an ended run again in the same session, from its `run.created`. */
type SessionRunRelaunch = Readonly<{
  harnessInstallationId: string
  agentProfileId: string
  agentProfileVersion: number
  modelId?: string
  effort?: string
}>

/**
 * A run that ended: its process exited or crashed, it was stopped, or it was live when an earlier
 * app process quit. A run that ran in a terminal counts too (its CLI exited, `/exit` or a crash):
 * chat is a view of the session, not of one run, so it offers to start the harness again either
 * way instead of going dead on "Chat is unavailable while the runtime is completed."
 */
export type SessionEndedRun = Readonly<{
  harnessRunId: string
  /** The run ran as the program of a terminal (`attachTerminal`), not as a structured run. */
  terminal?: true
  /** What the host saw end it, in its own words, when the end fact says. */
  detail?: string
  /** The same harness and profile, when the window still holds the run's `run.created`. */
  relaunch?: SessionRunRelaunch
}>

/**
 * The session's newest run in this generation when it has ended, else undefined (no run yet, or a
 * live run). The newest `run.created` names the run, as in `sessionRunEnded`.
 */
export function sessionEndedRun(
  events: readonly RuntimeEvent[],
  identity: SessionRunIdentity
): SessionEndedRun | undefined {
  let created: { harnessRunId: string; seq: bigint; payload?: Record<string, unknown> } | undefined
  let latest: { harnessRunId: string; seq: bigint } | undefined
  const terminal = new Set<string>()
  const ended = new Map<string, { detail?: string }>()
  const shows = sessionRunScope(events, identity)
  for (const event of events) {
    if (
      event.runtimeSessionId !== identity.runtimeSessionId ||
      event.generation !== identity.generation
    )
      continue
    const payload = payloadOf(event)
    const harnessRunId =
      typeof payload?.harnessRunId === 'string' ? payload.harnessRunId : event.harnessRunId
    if (!harnessRunId || !shows(harnessRunId)) continue
    const seq = sequenceOf(event)
    if (event.kind === 'run.created' && (!created || seq > created.seq))
      created = { harnessRunId, seq, ...(payload ? { payload } : {}) }
    if (!latest || seq > latest.seq) latest = { harnessRunId, seq }
    if (
      (event.kind === 'run.created' || event.kind === 'run.starting') &&
      (payload?.transport === 'pty_process' || typeof payload?.terminalId === 'string')
    )
      terminal.add(harnessRunId)
    if (RUN_ENDED_KINDS.has(event.kind) || SESSION_ENDED_KINDS.has(event.kind)) {
      const detail =
        typeof payload?.detail === 'string'
          ? payload.detail
          : typeof payload?.reason === 'string'
            ? payload.reason
            : undefined
      // The run's own end fact says why; the session's end fact after it says nothing more.
      const said = detail ?? ended.get(harnessRunId)?.detail
      ended.set(harnessRunId, said !== undefined ? { detail: said } : {})
    }
  }
  const run = created ?? latest
  if (!run) return undefined
  const end = ended.get(run.harnessRunId)
  if (!end) return undefined
  const facts = created?.harnessRunId === run.harnessRunId ? created.payload : undefined
  const relaunch: SessionRunRelaunch | undefined =
    typeof facts?.installationId === 'string' &&
    typeof facts.agentProfileId === 'string' &&
    typeof facts.agentProfileVersion === 'number'
      ? {
          harnessInstallationId: facts.installationId,
          agentProfileId: facts.agentProfileId,
          agentProfileVersion: facts.agentProfileVersion,
          ...(typeof facts.modelId === 'string' ? { modelId: facts.modelId } : {}),
          ...(typeof facts.effort === 'string' ? { effort: facts.effort } : {}),
        }
      : undefined
  return {
    harnessRunId: run.harnessRunId,
    ...(terminal.has(run.harnessRunId) ? { terminal: true as const } : {}),
    ...(end.detail !== undefined ? { detail: end.detail } : {}),
    ...(relaunch ? { relaunch } : {}),
  }
}

/**
 * The launch that starts an ended run's harness again: the same installation, profile, model and
 * level. A run that named no model ran on the harness's own default, and so does its restart.
 */
export function sessionRunRelaunchInput(run: SessionEndedRun): ConversationLaunchInput | undefined {
  if (!run.relaunch) return undefined
  return {
    ...run.relaunch,
    ...(run.relaunch.modelId === undefined ? { harnessDefaultModel: true } : {}),
  }
}

/**
 * Whether the session's newest run in this generation is a structured run that has had nothing to
 * work on yet: no message was handed to it and its harness has said nothing (Start again, or a
 * launch with no first message). Such a run is waiting for the person, so chat must not say it is
 * working or responding, whatever the host's run state reads while it starts. The newest
 * `run.created` names the run; without one in the window this is false.
 */
export function sessionRunAwaitingFirstMessage(
  events: readonly RuntimeEvent[],
  identity: SessionRunIdentity
): boolean {
  let created: { harnessRunId: string; seq: bigint } | undefined
  const terminal = new Set<string>()
  const engaged = new Set<string>()
  const ended = new Set<string>()
  const shows = sessionRunScope(events, identity)
  for (const event of events) {
    if (
      event.runtimeSessionId !== identity.runtimeSessionId ||
      event.generation !== identity.generation
    )
      continue
    const payload = payloadOf(event)
    const harnessRunId =
      typeof payload?.harnessRunId === 'string' ? payload.harnessRunId : event.harnessRunId
    if (!harnessRunId || !shows(harnessRunId)) continue
    const seq = sequenceOf(event)
    if (event.kind === 'run.created' && (!created || seq > created.seq))
      created = { harnessRunId, seq }
    if (
      (event.kind === 'run.created' || event.kind === 'run.starting') &&
      (payload?.transport === 'pty_process' || typeof payload?.terminalId === 'string')
    )
      terminal.add(harnessRunId)
    // A message handed to the run, or anything its harness reported, is work under way.
    if (event.kind === 'turn.user_input' || event.source !== 'host') engaged.add(harnessRunId)
    if (RUN_ENDED_KINDS.has(event.kind) || SESSION_ENDED_KINDS.has(event.kind))
      ended.add(harnessRunId)
  }
  if (!created) return false
  const id = created.harnessRunId
  return !terminal.has(id) && !engaged.has(id) && !ended.has(id)
}

/**
 * Whether the person's newest message to a run whose transcript comes from the harness's own log
 * still waits for the turn's end: a `turn.user_input` of that run after its last `turn.result`.
 */
export function nativeTurnOpen(events: readonly RuntimeEvent[], harnessRunId: string): boolean {
  let input = -1n
  let result = -1n
  for (const event of events) {
    if (event.harnessRunId !== harnessRunId || event.source !== 'native') continue
    const seq = sequenceOf(event)
    if (event.kind === 'turn.user_input' && seq > input) input = seq
    if (event.kind === 'turn.result' && seq > result) result = seq
  }
  return input > result
}

/**
 * Whether a tool call of the run is still open (started, not completed or failed): a CLI that
 * asks before it runs a tool waits on the person in its own screen meanwhile.
 */
export function nativeCallOpen(events: readonly RuntimeEvent[], harnessRunId: string): boolean {
  const open = new Set<string>()
  for (const event of events) {
    if (event.harnessRunId !== harnessRunId || event.source !== 'native') continue
    const callId = payloadOf(event)?.callId
    if (typeof callId !== 'string') continue
    if (event.kind === 'tool.requested' || event.kind === 'tool.started') open.add(callId)
    if (event.kind === 'tool.completed' || event.kind === 'tool.failed') open.delete(callId)
  }
  return open.size > 0
}

/** The five run facts a chat surface derives from one retained window. */
export type ChatRunStateProjection = Readonly<{
  events: readonly RuntimeEvent[]
  terminalRun: SessionTerminalRun | undefined
  runEnded: boolean
  awaitingFirstMessage: boolean
  endedRun: SessionEndedRun | undefined
}>

export type ChatRunStateCache = Readonly<{
  derive: (
    events: readonly RuntimeEvent[],
    identity: SessionRunIdentity,
    records?: readonly SessionRunRecord[]
  ) => ChatRunStateProjection
}>

/** Kinds whose presence or eviction can change what the run scans report. */
const RUN_SCAN_KINDS: ReadonlySet<string> = new Set([
  'run.created',
  'run.starting',
  'terminal.transcript_reference',
  'run.settings_observed',
  'run.completed',
  'run.failed',
  'run.cancelled',
  'run.disconnected',
  'session.completed',
  'session.failed',
  'session.cancelled',
  'session.disconnected',
])

const EMPTY_RUN_RECORDS: readonly SessionRunRecord[] = []

type CachedRunState = {
  runtimeSessionId: string
  generation: number
  terminalId?: string
  records: readonly SessionRunRecord[]
  rawEvents: readonly RuntimeEvent[]
  projection: ChatRunStateProjection
  filterShows: (harnessRunId: string) => boolean
  scanShows: (harnessRunId: string) => boolean
  createdRunId?: string
  latestEvent?: RuntimeEvent
  latestRunId?: string
  latestSeq: bigint
  nativeCounts: Map<string, number>
  engagedCounts: Map<string, number>
}

/**
 * Caches the five full-window run scans for ChatView. A streamed token (or any
 * event whose kind cannot move run state) updates the window's filtered event
 * list, the newest event and the native/engaged membership counts in place; the
 * full scans run again only when a run-moving kind enters or leaves the window.
 */
const build = (
  events: readonly RuntimeEvent[],
  identity: SessionRunIdentity,
  records: readonly SessionRunRecord[]
): CachedRunState => {
  const filterShows = sessionRunScope(events, identity, records)
  const keptRaw: RuntimeEvent[] = []
  for (const event of events) {
    const harnessRunId = runIdOf(event)
    if (harnessRunId === undefined || filterShows(harnessRunId)) keptRaw.push(event)
  }
  const kept = keptRaw.length === events.length ? events : keptRaw
  const scanShows = sessionRunScope(kept, identity, records)
  const terminalRun = sessionTerminalRun(kept, identity, records)
  const runEnded = sessionRunEnded(kept, identity)
  const awaitingFirstMessage = sessionRunAwaitingFirstMessage(kept, identity)
  const endedRun = sessionEndedRun(kept, identity)

  let createdRunId: string | undefined
  let createdSeq: bigint | undefined
  let latestEvent: RuntimeEvent | undefined
  let latestRunId: string | undefined
  let latestSeq = -1n
  const nativeCounts = new Map<string, number>()
  const engagedCounts = new Map<string, number>()
  for (const event of kept) {
    const harnessRunId = runIdOf(event)
    if (!harnessRunId || !scanShows(harnessRunId)) continue
    const seq = sequenceOf(event)
    if (event.kind === 'run.created' && (createdSeq === undefined || seq > createdSeq)) {
      createdRunId = harnessRunId
      createdSeq = seq
    }
    if (!latestEvent || seq > latestSeq) {
      latestEvent = event
      latestRunId = harnessRunId
      latestSeq = seq
    }
    if (event.source === 'native')
      nativeCounts.set(harnessRunId, (nativeCounts.get(harnessRunId) ?? 0) + 1)
    if (event.kind === 'turn.user_input' || event.source !== 'host')
      engagedCounts.set(harnessRunId, (engagedCounts.get(harnessRunId) ?? 0) + 1)
  }
  return {
    runtimeSessionId: identity.runtimeSessionId,
    generation: identity.generation,
    ...(identity.terminalId !== undefined ? { terminalId: identity.terminalId } : {}),
    records,
    rawEvents: events,
    projection: { events: kept, terminalRun, runEnded, awaitingFirstMessage, endedRun },
    filterShows,
    scanShows,
    ...(createdRunId !== undefined ? { createdRunId } : {}),
    ...(latestEvent !== undefined
      ? { latestEvent, latestRunId: latestRunId!, latestSeq }
      : { latestSeq }),
    nativeCounts,
    engagedCounts,
  }
}

export function createChatRunStateCache(): ChatRunStateCache {
  let state: CachedRunState | undefined

  const recompute = (
    events: readonly RuntimeEvent[],
    identity: SessionRunIdentity,
    records: readonly SessionRunRecord[]
  ): ChatRunStateProjection => {
    state = build(events, identity, records)
    return state.projection
  }

  return {
    derive(events, identity, records = []) {
      const normalizedRecords = records.length === 0 ? EMPTY_RUN_RECORDS : records
      const current = state
      if (
        current === undefined ||
        current.runtimeSessionId !== identity.runtimeSessionId ||
        current.generation !== identity.generation ||
        current.terminalId !== identity.terminalId ||
        current.records !== normalizedRecords
      )
        return recompute(events, identity, normalizedRecords)
      if (current.rawEvents === events) return current.projection

      const change = windowChange(current.rawEvents, events)
      if (
        change.kind === 'reset' ||
        change.kind === 'prepend' ||
        (change.kind === 'append' && change.added.length !== 1)
      )
        return recompute(events, identity, normalizedRecords)
      if (change.kind === 'none') {
        current.rawEvents = events
        return current.projection
      }

      const added = change.added[0]!
      const evicted = change.kind === 'slide' ? change.evicted[0] : undefined
      if (
        RUN_SCAN_KINDS.has(added.kind) ||
        (evicted !== undefined && RUN_SCAN_KINDS.has(evicted.kind))
      )
        return recompute(events, identity, normalizedRecords)
      if (evicted !== undefined && evicted === current.latestEvent)
        return recompute(events, identity, normalizedRecords)

      const oldKept = current.projection.events
      const oldAllKept = oldKept === current.rawEvents
      const evictedKept =
        evicted !== undefined && (oldAllKept || (oldKept.length > 0 && oldKept[0] === evicted))
      const addedRunId = runIdOf(added)
      const addedKept = addedRunId === undefined || current.filterShows(addedRunId)

      let nextKept: readonly RuntimeEvent[]
      if (evicted === undefined) {
        if (addedKept) {
          if (oldAllKept) nextKept = events
          else nextKept = [...oldKept, added]
        } else {
          nextKept = oldKept
        }
      } else {
        const rest = evictedKept ? oldKept.slice(1) : oldKept
        if (addedKept) nextKept = [...rest, added]
        else nextKept = rest
        if (nextKept.length === events.length) nextKept = events
      }

      const shownInScans = (event: RuntimeEvent): string | undefined => {
        const harnessRunId = runIdOf(event)
        return harnessRunId && current.scanShows(harnessRunId) ? harnessRunId : undefined
      }

      const previousLatestRunId = current.latestRunId
      let nativeMembershipChanged = false
      const adjustNative = (harnessRunId: string, delta: number) => {
        const before = current.nativeCounts.get(harnessRunId) ?? 0
        const after = before + delta
        if (after > 0) current.nativeCounts.set(harnessRunId, after)
        else current.nativeCounts.delete(harnessRunId)
        if (before > 0 !== after > 0) nativeMembershipChanged = true
      }
      const adjustEngaged = (harnessRunId: string, delta: number) => {
        const before = current.engagedCounts.get(harnessRunId) ?? 0
        const after = before + delta
        if (after > 0) current.engagedCounts.set(harnessRunId, after)
        else current.engagedCounts.delete(harnessRunId)
      }

      const createdRunId = current.createdRunId
      const engagedBefore =
        createdRunId !== undefined && (current.engagedCounts.get(createdRunId) ?? 0) > 0

      const removeEvent = (event: RuntimeEvent) => {
        const harnessRunId = shownInScans(event)
        if (harnessRunId === undefined) return
        if (event.source === 'native') adjustNative(harnessRunId, -1)
        if (event.kind === 'turn.user_input' || event.source !== 'host')
          adjustEngaged(harnessRunId, -1)
      }
      const addEvent = (event: RuntimeEvent) => {
        const harnessRunId = shownInScans(event)
        if (harnessRunId === undefined) return
        const seq = sequenceOf(event)
        if (!current.latestEvent || seq > current.latestSeq) {
          current.latestEvent = event
          current.latestRunId = harnessRunId
          current.latestSeq = seq
        }
        if (event.source === 'native') adjustNative(harnessRunId, 1)
        if (event.kind === 'turn.user_input' || event.source !== 'host')
          adjustEngaged(harnessRunId, 1)
      }
      if (evicted !== undefined && evictedKept) removeEvent(evicted)
      if (addedKept) addEvent(added)

      const engagedAfter =
        createdRunId !== undefined && (current.engagedCounts.get(createdRunId) ?? 0) > 0
      if (createdRunId === undefined && previousLatestRunId !== current.latestRunId)
        return recompute(events, identity, normalizedRecords)

      const awaitingFirstMessage =
        engagedBefore !== engagedAfter
          ? sessionRunAwaitingFirstMessage(nextKept, identity)
          : current.projection.awaitingFirstMessage
      const terminalRun =
        !createdRunId && nativeMembershipChanged
          ? sessionTerminalRun(nextKept, identity, normalizedRecords)
          : current.projection.terminalRun

      const projection: ChatRunStateProjection = {
        events: nextKept,
        terminalRun,
        runEnded: current.projection.runEnded,
        awaitingFirstMessage,
        endedRun: current.projection.endedRun,
      }
      current.rawEvents = events
      current.projection = projection
      return projection
    },
  }
}
