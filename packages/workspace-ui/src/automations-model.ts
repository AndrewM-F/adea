/*
 * Settings › Machines › Octy › Automations (adea#400; Workflows until adea#445): the editor's
 * draft of an automation, the checks it gets before Save (the same rules the Control Plane applies
 * again on the host), and the words the section uses for an automation's trust and a run's state.
 * Pure: no service, no DOM.
 */
import type {
  Automation,
  AutomationInput,
  AutomationOutputField,
  AutomationRun,
  AutomationRunState,
  AutomationSkipReason,
  AutomationSpec,
  AutomationStep,
  AutomationStepRun,
  AutomationStepRunState,
} from './platform'

export type StepDraft = {
  /** The saved step's id; empty for a new step, which gets one from its title on save. */
  id: string
  title: string
  kind: AutomationStep['kind']
  prompt: string
  maxAttempts: number
  /** An agent step's declared output fields; none means the step has no typed output. */
  outputs: OutputFieldDraft[]
  /** An approval step's deadline in minutes, as typed; empty for none. */
  timeoutMinutes: string
  onTimeout: 'fail' | 'reject'
  /** Whether rejecting this approval needs a reason. */
  reasonRequired: boolean
  /**
   * An agent step's precheck: the true-or-false output field the rest of the run waits on; empty
   * for none. When the agent reports it false, the later steps are skipped.
   */
  continueIf: string
  /** A check step's check, kept as saved: the editor does not change it. */
  check?: AutomationStep['check']
}

export type OutputFieldDraft = {
  name: string
  type: AutomationOutputField['type']
  required: boolean
  /** Kept from the saved field; the editor does not show it. */
  description?: string
}

export type InputDraft = {
  name: string
  type: AutomationInput['type']
  required: boolean
  /** Kept from the saved input; the editor does not show it. */
  description?: string
}

export type AutomationDraft = {
  name: string
  description: string
  steps: StepDraft[]
  inputs: InputDraft[]
  scheduled: boolean
  cron: string
  timeZone: string
  overlap: 'skip' | 'queue'
  /** Minutes late after which a due time is skipped instead of run, as typed; empty for none. */
  expireAfterMinutes: string
  maxConcurrentRuns: number
}

/** A field the draft is wrong in (`name`, `steps.0.prompt`, `schedule.cron`…) and why. */
export type DraftProblem = Readonly<{ field: string; message: string }>

const STEP_ID = /^[a-z][a-z0-9-]{0,63}$/
const INPUT_NAME = /^[a-z][a-zA-Z0-9_]{0,63}$/
const STEP_REFERENCE = /\{\{\s*steps\.([a-z][a-z0-9-]{0,63})\.([a-z][a-zA-Z0-9_]{0,63})\s*\}\}/g
const CRON_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
]
const CRON_PART = /^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/

export const MAX_STEPS = 32
export const MAX_INPUTS = 32
export const MAX_OUTPUT_FIELDS = 16
/** The longest an approval may wait: 30 days. */
export const MAX_TIMEOUT_MINUTES = 43_200
/** The latest a scheduled run may start: 7 days after its due time. */
export const MAX_EXPIRE_MINUTES = 10_080

export function newStep(): StepDraft {
  return {
    id: '',
    title: '',
    kind: 'agent',
    prompt: '',
    maxAttempts: 1,
    outputs: [],
    timeoutMinutes: '',
    onTimeout: 'fail',
    reasonRequired: false,
    continueIf: '',
  }
}

export function emptyDraft(timeZone: string): AutomationDraft {
  return {
    name: '',
    description: '',
    steps: [newStep()],
    inputs: [],
    scheduled: false,
    cron: '0 9 * * 1-5',
    timeZone,
    overlap: 'skip',
    expireAfterMinutes: '',
    maxConcurrentRuns: 1,
  }
}

