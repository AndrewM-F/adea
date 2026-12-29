// Pure projection from the bounded transcript rows to the turns the chat canvas
// draws: one person's prompt, then everything the agent did after it, in the
// order it arrived.
//
// What this module may decide, and what it may not:
//
// - A turn BOUNDARY is a `turn.user_input` event. That is the same boundary the
//   History pane already uses for its prompt list, and it is a fact about the
//   event kind, not about payload content.
// - Consecutive `turn.assistant_delta` events from one harness run and one
//   generation are joined into one block of prose, because a delta is by
//   definition a fragment of the text that follows it. Anything else between two
//   deltas (a tool, an approval, a different run) ends the block.
// - Assistant content that carries a producer-assigned `messageId` is one message.
//   The deltas of that message, the final `turn.assistant_message` that replaces
//   them (`supersedes: 'deltas'`) and the `turn.result` that references it share one
//   entry, drawn where the first delta arrived, so a finished answer is never shown
//   twice and a stream that is replaced does not jump. The identity is scoped to its
//   session, generation, run and source: the same id from another run or source is a
//   different message. Events with no `messageId` (rows retained from before it
//   existed) keep the run-and-generation grouping below.
// - An approval or question outcome (`*.resolved`, `*.expired`) is drawn on its request
//   only when the wire gate accepted both payloads and they agree: the outcome's
//   `requestEventId` is the request's canonical event id in the same session and
//   generation, its `requestId` is the request's own, and both are the same kind of
//   interaction. The first outcome settles the request; an outcome that pairs with
//   nothing (its request left the window, or it conflicts) stays a line of its own that
//   says only what its event kind says. A legacy payload is never paired by its text.
// - A tool or subagent observation is correlated only through the producer's call
//   identity, and only when the wire gate accepted the whole versioned event. The
//   events of one call (session, generation, run, source, family and `callId`) share
//   one entry, drawn where the first arrived; its phase moves forward only and a
//   terminal phase is final. The contract is an observation log, so an output, a
//   duration, a name, an input or a parent observed after the end is still the
//   producer's fact: it fills what was never observed and never rewrites what was. A call whose `parentCallId` names another call of the
//   same turn and scope is drawn inside it. An absent or unknown parent, a parent
//   the producer reported two ways, a cycle or an ambiguous parent leave the call
//   where it arrived; nesting is never guessed from names, order or timing. A call
//   deeper than `CHAT_CALL_DEPTH_LIMIT` levels is listed beside its deepest drawn
//   ancestor's children. Any other `tool.*` event (a legacy payload with no
//   `schemaVersion`) stays its own line and carries a status only when its own event
//   kind states one (`*.completed`, `*.failed`).
// - A structured result (`terminal.output`, `test_run.observed`, `failure.observed`,
//   `files.changed`, `plan.observed`, `task.observed`) is drawn only after the wire
//   gate accepted the whole event. Snapshots of one identity (terminal and command,
//   test run, change set, plan, task) share one entry at the position of the first;
//   a later snapshot replaces it by arrival unless the producer already ended the
//   work (a terminal status), after which it only joins the entry's event ids.
//   `complete: true` says a snapshot lists every item of its collection; it does
//   not end the work, so a later snapshot still replaces it. A command's state moves
//   forward only and a finish is final, but terminal chunks keep extending the output
//   by their `sequence` within their own stream (`stdout`, `stderr`, `combined`),
//   after the finish too; an old or repeated sequence of a stream is ignored, and the
//   text is redacted once over the joined start of the output, never chunk by chunk.
//   A failure is a fact and keeps its own entry.
// - Source-reported summaries are snapshots, not a stream. A `turn.reasoning_summary`
//   (identity `summaryId`) and a `turn.method_step_summary` (identity `methodId` +
//   `stepId`) each carry the whole current text and a revision. The canvas draws one
//   stable entry per identity at the position its first snapshot arrived, replaced
//   by a later snapshot only when its revision is higher and the last one was not
//   already terminal; an older, repeated or post-terminal snapshot is folded into
//   that entry without changing it. The identity includes session, generation, run
//   and source, so two runs that reuse an id never merge.
// - No event disappears. A kind the chat has no dedicated presentation for is an
//   `other` entry with its kind as the label, in position.
import type {
  RuntimeEvent,
  RuntimeMethodStepSummary,
  RuntimeReasoningSummary,
} from '@adea-ai/types/dev-runtime'
import { validateRuntimeQuestionAnswers } from '@adea-ai/types/dev-runtime-wire'
import {
  redactDisplay,
  redactAssistantDeltaFragments,
  assistantMessageKey as assistantKey,
  redactAssistantDeltaGroup,
  sameRun,
  type ChatCall,
  type ChatResponseReferences,
  type ChatTranscriptItem,
} from '../presentation'
import {
  resultIdentity,
  resultSettled,
  TERMINAL_TEXT_LIMIT,
  type ChatResult,
  type ChatTerminalResult,
} from './results'
import { followRedaction, parseTerminalOutput } from './terminal-style'
import { isHiddenChatEventKind, runEndLinkKey, runEndsToldBySession } from './lifecycle'

/** Longest assistant block the canvas renders; longer text is cut and says so. */
export const CHAT_ASSISTANT_TEXT_LIMIT = 32_768

export type ChatTurnText = Readonly<{
  type: 'text'
  /** Stable for the block's lifetime: the first event's id. */
  id: string
  text: string
  /** Where the prose came from; `delta` blocks are the ones that can still grow. */
  source: 'delta' | 'message' | 'result'
  truncated: boolean
  failed: boolean
  eventIds: readonly string[]
  /** Sources and cited spans the producer sent with this final message, when they validated. */
  references?: ChatResponseReferences
  /** The summary a `turn.result` sent for this message, bounded; the message's end, not a second answer. */
  summary?: string
}>

export type ChatTurnReasoning = Readonly<{
  type: 'reasoning'
  /** Stable for the summary's lifetime: its first snapshot's event id. */
  id: string
  summary: RuntimeReasoningSummary
  eventIds: readonly string[]
}>

type ChatTurnMethodStep = Readonly<{
  stepId: string
  position: number
  summary: RuntimeMethodStepSummary
}>

export type ChatTurnMethod = Readonly<{
  type: 'method'
  /** Stable for the method's lifetime: its first step snapshot's event id. */
  id: string
  methodId: string
  /** Ordered by the producer's `position`; arrival order breaks a tie. */
  steps: readonly ChatTurnMethodStep[]
  eventIds: readonly string[]
}>

