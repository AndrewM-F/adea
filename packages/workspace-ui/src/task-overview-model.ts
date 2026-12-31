import { foldSearchText } from '@adea-ai/ui/lib/text'
import type { ApiLeadTurnStatus } from '@adea-ai/api-client'
import {
  scheduledTaskFollowUps,
  type TaskFollowUp,
  type TaskLifecycleState,
  type TaskPriority,
  type TaskSummary,
} from '@adea-ai/types'

import type { TaskRunNote } from './task-run-notes'

/**
 * The Tasks overview, as one model for every place it is drawn: Agent view's Tasks sidebar, its
 * full-size view, and the phone and web Tasks pages that follow. A Task is the one record for a
 * piece of agent work (the board's Task, which Octy runs as lead turns in the task's
 * conversation); this file decides how each one reads at a glance. Pure: no reads, no signals.
 *
 * ## Status
 *
 * Five words, in the order the person should look at them:
 *
 * - `needs_input`: the agent is waiting on the person (a question, an approval, or a run that
 *   stopped and needs a decision).
 * - `ready_for_review`: the agent finished and the person has not marked it done.
 * - `working`: the agent is on it.
 * - `on_hold`: nothing runs yet: a new task, one queued for the agent, or one whose agent finished
 *   for now and scheduled a follow-up check for later.
 * - `resolved`: done, cancelled or archived.
 *
 * The task's own lifecycle is the record; the lead turn only sharpens an In progress task, since
 * the turn knows sooner than the board that the agent stopped to ask something.
 */
export type TaskOverviewStatus =
  | 'needs_input'
  | 'ready_for_review'
  | 'working'
  | 'on_hold'
  | 'resolved'

/** The four a person filters by; Resolved has its own group. */
export const TASK_OVERVIEW_FILTERS: readonly Exclude<TaskOverviewStatus, 'resolved'>[] = [
  'needs_input',
  'ready_for_review',
  'working',
  'on_hold',
]

export const TASK_OVERVIEW_STATUS_LABELS: Readonly<Record<TaskOverviewStatus, string>> = {
  needs_input: 'Needs input',
  ready_for_review: 'Ready for review',
  working: 'Working',
  on_hold: 'On hold',
  resolved: 'Resolved',
}

/** What the open task's latest lead turn says, when it was read. */
export type TaskTurnSignal = 'awaiting_input' | 'running' | 'completed' | 'stopped' | undefined

/** A lead turn's state, as the one signal the overview needs from it. */
export function taskTurnSignal(state: string | undefined): TaskTurnSignal {
  switch (state) {
    case 'awaiting_input':
    case 'blocked':
      return 'awaiting_input'
    case 'prepared':
    case 'dispatch_pending':
    case 'starting':
    case 'running':
    case 'cancelling':
    case 'unknown':
      return 'running'
    case 'completed':
      return 'completed'
    case 'failed':
    case 'cancelled':
    case 'timed_out':
      return 'stopped'
    default:
      return undefined
  }
}

/**
 * The turn a task follows, of its conversation's turns newest first: the newest, unless that one is
 * a message not yet on its machine, waiting behind a turn still under way. Then the turn under way
 * is what the agent is doing, and what may be asking the person something.
 */
export function followedTaskTurn(
  turns: readonly ApiLeadTurnStatus[]
): ApiLeadTurnStatus | undefined {
  const newest = turns[0]
  if (!newest || newest.dispatchId) return newest
  return turns.find((turn) => turn.dispatchId && taskTurnUnderWay(turn.state)) ?? newest
}

const taskTurnUnderWay = (state: string) =>
  state === 'awaiting_input' || taskTurnSignal(state) === 'running'

const RESOLVED: ReadonlySet<TaskLifecycleState> = new Set(['completed', 'cancelled', 'archived'])

