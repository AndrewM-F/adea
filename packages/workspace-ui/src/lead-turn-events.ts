import type {
  RuntimeEvent,
  RuntimeQuestionAnswer,
  RuntimeQuestionRequest,
} from '@adea-ai/types/dev-runtime-wire'
import { createEffect, createSignal, untrack, type Accessor } from 'solid-js'

import { leadTurnUnreadable, logUnreadableLeadTurn } from './lead-turn-unreadable'

/** The part of an events page the hook reads; `leadTurnEvents` from the relay lead client fits. */
export type LeadTurnEventsPageLike = Readonly<{
  events: readonly RuntimeEvent[]
  /** The next `afterSeq`: the highest seq the page delivered. */
  nextSeq: number
  complete: boolean
}>

/** One lead turn's events, read after a seq; the machine may hold a read up to `waitMs`. */
export type LeadTurnEventsSource = Readonly<{
  events(afterSeq: number, waitMs: number): Promise<LeadTurnEventsPageLike>
}>

const requestId = (event: RuntimeEvent) =>
  (event.payload as { requestId?: unknown } | null)?.requestId

/**
 * The turn's events for its transcript, without the approvals that are asked elsewhere or are over:
 * the ones the cards above it ask (`approvals`), the ones answered or timed out, and, once the turn
 * no longer waits on the person (`waiting` is false), all of them. A turn that ended or moved on
 * waits on nothing, so an approval it left unanswered would only read as one still to decide. What
 * stays is a waiting turn's approval that can't be answered from here, which says what it waits on.
 * With `ended`, a question nobody answered leaves with its turn; one that was answered or expired stays.
 */
export function eventsBesideApprovals(
  events: readonly RuntimeEvent[],
  approvals: readonly Readonly<{ approvalId: string }>[],
  waiting: boolean,
  ended = false
): readonly RuntimeEvent[] {
  const settled = new Set<unknown>()
  for (const event of events)
    if (event.kind === 'question.resolved' || event.kind === 'question.expired')
      settled.add(requestId(event))
  const leftOpen = (event: RuntimeEvent) =>
    ended && event.kind === 'question.requested' && !settled.has(requestId(event))
  if (!events.some((event) => event.kind.startsWith('approval.') || leftOpen(event))) return events
  const hidden = new Set<unknown>(approvals.map((approval) => approval.approvalId))
  for (const event of events)
    if (event.kind === 'approval.resolved' || event.kind === 'approval.expired')
      hidden.add(requestId(event))
  return events.filter(
    (event) =>
      !leftOpen(event) &&
      (!event.kind.startsWith('approval.') || (waiting && !hidden.has(requestId(event))))
  )
}

/**
 * An ended turn's events without the questions it left open: a stop ends the turn with its question
 * neither answered nor closed, and it would only read as a form nobody can fill in.
 */
export function eventsWithoutOpenQuestions(
  events: readonly RuntimeEvent[]
): readonly RuntimeEvent[] {
  const closed = new Set<unknown>()
  for (const event of events)
    if (event.kind === 'question.resolved' || event.kind === 'question.expired')
      closed.add(requestId(event))
  const open = (event: RuntimeEvent) =>
    event.kind === 'question.requested' && !closed.has(requestId(event))
  return events.some(open) ? events.filter((event) => !open(event)) : events
}

export type TypedQuestionAnswer = Readonly<{
  answers: readonly RuntimeQuestionAnswer[]
  question: RuntimeQuestionRequest
}>

/**
 * What a typed message says to the question the turn waits on. Nothing when it can't be read as its
 * answer: no one question is open, it can't be answered from here, it asks several things at once, or
 * its choices don't include the text (by label, or by number as listed).
 */
export function typedQuestionAnswer(
  events: readonly RuntimeEvent[],
  text: string
): TypedQuestionAnswer | undefined {
  const typed = text.trim()
  const waiting = eventsWithoutOpenQuestions(events)
  const open = events.filter(
    (event) => event.kind === 'question.requested' && !waiting.includes(event)
  )
  if (!typed || open.length !== 1) return undefined
  const question = open[0]!.payload as RuntimeQuestionRequest
  const asked = question.questions?.[0]
  if (!asked || question.questions.length !== 1 || question.eligibility?.eligible !== true)
    return undefined
  if (asked.kind === 'text') return { question, answers: [{ questionId: asked.id, text: typed }] }
  const label = typed.toLowerCase()
  const option =
    asked.options.find((entry) => entry.label.trim().toLowerCase() === label) ??
    (/^\d{1,2}$/.test(typed) ? asked.options[Number(typed) - 1] : undefined)
  return option && { question, answers: [{ questionId: asked.id, optionIds: [option.id] }] }
}