export type ChatTurnActivity = Readonly<{
  type: 'activity'
  id: string
  item: ChatTranscriptItem
}>

/**
 * A structured result the producer observed (terminal output, test run, failure,
 * changed files, plan, task). Snapshots of one identity share an entry; terminal
 * chunks extend it. See `buildChatTurns`.
 */
export type ChatTurnResult = Readonly<{
  type: 'result'
  /** Stable for the result's lifetime: its first event's id. */
  id: string
  result: ChatResult
  eventIds: readonly string[]
}>

/** How deep a call tree is drawn; a deeper call is listed with its deepest drawn ancestor's children. */
export const CHAT_CALL_DEPTH_LIMIT = 6

/**
 * One tool or subagent call: every event the producer sent for its `callId`, merged,
 * and the calls it parented. `call` is the merged view (see `buildChatTurns`).
 */
export type ChatTurnCall = Readonly<{
  type: 'call'
  /** Stable for the call's lifetime: its first event's id. */
  id: string
  call: ChatCall
  /** This call's own events, not its children's. */
  eventIds: readonly string[]
  children: readonly ChatTurnCall[]
  /** The producer named two different parents for this call, so it is not nested. */
  parentConflict?: true
}>

/**
 * How a request ended, once the runtime reported it and the canvas could pair the
 * report with the request it answers (see `buildChatTurns`).
 */
export type ChatTurnOutcome = Readonly<{
  decision: 'approved' | 'denied' | 'answered' | 'expired'
  /** The outcome event, so a reveal request for it lands on the request's entry. */
  eventId: string
  decidedAt?: string
}>
export type ChatTurnApproval = Readonly<{
  type: 'approval'
  id: string
  item: ChatTranscriptItem
  outcome?: ChatTurnOutcome
}>
export type ChatTurnQuestion = Readonly<{
  type: 'question'
  id: string
  item: ChatTranscriptItem
  outcome?: ChatTurnOutcome
}>
export type ChatTurnNotice = Readonly<{ type: 'notice'; id: string; item: ChatTranscriptItem }>

export type ChatTurnEntry =
  | ChatTurnText
  | ChatTurnReasoning
  | ChatTurnMethod
  | ChatTurnActivity
  | ChatTurnCall
  | ChatTurnResult
  | ChatTurnApproval
  | ChatTurnQuestion
  | ChatTurnNotice

export type ChatTurn = Readonly<{
  /** The prompt's event id, or `lead` for events that precede any prompt. */
  id: string
  user?: ChatTranscriptItem
  entries: readonly ChatTurnEntry[]
}>

export type ChatTurnProjection = Readonly<{
  turns: readonly ChatTurn[]
  /** Event id → the entry id that renders it, so a reveal request finds a merged block. */
  entryByEventId: ReadonlyMap<string, string>
}>

const LEAD_TURN_ID = 'lead'

function resultFailed(item: ChatTranscriptItem): boolean {
  const payload = item.event?.payload
  if (payload === null || typeof payload !== 'object') return false
  const record = payload as Record<string, unknown>
  return record.isError === true || record.is_error === true
}

function join(
  parts: readonly string[],
  alreadyTruncated: boolean
): { text: string; truncated: boolean } {
  const text = parts.join('')
  if (text.length <= CHAT_ASSISTANT_TEXT_LIMIT) return { text, truncated: alreadyTruncated }
  // The redacted body keeps whole code points, so the limit can fall between the
  // halves of an astral character; drop the high half rather than show half a
  // character.
  const last = text.charCodeAt(CHAT_ASSISTANT_TEXT_LIMIT - 1)
  const end =
    last >= 0xd800 && last <= 0xdbff ? CHAT_ASSISTANT_TEXT_LIMIT - 1 : CHAT_ASSISTANT_TEXT_LIMIT
  return { text: text.slice(0, end), truncated: true }
}

type OpenTurn = { id: string; user?: ChatTranscriptItem; entries: ChatTurnEntry[] }
type ReasoningState = {
  entries: ChatTurnEntry[]
  at: number
  id: string
  revision: number
  terminal: boolean
  eventIds: string[]
  summary: RuntimeReasoningSummary
}
type MethodState = {
  entries: ChatTurnEntry[]
  at: number
  id: string
  methodId: string
  steps: Map<
    string,
    { order: number; summary: RuntimeMethodStepSummary; revision: number; terminal: boolean }
  >
  eventIds: string[]
}

type ResultState = {
  entries: ChatTurnEntry[]
  at: number
  id: string
  eventIds: string[]
  result: ChatResult
  /** Terminal only: the unredacted start of the output, bounded to the scan window. */
  raw: string
  /**
   * The newest text sequence taken per stream. Each stream is ordered on its own: a
   * `combined` sequence says nothing about `stdout` or `stderr`, so one counter for
   * the whole command would drop admissible chunks of the other streams.
   */
  lastSequence: Map<string, bigint>
  /** Streams whose newest chunk ended in CR: a LF opening the next one ends the same line. */
  openReturns: Set<string>
  streams: Set<string>
  /** The newest event folded in; the parsed output is cached on it. */
  last: object
}

/**
 * The parsed and redacted output of one command, by the newest event it was built
 * from. A command's output is the join of every chunk still retained, so it is
 * parsed once per change of that join, not once per chunk and not again on the
 * next frame when nothing reached it; the raw text is compared, so an eviction
 * that shortens the join never reuses a stale answer.
 */
const terminalShown = new WeakMap<
  object,
  Readonly<{
    raw: string
    text: string
    spans: ChatTerminalResult['spans']
    cut: boolean
  }>
>()

function terminalDisplay(state: ResultState, next: ChatTerminalResult): ChatTerminalResult {
  let shown = terminalShown.get(state.last)
  if (shown === undefined || shown.raw !== state.raw) {
    // The raw text is the joined chunks, so a sequence split between two chunks is
    // whole here; one the output still ends inside is held back until it is.
    const parsed = parseTerminalOutput(state.raw)
    const redacted = redactDisplay(parsed.text, TERMINAL_TEXT_LIMIT, {
      layout: true,
      trace: parsed.spans.length > 0,
    })
    shown = {
      raw: state.raw,
      text: redacted.text,
      spans: redacted.sources === undefined ? [] : followRedaction(parsed.spans, redacted.sources),
      cut: redacted.truncated || state.raw.length >= TERMINAL_RAW_LIMIT,
    }
    terminalShown.set(state.last, shown)
  }
  return {
    ...next,
    text: shown.text,
    spans: shown.spans,
    cut: shown.cut,
    streams: [...state.streams] as ChatTerminalResult['streams'],
  }
}

