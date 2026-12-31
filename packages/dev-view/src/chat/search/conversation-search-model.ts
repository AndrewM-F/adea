import type { HarnessRun, RuntimeEvent, RuntimeSession } from '@adea-ai/types/dev-runtime'
import { isHiddenChatEventKind } from '../model/lifecycle'

export type ConversationSearchKind =
  | 'prompt'
  | 'result'
  | 'tool'
  | 'approval'
  | 'question'
  | 'status'
  | 'run'

export type ConversationSearchJump = Readonly<{
  runtimeSessionId: string
  eventId?: string
  sequence?: string
}>

export type ConversationSearchRow = Readonly<{
  id: string
  kind: ConversationSearchKind
  runtimeSessionId: string
  generation: number
  title: string
  preview: string
  occurredAt?: string
  jump: ConversationSearchJump
  resumable?: boolean
  resumeReason?: 'available' | 'cancelled' | 'missing_start' | 'non_terminal' | 'unknown_state'
}>

/**
 * Accessible name of a result's jump button. A session title repeats across
 * every match in that session, so the matched event kind and preview make each
 * button distinguishable to a screen reader's links/buttons list.
 */
export function conversationSearchRowLabel(
  row: Pick<ConversationSearchRow, 'title' | 'kind' | 'preview'>
): string {
  return `${row.title}, ${row.kind}: ${row.preview}`
}

export type ConversationSearchPage = Readonly<{
  items: readonly ConversationSearchRow[]
  nextCursor?: string
  totalMatches: number
  /** Matches per session over the whole result, not only the returned page. */
  sessionMatches: ReadonlyMap<string, number>
}>

export type ConversationSearchInput = Readonly<{
  sessions: readonly RuntimeSession[]
  runs: readonly HarnessRun[]
  events: ReadonlyMap<string, readonly RuntimeEvent[]>
  query?: string
  /**
   * What a query is compared against. `all` (default) also matches the session
   * title, kind and session id, which suits a search across sessions. `preview`
   * matches only what the row shows, so a search inside one conversation does
   * not return every row because the session title contains the word.
   */
  matchOn?: 'all' | 'preview'
  /** Keep only these row kinds, e.g. prompts for a recent-prompts list. */
  kinds?: readonly ConversationSearchKind[]
  cursor?: string
  limit?: number
}>

const MAX_PAGE = 500
const MAX_EVENT_WINDOW = 1_000
const MAX_TEXT = 240

// Stops at the limit: a long reply is cut to a preview, not split whole first.
function codePointText(value: string, limit = MAX_TEXT): string {
  let text = ''
  let kept = 0
  for (const character of value) {
    if (kept >= limit) break
    const code = character.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) continue
    text += character
    kept += 1
  }
  return text
}