export type LeadTurnEventsState = 'loading' | 'live' | 'complete' | 'unavailable'

/** How long the machine may hold one read; under the contract's 8 s bound. */
export const LEAD_TURN_EVENTS_WAIT_MS = 7_000
const BACKOFF_MIN_MS = 1_000
/**
 * The shortest interval between two reads that bring nothing new. A machine that holds the read
 * answers an empty page only after its wait, so this only spaces out reads a machine (an older
 * one, or one that ignores `waitMs`) answers at once.
 */
export const LEAD_TURN_EVENTS_EMPTY_INTERVAL_MS = 1_000
/**
 * The shortest interval between two reads while events keep arriving. A machine answers a held
 * read as soon as one event exists, so a streaming turn (a delta every few tens of ms) was read
 * again for every event: 961 reads in ~75 s of one running lead turn (2026-11-27 Mac cert). The
 * events that land meanwhile come in the next page, in seq order, so nothing is lost; a read that
 * was held longer than this, or a full page (a backlog), is followed at once.
 */
export const LEAD_TURN_EVENTS_MIN_INTERVAL_MS = 500
/**
 * The shortest interval between two reads while the window is hidden: nobody watches the text
 * arrive, and each read of another machine's turn costs the hosted database a round of statements.
 * A read held longer than this is still followed at once, and showing the window reads at once.
 */
export const LEAD_TURN_EVENTS_HIDDEN_INTERVAL_MS = 5_000
/** A page this long may have more behind it (the relay's page bound): read the rest at once. */
const LEAD_TURN_EVENTS_FULL_PAGE = 256
const BACKOFF_MAX_MS = 30_000

const windowHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'

type MaybeAccessor<T> = T | Accessor<T>

type SeqEvent = Readonly<{ seq: number; event: RuntimeEvent }>

/**
 * Adds a page's new events (seqs not yet held) to the events held, ordered by seq, and returns the
 * new list; `seqs` (the held seqs, in the same order) is updated in place. Only the page is sorted.
 * A page past the last seq held, which is every page of a turn read in order, is appended; an
 * earlier one is merged from the first position it lands at, and everything before that is kept.
 */
function mergeBySeq(
  events: readonly RuntimeEvent[],
  seqs: number[],
  fresh: SeqEvent[]
): readonly RuntimeEvent[] {
  for (let index = 1; index < fresh.length; index += 1)
    if (fresh[index]!.seq < fresh[index - 1]!.seq) {
      fresh.sort((a, b) => a.seq - b.seq)
      break
    }
  const first = fresh[0]!.seq
  if (seqs.length === 0 || seqs[seqs.length - 1]! < first) {
    for (const item of fresh) seqs.push(item.seq)
    return events.concat(fresh.map((item) => item.event))
  }
  // The first held seq above the page's first seq: everything before it stays where it is.
  let low = 0
  let high = seqs.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (seqs[middle]! < first) low = middle + 1
    else high = middle
  }
  const heldSeqs = seqs.splice(low)
  const next = events.slice(0, low)
  let held = 0
  let added = 0
  while (held < heldSeqs.length || added < fresh.length) {
    if (added < fresh.length && (held >= heldSeqs.length || fresh[added]!.seq < heldSeqs[held]!)) {
      next.push(fresh[added]!.event)
      seqs.push(fresh[added]!.seq)
      added += 1
    } else {
      next.push(events[low + held]!)
      seqs.push(heldSeqs[held]!)
      held += 1
    }
  }
  return next
}

/**
 * A lead turn's runtime events, long-polled from its machine from the last seq received, ordered
 * and de-duplicated by seq, until the turn is complete; at most one read per
 * `LEAD_TURN_EVENTS_MIN_INTERVAL_MS` while events stream. A failed read backs off and keeps what
 * arrived; a new dispatch starts again from nothing.
 */
