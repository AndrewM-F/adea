/*
 * Agent view › Automations (adea#441): the selected agent's automations, read from the same agent
 * host and contracts as Settings › Machines › Octy › Automations (automations-model.ts). Which
 * agent owns them, how the list groups, what a row says about its schedule and last run, and the
 * link a run carries to the Task or session it opened. Pure: no service, no DOM.
 *
 * A run links somewhere only when the host says so in a step's output reference; a quiet check
 * (a skipped run, or one that reported nothing) never gets a link of its own.
 */
import { automationTrust, runFailureText, runIsActive } from './automations-model'
import type { AutomationsAgent } from './agent-automations-agent'
import type { Automation, AutomationRun, AutomationSchedule } from './platform'

export type { AutomationsAgent }

/** The key a read is for: a new workspace or agent starts over and drops answers still on the way. */
export function automationsScopeKey(
  workspaceId: string | undefined,
  agent: AutomationsAgent | undefined
): string | undefined {
  if (!workspaceId || !agent?.ownsHostAutomations) return undefined
  return `${workspaceId}:${agent.id}`
}

export type AutomationGroups = Readonly<{
  builtIn: readonly Automation[]
  yours: readonly Automation[]
}>

const byName = (left: Automation, right: Automation) =>
  left.spec.name.localeCompare(right.spec.name) ||
  left.automationId.localeCompare(right.automationId)

/** Built in (the host marks them) first, then the person's own, each by name. */
export function groupAutomations(list: readonly Automation[]): AutomationGroups {
  // One row per automation, even if two reads overlapped: the last value wins in the position
  // the id first appeared. One pass dedupes and partitions, then each group sorts itself.
  const unique = new Map<string, Automation>()
  for (const entry of list) unique.set(entry.automationId, entry)
  const builtIn: Automation[] = []
  const yours: Automation[] = []
  for (const entry of unique.values()) {
    if (entry.builtIn === true) builtIn.push(entry)
    else yours.push(entry)
  }
  return { builtIn: builtIn.toSorted(byName), yours: yours.toSorted(byName) }
}

/**
 * The row's switch: `on` while this exact version may run unattended, `off` while it waits for
 * the person to enable it (a proposal), and `none` for one that runs only by hand.
 */
export function automationSwitch(automation: Automation): 'on' | 'off' | 'none' {
  const trust = automationTrust(automation)
  return trust === 'manual' ? 'none' : trust === 'approved' ? 'on' : 'off'
}

/** A saved version nobody has enabled yet: it never runs on its own until the person does. */
export function isProposal(automation: Automation): boolean {
  return automationTrust(automation) === 'needs-approval'
}

/** Each automation's newest run, from one read of every run (newest first). */
export function latestRuns(runs: readonly AutomationRun[]): ReadonlyMap<string, AutomationRun> {
  const latest = new Map<string, AutomationRun>()
  for (const run of runs) {
    const current = latest.get(run.automationId)
    if (!current || runTime(run) > runTime(current)) latest.set(run.automationId, run)
  }
  return latest
}

const runTime = (run: AutomationRun) => run.scheduledFor ?? run.createdAt

/** Plain service data equality, so an unchanged poll can keep the objects already shown. */
export function sameData(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null)
    return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1)
      if (!sameData(left[index], right[index])) return false
    return true
  }
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  const leftKeys = Object.keys(leftRecord)
  const rightKeys = Object.keys(rightRecord)
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys)
    if (!Object.hasOwn(rightRecord, key) || !sameData(leftRecord[key], rightRecord[key]))
      return false
  return true
}

/**
 * The next read's records, reusing each unchanged record (and the whole list when nothing changed)
 * so keyed rows do not re-project on a poll that found the same values under fresh objects.
 */