const TERMINAL_RANK = { started: 0, output: 1, finished: 2 } as const

/** The most raw terminal text kept to join and redact: the wire's own string maximum. */
const TERMINAL_RAW_LIMIT = 65_536

type CallState = {
  entries: ChatTurnEntry[]
  at: number
  /** The scope the call id is unique in, with the family; parents are looked up in it. */
  scope: string
  id: string
  eventIds: string[]
  call: ChatCall
  terminal: boolean
  parentConflict: boolean
}

const CALL_PHASE_RANK: Record<ChatCall['phase'], number> = {
  requested: 0,
  started: 1,
  progress: 2,
  completed: 3,
  failed: 3,
  cancelled: 3,
}

const isTerminal = (status: string) =>
  status === 'completed' || status === 'failed' || status === 'cancelled'

/** Two runs, generations, sessions or sources that reuse an id are different summaries. */
function summaryScope(item: ChatTranscriptItem): readonly unknown[] {
  const event = item.event
  return [event?.runtimeSessionId, event?.generation, event?.harnessRunId, event?.source]
}

/**
 * A question outcome settles its request only if its answers hold up against the
 * retained request (required questions answered, known questions and options, matching
 * answer forms), as the host checks at admission. An approval, or an expiry, has none.
 */
function answersMatch(request: RuntimeEvent, outcome: RuntimeEvent): boolean {
  if (outcome.kind !== 'question.resolved') return true
  try {
    validateRuntimeQuestionAnswers(request.payload, outcome.payload)
    return true
  } catch {
    return false
  }
}

/** A slot whose entry was folded into an earlier one; removed once the turn is built. */
const FOLDED = Object.freeze({}) as unknown as ChatTurnEntry

type OpenRequest = {
  entries: ChatTurnEntry[]
  at: number
  requestId: string
  family: 'approval' | 'question'
  settled: boolean
  /** The request as retained, for the host's own checks of an outcome against it. */
  event: RuntimeEvent
}

type MessageProse = {
  entries: ChatTurnEntry[]
  /** Where the message is drawn: the position of its first block. */
  at: number
  id: string
  settled: boolean
  /** Positions of later blocks of the same message, folded away once it settles. */
  later: { at: number; ids: string[] }[]
  eventIds: string[]
  failed: boolean
  summary?: string
}

/** The most of a result's summary kept with its message. */
const RESULT_SUMMARY_LIMIT = 500

function boundedSummary(body: string): string {
  const characters = Array.from(body)
  return characters.length <= RESULT_SUMMARY_LIMIT
    ? body
    : characters.slice(0, RESULT_SUMMARY_LIMIT).join('')
}

/**
 * Group projected transcript rows into turns.
 *
 * The input order is the arrival order and is preserved; this never sorts,
 * dedupes or drops. Prose comes from each row's `body`, the layout-preserving
 * form (a delta's whitespace is part of the text that follows it); the row's
 * `text` is the trimmed one-line form used for labels.
 */
const launchArgvPrompt = (item: ChatTranscriptItem) => {
  const payload = item.event?.payload
  return (
    payload !== null &&
    typeof payload === 'object' &&
    (payload as Record<string, unknown>).transport === 'launch_argv'
  )
}

const promptWords = (item: ChatTranscriptItem) =>
  (item.body ?? item.text ?? '').replace(/\s+/g, ' ').trim()

/**
 * Two adjacent prompts of one run where one is the host's record of the first prompt it put on the
 * harness's command line (`launch_argv`) and the other is the harness's own record of receiving it:
 * the same message, told twice. The harness's copy can lead with the workspace memory preamble.
 */
function echoesLaunchPrompt(earlier: ChatTranscriptItem, later: ChatTranscriptItem): boolean {
  const earlierLaunch = launchArgvPrompt(earlier)
  if (earlierLaunch === launchArgvPrompt(later)) return false
  const left = earlier.event
  const right = later.event
  if (
    !left ||
    !right ||
    left.runtimeSessionId !== right.runtimeSessionId ||
    left.generation !== right.generation ||
    (left.harnessRunId !== undefined &&
      right.harnessRunId !== undefined &&
      left.harnessRunId !== right.harnessRunId)
  )
    return false
  const launched = promptWords(earlierLaunch ? earlier : later)
  const echoed = promptWords(earlierLaunch ? later : earlier)
  return launched !== '' && echoed.includes(launched.slice(0, 500))
}

export function buildChatTurns(items: readonly ChatTranscriptItem[]): ChatTurnProjection {
  return foldChatTurns(items)
}