// Repeated timestamps (unchanged polls, clock ticks and due checks) parse once. The table is
// bounded so arbitrary malformed input cannot grow it without limit.
const TIMESTAMP_CACHE_LIMIT = 4096
// A timestamp with an explicit zone denotes the same instant even when the device zone changes.
// Keep the former Date.parse behavior for legacy or malformed local timestamps.
const EXPLICIT_TIMESTAMP_ZONE = /(?:Z|[+-]\d{2}:\d{2})$/i
const parsedTimestamps = new Map<string, number>()
const parseTimestamp = (value: string): number => {
  const cached = parsedTimestamps.get(value)
  if (cached !== undefined) return cached
  const parsed = Date.parse(value)
  if (typeof value === 'string' && value.length <= 128 && EXPLICIT_TIMESTAMP_ZONE.test(value)) {
    if (parsedTimestamps.size >= TIMESTAMP_CACHE_LIMIT) {
      const oldest = parsedTimestamps.keys().next().value
      if (oldest !== undefined) parsedTimestamps.delete(oldest)
    }
    parsedTimestamps.set(value, parsed)
  }
  return parsed
}

export function taskOverviewStatus(
  lifecycle: TaskLifecycleState,
  turn: TaskTurnSignal = undefined
): TaskOverviewStatus {
  if (RESOLVED.has(lifecycle)) return 'resolved'
  if (lifecycle === 'in_review') return 'ready_for_review'
  if (lifecycle === 'created' || lifecycle === 'queued') return 'on_hold'
  // In progress: the turn sharpens it.
  if (turn === 'awaiting_input' || turn === 'stopped') return 'needs_input'
  if (turn === 'completed') return 'ready_for_review'
  return 'working'
}

export type TaskOverviewItem = Readonly<{
  id: string
  title: string
  status: TaskOverviewStatus
  /** One line on where it stands: the latest step, the question, or the objective. */
  update?: string
  priority: TaskPriority
  updatedAt: string
  createdAt: string
  projectId?: string
  channelId?: string
  /** What this machine's runner says about it: what it is doing, or why it cannot start. */
  note?: TaskRunNote
  /** The task's record, for actions that write it. */
  task: TaskSummary
}>

/** The first line of a task's objective, for its row while nothing newer says where it stands. */
export function firstLine(text: string | undefined): string | undefined {
  if (!text) return undefined
  let start = 0
  while (start <= text.length) {
    const end = text.indexOf('\n', start)
    const line = (end === -1 ? text.slice(start) : text.slice(start, end)).trim()
    if (line) return line.replace(/^#+\s*/, '')
    if (end === -1) return undefined
    start = end + 1
  }
  return undefined
}

/** A task's first line of details, unless they only repeat its title. */
const taskDetailsCache = new WeakMap<TaskSummary, string | null>()
const taskDetails = (task: TaskSummary) => {
  let detail = taskDetailsCache.get(task)
  if (detail === undefined) {
    const line = firstLine(task.objective)
    detail = line === task.title.trim() ? null : (line ?? null)
    taskDetailsCache.set(task, detail)
  }
  return detail ?? undefined
}

/**
 * A job the lead spun off carries its own state, which sharpens an In progress task the way a
 * lead turn does for a board task. The conversation it came from is the main chat, whose turns
 * say nothing about this job.
 */
export function taskJobSignal(job: TaskSummary['job']): TaskTurnSignal {
  switch (job?.state) {
    case 'awaiting_input':
    case 'manual_intervention':
      return 'awaiting_input'
    case 'requested':
    case 'dispatched':
    case 'running':
      return 'running'
    case 'completed':
      return 'completed'
    case 'failed':
    case 'cancelled':
      return 'stopped'
    default:
      return undefined
  }
}

const roleName = (role: string) => {
  const words = role.replaceAll(/[_-]+/g, ' ').trim() || 'Agent'
  return `${words[0]!.toUpperCase()}${words.slice(1)}`
}

/** One line on where a job stands, for its row. */
export function taskJobUpdate(job: NonNullable<TaskSummary['job']>, ask?: string): string {
  const who = roleName(job.role)
  switch (job.state) {
    case 'requested':
    case 'dispatched':
      return `${who} · Starting`
    case 'awaiting_input':
      return `${who} · ${ask ?? 'Waiting on you'}`
    case 'manual_intervention':
      return `${who} · Needs a decision`
    case 'completed':
      return `${who} · Finished, outcome sent to the chat`
    case 'failed':
      return `${who} · Failed, the chat has the details`
    case 'cancelled':
      return `${who} · Cancelled`
    default:
      return `${who} · On it`
  }
}

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate()

type DueFormat = {
  /** The zone offset at this instant: a cached format is valid only for the same wall clock. */
  offset: number
  time?: string
  weekday?: string
  date?: string
}

const DUE_FORMAT_LIMIT = 2048
const dueFormats = new Map<number, DueFormat>()
const dueFormatFor = (dueMs: number, due: Date): DueFormat => {
  const offset = due.getTimezoneOffset()
  const known = dueFormats.get(dueMs)
  if (known && known.offset === offset) return known
  const record: DueFormat = { offset }
  if (!known && dueFormats.size >= DUE_FORMAT_LIMIT) {
    const oldest = dueFormats.keys().next().value
    if (oldest !== undefined) dueFormats.delete(oldest)
  }
  dueFormats.set(dueMs, record)
  return record
}

function followUpWhenAt(dueMs: number, now: number): string {
  const due = new Date(dueMs)
  const today = new Date(now)
  const format = dueFormatFor(dueMs, due)
  const time =
    format.time ??
    (format.time = due.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }))
  if (sameDay(due, today)) return time
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1)
  if (sameDay(due, tomorrow)) return `${time} tomorrow`
  const elapsed = dueMs - now
  if (elapsed > 0 && elapsed < 6 * 24 * 60 * 60 * 1000)
    return `${format.weekday ?? (format.weekday = due.toLocaleDateString(undefined, { weekday: 'short' }))} ${time}`
  return `${format.date ?? (format.date = due.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}, ${time}`
}