export function reconcileRecords<T>(
  current: readonly T[] | undefined,
  next: readonly T[],
  key: (record: T) => string,
  equal: (left: T, right: T) => boolean = sameData
): readonly T[] {
  if (!current || current === next) return next
  const count = next.length
  if (current.length === 0) return count === 0 ? current : next
  if (count === 0) return next
  if (current.length === count) {
    let firstChanged = -1
    for (let index = 0; index < count; index += 1) {
      const before = current[index]!
      const after = next[index]!
      if (before !== after && (key(before) !== key(after) || !equal(before, after))) {
        firstChanged = index
        break
      }
    }
    if (firstChanged < 0) return current
    // Same keys at the same positions: only the values changed, so keep every unchanged record
    // in place without building an index of the whole list.
    if (key(current[firstChanged]!) === key(next[firstChanged]!)) {
      const result = current.slice(0, firstChanged)
      for (let index = firstChanged; index < count; index += 1) {
        const before = current[index]!
        const after = next[index]!
        result.push(
          before === after || (key(before) === key(after) && equal(before, after)) ? before : after
        )
      }
      return result
    }
  }
  const previous = new Map(current.map((record) => [key(record), record]))
  return next.map((record) => {
    const before = previous.get(key(record))
    return before !== undefined && (before === record || equal(before, record)) ? before : record
  })
}

/** Where a run's outcome points: the Task it opened, or the session a step ran in. */
export type RunLink = Readonly<{ kind: 'task'; taskId: string } | { kind: 'session'; id: string }>

const TASK_REFERENCE = /^task:([A-Za-z0-9_-]{1,128})$/
const SESSION_REFERENCE = /^dev-session:(.{1,256})$/

/**
 * The run's link, only from what the host reported: a step's `task:<id>` reference names the Task
 * the run opened (preferred), and `dev-session:<id>` the session a step ran in. Nothing else, so a
 * quiet run with no reference has no link.
 */
export function runLink(run: AutomationRun): RunLink | undefined {
  let session: RunLink | undefined
  for (const step of run.steps ?? []) {
    const reference = step.outputReference ?? ''
    const task = TASK_REFERENCE.exec(reference)
    if (task) return { kind: 'task', taskId: task[1]! }
    const match = SESSION_REFERENCE.exec(reference)
    if (match && !session) session = { kind: 'session', id: match[1]! }
  }
  return session
}

export type RunTone = 'success' | 'quiet' | 'failed' | 'active' | 'stopped'

/** A run's actual state in a few words, and the tone its mark takes. */
export function runOutcome(run: AutomationRun): Readonly<{ tone: RunTone; text: string }> {
  if (runIsActive(run)) {
    if (run.paused) return { tone: 'active', text: 'Paused' }
    const waiting = run.steps?.some((step) => step.kind === 'approval' && step.state === 'waiting')
    return {
      tone: 'active',
      text: waiting ? 'Waiting for you' : run.state === 'queued' ? 'Queued' : 'Running',
    }
  }
  const link = runLink(run)
  switch (run.state) {
    case 'succeeded':
      return {
        tone: 'success',
        text: link?.kind === 'task' ? 'Done · opened a task' : 'Done',
      }
    case 'skipped':
      return {
        tone: 'quiet',
        text:
          run.skipReason === 'precheck'
            ? run.steps?.some((step) => step.stepId === 'brief' && step.output?.connected === false)
              ? 'Skipped · no apps are connected'
              : 'Quiet · nothing changed'
            : run.skipReason === 'expired'
              ? 'Skipped · the computer was off'
              : 'Skipped · it was already running',
      }
    case 'failed':
      return {
        tone: 'failed',
        text: `Failed · ${runFailureText(run)}`,
      }
    default:
      return { tone: 'stopped', text: 'Cancelled' }
  }
}

/** The row's second line about its last run, or that it has none yet. */
export function lastRunText(run: AutomationRun | undefined, format: (iso: string) => string) {
  if (!run) return 'No runs yet'
  const outcome = runOutcome(run)
  if (outcome.tone === 'active') return `Now · ${outcome.text}`
  return `Last: ${format(run.finishedAt ?? runTime(run))} · ${outcome.text}`
}