export function useLeadTurnEvents(input: {
  /** The source for the current dispatch, or nothing while there is none to read. */
  source: MaybeAccessor<LeadTurnEventsSource | undefined>
  dispatchId: MaybeAccessor<string | undefined>
  /** Test seam: runs `run` after `ms` and returns its cancel. */
  schedule?: (run: () => void, ms: number) => () => void
  /** Test seam: the clock that times a read. */
  now?: () => number
}): {
  events: Accessor<readonly RuntimeEvent[]>
  state: Accessor<LeadTurnEventsState>
  /**
   * The last read answered with a page this build could not read (named on the console). A turn that
   * is still going says so to the person: an approval may be in it.
   */
  unreadable: Accessor<boolean>
} {
  const read = <T>(value: MaybeAccessor<T>): T =>
    typeof value === 'function' ? (value as Accessor<T>)() : value
  const schedule =
    input.schedule ??
    ((run: () => void, ms: number) => {
      const timer = setTimeout(run, ms)
      return () => clearTimeout(timer)
    })
  const now = input.now ?? Date.now
  const [events, setEvents] = createSignal<readonly RuntimeEvent[]>([])
  const [state, setState] = createSignal<LeadTurnEventsState>('loading')
  const [unreadable, setUnreadable] = createSignal(false)

  // A new dispatch starts a new read; the source in hand is taken as it starts (a source that
  // changes later does not restart the read).
  createEffect(
    () => ({ dispatchId: read(input.dispatchId), source: untrack(() => read(input.source)) }),
    ({ dispatchId, source }) => {
      setEvents([])
      setUnreadable(false)
      if (!dispatchId || !source) {
        setState('unavailable')
        return
      }
      setState('loading')
      let active = true
      let cancelTimer: (() => void) | undefined
      let cursor = 0
      let failures = 0
      // The events so far, ordered by seq, with their seqs alongside (read once per event).
      let ordered: readonly RuntimeEvent[] = []
      const orderedSeqs: number[] = []
      const seen = new Set<number>()
      /** The next read waits only because the window is hidden. */
      let waiting = false
      const poll = async () => {
        cancelTimer = undefined
        waiting = false
        const startedAt = now()
        try {
          const page = await source.events(cursor, LEAD_TURN_EVENTS_WAIT_MS)
          if (!active) return
          failures = 0
          setUnreadable(false)
          const fresh: SeqEvent[] = []
          for (const event of page.events) {
            const seq = Number(event.seq)
            if (!Number.isSafeInteger(seq) || seq <= 0 || seen.has(seq)) continue
            seen.add(seq)
            fresh.push({ seq, event })
            cursor = Math.max(cursor, seq)
          }
          const added = fresh.length > 0
          if (Number.isSafeInteger(page.nextSeq)) cursor = Math.max(cursor, page.nextSeq)
          if (added) setEvents((ordered = mergeBySeq(ordered, orderedSeqs, fresh)))
          if (page.complete) {
            setState('complete')
            return
          }
          setState('live')
          // A page with new events reads again once the minimum interval has passed since this
          // read started (at once after a held read or a full page); an empty page that came back
          // early waits out the empty interval, so a machine that does not hold reads is not
          // polled in a tight loop.
          const elapsed = now() - startedAt
          const delay = !added
            ? Math.max(0, LEAD_TURN_EVENTS_EMPTY_INTERVAL_MS - elapsed)
            : page.events.length >= LEAD_TURN_EVENTS_FULL_PAGE
              ? 0
              : Math.max(0, LEAD_TURN_EVENTS_MIN_INTERVAL_MS - elapsed)
          waiting = windowHidden()
          cancelTimer = schedule(
            () => void poll(),
            waiting ? Math.max(delay, LEAD_TURN_EVENTS_HIDDEN_INTERVAL_MS - elapsed) : delay
          )
        } catch (error) {
          if (!active) return
          // Keep what arrived; try again later from the same seq.
          setState('unavailable')
          const undecoded = leadTurnUnreadable(error)
          setUnreadable(undecoded)
          if (undecoded) logUnreadableLeadTurn(error, dispatchId)
          const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** failures)
          failures += 1
          cancelTimer = schedule(() => void poll(), delay)
        }
      }
      const shown = () => {
        if (!waiting || windowHidden()) return
        cancelTimer?.()
        void poll()
      }
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', shown)
      void poll()
      return () => {
        active = false
        cancelTimer?.()
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', shown)
      }
    }
  )

  return { events, state, unreadable }
}