export function draftFromSpec(spec: AutomationSpec, timeZone: string): AutomationDraft {
  return {
    name: spec.name,
    description: spec.description ?? '',
    steps: spec.steps.map((step) => ({
      id: step.id,
      title: step.title,
      kind: step.kind,
      prompt: step.prompt ?? '',
      maxAttempts: step.maxAttempts,
      outputs: (step.output?.fields ?? []).map((field) => ({ ...field })),
      timeoutMinutes: step.timeout ? String(step.timeout.afterMinutes) : '',
      onTimeout: step.timeout?.onTimeout ?? 'fail',
      reasonRequired: step.reasonRequiredOn?.includes('reject') ?? false,
      continueIf: step.continueIf ?? '',
      ...(step.check ? { check: step.check } : {}),
    })),
    inputs: spec.inputs.map((input) => ({ ...input })),
    scheduled: spec.schedule !== undefined,
    cron: spec.schedule?.cron ?? '0 9 * * 1-5',
    timeZone: spec.schedule?.timeZone ?? timeZone,
    overlap: spec.schedule?.overlap ?? 'skip',
    expireAfterMinutes:
      spec.schedule?.expireAfterMinutes === undefined
        ? ''
        : String(spec.schedule.expireAfterMinutes),
    maxConcurrentRuns: spec.maxConcurrentRuns,
  }
}

/** A step id from a title, unique among `taken`: `review-the-diff`, `review-the-diff-2`. */
export function stepIdFor(title: string, taken: ReadonlySet<string>): string {
  const base =
    title
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, '-')
      .replaceAll(/^-+|-+$/g, '')
      .replace(/^[^a-z]+/, '')
      .slice(0, 56) || 'step'
  let id = base
  for (let suffix = 2; taken.has(id); suffix += 1) id = `${base}-${suffix}`
  return id
}

export function isCronExpression(expression: string): boolean {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) return false
  return fields.every((field, index) => {
    const [min, max] = CRON_RANGES[index]!
    return field.split(',').every((part) => {
      const match = CRON_PART.exec(part)
      if (!match) return false
      if (match[2] !== undefined && Number(match[2]) < 1) return false
      if (match[1] === '*') return true
      const [from, to = from] = match[1]!.split('-').map(Number) as [number, number?]
      return from >= min && to <= max && from <= to
    })
  })
}

export function isTimeZone(timeZone: string): boolean {
  if (!timeZone.trim()) return false
  try {
    return Intl.DateTimeFormat('en-US', { timeZone }).resolvedOptions().timeZone.length > 0
  } catch {
    return false
  }
}

/** Each step's id as it saves: its own, or one made from its title. */
export function draftStepIds(draft: AutomationDraft): string[] {
  const taken = new Set(draft.steps.map((step) => step.id).filter((id) => STEP_ID.test(id)))
  return draft.steps.map((step) => {
    if (STEP_ID.test(step.id)) return step.id
    const id = stepIdFor(step.title, taken)
    taken.add(id)
    return id
  })
}

/** Typed whole minutes from 1 to `max`, or undefined when they are not that. */
function wholeMinutes(typed: string, max: number): number | undefined {
  const minutes = Number(typed.trim())
  return Number.isInteger(minutes) && minutes >= 1 && minutes <= max ? minutes : undefined
}

/** The deadline an approval step's typed minutes save as, or undefined when it is not one. */
function timeoutMinutes(step: StepDraft): number | undefined {
  return wholeMinutes(step.timeoutMinutes, MAX_TIMEOUT_MINUTES)
}

/** The output fields an agent step's precheck may wait on: required true-or-false fields. */
export function precheckFields(step: StepDraft): string[] {
  return step.outputs
    .filter((field) => field.type === 'boolean' && field.required && INPUT_NAME.test(field.name))
    .map((field) => field.name)
}