// ---- Schedules -----------------------------------------------------------------------------

/**
 * A parsed five-field cron expression: the same reading as the Control Plane's
 * `parseCronSchedule` (`@adea-ai/contracts`), so the preview names the times the host will run.
 */
type CronSchedule = Readonly<{
  minute: ReadonlySet<number>
  hour: ReadonlySet<number>
  dayOfMonth: ReadonlySet<number>
  month: ReadonlySet<number>
  dayOfWeek: ReadonlySet<number>
  dayOfMonthAny: boolean
  dayOfWeekAny: boolean
  /** Fires at an interval, which keeps to real time when the clock changes, not at set times. */
  interval: boolean
}>

const CRON_FIELDS = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
] as const

function cronField(text: string, min: number, max: number): Set<number> | undefined {
  const values = new Set<number>()
  for (const part of text.split(',')) {
    const match = /^(\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part)
    if (!match) return undefined
    const step = match[4] === undefined ? 1 : Number(match[4])
    const from = match[1] === '*' ? min : Number(match[2])
    const to =
      match[1] === '*' ? max : match[3] === undefined ? (match[4] ? max : from) : Number(match[3])
    if (step < 1 || from < min || to > max || from > to) return undefined
    for (let value = from; value <= to; value += step) values.add(value)
  }
  return values
}

function parseCron(expression: string): CronSchedule | undefined {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== CRON_FIELDS.length) return undefined
  const parsed: Set<number>[] = []
  for (const [index, [min, max]] of CRON_FIELDS.entries()) {
    const values = cronField(fields[index]!, min, max)
    if (!values) return undefined
    parsed.push(values)
  }
  return {
    minute: parsed[0]!,
    hour: parsed[1]!,
    dayOfMonth: parsed[2]!,
    month: parsed[3]!,
    dayOfWeek: new Set([...parsed[4]!].map((day) => (day === 7 ? 0 : day))),
    dayOfMonthAny: fields[2] === '*',
    dayOfWeekAny: fields[4] === '*',
    interval:
      fields[0]!.startsWith('*') || fields[1]!.startsWith('*') || parsed[1]!.size === HOURS_PER_DAY,
  }
}

const HOURS_PER_DAY = 24
const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = HOURS_PER_DAY * HOUR_MS
/**
 * Leap days are at most eight years apart (2096 to 2104). A schedule that matches no day within
 * this window (for example 30 February) never fires.
 */
const SEARCH_WINDOW_DAYS = 8 * 366

/** What the clock on the wall shows at an instant, written as if it were UTC, to the minute. */
type WallClock = (at: number) => number

const WALL_CLOCKS = new Map<string, WallClock>()
const FORMAT_CACHE_LIMIT = 32

/** Bounded formatter cache: a list of rows shares the few zones it formats in. */
function cachedFormatter(
  cache: Map<string, Intl.DateTimeFormat>,
  key: string,
  create: () => Intl.DateTimeFormat
): Intl.DateTimeFormat {
  const cached = cache.get(key)
  if (cached) return cached
  const format = create()
  if (cache.size >= FORMAT_CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, format)
  return format
}

function wallClock(timeZone: string): WallClock {
  const cached = WALL_CLOCKS.get(timeZone)
  if (cached) return cached
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone,
    calendar: 'gregory',
    numberingSystem: 'latn',
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  })
  const clock: WallClock = (at) => {
    const parts: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {}
    for (const part of format.formatToParts(at)) parts[part.type] = part.value
    return Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute)
    )
  }
  if (WALL_CLOCKS.size >= FORMAT_CACHE_LIMIT) {
    const oldest = WALL_CLOCKS.keys().next().value
    if (oldest !== undefined) WALL_CLOCKS.delete(oldest)
  }
  WALL_CLOCKS.set(timeZone, clock)
  return clock
}

