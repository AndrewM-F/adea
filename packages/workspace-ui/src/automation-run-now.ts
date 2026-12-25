/*
 * Run now for an automation (Settings › Machines › Octy › Automations and the Agent view's
 * Automations tab).
 *
 * Before this, Run now on Octy's Morning brief went Queued → Running and stayed Running for 25+
 * minutes (Dec 21 walk): its agent step waits for this computer's step worker, which runs only once
 * the person picks a checkout for it, so with none the step waited forever, posted nothing, and
 * nobody was asked who pays. Now a run with agent steps:
 *
 *   1. starts only where a step worker will take its steps (otherwise nothing starts, and a toast
 *      says how to turn agent steps on);
 *   2. passes a payer gate first: the person confirms where its agent steps run and who pays for
 *      them, then Start (the same Confirm payer and Start a task or chat turn shows);
 *   3. is followed to its end: it finishes or fails with a toast, and a run whose agent step still
 *      waits for a worker after a while, or that outlives the deadline, is cancelled and says so.
 *      Time spent waiting for the person's approval does not count towards that deadline.
 */
import type {
  Automation,
  AutomationInputValues,
  AutomationRun,
  AutomationStepWorker,
  AutomationsService,
} from './platform'
import { runFailureText, waitingApproval } from './automations-model'

/** How often a started run is read while it is followed. */
export const AUTOMATION_RUN_POLL_MS = 5_000
/** An agent step still waiting for a worker this long after the run started fails the run. */
export const AUTOMATION_RUN_WAIT_LIMIT_MS = 3 * 60_000
/** The longest a run started with Run now works before it is cancelled; waiting for an approval is not counted. */
export const AUTOMATION_RUN_DEADLINE_MS = 20 * 60_000

const TERMINAL: ReadonlySet<AutomationRun['state']> = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'skipped',
])

/** Whether a run of this automation has a step an agent does (it needs the step worker). */
export function automationHasAgentSteps(automation: Pick<Automation, 'spec'>): boolean {
  return automation.spec.steps.some((step) => step.kind === 'agent')
}

/** Why Run now starts nothing here, in words for its toast; undefined when it may start. */
export function automationRunBlockedCopy(
  automation: Pick<Automation, 'spec' | 'builtInKind'>,
  worker: AutomationStepWorker | undefined
): string | undefined {
  // The brief is written from connected apps only: with none, no run and no agent starts.
  if (automation.builtInKind === 'morning-brief' && !worker?.briefSources)
    return 'Nothing ran. No apps are connected for the brief to read.'
  if (!automationHasAgentSteps(automation) || worker?.enabled) return undefined
  return 'Nothing ran. Agent steps need a checkout on this computer. Pick one in Settings › Machines › Octy › Automations.'
}

/** What the person confirms before a run with agent steps starts. */
export type AutomationPayerRequest = Readonly<{
  automation: Automation
  worker: AutomationStepWorker
}>

/** What Run now ended with. */
export type AutomationRunNowOutcome =
  | Readonly<{ kind: 'blocked'; text: string }>
  | Readonly<{ kind: 'declined' }>
  | Readonly<{ kind: 'gone' }>
  | Readonly<{ kind: 'ended'; run: AutomationRun }>
  | Readonly<{ kind: 'stuck'; run: AutomationRun }>

/** An agent step that has waited for a worker since `since`, or undefined. */
function waitingSince(run: AutomationRun): number | undefined {
  const waiting = run.steps?.find((step) => step.kind === 'agent' && step.state === 'waiting')
  if (!waiting) return undefined
  const at = Date.parse(waiting.waitingSince ?? run.createdAt)
  return Number.isFinite(at) ? at : undefined
}

/**
 * Runs an automation now, through the gate above, and follows it to its end. `started` is called
 * once the run exists (to show it in the list); `live` stops the follow when the view moves on.
 */
export async function runAutomationNow(options: {
  service: Pick<AutomationsService, 'run' | 'runs' | 'cancel' | 'stepWorker'>
  workspaceId: string
  automation: Automation
  inputs: AutomationInputValues
  confirmPayer: (request: AutomationPayerRequest) => Promise<boolean>
  started?: (run: AutomationRun) => void
  live?: () => boolean
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}): Promise<AutomationRunNowOutcome> {
  const { service, workspaceId, automation } = options
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)))
  const now = options.now ?? Date.now
  const live = options.live ?? (() => true)
  if (automationHasAgentSteps(automation)) {
    const worker = await service.stepWorker(workspaceId).catch(() => undefined)
    const blocked = automationRunBlockedCopy(automation, worker)
    if (blocked || !worker) return { kind: 'blocked', text: blocked ?? '' }
    // A built-in that starts no agent spends nothing, so there is no payer to confirm.
    if (!(automation.builtInKind && worker.builtInsContained)) {
      const confirmed = await options.confirmPayer({ automation, worker }).catch(() => false)
      if (!confirmed) return { kind: 'declined' }
    }
  }
  let run = await service.run(
    workspaceId,
    automation.automationId,
    automation.version,
    options.inputs
  )
  options.started?.(run)
  const startedAt = now()
  let workingSince = startedAt
  while (!TERMINAL.has(run.state)) {
    if (!live()) return { kind: 'gone' }
    // An approval has its own time limit, if any: the person may take as long as it allows.
    if (waitingApproval(run)) workingSince = now()
    const waited = waitingSince(run)
    const stuck =
      now() - workingSince >= AUTOMATION_RUN_DEADLINE_MS ||
      (waited !== undefined && now() - Math.max(waited, startedAt) >= AUTOMATION_RUN_WAIT_LIMIT_MS)
    if (stuck) {
      // Nothing is left running unseen: the run is stopped, and the toast says it did not finish.
      const cancelled = await service.cancel(workspaceId, run.runId).catch(() => undefined)
      return { kind: 'stuck', run: cancelled ?? run }
    }
    await sleep(AUTOMATION_RUN_POLL_MS)
    const latest = await service.runs(workspaceId, automation.automationId).catch(() => undefined)
    run = latest?.find((entry) => entry.runId === run.runId) ?? run
  }
  return { kind: 'ended', run }
}

/** The toast Run now ends with, or undefined when there is nothing to say (declined, moved on). */
export function automationRunToast(
  name: string,
  outcome: AutomationRunNowOutcome
): Readonly<{ tone: 'success' | 'error' | 'info'; title: string }> | undefined {
  switch (outcome.kind) {
    case 'blocked':
      return { tone: 'error', title: outcome.text }
    case 'declined':
    case 'gone':
      return undefined
    case 'stuck':
      return {
        tone: 'error',
        title: `${name} didn’t finish, so it was stopped. Nothing was posted.`,
      }
    case 'ended':
      switch (outcome.run.state) {
        case 'succeeded':
          return { tone: 'success', title: `${name} finished.` }
        case 'skipped':
          return { tone: 'info', title: `${name} was skipped. Nothing was posted.` }
        case 'cancelled':
          return { tone: 'info', title: `${name} was cancelled.` }
        default:
          return {
            tone: 'error',
            title: `${name} failed. ${runFailureText(outcome.run)}. Nothing was posted.`,
          }
      }
  }
}
