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
  // One row per automation, even if two reads overlapped.
  const unique = [...new Map(list.map((entry) => [entry.automationId, entry])).values()]
  return {
    builtIn: unique.filter((entry) => entry.builtIn === true).toSorted(byName),
    yours: unique.filter((entry) => entry.builtIn !== true).toSorted(byName),
  }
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
  }
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MINUTE_MS = 60_000
const SEARCH_WINDOW_MS = 366 * 24 * 60 * MINUTE_MS

/**
 * The next `count` times the schedule fires strictly after `after`, as the host's
 * `nextCronOccurrence` finds them: whole minutes, in the schedule's own time zone, day of month
 * and day of week combined as in cron. Fewer when the schedule matches nothing within a year.
 */
export function nextOccurrences(
  schedule: Pick<AutomationSchedule, 'cron' | 'timeZone'>,
  after: Date,
  count: number
): Date[] {
  const cron = parseCron(schedule.cron)
  if (!cron) return []
  let format: Intl.DateTimeFormat
  try {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: schedule.timeZone,
      hourCycle: 'h23',
      month: 'numeric',
      day: 'numeric',
      weekday: 'short',
      hour: 'numeric',
      minute: 'numeric',
    })
  } catch {
    return []
  }
  const found: Date[] = []
  let cursor = after.getTime()
  while (found.length < count) {
    const start = Math.floor(cursor / MINUTE_MS) * MINUTE_MS + MINUTE_MS
    let next: number | undefined
    for (let at = start; at - start <= SEARCH_WINDOW_MS;) {
      const parts: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {}
      for (const part of format.formatToParts(at)) parts[part.type] = part.value
      const day = Number(parts.day)
      const weekday = WEEKDAYS.indexOf(parts.weekday ?? '')
      const hour = Number(parts.hour) % 24
      const minute = Number(parts.minute)
      const dayOfMonth = cron.dayOfMonth.has(day)
      const dayOfWeek = cron.dayOfWeek.has(weekday)
      const dayMatches =
        cron.dayOfMonthAny || cron.dayOfWeekAny ? dayOfMonth && dayOfWeek : dayOfMonth || dayOfWeek
      if (!cron.month.has(Number(parts.month)) || !dayMatches || !cron.hour.has(hour))
        at += (60 - minute) * MINUTE_MS
      else if (!cron.minute.has(minute)) at += MINUTE_MS
      else {
        next = at
        break
      }
    }
    if (next === undefined) break
    found.push(new Date(next))
    cursor = next
  }
  return found
}

/** `Fri, Dec 26, 3:00 PM AST`: a time as the schedule's own zone reads it. */
export function zonedTime(at: Date | string, timeZone: string, withZone = true): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      ...(withZone ? { timeZoneName: 'short' as const } : {}),
    }).format(new Date(at))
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

/**
 * The cadence in words for the common shapes (`Every day · 8:00 AM`, `Weekdays · 9:00 AM`,
 * `Fridays · 3:00 PM`, `Every 3 hours`, `15th of the month · 9:00 AM`); anything else as its cron
 * expression, so nothing is described as something it is not.
 */
export function scheduleText(schedule: Pick<AutomationSchedule, 'cron'>): string {
  const fields = schedule.cron.trim().split(/\s+/)
  if (fields.length !== 5) return schedule.cron
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [
    string,
    string,
    string,
    string,
    string,
  ]
  const m = single(minute)
  const h = single(hour)
  if (month !== '*') return schedule.cron
  if (m !== undefined && h !== undefined) {
    const at = clock(h, m)
    if (dayOfMonth === '*' && dayOfWeek === '*') return `Every day · ${at}`
    if (dayOfMonth === '*' && dayOfWeek === '1-5') return `Weekdays · ${at}`
    const weekday = single(dayOfWeek)
    if (dayOfMonth === '*' && weekday !== undefined && weekday <= 7)
      return `${DAY_NAMES[weekday % 7]} · ${at}`
    const day = single(dayOfMonth)
    if (day !== undefined && dayOfWeek === '*') return `${ordinal(day)} of the month · ${at}`
    return schedule.cron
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
  return schedule.cron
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