export function draftProblems(draft: AutomationDraft): DraftProblem[] {
  const problems: DraftProblem[] = []
  const add = (field: string, message: string) => problems.push({ field, message })
  if (!draft.name.trim()) add('name', 'Give the automation a name.')
  else if (draft.name.trim().length > 120) add('name', 'Keep the name under 120 characters.')
  if (draft.description.length > 2000)
    add('description', 'Keep the description under 2,000 characters.')
  if (draft.steps.length === 0) add('steps', 'Add at least one step.')
  if (draft.steps.length > MAX_STEPS) add('steps', `An automation has at most ${MAX_STEPS} steps.`)
  draft.steps.forEach((step, index) => {
    if (!step.title.trim()) add(`steps.${index}.title`, 'Give the step a title.')
    else if (step.title.trim().length > 200)
      add(`steps.${index}.title`, 'Keep the title under 200 characters.')
    if (step.kind === 'agent' && !step.prompt.trim())
      add(`steps.${index}.prompt`, 'Say what the agent should do.')
    if (step.prompt.length > 8000)
      add(`steps.${index}.prompt`, 'Keep the prompt under 8,000 characters.')
  })
  const ids = draftStepIds(draft)
  draft.steps.forEach((step, index) => {
    if (step.kind === 'agent') {
      if (step.outputs.length > MAX_OUTPUT_FIELDS)
        add(`steps.${index}.outputs`, `A step has at most ${MAX_OUTPUT_FIELDS} output fields.`)
      const outputNames = new Set<string>()
      step.outputs.forEach((field, at) => {
        if (!INPUT_NAME.test(field.name))
          add(
            `steps.${index}.outputs.${at}.name`,
            'Start with a lowercase letter; use letters, digits and underscores.'
          )
        else if (outputNames.has(field.name))
          add(`steps.${index}.outputs.${at}.name`, 'Each output field needs its own name.')
        outputNames.add(field.name)
      })
      for (const [, stepId, field] of step.prompt.matchAll(STEP_REFERENCE)) {
        const earlier = ids.indexOf(stepId!)
        const declared =
          earlier >= 0 && earlier < index
            ? draft.steps[earlier]!.kind === 'agent' &&
              draft.steps[earlier]!.outputs.some((output) => output.name === field)
            : false
        if (!declared) {
          add(
            `steps.${index}.prompt`,
            `{{steps.${stepId}.${field}}} must name an output field of an earlier step.`
          )
          break
        }
      }
      if (step.continueIf && !precheckFields(step).includes(step.continueIf))
        add(`steps.${index}.continueIf`, 'Pick a required true-or-false output field of this step.')
    } else if (step.timeoutMinutes.trim() && timeoutMinutes(step) === undefined)
      add(
        `steps.${index}.timeout`,
        `Use whole minutes from 1 to ${MAX_TIMEOUT_MINUTES.toLocaleString('en-US')}.`
      )
  })
  if (draft.inputs.length > MAX_INPUTS)
    add('inputs', `An automation has at most ${MAX_INPUTS} inputs.`)
  const names = new Set<string>()
  draft.inputs.forEach((input, index) => {
    if (!INPUT_NAME.test(input.name))
      add(
        `inputs.${index}.name`,
        'Start with a lowercase letter; use letters, digits and underscores.'
      )
    else if (names.has(input.name)) add(`inputs.${index}.name`, 'Each input needs its own name.')
    names.add(input.name)
  })
  if (draft.scheduled) {
    if (!isCronExpression(draft.cron))
      add('schedule.cron', 'Use five cron fields: minute hour day month weekday.')
    if (!isTimeZone(draft.timeZone))
      add('schedule.timeZone', 'Use a time zone such as Europe/London.')
    if (draft.inputs.some((input) => input.required))
      add('schedule', 'A scheduled automation cannot have required inputs.')
    if (
      draft.expireAfterMinutes.trim() &&
      wholeMinutes(draft.expireAfterMinutes, MAX_EXPIRE_MINUTES) === undefined
    )
      add(
        'schedule.expireAfterMinutes',
        `Use whole minutes from 1 to ${MAX_EXPIRE_MINUTES.toLocaleString('en-US')}.`
      )
  }
  return problems
}