/**
 * The first instant at which the clock shows `wall` or later: the first of two when the clock went
 * back over it, and the end of the gap when the clock went forward past it.
 */
function firstInstantAt(wall: number, clock: WallClock): number {
  const offsets = [wall - DAY_MS, wall + DAY_MS].map((at) => clock(at) - at)
  // The clock shows `wall` at `before` or `after` unless a gap leaves it out; then the gap ends
  // between the two.
  let before = wall - Math.max(...offsets)
  let after = wall - Math.min(...offsets)
  if (clock(before) === wall) return before
  while (after - before > MINUTE_MS) {
    const middle = before + Math.floor((after - before) / MINUTE_MS / 2) * MINUTE_MS
    if (clock(middle) < wall) before = middle
    else after = middle
  }
  return after
}

/** The first matching calendar day from `day` (a midnight on the wall clock) on. */
function nextMatchingDay(schedule: CronSchedule, day: number, end: number): number | undefined {
  for (let at = day; at <= end; at += DAY_MS) {
    const date = new Date(at)
    if (!schedule.month.has(date.getUTCMonth() + 1)) continue
    const dayOfMonth = schedule.dayOfMonth.has(date.getUTCDate())
    const dayOfWeek = schedule.dayOfWeek.has(date.getUTCDay())
    if (
      schedule.dayOfMonthAny || schedule.dayOfWeekAny
        ? dayOfMonth && dayOfWeek
        : dayOfMonth || dayOfWeek
    )
      return at
  }
  return undefined
}

/** The next set time of day after `after`, each once a day whatever the clock does. */
function nextSetTime(schedule: CronSchedule, clock: WallClock, after: number): number | undefined {
  const now = clock(after)
  const today = Math.floor(now / DAY_MS) * DAY_MS
  const end = today + SEARCH_WINDOW_DAYS * DAY_MS
  const hours = [...schedule.hour].toSorted((left, right) => left - right)
  const minutes = [...schedule.minute].toSorted((left, right) => left - right)
  let day = nextMatchingDay(schedule, today, end)
  while (day !== undefined) {
    for (const hour of hours)
      for (const minute of minutes) {
        const wall = day + hour * HOUR_MS + minute * MINUTE_MS
        // The clock has shown this time already, or skipped it.
        if (wall <= now) continue
        const at = firstInstantAt(wall, clock)
        // Not so when the clock went back since: the time shows again, but has been.
        if (at > after) return at
      }
    day = nextMatchingDay(schedule, day + DAY_MS, end)
  }
  return undefined
}

/** The next minute after `after` whose wall clock matches, in real time. */
function nextInInterval(
  schedule: CronSchedule,
  clock: WallClock,
  after: number
): number | undefined {
  const end = after + SEARCH_WINDOW_DAYS * DAY_MS
  for (let at = after + MINUTE_MS; at <= end;) {
    const wall = clock(at)
    const today = Math.floor(wall / DAY_MS) * DAY_MS
    const day = nextMatchingDay(schedule, today, end + DAY_MS)
    if (day === undefined) return undefined
    const minute = new Date(wall).getUTCMinutes()
    // Whole-hour steps stay on the local hour across clock changes; a step to the next local
    // midnight would not. A far day is reached from the day before it.
    if (day !== today) at = Math.max(at + (60 - minute) * MINUTE_MS, day - DAY_MS)
    else if (!schedule.hour.has(new Date(wall).getUTCHours())) at += (60 - minute) * MINUTE_MS
    else if (!schedule.minute.has(minute)) at += MINUTE_MS
    else return at
  }
  return undefined
}

/**
 * The next `count` times the schedule fires strictly after `after`, as the host's
 * `nextCronOccurrence` finds them: whole minutes, in the schedule's own time zone, day of month
 * and day of week combined as in cron. A set time of day runs once when the clock shows it twice,
 * and at the end of the gap when the clock skips it. Fewer when the schedule never fires.
 */