/** Apply the same safe display boundary to history/search as live transcript. */
export function redactSearchText(value: string, limit = MAX_TEXT): string {
  // A long, plain ASCII prefix cannot start a private-key, token or path match
  // unless a separator (at most seven bytes away) or the Bearer word is present.
  // On any ambiguity, redact the full text before taking the visible prefix.
  if (Number.isSafeInteger(limit) && limit >= 0 && value.length > limit + 8) {
    const prefix = value.slice(0, limit + 8)
    if (/^[A-Za-z0-9 ]+$/.test(prefix) && !/bearer/i.test(prefix)) {
      return prefix.slice(0, limit)
    }
  }
  return codePointText(
    value
      .replace(
        /-----BEGIN [^-]{1,64}-+[^\s]{0,64}[\s\S]{0,4096}?-----END [^-]{1,64}-+/g,
        '[secret redacted]'
      )
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{1,512}/gi, 'Bearer [secret redacted]')
      .replace(/\b(?:sk|pk|api|token|secret)[-_][A-Za-z0-9._-]{8,512}/gi, '[secret redacted]')
      .replace(/(?:\/Users\/|\/home\/)[^\s/`"']{1,128}|[A-Za-z]:\\Users\\[^\s\\`"']{1,128}/g, '~'),
    limit
  )
}

function sequence(event: RuntimeEvent): bigint {
  try {
    return BigInt(event.seq)
  } catch {
    return -1n
  }
}

// The newest credential-free events of a session window, ranked once per kept
// window. Searching again (a keystroke, a page, a streamed frame) used to filter,
// parse every sequence and sort the whole window on every call.
const eventWindows = new WeakMap<
  readonly RuntimeEvent[],
  Readonly<{
    length: number
    first: RuntimeEvent | undefined
    last: RuntimeEvent | undefined
    events: readonly RuntimeEvent[]
  }>
>()

function eventWindow(source: readonly RuntimeEvent[]): readonly RuntimeEvent[] {
  const last = source[source.length - 1]
  const known = eventWindows.get(source)
  if (known && known.length === source.length && known.first === source[0] && known.last === last)
    return known.events
  const ranked: (readonly [bigint, RuntimeEvent])[] = []
  for (const candidate of source) {
    // Credential-classified events never reach a surface, search included.
    if (candidate.classification === 'credential') continue
    ranked.push([sequence(candidate), candidate])
  }
  ranked.sort(([left], [right]) => (right < left ? -1 : 1))
  const events: RuntimeEvent[] = []
  for (let index = 0; index < ranked.length && index < MAX_EVENT_WINDOW; index += 1)
    events.push(ranked[index]![1])
  eventWindows.set(source, { length: source.length, first: source[0], last, events })
  return events
}

function payloadString(event: RuntimeEvent, keys: readonly string[]): string | undefined {
  if (event.payload === null || typeof event.payload !== 'object') return undefined
  const payload = event.payload as Record<string, unknown>
  for (const key of keys) {
    const value = payload[key]
    if (typeof value === 'string' && value.trim().length > 0) return redactSearchText(value.trim())
  }
  return undefined
}

// A session keeps one redacted display name until its record changes. Every
// keystroke and every streamed frame searches the same retained sessions again.
const sessionNames = new WeakMap<
  RuntimeSession,
  Readonly<{ displayName: string | undefined; name: string | undefined }>
>()

/** A session's redacted display name; undefined when it has none. */
function sessionName(session: RuntimeSession | undefined): string | undefined {
  if (!session) return undefined
  const known = sessionNames.get(session)
  if (known && known.displayName === session.displayName) return known.name
  const name = session.displayName ? redactSearchText(session.displayName, 120) : undefined
  sessionNames.set(session, { displayName: session.displayName, name })
  return name
}

function sessionTitle(name: string | undefined, id: string): string {
  return name ?? `Session ${id.slice(0, 8)}`
}

// A row is built once per event and title: every keystroke and every streamed
// frame searches the same retained events again, and redacting each preview
// anew made that cost grow with the whole window. A kept row also keeps its
// identity, so the keyed result lists do not rebuild unchanged rows.
const builtRows = new WeakMap<
  RuntimeEvent,
  Readonly<{ title: string; row: ConversationSearchRow | undefined }>
>()

function eventRow(
  event: RuntimeEvent,
  name: string | undefined
): ConversationSearchRow | undefined {
  const title = sessionTitle(name, event.runtimeSessionId)
  const built = builtRows.get(event)
  if (built?.title === title) return built.row
  const row = buildEventRow(event, title)
  builtRows.set(event, { title, row })
  return row
}

function buildEventRow(event: RuntimeEvent, title: string): ConversationSearchRow | undefined {
  const kind = event.kind
  let searchKind: ConversationSearchKind
  let preview: string | undefined
  if (kind === 'turn.user_input') {
    searchKind = 'prompt'
    preview = payloadString(event, ['text', 'content', 'message'])
  } else if (kind === 'turn.result' || kind === 'turn.assistant_message') {
    searchKind = 'result'
    preview = payloadString(event, ['summary', 'result', 'text', 'content'])
  } else if (kind.startsWith('tool.')) {
    searchKind = 'tool'
    preview = payloadString(event, ['name', 'tool', 'summary'])
  } else if (kind.startsWith('approval.')) {
    searchKind = 'approval'
    preview = payloadString(event, ['name', 'title', 'reason'])
  } else if (kind.startsWith('question.')) {
    searchKind = 'question'
    preview = payloadString(event, ['question', 'title', 'text'])
  } else if (
    (kind.startsWith('session.') || kind.startsWith('run.')) &&
    !isHiddenChatEventKind(kind)
  ) {
    searchKind = 'status'
    preview = kind
  } else {
    return undefined
  }
  return {
    id: `event:${event.eventId}`,
    kind: searchKind,
    runtimeSessionId: event.runtimeSessionId,
    generation: event.generation,
    title,
    preview: preview ?? kind,
    occurredAt: event.occurredAt,
    jump: {
      runtimeSessionId: event.runtimeSessionId,
      eventId: event.eventId,
      sequence: event.seq,
    },
  }
}

function runRow(run: HarnessRun, session: RuntimeSession | undefined): ConversationSearchRow {
  const resumable =
    (run.state === 'completed' || run.state === 'disconnected' || run.state === 'failed') &&
    run.startedAt !== undefined
  return {
    id: `run:${run.id}`,
    kind: 'run',
    runtimeSessionId: run.runtimeSessionId,
    generation: run.generation,
    title: sessionTitle(sessionName(session), run.runtimeSessionId),
    preview: redactSearchText(`Harness ${run.state}`),
    ...(run.startedAt !== undefined ? { occurredAt: run.startedAt } : {}),
    jump: { runtimeSessionId: run.runtimeSessionId },
    resumable,
    resumeReason: resumable
      ? 'available'
      : run.state === 'cancelled'
        ? 'cancelled'
        : run.state === 'unknown'
          ? 'unknown_state'
          : run.startedAt === undefined
            ? 'missing_start'
            : 'non_terminal',
  }
}

function cursorOffset(cursor: string | undefined): number {
  if (!cursor || !/^v1\.[0-9a-z]+$/.test(cursor)) return 0
  const parsed = Number.parseInt(cursor.slice(3), 36)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

function nextCursor(offset: number, total: number): string | undefined {
  return offset < total ? `v1.${offset.toString(36)}` : undefined
}

function rowTime(row: ConversationSearchRow): string {
  return row.occurredAt ?? ''
}

// The same ordering as `localeCompare`, without building a collator per call.
let collator: Intl.Collator | undefined
const compareText = (left: string, right: string) =>
  (collator ??= new Intl.Collator()).compare(left, right)

// What a query is matched against, lower-cased once per kept row.
const haystacks = new WeakMap<ConversationSearchRow, { preview?: string; all?: string }>()

function haystackOf(row: ConversationSearchRow, matchOn: 'all' | 'preview'): string {
  let known = haystacks.get(row)
  if (!known) haystacks.set(row, (known = {}))
  return (known[matchOn] ??= (
    matchOn === 'preview'
      ? row.preview
      : [row.title, row.preview, row.kind, row.runtimeSessionId].join(' ')
  ).toLocaleLowerCase())
}

function compareRows(left: ConversationSearchRow, right: ConversationSearchRow): number {
  const time = compareText(rowTime(right), rowTime(left))
  return time !== 0 ? time : compareText(right.id, left.id)
}

type OrderedRun = Readonly<{
  run: HarnessRun
  id: string
  runtimeSessionId: string
  generation: number
  state: HarnessRun['state']
  startedAt: string | undefined
}>

type OrderedSession = Readonly<{
  session: RuntimeSession
  id: string
  displayName: string | undefined
}>

type OrderedEvents = Readonly<{
  id: string
  source: readonly RuntimeEvent[]
  length: number
  first: RuntimeEvent | undefined
  last: RuntimeEvent | undefined
}>

type OrderedRows = Readonly<{
  sessions: readonly OrderedSession[]
  runs: readonly OrderedRun[]
  events: readonly OrderedEvents[]
  rows: readonly ConversationSearchRow[]
}>

// Candidate rows ordered by time and id, kept across keystrokes and pages that
// read the same sessions, runs and event windows. Filtering an ordered list
// preserves the order (and the stable original order of equal rows), so a
// search only filters this list instead of sorting every row again. Entries
// are keyed by the first source array or run, and released with it.
const orderedRowsBySource = new WeakMap<object, OrderedRows[]>()
const MAX_ORDERED_ROWS = 2

function orderedRowsKey(input: ConversationSearchInput): object | undefined {
  for (const source of input.events.values()) return source
  return input.runs[0]
}

function sameOrderedRows(index: OrderedRows, input: ConversationSearchInput): boolean {
  if (index.sessions.length !== input.sessions.length) return false
  for (let position = 0; position < index.sessions.length; position += 1) {
    const known = index.sessions[position]!
    const session = input.sessions[position]!
    if (
      known.session !== session ||
      known.id !== session.id ||
      known.displayName !== session.displayName
    )
      return false
  }
  if (index.runs.length !== input.runs.length) return false
  for (let position = 0; position < index.runs.length; position += 1) {
    const known = index.runs[position]!
    const run = input.runs[position]!
    if (
      known.run !== run ||
      known.id !== run.id ||
      known.runtimeSessionId !== run.runtimeSessionId ||
      known.generation !== run.generation ||
      known.state !== run.state ||
      known.startedAt !== run.startedAt
    )
      return false
  }
  let position = 0
  for (const [id, source] of input.events) {
    const known = index.events[position]
    if (
      !known ||
      known.id !== id ||
      known.source !== source ||
      known.length !== source.length ||
      known.first !== source[0] ||
      known.last !== source[source.length - 1]
    )
      return false
    position += 1
  }
  return position === index.events.length
}

function buildOrderedRows(input: ConversationSearchInput): OrderedRows {
  const sessions = new Map(input.sessions.map((session) => [session.id, session]))
  const rows: ConversationSearchRow[] = input.runs.map((run) =>
    runRow(run, sessions.get(run.runtimeSessionId))
  )
  const events: OrderedEvents[] = []
  for (const [runtimeSessionId, source] of input.events) {
    const name = sessionName(sessions.get(runtimeSessionId))
    events.push({
      id: runtimeSessionId,
      source,
      length: source.length,
      first: source[0],
      last: source[source.length - 1],
    })
    for (const event of eventWindow(source)) {
      const row = eventRow(event, name)
      if (row) rows.push(row)
    }
  }
  rows.sort(compareRows)
  return {
    sessions: input.sessions.map((session) => ({
      session,
      id: session.id,
      displayName: session.displayName,
    })),
    runs: input.runs.map((run) => ({
      run,
      id: run.id,
      runtimeSessionId: run.runtimeSessionId,
      generation: run.generation,
      state: run.state,
      startedAt: run.startedAt,
    })),
    events,
    rows,
  }
}

function orderedRows(input: ConversationSearchInput): readonly ConversationSearchRow[] {
  const key = orderedRowsKey(input)
  if (!key) return buildOrderedRows(input).rows
  const cached = orderedRowsBySource.get(key)
  if (cached) {
    for (let position = 0; position < cached.length; position += 1) {
      const index = cached[position]!
      if (!sameOrderedRows(index, input)) continue
      if (position > 0) {
        cached.splice(position, 1)
        cached.unshift(index)
      }
      return index.rows
    }
  }
  const built = buildOrderedRows(input)
  if (cached) {
    cached.unshift(built)
    if (cached.length > MAX_ORDERED_ROWS) cached.length = MAX_ORDERED_ROWS
  } else {
    orderedRowsBySource.set(key, [built])
  }
  return built.rows
}

/** Search canonical run records and bounded event windows. */
export function searchConversationHistory(input: ConversationSearchInput): ConversationSearchPage {
  const normalizedQuery = input.query?.trim().toLocaleLowerCase() ?? ''
  const filtered = orderedRows(input).filter((row) => {
    if (input.kinds && !input.kinds.includes(row.kind)) return false
    if (!normalizedQuery) return true
    return haystackOf(row, input.matchOn ?? 'all').includes(normalizedQuery)
  })
  const sessionMatches = new Map<string, number>()
  for (const row of filtered)
    sessionMatches.set(row.runtimeSessionId, (sessionMatches.get(row.runtimeSessionId) ?? 0) + 1)
  const offset = Math.min(cursorOffset(input.cursor), filtered.length)
  const limit = Math.min(Math.max(input.limit ?? 100, 1), MAX_PAGE)
  const items = filtered.slice(offset, offset + limit)
  const next = nextCursor(offset + items.length, filtered.length)
  return {
    items,
    ...(next ? { nextCursor: next } : {}),
    totalMatches: filtered.length,
    sessionMatches,
  }
}

/** Return a bounded viewport for a search result list without retaining rows. */
export function virtualSearchRows(
  rows: readonly ConversationSearchRow[],
  options: { start: number; visible: number; overscan?: number }
): readonly ConversationSearchRow[] {
  const overscan = Math.min(Math.max(options.overscan ?? 8, 0), 50)
  const start = Math.max(options.start - overscan, 0)
  const end = Math.min(options.start + Math.max(options.visible, 0) + overscan, rows.length)
  return rows.slice(start, end)
}