/** The spec a valid draft saves as. New steps get ids from their titles. */
export function specFromDraft(draft: AutomationDraft): AutomationSpec {
  const ids = draftStepIds(draft)
  const description = draft.description.trim()
  return {
    name: draft.name.trim(),
    ...(description ? { description } : {}),
    inputs: draft.inputs.map((input) => ({
      name: input.name,
      type: input.type,
      required: input.required,
      ...(input.description ? { description: input.description } : {}),
    })),
    steps: draft.steps.map((step, index) => {
      const prompt = step.prompt.trim()
      const afterMinutes = step.kind === 'approval' ? timeoutMinutes(step) : undefined
      return {
        id: ids[index]!,
        title: step.title.trim(),
        kind: step.kind,
        ...(step.kind === 'agent' || prompt ? { prompt } : {}),
        maxAttempts: step.kind === 'approval' ? 1 : step.maxAttempts,
        ...(step.kind === 'agent' && step.outputs.length > 0
          ? {
              output: {
                fields: step.outputs.map((field) => ({
                  name: field.name,
                  type: field.type,
                  required: field.required,
                  ...(field.description ? { description: field.description } : {}),
                })),
              },
            }
          : {}),
        ...(afterMinutes ? { timeout: { afterMinutes, onTimeout: step.onTimeout } } : {}),
        ...(step.kind === 'approval' && step.reasonRequired
          ? { reasonRequiredOn: ['reject' as const] }
          : {}),
        ...(step.kind === 'agent' && step.continueIf ? { continueIf: step.continueIf } : {}),
        ...(step.kind === 'check' && step.check ? { check: step.check } : {}),
      }
    }),
    ...(draft.scheduled
      ? {
          schedule: {
            cron: draft.cron.trim().split(/\s+/).join(' '),
            timeZone: draft.timeZone.trim(),
            overlap: draft.overlap,
            ...(() => {
              const minutes = wholeMinutes(draft.expireAfterMinutes, MAX_EXPIRE_MINUTES)
              return minutes ? { expireAfterMinutes: minutes } : {}
            })(),
          },
        }
      : {}),
    maxConcurrentRuns: draft.maxConcurrentRuns,
  }
}

/**
 * Whether an automation may run unattended (on its schedule or from its webhook): only the exact
 * version that was approved.
 */
export function automationTrust(automation: Automation): 'manual' | 'approved' | 'needs-approval' {
  if (!automation.spec.schedule && !automation.webhook) return 'manual'
  return automation.approval?.version === automation.version &&
    automation.approval.specDigest === automation.specDigest
    ? 'approved'
    : 'needs-approval'
}

export const RUN_STATE_LABELS: Readonly<Record<AutomationRunState, string>> = {
  queued: 'Queued',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Cancelled',
  skipped: 'Skipped',
}

const SKIP_REASON_TEXT: Readonly<Record<AutomationSkipReason, string>> = {
  overlap: 'the previous run was still going',
  concurrency_limit: 'it was already running as often as it may',
  expired: 'it was due while this computer was off',
  precheck: 'its precheck said no',
  background_paused: 'background work was paused',
}

/**
 * Why a skipped run did not run, and how many due times it stands for; for a late run, how many
 * missed due times it caught up on. Empty for any other run.
 */
export function runSkipDetail(run: AutomationRun): string {
  if (run.paused?.budget && runIsActive(run))
    return "Paused: the workspace's spend budget is used up. Resume it once there is budget."
  const more = run.coalesced ?? 0
  if (run.state === 'skipped' && run.skipReason) {
    const times = more > 0 ? ` (${more + 1} due times)` : ''
    return `Skipped: ${SKIP_REASON_TEXT[run.skipReason]}${times}`
  }
  if (run.failure?.code === 'WORKSPACE_BUDGET_EXHAUSTED' && more > 0)
    return `${more + 1} due times were not started`
  if (more > 0) return `Caught up on ${more + 1} missed due times`
  return ''
}