/** `3:30 AM`, `3:30 AM tomorrow`, `Mon 3:30 AM`, `Dec 24, 3:30 AM`: when a follow-up is due. */
export function followUpWhen(dueAt: string, now: number): string {
  const dueMs =
    typeof dueAt === 'string'
      ? parseTimestamp(dueAt)
      : new Date(dueAt as unknown as string | number | Date).getTime()
  if (!Number.isFinite(dueMs)) return ''
  return followUpWhenAt(dueMs, now)
}

/** The waiting check that comes next, if the task scheduled one. */
export function nextTaskFollowUp(task: TaskSummary): TaskFollowUp | undefined {
  const followUps = task.followUps
  if (followUps == null) return undefined
  if (!Array.isArray(followUps)) return scheduledTaskFollowUps(followUps)[0]
  if (followUps.length === 0) return undefined
  let next: TaskFollowUp | undefined
  for (const followUp of followUps) {
    if (followUp.state !== 'scheduled') continue
    if (!next) {
      next = followUp
      continue
    }
    // Keep the library's error behavior for malformed due times.
    if (typeof followUp.dueAt !== 'string' || typeof next.dueAt !== 'string')
      return scheduledTaskFollowUps(followUps)[0]
    if (followUp.dueAt.localeCompare(next.dueAt) < 0) next = followUp
  }
  return next
}

/** A check this long past its time reads as late; sooner, it is on its way. */
const LATE_MS = 60_000

const followUpLatenessAt = (followUp: TaskFollowUp, now: number, dueMs: number): number => {
  const started = followUp.state === 'fired' ? parseTimestamp(followUp.firedAt ?? '') : now
  return Math.max(0, started - dueMs) || 0
}

/** How long after its time a check started, or how long it has waited past it so far. */
export function followUpLateness(followUp: TaskFollowUp, now: number): number {
  return followUpLatenessAt(followUp, now, parseTimestamp(followUp.dueAt))
}