function foldChatTurns(items: readonly ChatTranscriptItem[]): ChatTurnProjection {
  const turns: { id: string; user?: ChatTranscriptItem; entries: ChatTurnEntry[] }[] = []
  const entryByEventId = new Map<string, string>()
  let open: { id: string; user?: ChatTranscriptItem; entries: ChatTurnEntry[] } | undefined
  const safeDelta = new Map<
    ChatTranscriptItem,
    { body?: string; truncated: boolean; continuation?: boolean }
  >()
  for (let index = 0; index < items.length;) {
    if (items[index]?.kind !== 'turn.assistant_delta') {
      index += 1
      continue
    }
    const start = index
    while (index < items.length && items[index]?.kind === 'turn.assistant_delta') index += 1
    const streak = items.slice(start, index)
    const sanitized = redactAssistantDeltaFragments(streak)
    streak.forEach((item, partIndex) => safeDelta.set(item, sanitized[partIndex]!))
  }
  let pendingDelta:
    | {
        first: ChatTranscriptItem
        items: ChatTranscriptItem[]
        ids: string[]
        truncated: boolean
        key: string | undefined
      }
    | undefined

  const index = (eventId: string, entryId: string) => entryByEventId.set(eventId, entryId)
  const prose = new Map<string, MessageProse>()
  const requests = new Map<string, OpenRequest>()

  const reasoning = new Map<string, ReasoningState>()
  const methods = new Map<string, MethodState>()
  const results = new Map<string, ResultState>()
  // Every result entry is written once, after the whole window was folded: a
  // command's output used to be re-parsed and re-redacted over its whole joined
  // text for every chunk, which made a long-running command quadratic per frame.
  const resultStates: ResultState[] = []
  const foldResult = (turn: OpenTurn, item: ChatTranscriptItem) => {
    const result = item.result as ChatResult
    const identity = resultIdentity(result)
    const key = identity === undefined ? undefined : JSON.stringify([summaryScope(item), identity])
    const known = key === undefined ? undefined : results.get(key)
    const payload = item.event?.payload as
      | { text?: string; sequence?: string; stream?: string }
      | undefined
    const chunk = typeof payload?.text === 'string' ? payload.text : ''
    const sequence = result.type === 'terminal' ? BigInt(payload?.sequence ?? '0') : 0n
    const stream = payload?.stream ?? 'combined'
    if (!known) {
      const state: ResultState = {
        entries: turn.entries,
        at: turn.entries.length,
        id: item.id,
        eventIds: [item.id],
        result,
        raw: chunk.replace(/\r\n?/g, '\n').slice(0, TERMINAL_RAW_LIMIT),
        lastSequence: new Map(chunk === '' ? [] : [[stream, sequence]]),
        openReturns: new Set(chunk.endsWith('\r') ? [stream] : []),
        streams: new Set(result.type === 'terminal' ? result.streams : []),
        last: item.event ?? item,
      }
      // Reserved here, drawn by `settleResults`.
      turn.entries.push(FOLDED)
      resultStates.push(state)
      if (key !== undefined) results.set(key, state)
      index(item.id, item.id)
      return
    }
    known.eventIds.push(item.id)
    known.last = item.event ?? item
    index(item.id, known.id)
    if (result.type === 'terminal') {
      const previous = known.result as ChatTerminalResult
      // Output is the producer's fact even after the command finished, so a chunk newer
      // than the last one of its own stream still extends the text. An old or repeated
      // sequence of that stream adds nothing.
      const last = known.lastSequence.get(stream)
      if (chunk !== '' && (last === undefined || sequence > last)) {
        known.lastSequence.set(stream, sequence)
        const rest =
          known.openReturns.has(stream) && chunk.startsWith('\n') ? chunk.slice(1) : chunk
        if (chunk.endsWith('\r')) known.openReturns.add(stream)
        else known.openReturns.delete(stream)
        if (known.raw.length < TERMINAL_RAW_LIMIT)
          known.raw = (known.raw + rest.replace(/\r\n?/g, '\n')).slice(0, TERMINAL_RAW_LIMIT)
      }
      for (const named of result.streams) known.streams.add(named)
      // The command's own state moves forward only and a finish is final.
      const advances =
        !resultSettled(previous) && TERMINAL_RANK[result.phase] >= TERMINAL_RANK[previous.phase]
      const base = advances ? result : previous
      known.result = {
        ...base,
        ...(base.command === undefined && (result.command ?? previous.command) !== undefined
          ? { command: (result.command ?? previous.command)! }
          : {}),
        ...(base.exitCode === undefined && (result.exitCode ?? previous.exitCode) !== undefined
          ? { exitCode: (result.exitCode ?? previous.exitCode)! }
          : {}),
        ...(base.durationMs === undefined &&
        (result.durationMs ?? previous.durationMs) !== undefined
          ? { durationMs: (result.durationMs ?? previous.durationMs)! }
          : {}),
      }
    } else if (!resultSettled(known.result)) known.result = result
  }
  const settleResults = () => {
    for (const state of resultStates)
      state.entries[state.at] = {
        type: 'result',
        id: state.id,
        result:
          state.result.type === 'terminal' ? terminalDisplay(state, state.result) : state.result,
        eventIds: state.eventIds,
      }
  }
  const calls = new Map<string, CallState>()
  const callStates: CallState[] = []
  const foldCall = (turn: OpenTurn, item: ChatTranscriptItem) => {
    const call = item.call as ChatCall
    const scope = JSON.stringify(summaryScope(item))
    const key = JSON.stringify([scope, call.family, call.callId])
    const known = calls.get(key)
    if (!known) {
      const state: CallState = {
        entries: turn.entries,
        at: turn.entries.length,
        scope,
        id: item.id,
        eventIds: [item.id],
        call,
        terminal: isTerminal(call.phase),
        parentConflict: false,
      }
      calls.set(key, state)
      callStates.push(state)
      turn.entries.push({ type: 'call', id: item.id, call, eventIds: [item.id], children: [] })
      return
    }
    known.eventIds.push(item.id)
    const merged = known.call
    const parent = merged.parentCallId === undefined ? call.parentCallId : merged.parentCallId
    if (
      merged.parentCallId !== undefined &&
      call.parentCallId !== undefined &&
      merged.parentCallId !== call.parentCallId
    )
      known.parentConflict = true
    // The phase moves forward and a terminal phase is final, but the contract is an
    // observation log, not a state machine: output, duration, name, input and parent
    // observed after the call ended are still the producer's facts. A later event
    // replaces an earlier value only while the call is still open; once ended, it
    // fills what was never observed and never rewrites what was.
    const stillOpen = !known.terminal
    const advances = stillOpen && CALL_PHASE_RANK[call.phase] >= CALL_PHASE_RANK[merged.phase]
    known.call = {
      ...merged,
      ...(advances ? { phase: call.phase } : {}),
      ...(parent !== undefined ? { parentCallId: parent } : {}),
      ...(merged.name === undefined && call.name !== undefined ? { name: call.name } : {}),
      ...(merged.input === undefined && call.input !== undefined ? { input: call.input } : {}),
      ...(merged.ends === undefined && call.ends !== undefined ? { ends: call.ends } : {}),
      ...(merged.exit === undefined && call.exit !== undefined ? { exit: call.exit } : {}),
      ...(call.output !== undefined && (advances || merged.output === undefined)
        ? { output: call.output }
        : {}),
      ...(call.durationMs !== undefined && (advances || merged.durationMs === undefined)
        ? { durationMs: call.durationMs }
        : {}),
    }
    known.terminal = isTerminal(known.call.phase)
  }
  /** Lay the turn's calls out as trees once every event of the window has been seen. */
  const nestCalls = () => {
    const byScope = new Map<string, CallState[]>()
    for (const state of callStates) {
      const id = JSON.stringify([state.scope, state.call.callId])
      const sameCall = byScope.get(id)
      if (sameCall) sameCall.push(state)
      else byScope.set(id, [state])
    }
    const parentOf = new Map<CallState, CallState>()
    for (const state of callStates) {
      const parentId = state.call.parentCallId
      if (typeof parentId !== 'string' || state.parentConflict) continue
      const candidates = (byScope.get(JSON.stringify([state.scope, parentId])) ?? []).filter(
        (candidate) => candidate !== state && candidate.entries === state.entries
      )
      // Two calls of different families with the parent's id: which one is meant is unknown.
      if (candidates.length === 1) parentOf.set(state, candidates[0]!)
    }
    // Mark calls whose parent chain reaches a cycle. The old per-call walk
    // repeated the same parent links for every descendant, making a deep chain
    // quadratic. Parent edges only get removed below, so reachability can only
    // change from cyclic to acyclic.
    const cycleReachability = new Map<CallState, 'visiting' | 'cyclic' | 'acyclic'>()
    for (const state of callStates) {
      if (cycleReachability.has(state)) continue
      const path: CallState[] = []
      let up: CallState | undefined = state
      while (up !== undefined && !cycleReachability.has(up)) {
        cycleReachability.set(up, 'visiting')
        path.push(up)
        up = parentOf.get(up)
      }
      const reachesCycle =
        up !== undefined &&
        (cycleReachability.get(up) === 'visiting' || cycleReachability.get(up) === 'cyclic')
      const status = reachesCycle ? 'cyclic' : 'acyclic'
      for (const call of path) cycleReachability.set(call, status)
    }

    const childrenByParent = new Map<CallState, CallState[]>()
    for (const [child, parent] of parentOf) {
      const children = childrenByParent.get(parent)
      if (children) children.push(child)
      else childrenByParent.set(parent, [child])
    }
    // Preserve the previous arrival-order behavior: when this call's chain
    // reaches a cycle, cut this call's parent edge. Descendants that depended
    // on that edge also stop reaching any cycle, and each is invalidated once.
    for (const state of callStates) {
      if (cycleReachability.get(state) !== 'cyclic') continue
      parentOf.delete(state)
      const stack = [state]
      while (stack.length > 0) {
        const detached = stack.pop()!
        if (cycleReachability.get(detached) !== 'cyclic') continue
        cycleReachability.set(detached, 'acyclic')
        for (const child of childrenByParent.get(detached) ?? []) stack.push(child)
      }
    }
    // Resolve ancestors once, from root toward leaf. At the depth limit, cache
    // the nearest ancestor with room for a child so long chains do not repeatedly
    // walk their original parent links. Iteration also handles reverse arrival.
    const depth = new Map<CallState, number>()
    const drawnParents = new Map<CallState, CallState | undefined>()
    const nearestRoom = new Map<CallState, CallState | undefined>()
    for (const state of callStates) {
      const path: CallState[] = []
      let current: CallState | undefined = state
      while (current !== undefined && !depth.has(current)) {
        path.push(current)
        current = parentOf.get(current)
      }
      while (path.length > 0) {
        const call = path.pop()!
        const parent = parentOf.get(call)
        const drawn = parent === undefined ? undefined : nearestRoom.get(parent)
        const level = drawn === undefined ? 0 : depth.get(drawn)! + 1
        drawnParents.set(call, drawn)
        depth.set(call, level)
        nearestRoom.set(call, level < CHAT_CALL_DEPTH_LIMIT - 1 ? call : drawn)
      }
    }
    const drawnParent = (state: CallState) => drawnParents.get(state)
    const children = new Map<CallState, CallState[]>()
    for (const state of callStates) {
      const parent = drawnParent(state)
      if (parent === undefined) continue
      const siblings = children.get(parent)
      if (siblings) siblings.push(state)
      else children.set(parent, [state])
    }
    const build = (state: CallState): ChatTurnCall => ({
      type: 'call',
      id: state.id,
      call: state.call,
      eventIds: [...state.eventIds],
      children: (children.get(state) ?? []).map(build),
      ...(state.parentConflict ? { parentConflict: true as const } : {}),
    })
    const root = (state: CallState): CallState => {
      let top = state
      for (let up = drawnParent(top); up !== undefined; up = drawnParent(up)) top = up
      return top
    }
    for (const state of callStates) {
      const top = root(state)
      // A reveal request for any event of the tree lands on the line that is drawn.
      for (const eventId of state.eventIds) entryByEventId.set(eventId, top.id)
      state.entries[state.at] = top === state ? build(state) : FOLDED
    }
  }
  const foldReasoning = (turn: OpenTurn, item: ChatTranscriptItem) => {
    const summary = item.summary as RuntimeReasoningSummary
    const key = JSON.stringify([summaryScope(item), summary.summaryId])
    const known = reasoning.get(key)
    if (!known) {
      const entry: ChatTurnReasoning = {
        type: 'reasoning',
        id: item.id,
        summary,
        eventIds: [item.id],
      }
      turn.entries.push(entry)
      reasoning.set(key, {
        entries: turn.entries,
        at: turn.entries.length - 1,
        id: item.id,
        revision: summary.revision,
        terminal: isTerminal(summary.status),
        eventIds: [item.id],
        summary,
      })
      index(item.id, item.id)
      return
    }
    known.eventIds.push(item.id)
    index(item.id, known.id)
    if (summary.revision > known.revision && !known.terminal) {
      known.summary = summary
      known.revision = summary.revision
      known.terminal = isTerminal(summary.status)
    }
    known.entries[known.at] = {
      type: 'reasoning',
      id: known.id,
      summary: known.summary,
      eventIds: [...known.eventIds],
    }
  }
  const foldMethod = (turn: OpenTurn, item: ChatTranscriptItem) => {
    const summary = item.summary as RuntimeMethodStepSummary
    const key = JSON.stringify([summaryScope(item), summary.methodId])
    let known = methods.get(key)
    if (!known) {
      known = {
        entries: turn.entries,
        at: turn.entries.length,
        id: item.id,
        methodId: summary.methodId,
        steps: new Map(),
        eventIds: [],
      }
      methods.set(key, known)
      turn.entries.push({
        type: 'method',
        id: item.id,
        methodId: summary.methodId,
        steps: [],
        eventIds: [],
      })
    }
    known.eventIds.push(item.id)
    index(item.id, known.id)
    const step = known.steps.get(summary.stepId)
    if (!step) {
      known.steps.set(summary.stepId, {
        order: known.steps.size,
        summary,
        revision: summary.revision,
        terminal: isTerminal(summary.status),
      })
    } else if (summary.revision > step.revision && !step.terminal) {
      // A step keeps the position its first snapshot gave it.
      step.summary = { ...summary, position: step.summary.position }
      step.revision = summary.revision
      step.terminal = isTerminal(summary.status)
    }
    known.entries[known.at] = {
      type: 'method',
      id: known.id,
      methodId: known.methodId,
      steps: [...known.steps.entries()]
        .toSorted(
          ([, left], [, right]) =>
            left.summary.position - right.summary.position || left.order - right.order
        )
        .map(([stepId, entry]) => ({
          stepId,
          position: entry.summary.position,
          summary: entry.summary,
        })),
      eventIds: [...known.eventIds],
    }
  }

  const flushDelta = () => {
    if (!pendingDelta || !open) return
    const { first, items: deltaItems, ids, truncated: cut, key } = pendingDelta
    pendingDelta = undefined
    const safeItems = deltaItems.map((item) => {
      const safe = safeDelta.get(item)
      return safe
        ? {
            ...item,
            body: safe.body,
            bodyTruncated: item.bodyTruncated || safe.truncated,
            event: undefined,
          }
        : item
    })
    const body = redactAssistantDeltaGroup(safeItems)
    const { text, truncated } = join([body.body], cut || body.truncated)
    open.entries.push({
      type: 'text',
      id: first.id,
      text,
      source: 'delta',
      truncated,
      failed: false,
      eventIds: ids,
    })
    for (const id of ids) index(id, first.id)
    if (key === undefined) return
    const at = open.entries.length - 1
    const known = prose.get(key)
    if (known && known.entries === open.entries) known.later.push({ at, ids })
    else
      prose.set(key, {
        entries: open.entries,
        at,
        id: first.id,
        settled: false,
        later: [],
        eventIds: [...ids],
        failed: false,
      })
  }

  const current = () => {
    if (!open) {
      open = { id: LEAD_TURN_ID, entries: [] }
      turns.push(open)
    }
    return open
  }

  const toldBySession = runEndsToldBySession(items)
  for (const item of items) {
    // Lifecycle bookkeeping (a run starting, ready, completed) is not something the person reads.
    if (isHiddenChatEventKind(item.kind) || toldBySession.has(item.id)) continue
    if (item.kind === 'turn.user_input') {
      flushDelta()
      if (open?.user && open.entries.length === 0 && echoesLaunchPrompt(open.user, item)) {
        // The harness's own record of the prompt it was started with: one bubble, not two.
        index(item.id, open.id)
        continue
      }
      open = { id: item.id, user: item, entries: [] }
      turns.push(open)
      index(item.id, item.id)
      continue
    }
    const turn = current()
    if (item.kind === 'turn.assistant_delta') {
      const key = assistantKey(item)
      const settled = key === undefined ? undefined : prose.get(key)
      if (settled?.settled === true && settled.entries === turn.entries) {
        // A late fragment of a message its final text already replaced: the final
        // text is the complete message, so the fragment only joins its event ids.
        settled.eventIds.push(item.id)
        turn.entries[settled.at] = {
          ...(turn.entries[settled.at] as ChatTurnText),
          eventIds: [...settled.eventIds],
        }
        index(item.id, settled.id)
        continue
      }
      const safe = safeDelta.get(item)
      // `undefined` from an existing sanitizer result means sanitized/omitted,
      // not "try the raw body again". Only an absent result may fall back.
      const text = safe === undefined ? item.body : safe.body
      if (
        (text === undefined || text.length === 0) &&
        safe?.continuation !== true &&
        item.withheldRun === undefined
      ) {
        // An empty fragment adds no prose but is still an event: keep it visible.
        // The LF half of a CRLF split across fragments is empty too, yet it
        // continues the prose run instead of interrupting it.
        flushDelta()
        const truncated = item.bodyTruncated === true || safe?.truncated === true
        if (truncated) {
          // Preserve an explicit safety/truncation signal even when no safe
          // prose remains to display.
          turn.entries.push({
            type: 'text',
            id: item.id,
            text: '',
            source: 'delta',
            truncated: true,
            failed: false,
            eventIds: [item.id],
          })
        } else {
          const safeItem = safe
            ? {
                ...item,
                text: undefined,
                body: safe.body,
                bodyTruncated: item.bodyTruncated || safe.truncated,
                event: undefined,
              }
            : item
          turn.entries.push({ type: 'activity', id: item.id, item: safeItem })
        }
        index(item.id, item.id)
        continue
      }
      if (pendingDelta && (!sameRun(pendingDelta.first, item) || pendingDelta.key !== key))
        flushDelta()
      if (!pendingDelta) pendingDelta = { first: item, items: [], ids: [], truncated: false, key }
      pendingDelta.truncated ||= item.bodyTruncated === true || safe?.truncated === true
      pendingDelta.items.push(
        safe
          ? {
              ...item,
              body: safe.body,
              bodyTruncated: item.bodyTruncated || safe.truncated,
              event: undefined,
            }
          : item
      )
      pendingDelta.ids.push(item.id)
      continue
    }
    flushDelta()
    if (item.call !== undefined && item.event !== undefined) {
      foldCall(turn, item)
      continue
    }
    if (item.result !== undefined && item.event !== undefined) {
      foldResult(turn, item)
      continue
    }
    if (item.role === 'reasoning' && item.summary) {
      foldReasoning(turn, item)
      continue
    }
    if (item.role === 'method' && item.summary) {
      foldMethod(turn, item)
      continue
    }
    const interaction = item.interaction
    if (interaction?.phase === 'outcome' && item.event !== undefined) {
      const family = item.kind.startsWith('approval.') ? 'approval' : 'question'
      const target = requests.get(
        JSON.stringify([
          item.event.runtimeSessionId,
          item.event.generation,
          interaction.requestEventId,
        ])
      )
      const entry = target?.entries[target.at]
      if (
        target !== undefined &&
        entry !== undefined &&
        (entry.type === 'approval' || entry.type === 'question') &&
        !target.settled &&
        target.family === family &&
        target.requestId === interaction.requestId &&
        // The host closes a request only from the same adapter source and the same run;
        // an outcome from a lower tier or another run is not this request's outcome.
        target.event.source === item.event.source &&
        target.event.harnessRunId === item.event.harnessRunId &&
        answersMatch(target.event, item.event)
      ) {
        target.settled = true
        target.entries[target.at] = {
          ...entry,
          outcome: {
            decision: interaction.decision,
            eventId: item.id,
            ...(interaction.decidedAt !== undefined ? { decidedAt: interaction.decidedAt } : {}),
          },
        }
        index(item.id, entry.id)
        continue
      }
    }
    if (item.kind === 'turn.assistant_message' || item.kind === 'turn.result') {
      const key = assistantKey(item)
      const known = key === undefined ? undefined : prose.get(key)
      const mine = known !== undefined && known.entries === turn.entries ? known : undefined
      if (item.kind === 'turn.result' && mine !== undefined) {
        // The result references a message already drawn: it ends that message, it is
        // not a second answer, whether or not it carries a summary. A failure it
        // reports marks that message; its summary stays with the message.
        mine.eventIds.push(item.id)
        mine.failed ||= resultFailed(item)
        if (item.body !== undefined) mine.summary = boundedSummary(item.body)
        turn.entries[mine.at] = {
          ...(turn.entries[mine.at] as ChatTurnText),
          failed: mine.failed,
          eventIds: [...mine.eventIds],
          ...(mine.summary !== undefined ? { summary: mine.summary } : {}),
        }
        index(item.id, mine.id)
        continue
      }
      // A final that passed the supersession contract is the whole message. When it is
      // blank (`body` is undefined) it still replaces the stream: the message is empty,
      // and the deltas it replaces must not stay on screen as if they were its text.
      const supersedes = item.kind === 'turn.assistant_message' && mine !== undefined
      if (item.body === undefined && !supersedes) {
        turn.entries.push({ type: 'notice', id: item.id, item })
      } else {
        const { text, truncated } =
          item.body === undefined
            ? { text: '', truncated: false }
            : join([item.body], item.bodyTruncated === true)
        // Spans are in the coordinates of the body; once the display cut shortens
        // it, a span reaching past the cut cites words that are no longer shown.
        // It stays counted in `cited` and is reported as unmarked.
        const references =
          item.references !== undefined && item.body !== undefined && text.length < item.body.length
            ? {
                ...item.references,
                citations: item.references.citations.filter(
                  (citation) => citation.end <= text.length
                ),
              }
            : item.references
        const entry: ChatTurnText = {
          type: 'text',
          id: item.id,
          text,
          source: item.kind === 'turn.result' ? 'result' : 'message',
          truncated,
          failed: item.kind === 'turn.result' && resultFailed(item),
          eventIds: [item.id],
          ...(references !== undefined ? { references } : {}),
        }
        if (supersedes) {
          // The final text replaces the stream it supersedes, in the stream's place and
          // under its id, so the drawn block keeps its node and position.
          for (const later of mine.later) {
            turn.entries[later.at] = FOLDED
            for (const id of later.ids) index(id, mine.id)
            mine.eventIds.push(...later.ids)
          }
          mine.later = []
          mine.eventIds.push(item.id)
          mine.settled = true
          turn.entries[mine.at] = {
            ...entry,
            id: mine.id,
            failed: mine.failed,
            eventIds: [...mine.eventIds],
            ...(mine.summary !== undefined ? { summary: mine.summary } : {}),
          }
          index(item.id, mine.id)
          continue
        }
        turn.entries.push(entry)
        if (key !== undefined && item.kind === 'turn.assistant_message')
          prose.set(key, {
            entries: turn.entries,
            at: turn.entries.length - 1,
            id: item.id,
            settled: true,
            later: [],
            eventIds: [item.id],
            failed: false,
          })
      }
    } else if (item.role === 'approval' || item.role === 'question') {
      turn.entries.push({ type: item.role, id: item.id, item })
      if (interaction?.phase === 'requested' && item.event !== undefined)
        requests.set(
          JSON.stringify([item.event.runtimeSessionId, item.event.generation, item.id]),
          {
            entries: turn.entries,
            at: turn.entries.length - 1,
            requestId: interaction.requestId,
            family: item.role,
            settled: false,
            event: item.event,
          }
        )
    } else if (item.role === 'status') {
      turn.entries.push({ type: 'notice', id: item.id, item })
    } else {
      turn.entries.push({ type: 'activity', id: item.id, item })
    }
    index(item.id, item.id)
  }
  flushDelta()
  settleResults()
  nestCalls()
  for (const turn of turns)
    if (turn.entries.includes(FOLDED))
      turn.entries = turn.entries.filter((entry) => entry !== FOLDED)
  return { turns, entryByEventId }
}