export function runIsActive(run: AutomationRun): boolean {
  return run.state === 'queued' || run.state === 'running'
}

/** The refusal code the shell passed on. */
export function automationErrorCode(error: unknown): string {
  // TODO(#445): hosts before the Control Plane rename answer `USER_WORKFLOW_*`, and shells before
  // it `user_workflows_*`; both read as the renamed code. Drop the mapping after one release.
  return (error instanceof Error ? error.message : '')
    .replace(/^USER_WORKFLOW_/, 'AUTOMATION_')
    .replace(/^user_workflows_/, 'automations_')
}

/** The sentence for a refusal code the shell passes on; never the host's own text. */
export function automationErrorMessage(error: unknown): string {
  switch (automationErrorCode(error)) {
    case 'AUTOMATION_VERSION_CONFLICT':
      return 'Someone saved a newer version. Reopen the automation to change that one.'
    case 'AUTOMATION_NOT_FOUND':
      return 'That automation no longer exists.'
    case 'AUTOMATION_BUILT_IN':
      return 'A built-in automation can be turned off, not deleted.'
    case 'AUTOMATION_RUNS_ACTIVE':
      return 'It is still running. Cancel the run or let it finish, then delete it.'
    case 'AUTOMATION_LIMIT_REACHED':
      return 'This workspace already has the 100 automations it can keep.'
    case 'AUTOMATION_INPUT_INVALID':
      return 'The inputs do not match what the automation asks for.'
    case 'AUTOMATION_CONCURRENCY_LIMIT':
      return 'This automation is already running as often as it may at once.'
    case 'AUTOMATION_RUN_NOT_FOUND':
      return 'That run no longer exists.'
    case 'AUTOMATION_RUN_SETTLED':
      return 'That run has already finished.'
    case 'AUTOMATION_STEP_NOT_WAITING':
      return 'That step is no longer waiting for a decision.'
    case 'AUTOMATION_NOT_APPROVED':
      return 'Approve this version before a webhook can start it.'
    case 'AUTOMATION_PROPOSAL_NOT_APPROVED':
      return 'Only you can start a version no one has approved.'
    case 'AUTOMATION_BUDGET_EXHAUSTED':
      return "The workspace's spend budget is used up, so no agent step can start."
    case 'AUTOMATION_WEBHOOK_RATE_LIMITED':
      return 'Too many webhook deliveries for this automation. Try again shortly.'
    case 'AUTOMATION_WEBHOOK_UNAVAILABLE':
      return 'The agent host on this computer cannot keep webhook secrets.'
    case 'automations_outdated':
      return 'Update ADEA to use this: the agent host on this computer is older.'
    case 'VALIDATION_ERROR':
    case 'invalid_request':
      return 'The agent host refused the automation as written. Check each field.'
    case 'pi_device_unavailable':
      return 'The agent host on this computer is not running.'
    case 'automations_unsupported':
      return 'The agent host on this computer does not support automations yet.'
    default:
      return 'That did not finish. Try again.'
  }
}

const TRIGGER_LABELS: Readonly<Record<AutomationRun['trigger'], string>> = {
  manual: 'Run now',
  schedule: 'On schedule',
  webhook: 'By webhook',
}

const WHEN_CACHE_LIMIT = 4_096
const WHEN_OPTIONS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
}

/** One resolved local display context, keyed by every option the formatter resolved. */
export type TimestampDisplay = Readonly<{
  key: string
  format: (date: Date) => string
}>
export type TimestampFormatter = ((iso: string) => string) & {
  /** Re-resolve the display context; returns true only when it changed and the cache was reset. */
  refresh: () => boolean
}