const followUpLateCopyAt = (
  followUp: TaskFollowUp,
  now: number,
  dueMs: number
): string | undefined => {
  const late = followUpLatenessAt(followUp, now, dueMs)
  if (late < LATE_MS || followUp.state === 'cancelled') return undefined
  const minutes = Math.floor(late / 60_000)
  if (minutes < 60) return `${minutes} min late`
  const hours = Math.floor(minutes / 60)
  return hours < 48 ? `${hours} hr late` : `${Math.floor(hours / 24)} days late`
}

/** `12 min late`, `3 hr late`, `2 days late`; nothing while a check is on time. */
export function followUpLateCopy(followUp: TaskFollowUp, now: number): string | undefined {
  return followUpLateCopyAt(followUp, now, parseTimestamp(followUp.dueAt))
}

/**
 * `Next check 3:30 AM tomorrow · Look at the first backup run`: a task waiting on its follow-up.
 * Past its time it says so and, when this machine knows, why: `Check due 3:30 AM, 12 min late ·
 * Waiting for your machine to connect.`
 */
export function followUpUpdate(followUp: TaskFollowUp, now: number, note?: TaskRunNote): string {
  const dueAt = followUp.dueAt
  const dueMs = parseTimestamp(dueAt)
  const whenMs =
    typeof dueAt === 'string' ? dueMs : new Date(dueAt as unknown as string | number).getTime()
  const when = Number.isFinite(whenMs) ? followUpWhenAt(whenMs, now) : ''
  if (note && dueMs <= now && note.tone === 'progress') return note.text
  const late = followUpLateCopyAt(followUp, now, dueMs)
  if (late) return `Check due ${when}, ${late} · ${note?.text ?? followUp.title}`
  return when ? `Next check ${when} · ${followUp.title}` : followUp.title
}

export function taskOverviewItem(
  task: TaskSummary,
  signals: Readonly<{
    turn?: TaskTurnSignal
    update?: string
    /** What the agent asks the person, read from the machine that runs the turn. */
    ask?: string
    now?: number
    note?: TaskRunNote
  }> = {}
): TaskOverviewItem {
  // A run that ended without an answer leaves its task In progress: it waits for the person, so it
  // never reads Working (adea#438).
  const stopped = task.lifecycleState === 'in_progress' && signals.note?.stopped
  const turn = task.job
    ? taskJobSignal(task.job)
    : (signals.turn ?? (stopped ? 'stopped' : undefined))
  const base = taskOverviewStatus(task.lifecycleState, turn)
  // Finished for now with a check scheduled: the task waits on its follow-up, not on the person.
  const next =
    base === 'ready_for_review' || base === 'on_hold' ? nextTaskFollowUp(task) : undefined
  const status = next ? 'on_hold' : base
  const update =
    (next ? followUpUpdate(next, signals.now ?? Date.now(), signals.note) : undefined) ??
    // Queued: why it has not started, or that it is starting now.
    (task.lifecycleState === 'queued' ? signals.note?.text : undefined) ??
    signals.update ??
    // In progress, but its start or its last read failed: why, and that it is tried again.
    (status === 'working' && !task.job && signals.note?.tone === 'blocked'
      ? signals.note.text
      : undefined) ??
    (task.job ? taskJobUpdate(task.job, signals.ask) : undefined) ??
    (status === 'needs_input' && !task.job && turn === 'stopped'
      ? 'The agent stopped. Open the task to decide what happens next.'
      : status === 'needs_input'
        ? (signals.ask ?? 'Waiting on you')
        : taskDetails(task))
  return {
    id: task.id,
    title: task.title,
    status,
    ...(update ? { update } : {}),
    priority: task.priority,
    updatedAt: task.updatedAt,
    createdAt: task.createdAt,
    ...(task.projectId ? { projectId: task.projectId } : {}),
    ...(task.conversation.channelId ? { channelId: task.conversation.channelId } : {}),
    ...(signals.note ? { note: signals.note } : {}),
    task,
  }
}

export type TaskOverviewSort = 'priority' | 'recent'