export function nextOccurrences(
  schedule: Pick<AutomationSchedule, 'cron' | 'timeZone'>,
  after: Date,
  count: number
): Date[] {
  const cron = parseCron(schedule.cron)
  if (!cron) return []
  let clock: WallClock
  try {
    clock = wallClock(schedule.timeZone)
  } catch {
    return []
  }
  const found: Date[] = []
  let cursor = Math.floor(after.getTime() / MINUTE_MS) * MINUTE_MS
  while (found.length < count) {
    const next = cron.interval
      ? nextInInterval(cron, clock, cursor)
      : nextSetTime(cron, clock, cursor)
    if (next === undefined) break
    found.push(new Date(next))
    cursor = next
  }
  return found
}

const ZONED_FORMATS = new Map<string, Intl.DateTimeFormat>()

/** `Fri, Dec 26, 3:00 PM AST`: a time as the schedule's own zone reads it. */
export function zonedTime(at: Date | string, timeZone: string, withZone = true): string {
  try {
    const format = cachedFormatter(
      ZONED_FORMATS,
      `${timeZone}\u0000${withZone ? '1' : '0'}`,
      () =>
        new Intl.DateTimeFormat('en-US', {
          timeZone,
          weekday: 'short',
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          ...(withZone ? { timeZoneName: 'short' as const } : {}),
        })
    )
    return format.format(new Date(at))
  } catch {
    return new Date(at).toLocaleString()
  }
}

const clock = (hour: number, minute: number) => {
  const suffix = hour < 12 ? 'AM' : 'PM'
  const twelve = hour % 12 === 0 ? 12 : hour % 12
  return `${twelve}:${String(minute).padStart(2, '0')} ${suffix}`
}
const DAY_NAMES = [
  'Sundays',
  'Mondays',
  'Tuesdays',
  'Wednesdays',
  'Thursdays',
  'Fridays',
  'Saturdays',
]
const ordinal = (day: number) => {
  const tens = day % 100
  if (tens >= 11 && tens <= 13) return `${day}th`
  return `${day}${['th', 'st', 'nd', 'rd'][day % 10] ?? 'th'}`
}

const single = (text: string) => (/^\d{1,2}$/.test(text) ? Number(text) : undefined)

const SCHEDULE_TEXTS = new Map<string, string>()
const SCHEDULE_TEXT_LIMIT = 512

/**
 * The cadence in words for the common shapes (`Every day · 8:00 AM`, `Weekdays · 9:00 AM`,
 * `Fridays · 3:00 PM`, `Every 3 hours`, `15th of the month · 9:00 AM`); anything else as its cron
 * expression, so nothing is described as something it is not. The words are cached per
 * expression, which is pure text and shared by every row on the same schedule.
 */
function scheduleTextOf(cron: string): string {
  const fields = cron.trim().split(/\s+/)
  if (fields.length !== 5) return cron
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [
    string,
    string,
    string,
    string,
    string,
  ]
  const m = single(minute)
  const h = single(hour)
  if (month !== '*') return cron
  if (m !== undefined && h !== undefined) {
    const at = clock(h, m)
    if (dayOfMonth === '*' && dayOfWeek === '*') return `Every day · ${at}`
    if (dayOfMonth === '*' && dayOfWeek === '1-5') return `Weekdays · ${at}`
    const weekday = single(dayOfWeek)
    if (dayOfMonth === '*' && weekday !== undefined && weekday <= 7)
      return `${DAY_NAMES[weekday % 7]} · ${at}`
    const day = single(dayOfMonth)
    if (day !== undefined && dayOfWeek === '*') return `${ordinal(day)} of the month · ${at}`
    return cron
  }
  if (m !== undefined && dayOfMonth === '*' && dayOfWeek === '*') {
    if (hour === '*') return m === 0 ? 'Every hour' : `Every hour at :${String(m).padStart(2, '0')}`
    const every = /^(?:\*|(\d{1,2})-(\d{1,2}))\/(\d{1,2})$/.exec(hour)
    if (every) {
      const span =
        every[1] === undefined
          ? ''
          : ` · ${clock(Number(every[1]), m)} to ${clock(Number(every[2]), m)}`
      return `Every ${every[3]} hours${span}`
    }
  }
  return cron
}