function resolveLocalDateTime(): TimestampDisplay {
  const formatter = new Intl.DateTimeFormat(undefined, WHEN_OPTIONS)
  return {
    key: JSON.stringify(formatter.resolvedOptions()),
    format: (date) => formatter.format(date),
  }
}

const fallbackDateFormat = (date: Date) => date.toLocaleString()

/**
 * Local date and time for an ISO timestamp, cached per pane instance so a list, a poll or a
 * re-render formats each timestamp once. Refreshing checks the current Intl display context and
 * keeps the same formatter and cache while its resolved options are unchanged.
 */
export function createTimestampFormatter(
  resolveDisplay: () => TimestampDisplay = resolveLocalDateTime,
  limit: number = WHEN_CACHE_LIMIT
): TimestampFormatter {
  let displayKey: string | undefined
  let formatDate: (date: Date) => string = fallbackDateFormat
  let formatted = new Map<string, string>()

  const refresh = (): boolean => {
    const display = resolveDisplay()
    if (display.key === displayKey) return false
    const changed = displayKey !== undefined
    displayKey = display.key
    formatDate = display.format
    formatted = new Map()
    return changed
  }
  refresh()

  const format = ((iso: string) => {
    const cached = formatted.get(iso)
    if (cached !== undefined) return cached
    const date = new Date(iso)
    const text = Number.isNaN(date.getTime()) ? date.toLocaleString() : formatDate(date)
    if (formatted.size >= limit) {
      const oldest = formatted.keys().next().value
      if (oldest !== undefined) formatted.delete(oldest)
    }
    formatted.set(iso, text)
    return text
  }) as TimestampFormatter
  format.refresh = refresh
  return format
}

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
  if (!current) return next
  if (current.length === next.length) {
    let unchanged = true
    for (let index = 0; index < next.length; index += 1) {
      const before = current[index]!
      const after = next[index]!
      if (before !== after && (key(before) !== key(after) || !equal(before, after))) {
        unchanged = false
        break
      }
    }
    if (unchanged) return current
  }
  const previous = new Map(current.map((record) => [key(record), record]))
  return next.map((record) => {
    const before = previous.get(key(record))
    return before !== undefined && (before === record || equal(before, record)) ? before : record
  })
}

/** The run's line in history: when, how it started, and which version ran. */
export function runSummary(run: AutomationRun, format: (iso: string) => string): string {
  return `${TRIGGER_LABELS[run.trigger]} · v${run.version} · ${format(run.scheduledFor ?? run.createdAt)}`
}

export const STEP_STATE_LABELS: Readonly<Record<AutomationStepRunState, string>> = {
  pending: 'Not started',
  waiting: 'Waiting',
  running: 'Running',
  succeeded: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
  skipped: 'Skipped',
}

/** What a step's state means for this step: who it waits for, or how it ended. */
export function stepDetail(step: AutomationStepRun, format: (iso: string) => string): string {
  const parts: string[] = []
  if (step.state === 'waiting')
    parts.push(step.kind === 'approval' ? 'Waiting for your decision' : 'Waiting for a step worker')
  else if (step.state === 'running') parts.push('An agent is working on it')
  if (step.kind === 'agent' && step.attempts > 1) parts.push(`attempt ${step.attempts}`)
  if (step.releases)
    parts.push(
      step.releases === 1
        ? 'restarted once after the app quit'
        : `restarted ${step.releases} times after the app quit`
    )
  if (step.failureCode) parts.push(failureText(step.failureCode, step.kind))
  const at = step.finishedAt ?? step.startedAt ?? step.waitingSince
  if (at) parts.push(format(at))
  return parts.join(' · ')
}

/** Why a failed run failed: the failed step's own reason, else the run's. */
export function runFailureText(run: AutomationRun): string {
  const at = run.failure?.stepId
  const step = run.steps?.find((entry) =>
    at === undefined ? entry.state === 'failed' : entry.stepId === at
  )
  const code = step?.failureCode ?? run.failure?.code
  return code ? failureText(code, step?.kind) : 'The run failed'
}