const STATUS_RANK: Readonly<Record<TaskOverviewStatus, number>> = {
  needs_input: 0,
  ready_for_review: 1,
  working: 2,
  on_hold: 3,
  resolved: 4,
}
const PRIORITY_RANK: Readonly<Record<TaskPriority, number>> = {
  urgent: 0,
  high: 1,
  normal: 2,
  low: 3,
}

/**
 * Priority: what needs the person first (status), then the task's own priority, then the newest.
 * Recent: the newest change first, whatever its status.
 */
// A row's updatedAt, status and priority never change on the item object. Polls, filter changes
// and repeated sorts read the same row items, so each item's parsed time and ranks are computed
// once and reused until the item is collected; a sort only allocates the record reference array.
type SortRecord = {
  item: TaskOverviewItem
  time: number
  ranked: boolean
  statusRank: number | undefined
  priorityRank: number | undefined
}
const sortRecords = new WeakMap<TaskOverviewItem, SortRecord>()
const sortRecord = (item: TaskOverviewItem): SortRecord => {
  let record = sortRecords.get(item)
  if (!record) {
    record = {
      item,
      time: parseTimestamp(item.updatedAt),
      ranked: false,
      statusRank: undefined,
      priorityRank: undefined,
    }
    sortRecords.set(item, record)
  }
  return record
}
const rankSortRecord = (record: SortRecord): SortRecord => {
  if (!record.ranked) {
    record.statusRank = STATUS_RANK[record.item.status]
    record.priorityRank = PRIORITY_RANK[record.item.priority]
    record.ranked = true
  }
  return record
}

function sortRecordsInPlace(items: TaskOverviewItem[], sort: TaskOverviewSort): TaskOverviewItem[] {
  const count = items.length
  if (count < 2) return items
  const records: SortRecord[] = []
  if (sort === 'priority') {
    for (let index = 0; index < count; index += 1)
      records.push(rankSortRecord(sortRecord(items[index]!)))
    records.sort((a, b) => {
      const rank = a.statusRank! - b.statusRank! || a.priorityRank! - b.priorityRank!
      if (rank) return rank
      return b.time - a.time || a.item.id.localeCompare(b.item.id)
    })
  } else {
    for (let index = 0; index < count; index += 1) records.push(sortRecord(items[index]!))
    records.sort((a, b) => b.time - a.time || a.item.id.localeCompare(b.item.id))
  }
  for (let index = 0; index < count; index += 1) items[index] = records[index]!.item
  return items
}

export function sortTaskOverview(
  items: readonly TaskOverviewItem[],
  sort: TaskOverviewSort
): readonly TaskOverviewItem[] {
  return sortRecordsInPlace(items.slice(), sort)
}

export type TaskOverviewQuery = Readonly<{
  sort: TaskOverviewSort
  /** Empty: every status. */
  statuses: ReadonlySet<TaskOverviewStatus>
  /** Undefined: every project. */
  projectId?: string
  search: string
}>

export const DEFAULT_TASK_OVERVIEW_QUERY: TaskOverviewQuery = {
  sort: 'priority',
  statuses: new Set(),
  search: '',
}

const foldedTitles = new WeakMap<TaskOverviewItem, string>()
const foldedUpdates = new WeakMap<TaskOverviewItem, string>()

const foldedTitle = (item: TaskOverviewItem): string => {
  let text = foldedTitles.get(item)
  if (text === undefined) {
    text = foldSearchText(item.title)
    foldedTitles.set(item, text)
  }
  return text
}

const foldedUpdate = (item: TaskOverviewItem): string => {
  let text = foldedUpdates.get(item)
  if (text === undefined) {
    text = foldSearchText(item.update ?? '')
    foldedUpdates.set(item, text)
  }
  return text
}

const SEARCH_FOLD_LIMIT = 64
const foldedQueries = new Map<string, string>()
const foldedQuery = (search: string): string => {
  const trimmed = search.trim()
  if (trimmed === '') return ''
  const cached = foldedQueries.get(trimmed)
  if (cached !== undefined) return cached
  const folded = foldSearchText(trimmed)
  if (foldedQueries.size >= SEARCH_FOLD_LIMIT) {
    const oldest = foldedQueries.keys().next().value
    if (oldest !== undefined) foldedQueries.delete(oldest)
  }
  foldedQueries.set(trimmed, folded)
  return folded
}