/**
 * The cross-turn identities an item takes part in: a call, a result, a reasoning summary or a
 * method that a later turn can extend, a request an outcome in a later turn can settle, and a run
 * end a session end can tell. `buildChatTurns` joins items only through these (and through the
 * turn an item arrives in), so turns that share none fold independently. The keys may be broader
 * than the fold's own (a call's family is left out, say): a key shared by two turns that the fold
 * would not have joined only folds them together, which gives the same answer.
 */
const linkKeysByItem = new WeakMap<ChatTranscriptItem, readonly string[]>()

function linkKeys(item: ChatTranscriptItem): readonly string[] {
  const known = linkKeysByItem.get(item)
  if (known !== undefined) return known
  const keys: string[] = []
  const event = item.event
  if (event !== undefined) {
    const scope = summaryScope(item)
    if (item.call !== undefined) keys.push(JSON.stringify(['call', scope, item.call.callId]))
    if (item.result !== undefined) {
      const identity = resultIdentity(item.result)
      if (identity !== undefined) keys.push(JSON.stringify(['result', scope, identity]))
    }
    const interaction = item.interaction
    if (interaction?.phase === 'outcome')
      keys.push(
        JSON.stringify([
          'request',
          event.runtimeSessionId,
          event.generation,
          interaction.requestEventId,
        ])
      )
    if (item.role === 'approval' || item.role === 'question')
      keys.push(JSON.stringify(['request', event.runtimeSessionId, event.generation, item.id]))
  }
  if (item.summary !== undefined) {
    const scope = summaryScope(item)
    const summary = item.summary as Partial<RuntimeReasoningSummary & RuntimeMethodStepSummary>
    if (item.role === 'reasoning')
      keys.push(JSON.stringify(['reasoning', scope, summary.summaryId]))
    if (item.role === 'method') keys.push(JSON.stringify(['method', scope, summary.methodId]))
  }
  const runEnd = runEndLinkKey(item)
  if (runEnd !== undefined) keys.push(JSON.stringify(['run', runEnd]))
  linkKeysByItem.set(item, keys)
  return keys
}

