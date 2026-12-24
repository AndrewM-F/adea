// Pure view model for the History pane's "All sessions" scope (#716): turns the
// scan's sessions, runs and bounded event windows into per-session groups of
// matches (or the most recent prompts when nothing is typed), with the counts
// and caps the pane states honestly. Search itself stays in
// `searchConversationHistory`; nothing here is stored or indexed.
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import {
  searchConversationHistory,
  type ConversationSearchRow,
} from '../chat/search/conversation-search-model'
import type { AllSessionsScan } from './all-sessions-scan'
import {
  lacksConversation,
  RESUME_UNRECORDED_COPY,
  RESUME_UNSUPPORTED_COPY,
} from '../agents/harness-status-model'
import { isResumable, resumeReason, type RunHistoryRow } from './run-history-model'
import { newestRun } from './turns-model'

export const RESULT_PAGE = 50
/** The most rows one search shows; a narrower query is the way to the rest. */
export const RESULT_CAP = 1_000
const SEARCH_PAGE_LIMIT = 500
// A scan owns completed, immutable event windows. Keep at most three recent
// prompt rows per scanned session, only for the lifetime of that scan.
const recentPromptsByScan = new WeakMap<
  AllSessionsScan,
  Map<string, readonly ConversationSearchRow[]>
>()

type BlockedReason = Exclude<RunHistoryRow['resumeReason'], 'available'>

export const RESUME_BLOCKED_COPY: Record<BlockedReason, string> = {
  cancelled: 'This run was cancelled and cannot be resumed',
  non_terminal: 'This run is still active',
  missing_start: 'This run has no recorded start to resume from',
  unknown_state: 'This run’s state is unknown, so it cannot be resumed',
}

/** A resume refused before it reached the runtime, with the reason to show. */
export class ResumeRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ResumeRefusedError'
  }
}

export type ResumeTarget = Readonly<{
  runtimeSessionId: string
  projectId: string
  title: string
  harnessRunId: string
}>

type SessionResume =
  | Readonly<{ kind: 'available'; target: ResumeTarget }>
  | Readonly<{ kind: 'blocked'; reason: string }>

export type SessionGroup = Readonly<{
  runtimeSessionId: string
  title: string
  /** Matches in this session over the whole result (recent prompts: rows shown). */
  matches: number
  rows: readonly ConversationSearchRow[]
  resume?: SessionResume
}>

export type AllSessionsView = Readonly<{
  mode: 'recent' | 'results'
  groups: readonly SessionGroup[]
  /** Matches over every session, before the page and the cap. */
  total: number
  /** Rows shown after the page limit and the cap. */
  shown: number
  /** More matches exist than the cap allows showing. */
  capped: boolean
  searched: number
  partial: boolean
}>

function sessionResume(
  scan: AllSessionsScan,
  runtimeSessionId: string,
  title: string
): SessionResume | undefined {
  const runs = scan.runs.filter((run) => run.runtimeSessionId === runtimeSessionId)
  const run = newestRun(runs)
  if (!run) return undefined
  if (!isResumable(run)) {
    return { kind: 'blocked', reason: RESUME_BLOCKED_COPY[resumeReason(run) as BlockedReason] }
  }
  const capabilities = scan.installationCapabilities?.get(run.installationId)
  if (capabilities && !capabilities.includes('resume'))
    return { kind: 'blocked', reason: RESUME_UNSUPPORTED_COPY }
  if (lacksConversation(run)) return { kind: 'blocked', reason: RESUME_UNRECORDED_COPY }
  const session = scan.sessions.find((candidate) => candidate.id === runtimeSessionId)
  // A sleeping session wakes on its own when it is opened.
  if (!session || session.sleep) return undefined
  return {
    kind: 'available',
    target: {
      runtimeSessionId,
      projectId: session.projectId,
      title,
      harnessRunId: run.id,
    },
  }
}

/** Fresher events replace a session's current generation; what it recorded before that stays. */
function withOverrides(
  scan: AllSessionsScan,
  overrides: ReadonlyMap<string, readonly RuntimeEvent[]>
): ReadonlyMap<string, readonly RuntimeEvent[]> {
  const events = new Map(scan.events)
  for (const [id, fresher] of overrides) {
    const current =
      fresher[0]?.generation ?? scan.sessions.find((session) => session.id === id)?.generation ?? 0
    const earlier = (scan.events.get(id) ?? []).filter((event) => event.generation < current)
    events.set(id, earlier.length > 0 ? [...earlier, ...fresher] : fresher)
  }
  return events
}

/** The newest run of a session that kept no prompt, when Resume can reopen it. */
function resumableRunRow(
  scan: AllSessionsScan,
  runtimeSessionId: string
): ConversationSearchRow | undefined {
  if (sessionResume(scan, runtimeSessionId, '')?.kind !== 'available') return undefined
  const run = newestRun(scan.runs.filter((item) => item.runtimeSessionId === runtimeSessionId))!
  return searchConversationHistory({ sessions: scan.sessions, runs: [run], events: new Map() })
    .items[0]
}