function matches(item: TaskOverviewItem, query: TaskOverviewQuery, needle: string): boolean {
  if (query.projectId !== undefined && item.projectId !== query.projectId) return false
  if (query.statuses.size > 0 && !query.statuses.has(item.status)) return false
  if (needle === '') return true
  return foldedTitle(item).includes(needle) || foldedUpdate(item).includes(needle)
}

export type TaskOverviewGroups = Readonly<{
  /** Everything not resolved, in the chosen order. */
  important: readonly TaskOverviewItem[]
  /** Newest first, whatever the sort: a resolved task is looked up by when it ended. */
  resolved: readonly TaskOverviewItem[]
}>

type GroupsCacheEntry = Readonly<{
  sort: TaskOverviewSort
  statuses: ReadonlySet<TaskOverviewStatus>
  projectId: string | undefined
  search: string
  result: TaskOverviewGroups
}>

const GROUPS_CACHE_LIMIT = 8
const groupsByItems = new WeakMap<readonly TaskOverviewItem[], GroupsCacheEntry[]>()

const sameStatuses = (
  a: ReadonlySet<TaskOverviewStatus>,
  b: ReadonlySet<TaskOverviewStatus>
): boolean => {
  if (a.size !== b.size) return false
  for (const status of a) if (!b.has(status)) return false
  return true
}

const cachedGroups = (
  items: readonly TaskOverviewItem[],
  query: TaskOverviewQuery
): TaskOverviewGroups | undefined => {
  const entries = groupsByItems.get(items)
  if (!entries) return undefined
  for (const entry of entries) {
    if (
      entry.sort === query.sort &&
      entry.projectId === query.projectId &&
      entry.search === query.search &&
      sameStatuses(entry.statuses, query.statuses)
    )
      return entry.result
  }
  return undefined
}

const rememberGroups = (
  items: readonly TaskOverviewItem[],
  query: TaskOverviewQuery,
  result: TaskOverviewGroups
): void => {
  const entry: GroupsCacheEntry = {
    sort: query.sort,
    statuses: new Set(query.statuses),
    projectId: query.projectId,
    search: query.search,
    result,
  }
  const entries = groupsByItems.get(items)
  if (!entries) {
    groupsByItems.set(items, [entry])
    return
  }
  if (entries.length >= GROUPS_CACHE_LIMIT) entries.shift()
  entries.push(entry)
}

export function groupTaskOverview(
  items: readonly TaskOverviewItem[],
  query: TaskOverviewQuery
): TaskOverviewGroups {
  const cached = cachedGroups(items, query)
  if (cached) return cached
  const important: TaskOverviewItem[] = []
  const resolved: TaskOverviewItem[] = []
  const needle = foldedQuery(query.search)
  for (const item of items) {
    if (!matches(item, query, needle)) continue
    if (item.status === 'resolved') resolved.push(item)
    else important.push(item)
  }
  const result: TaskOverviewGroups = {
    important: sortRecordsInPlace(important, query.sort),
    resolved: sortRecordsInPlace(resolved, 'recent'),
  }
  rememberGroups(items, query, result)
  return result
}

/** `now`, `2m`, `6h`, `3d`, `5w`: the age a row shows at its right edge. */
export function compactAge(iso: string, now: number): string {
  const elapsed = Math.max(0, now - parseTimestamp(iso))
  if (!Number.isFinite(elapsed)) return ''
  const minutes = Math.floor(elapsed / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d`
  return `${Math.floor(days / 7)}w`
}

/** `Updated just now`, `Updated 7h ago`: the detail header's freshness. */
export function updatedLabel(iso: string, now: number): string {
  const age = compactAge(iso, now)
  if (!age) return ''
  return age === 'now' ? 'Updated just now' : `Updated ${age} ago`
}