/** A set of turns the fold joins through a shared identity, and what folding them gave. */
type FoldedGroup = Readonly<{
  items: readonly ChatTranscriptItem[]
  projection: ChatTurnProjection
}>

export type ChatTurnFold = Readonly<{
  /** The same projection `buildChatTurns(items)` returns, reusing the last pass's unchanged turns. */
  build: (items: readonly ChatTranscriptItem[]) => ChatTurnProjection
}>

/**
 * `buildChatTurns`, made incremental across frames.
 *
 * The window is cut at each prompt into the turns it will draw (a launch prompt and the harness's
 * record of it are one), and turns that share an
 * identity (`linkKeys`) are grouped: an approval answered two turns later, a call or a command
 * whose events arrive in a later turn, a run end and the session end that tells it. Each group
 * is folded on its own by the same fold `buildChatTurns` runs, and a group whose items are the
 * very same rows as on the last pass keeps the last pass's turns, objects and all. A streamed
 * delta then folds only the turn it arrives in (and, once the window is full, the turn that
 * loses its oldest event), not the whole window.
 *
 * The answer is exactly `buildChatTurns(items)`: the fold joins items only through the turn
 * they arrive in and through these identities, so a group folds the same alone as inside the
 * whole window. Only the iteration order of `entryByEventId` may differ; it is a lookup.
 */