export function scheduleText(schedule: Pick<AutomationSchedule, 'cron'>): string {
  const cached = SCHEDULE_TEXTS.get(schedule.cron)
  if (cached !== undefined) return cached
  const text = scheduleTextOf(schedule.cron)
  if (SCHEDULE_TEXTS.size >= SCHEDULE_TEXT_LIMIT) {
    const oldest = SCHEDULE_TEXTS.keys().next().value
    if (oldest !== undefined) SCHEDULE_TEXTS.delete(oldest)
  }
  SCHEDULE_TEXTS.set(schedule.cron, text)
  return text
}

/** What happens to a due time the computer missed. */
export function missedText(schedule: AutomationSchedule): string {
  if (schedule.expireAfterMinutes === undefined) return 'Run once when the computer is back'
  return `Skip if more than ${schedule.expireAfterMinutes} min late`
}

/** A check step's last answer: quiet ends the run with history only; actionable goes on. */
export type CheckVerdict = 'quiet' | 'actionable' | 'failure'

/** One model-free check an automation runs, what it watches, and its last answer. */
export type AutomationCheckView = Readonly<{
  stepId: string
  title: string
  watches: string
  verdict?: CheckVerdict
  /** When the last answer came. */
  at?: string
}>

// The checks the agent host ships (control-plane `AUTOMATION_CHECKS`), in words.
const CHECK_TITLES: Readonly<Record<string, string>> = {
  'ci.status': 'CI status',
  'automations.attention': 'Automations that need you',
}

function checkWatches(id: string, inputs: Readonly<Record<string, unknown>>): string {
  if (id === 'automations.attention') return 'This workspace’s other automations'
  if (id === 'ci.status') {
    const where = [inputs.project, inputs.ref].filter(
      (value): value is string => typeof value === 'string' && value !== ''
    )
    return where.length > 0 ? `Latest CI pipeline of ${where.join(' · ')}` : 'Latest CI pipeline'
  }
  const values = Object.entries(inputs).map(([name, value]) => `${name} ${String(value)}`)
  return values.length > 0 ? values.join(' · ') : id
}

/** The automation's check steps, each with the newest verdict any of `runs` reported for it. */
export function automationChecks(
  automation: Automation,
  runs: readonly AutomationRun[]
): readonly AutomationCheckView[] {
  const newestFirst = runs.toSorted((left, right) =>
    (right.finishedAt ?? right.updatedAt).localeCompare(left.finishedAt ?? left.updatedAt)
  )
  return automation.spec.steps.flatMap((step) => {
    if (step.kind !== 'check' || !step.check) return []
    let verdict: CheckVerdict | undefined
    let at: string | undefined
    for (const run of newestFirst) {
      const found = run.steps?.find((entry) => entry.stepId === step.id && entry.verdict)
      if (!found?.verdict) continue
      verdict = found.verdict
      at = found.finishedAt ?? run.finishedAt ?? run.updatedAt
      break
    }
    return [
      {
        stepId: step.id,
        title: CHECK_TITLES[step.check.id] ?? step.title,
        watches: checkWatches(step.check.id, step.check.inputs),
        ...(verdict ? { verdict } : {}),
        ...(at ? { at } : {}),
      },
    ]
  })
}

/** A verdict in words. */
export const CHECK_VERDICT_TEXT: Readonly<Record<CheckVerdict, string>> = {
  quiet: 'Quiet',
  actionable: 'Actionable',
  failure: 'Failed',
}