/** Plain words for a step or run failure code; an unknown code is shown as it is. */
export function failureText(code: string, kind?: AutomationStep['kind']): string {
  if (code === 'STEP_TIMED_OUT' && kind === 'approval') return 'No one decided in time'
  switch (code) {
    case 'STEP_REJECTED':
      return 'Rejected'
    case 'STEP_FAILED':
      return 'The step failed'
    case 'STEP_LEASE_EXPIRED':
      return 'The step worker stopped answering'
    case 'STEP_WORKER_STOPPED':
      return 'The app quit while the step ran'
    case 'STEP_WORKER_UNAVAILABLE':
      return 'No step worker took it within an hour'
    case 'STEP_TIMED_OUT':
      return 'The agent ran out of time'
    case 'STEP_CHECKOUT_MISSING':
      return 'The chosen checkout is gone'
    case 'STEP_LAUNCH_REFUSED':
    case 'STEP_DEV_UNAVAILABLE':
      return 'The agent could not start'
    case 'STEP_PROMPT_NOT_SENT':
      return 'The step may not have reached the agent'
    case 'STEP_AGENT_FAILED':
      return 'The agent failed'
    case 'STEP_AGENT_CANCELLED':
    case 'STEP_AGENT_INTERRUPTED':
      return 'The agent was stopped'
    case 'STEP_AGENT_DISCONNECTED':
      return 'The agent disconnected'
    case 'STEP_NO_SOURCES':
      return 'No apps are connected'
    case 'STEP_SOURCES_UNREAD':
      return 'The connected apps did not answer'
    case 'STEP_NOT_ALLOWED':
      return 'Built-in automations cannot start an agent'
    case 'STEP_INPUT_MISSING':
      return 'The check gave it nothing to report'
    case 'STEP_OUTPUT_MISSING':
      return "The agent did not write the step's output"
    case 'STEP_OUTPUT_INVALID':
      return "The agent's output does not match the step"
    case 'WORKSPACE_BUDGET_EXHAUSTED':
      return "Not started: the workspace's spend budget was used up"
    default:
      return code
  }
}

/** A step's reported output as `field: value` lines, in the order the step declares them. */
export function outputLines(
  step: AutomationStepRun,
  declared: AutomationStep | undefined
): string[] {
  const output = step.output
  if (!output) return []
  const order = declared?.output?.fields.map((field) => field.name) ?? []
  const names = [
    ...order.filter((name) => Object.hasOwn(output, name)),
    ...Object.keys(output).filter((name) => !order.includes(name)),
  ]
  return names.map((name) => {
    const value = output[name]
    return `${name}: ${typeof value === 'boolean' ? (value ? 'yes' : 'no') : String(value)}`
  })
}

/** The Dev session a step ran in, from its output reference, when it names one. */
export function stepSessionId(step: AutomationStepRun): string | undefined {
  const match = /^dev-session:(.{1,256})$/.exec(step.outputReference ?? '')
  return match?.[1]
}

/** The approval step that waits for a person in this run, if any. */
export function waitingApproval(run: AutomationRun): AutomationStepRun | undefined {
  return run.steps?.find((step) => step.kind === 'approval' && step.state === 'waiting')
}

/**
 * How a sender delivers: the JSON body it signs, for the setup panel. The host checks the signature
 * against the body's canonical JSON, so this is written that way: sorted keys and no spaces.
 * Placeholders only; the person fills in their own values.
 */
export function webhookExample(automationId: string, workspaceId: string): string {
  return JSON.stringify({
    deliveryId: '<unique id, 16 to 128 characters>',
    inputs: {},
    sentAt: '<now, ISO 8601 UTC>',
    // TODO(#445): the host's delivery route still names the field `workflowId`.
    workflowId: automationId,
    workspaceId,
  })
}