export function createChatTurnFold(): ChatTurnFold {
  let previous = new Map<ChatTranscriptItem, FoldedGroup>()
  return {
    build(items) {
      // Cut the window into turns: a prompt starts one, and rows before the first prompt
      // form the lead turn (which draws nothing when they are all hidden).
      const starts: number[] = []
      // The prompt nothing has answered yet: the harness's own record of it draws no turn.
      let unanswered: ChatTranscriptItem | undefined
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index]!
        const prompt = item.kind === 'turn.user_input'
        const echo = prompt && unanswered !== undefined && echoesLaunchPrompt(unanswered, item)
        if (index === 0 || (prompt && !echo)) starts.push(index)
        if (prompt) unanswered = echo ? unanswered : item
        else if (!isHiddenChatEventKind(item.kind)) unanswered = undefined
      }
      const spans = starts.length
      const end = (span: number) => (span + 1 < spans ? starts[span + 1]! : items.length)

      // Group the turns that share an identity (union-find, smallest turn as the root).
      const parent = Array.from({ length: spans }, (_, span) => span)
      const root = (span: number): number => {
        let top = span
        while (parent[top] !== top) top = parent[top]!
        while (parent[span] !== top) {
          const next = parent[span]!
          parent[span] = top
          span = next
        }
        return top
      }
      const owner = new Map<string, number>()
      for (let span = 0; span < spans; span += 1)
        for (let index = starts[span]!; index < end(span); index += 1)
          for (const key of linkKeys(items[index]!)) {
            const known = owner.get(key)
            if (known === undefined) {
              owner.set(key, span)
              continue
            }
            const left = root(known)
            const right = root(span)
            if (left !== right) parent[Math.max(left, right)] = Math.min(left, right)
          }

      const members = new Map<number, number[]>()
      for (let span = 0; span < spans; span += 1) {
        const top = root(span)
        const group = members.get(top)
        if (group) group.push(span)
        else members.set(top, [span])
      }

      const next = new Map<ChatTranscriptItem, FoldedGroup>()
      const turnsBySpan: (ChatTurn | undefined)[] = Array.from({ length: spans })
      const projections: ChatTurnProjection[] = []
      for (const group of members.values()) {
        const groupItems =
          group.length === 1
            ? items.slice(starts[group[0]!]!, end(group[0]!))
            : group.flatMap((span) => items.slice(starts[span]!, end(span)))
        const first = groupItems[0]!
        const known = previous.get(first)
        const folded =
          known !== undefined &&
          known.items.length === groupItems.length &&
          known.items.every((item, index) => item === groupItems[index])
            ? known
            : { items: groupItems, projection: foldChatTurns(groupItems) }
        next.set(first, folded)
        projections.push(folded.projection)
        // Every prompt draws one turn; the lead rows draw one only when any of them shows.
        const groupTurns = folded.projection.turns
        let at = 0
        for (const span of group) {
          const lead = items[starts[span]!]!.kind !== 'turn.user_input'
          if (lead && groupTurns.length === group.length - 1) continue
          turnsBySpan[span] = groupTurns[at]
          at += 1
        }
      }
      previous = next

      const turns: ChatTurn[] = []
      for (const turn of turnsBySpan) if (turn !== undefined) turns.push(turn)
      if (projections.length === 1) return { turns, entryByEventId: projections[0]!.entryByEventId }
      const entryByEventId = new Map<string, string>()
      for (const projection of projections)
        for (const [eventId, entryId] of projection.entryByEventId)
          entryByEventId.set(eventId, entryId)
      return { turns, entryByEventId }
    },
  }
}