/**
 * `overrides` replaces a session's scanned window with fresher events, e.g. the
 * live feed of the session the pane is bound to.
 */
export function buildAllSessionsView(
  scan: AllSessionsScan,
  query: string,
  count: number,
  overrides?: ReadonlyMap<string, readonly RuntimeEvent[]>
): AllSessionsView {
  const events = overrides ? withOverrides(scan, overrides) : scan.events
  const searching = query.trim().length > 0
  const input = {
    sessions: scan.sessions,
    runs: searching ? scan.runs : [],
    events,
    query,
    ...(searching ? {} : { kinds: ['prompt' as const] }),
  }
  // One session's newest matches, for the places a global ordering would leave
  // a session without a row.
  const newestOf = (runtimeSessionId: string, limit: number) =>
    searchConversationHistory({
      ...input,
      runs: input.runs.filter((run) => run.runtimeSessionId === runtimeSessionId),
      events: new Map([[runtimeSessionId, events.get(runtimeSessionId) ?? []]]),
      limit,
    }).items
  const wanted = searching ? Math.min(Math.max(count, 1), RESULT_CAP) : 0
  const rows: ConversationSearchRow[] = []
  let cursor: string | undefined
  let total = 0
  let sessionMatches: ReadonlyMap<string, number> = new Map()
  // Recent prompts take each session's latest few, so one busy session cannot
  // push the others out of the list.
  if (!searching) {
    let cached = recentPromptsByScan.get(scan)
    if (!cached) recentPromptsByScan.set(scan, (cached = new Map()))
    for (const runtimeSessionId of events.keys()) {
      // Live overrides are replaced independently from the completed scan.
      const live = overrides?.has(runtimeSessionId)
      let recent = live ? undefined : cached.get(runtimeSessionId)
      if (!recent) {
        recent = newestOf(runtimeSessionId, 3)
        const run = recent.length === 0 ? resumableRunRow(scan, runtimeSessionId) : undefined
        if (run) recent = [run]
        if (!live) cached.set(runtimeSessionId, recent)
      }
      rows.push(...recent)
    }
    rows.sort((left, right) => (right.occurredAt ?? '').localeCompare(left.occurredAt ?? ''))
  }
  for (let more = searching; more;) {
    const page = searchConversationHistory({
      ...input,
      limit: Math.min(SEARCH_PAGE_LIMIT, wanted - rows.length),
      ...(cursor ? { cursor } : {}),
    })
    if (cursor === undefined) {
      total = page.totalMatches
      sessionMatches = page.sessionMatches
    }
    rows.push(...page.items)
    cursor = page.nextCursor
    more = cursor !== undefined && rows.length < wanted
  }
  // At the cap no later page can show the sessions the newest rows left out, so
  // each of them trades the oldest surplus row of a busier session for its own
  // newest match: every session with a match stays listed.
  if (searching && rows.length >= RESULT_CAP) {
    const shown = new Map<string, number>()
    for (const row of rows)
      shown.set(row.runtimeSessionId, (shown.get(row.runtimeSessionId) ?? 0) + 1)
    const absent = [...sessionMatches.keys()].filter((id) => !shown.has(id))
    for (let index = rows.length - 1, room = absent.length; room > 0 && index >= 0; index -= 1) {
      const id = rows[index]!.runtimeSessionId
      if ((shown.get(id) ?? 0) < 2) continue
      shown.set(id, shown.get(id)! - 1)
      rows.splice(index, 1)
      room -= 1
    }
    for (const id of absent) rows.push(...newestOf(id, 1))
  }
  const grouped = new Map<string, ConversationSearchRow[]>()
  for (const row of rows) {
    const list = grouped.get(row.runtimeSessionId) ?? []
    list.push(row)
    grouped.set(row.runtimeSessionId, list)
  }
  const groups = [...grouped].map(([runtimeSessionId, list]): SessionGroup => {
    const title = list[0]!.title
    const resume = sessionResume(scan, runtimeSessionId, title)
    return {
      runtimeSessionId,
      title,
      matches: searching ? (sessionMatches.get(runtimeSessionId) ?? list.length) : list.length,
      rows: list,
      ...(resume ? { resume } : {}),
    }
  })
  return {
    mode: searching ? 'results' : 'recent',
    groups,
    total: searching ? total : groups.reduce((sum, group) => sum + group.rows.length, 0),
    shown: groups.reduce((sum, group) => sum + group.rows.length, 0),
    capped: searching && total > RESULT_CAP,
    searched: scan.searched,
    partial: scan.partial,
  }
}