/** The entries that share the turn's one quiet column of lines. */
type ChatTurnColumnEntry =
  | ChatTurnActivity
  | ChatTurnCall
  | ChatTurnResult
  | ChatTurnReasoning
  | ChatTurnMethod

export type ChatTurnSegment =
  | Readonly<{ type: 'activity'; id: string; entries: readonly ChatTurnColumnEntry[] }>
  | Readonly<{ type: 'entry'; id: string; entry: Exclude<ChatTurnEntry, ChatTurnColumnEntry> }>

/**
 * Lay a turn's entries out for drawing: consecutive activity lines share one
 * quiet column, everything else stands alone. This is presentation only; the
 * order is the arrival order and every entry appears exactly once. A segment's id
 * is its first entry's id, which does not change as the run grows, so the
 * drawn column keeps its DOM while lines are appended.
 */
export function segmentTurnEntries(entries: readonly ChatTurnEntry[]): readonly ChatTurnSegment[] {
  const segments: ChatTurnSegment[] = []
  let run: ChatTurnColumnEntry[] | undefined
  for (const entry of entries) {
    if (
      entry.type === 'activity' ||
      entry.type === 'call' ||
      entry.type === 'result' ||
      entry.type === 'reasoning' ||
      entry.type === 'method'
    ) {
      if (!run) {
        run = []
        segments.push({ type: 'activity', id: entry.id, entries: run })
      }
      run.push(entry)
    } else {
      run = undefined
      segments.push({ type: 'entry', id: entry.id, entry })
    }
  }
  return segments
}
