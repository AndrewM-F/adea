// Settings › Machines › Octy › Automations (adea#400, adea#445): the workspace's automations,
// kept by this machine's Pi host's Control Plane
// (apps/desktop/shell/src/pi-device/local-automations.ts).
//
// TODO(#445): the host still speaks the Control Plane's user-workflow names (`workflowId`, and
// `workflow` / `workflows` in its answers). Both spellings are read here and only the old one is
// sent; send the new one and drop the old once the Control Plane release that renames them ships.
// Every reply is decoded strictly to the fields the window shows; a refusal is its code only.
import type {
  Automation,
  AutomationBuiltInKind,
  AutomationCheck,
  AutomationCheckout,
  AutomationInput,
  AutomationOutputField,
  AutomationOutputValues,
  AutomationRun,
  AutomationRunState,
  AutomationSchedule,
  AutomationSkipReason,
  AutomationSpec,
  AutomationStep,
  AutomationStepRun,
  AutomationStepRunState,
  AutomationStepWorker,
  AutomationWebhookEndpoint,
  AutomationsService,
  BackgroundWorkHold,
} from '@adea-ai/workspace-ui/platform'

import { invoke } from './desktop-bridge'

type Fields = Record<string, unknown>
type Writable<T> = { -readonly [K in keyof T]: T[K] }
const RUN_STATES: ReadonlySet<unknown> = new Set<AutomationRunState>([
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'skipped',
])
/** Who the agent host names as having paused a run whose agent step met a used-up budget. */
const BUDGET_PAUSER = 'workspace-budget'
const SKIP_REASONS: ReadonlySet<unknown> = new Set<AutomationSkipReason>([
  'overlap',
  'concurrency_limit',
  'expired',
  'precheck',
  'background_paused',
])

function record(value: unknown): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('corrupt_state')
  return value as Fields
}
const text = (value: unknown): string => {
  if (typeof value !== 'string') throw new Error('corrupt_state')
  return value
}
const count = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
    throw new Error('corrupt_state')
  return value
}
const optionalText = (value: unknown) => (typeof value === 'string' ? value : undefined)
const optionalRecord = (value: unknown): Fields | undefined =>
  value === undefined ? undefined : record(value)
const STEP_STATES: ReadonlySet<unknown> = new Set<AutomationStepRunState>([
  'pending',
  'waiting',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'skipped',
])

function decodeInput(value: unknown): AutomationInput {
  const item = record(value)
  const type = item.type
  if (type !== 'string' && type !== 'number' && type !== 'boolean') throw new Error('corrupt_state')
  const description = optionalText(item.description)
  const out: Writable<AutomationInput> = {
    name: text(item.name),
    type,
    required: item.required === true,
  }
  if (description !== undefined) out.description = description
  return out
}

function decodeOutputField(value: unknown): AutomationOutputField {
  return decodeInput(value)
}

/** A check step's check: its id and the values of its declared inputs. */
function decodeCheck(value: unknown): AutomationCheck {
  const item = record(value)
  const id = text(item.id)
  const inputs = item.inputs
  return {
    id,
    inputs: inputs === undefined ? {} : decodeOutputValues(inputs),
  }
}

function decodeStep(value: unknown): AutomationStep {
  const item = record(value)
  const kind = item.kind
  if (kind !== 'agent' && kind !== 'approval' && kind !== 'check') throw new Error('corrupt_state')
  const check = item.check
  if (kind === 'check' && check === undefined) throw new Error('corrupt_state')
  const prompt = optionalText(item.prompt)
  const output = optionalRecord(item.output)
  const fields = output === undefined ? undefined : output.fields
  if (output && !Array.isArray(fields)) throw new Error('corrupt_state')
  const timeout = optionalRecord(item.timeout)
  const onTimeout = timeout?.onTimeout
  if (timeout && onTimeout !== 'fail' && onTimeout !== 'reject') throw new Error('corrupt_state')
  const reasonRequiredOn = item.reasonRequiredOn
  const continueIf = item.continueIf
  const out = {
    id: text(item.id),
    title: text(item.title),
    kind,
  } as Writable<AutomationStep>
  if (prompt !== undefined) out.prompt = prompt
  if (kind === 'check') out.check = decodeCheck(check)
  out.maxAttempts = count(item.maxAttempts)
  if (output) out.output = { fields: (fields as unknown[]).map(decodeOutputField) }
  if (timeout) {
    out.timeout = {
      afterMinutes: count(timeout.afterMinutes),
      onTimeout: onTimeout as 'fail' | 'reject',
    }
  }
  if (Array.isArray(reasonRequiredOn) && reasonRequiredOn.includes('reject'))
    out.reasonRequiredOn = ['reject']
  if (typeof continueIf === 'string') out.continueIf = continueIf
  return out
}

/** Reported output values: text, finite numbers, and true or false only. */
function decodeOutputValues(value: unknown): AutomationOutputValues {
  const source = record(value)
  const out: Record<string, string | number | boolean> = {}
  for (const name in source) {
    if (!Object.hasOwn(source, name)) continue
    const entry = source[name]
    const type = typeof entry
    if (type === 'string' || type === 'boolean') {
      out[name] = entry as string | boolean
    } else if (type === 'number' && Number.isFinite(entry)) {
      out[name] = entry as number
    } else {
      throw new Error('corrupt_state')
    }
  }
  return out
}

function decodeSpec(value: unknown): AutomationSpec {
  const item = record(value)
  const inputs = item.inputs
  const steps = item.steps
  if (!Array.isArray(inputs) || !Array.isArray(steps)) throw new Error('corrupt_state')
  const description = optionalText(item.description)
  const schedule = optionalRecord(item.schedule)
  const out = { name: text(item.name) } as Writable<AutomationSpec>
  if (description !== undefined) out.description = description
  out.inputs = inputs.map(decodeInput)
  out.steps = steps.map(decodeStep)
  if (schedule) {
    const scheduleOut: Writable<AutomationSchedule> = {
      cron: text(schedule.cron),
      timeZone: text(schedule.timeZone),
      overlap: schedule.overlap === 'queue' ? 'queue' : 'skip',
    }
    const expireAfterMinutes = schedule.expireAfterMinutes
    if (expireAfterMinutes !== undefined) scheduleOut.expireAfterMinutes = count(expireAfterMinutes)
    out.schedule = scheduleOut
  }
  out.maxConcurrentRuns = count(item.maxConcurrentRuns)
  return out
}

const BUILT_IN_KINDS: ReadonlySet<unknown> = new Set<AutomationBuiltInKind>([
  'morning-brief',
  'check-ins',
])
const VERDICTS: ReadonlySet<unknown> = new Set(['quiet', 'actionable', 'failure'])

export function decodeAutomation(value: unknown): Automation {
  const item = record(value)
  const approval = optionalRecord(item.approval)
  const nextRunAt = optionalText(item.nextRunAt)
  const webhook = optionalRecord(item.webhook)
  const origin = item.origin
  const out: Writable<Automation> = {
    automationId: text(item.automationId ?? item.workflowId),
    version: count(item.version),
    spec: decodeSpec(item.spec),
    specDigest: text(item.specDigest),
    updatedAt: text(item.updatedAt),
  }
  if (approval) {
    out.approval = {
      version: count(approval.version),
      specDigest: text(approval.specDigest),
      approvedAt: text(approval.approvedAt),
    }
  }
  if (nextRunAt !== undefined) out.nextRunAt = nextRunAt
  if (webhook) out.webhook = { configuredAt: text(webhook.configuredAt) }
  if (origin === 'built-in') {
    out.builtIn = true
    const builtInKind = item.builtIn
    if (BUILT_IN_KINDS.has(builtInKind)) out.builtInKind = builtInKind as AutomationBuiltInKind
  }
  return out
}

function decodeStepRun(value: unknown): AutomationStepRun {
  const item = record(value)
  const kind = item.kind
  if (kind !== 'agent' && kind !== 'approval' && kind !== 'check') throw new Error('corrupt_state')
  const state = item.state
  if (!STEP_STATES.has(state)) throw new Error('corrupt_state')
  const out: Writable<AutomationStepRun> = {
    stepId: text(item.stepId),
    kind,
    state: state as AutomationStepRunState,
    attempts: count(item.attempts),
  }
  const releases = item.releases
  if (releases !== undefined) out.releases = count(releases)
  const startedAt = optionalText(item.startedAt)
  if (startedAt !== undefined) out.startedAt = startedAt
  const waitingSince = optionalText(item.waitingSince)
  if (waitingSince !== undefined) out.waitingSince = waitingSince
  const finishedAt = optionalText(item.finishedAt)
  if (finishedAt !== undefined) out.finishedAt = finishedAt
  const summary = optionalText(item.summary)
  if (summary !== undefined) out.summary = summary
  const outputReference = optionalText(item.outputReference)
  if (outputReference !== undefined) out.outputReference = outputReference
  const failureCode = optionalText(item.failureCode)
  if (failureCode !== undefined) out.failureCode = failureCode
  const output = item.output
  if (output !== undefined) out.output = decodeOutputValues(output)
  const verdict = item.verdict
  if (VERDICTS.has(verdict)) out.verdict = verdict as NonNullable<AutomationStepRun['verdict']>
  return out
}

export function decodeAutomationRun(value: unknown): AutomationRun {
  const item = record(value)
  const state = item.state
  if (!RUN_STATES.has(state)) throw new Error('corrupt_state')
  const trigger = item.trigger
  if (trigger !== 'manual' && trigger !== 'schedule' && trigger !== 'webhook')
    throw new Error('corrupt_state')
  const paused = optionalRecord(item.paused)
  const failure = optionalRecord(item.failure)
  const steps = item.steps
  if (steps !== undefined && !Array.isArray(steps)) throw new Error('corrupt_state')
  const failedStep = failure ? optionalText(failure.stepId) : undefined
  const skipReason = item.skipReason
  if (skipReason !== undefined && !SKIP_REASONS.has(skipReason)) throw new Error('corrupt_state')
  const out: Writable<AutomationRun> = {
    runId: text(item.runId),
    automationId: text(item.automationId ?? item.workflowId),
    version: count(item.version),
    trigger,
    state: state as AutomationRunState,
    createdAt: text(item.createdAt),
    updatedAt: text(item.updatedAt),
  }
  const scheduledFor = optionalText(item.scheduledFor)
  if (scheduledFor !== undefined) out.scheduledFor = scheduledFor
  const finishedAt = optionalText(item.finishedAt)
  if (finishedAt !== undefined) out.finishedAt = finishedAt
  if (paused) {
    const pausedOut: Writable<NonNullable<AutomationRun['paused']>> = { at: text(paused.at) }
    // The agent host names itself as the pauser when the spend budget is used up.
    if (paused.by === BUDGET_PAUSER) pausedOut.budget = true
    out.paused = pausedOut
  }
  if (Array.isArray(steps)) out.steps = steps.map(decodeStepRun)
  if (failure) {
    const failureOut: Writable<NonNullable<AutomationRun['failure']>> = { code: text(failure.code) }
    if (failedStep !== undefined) failureOut.stepId = failedStep
    out.failure = failureOut
  }
  if (skipReason !== undefined) out.skipReason = skipReason as AutomationSkipReason
  const coalesced = item.coalesced
  if (coalesced !== undefined) out.coalesced = count(coalesced)
  return out
}

function decodeEndpoint(value: unknown): AutomationWebhookEndpoint {
  const item = record(value)
  return {
    url: text(item.url),
    workspaceId: text(item.workspaceId),
    signatureHeader: text(item.signatureHeader),
  }
}

function decodeStepWorker(value: Fields): AutomationStepWorker {
  const current = optionalRecord(value.current)
  const last = optionalRecord(value.last)
  const outcome = last?.outcome
  if (last && outcome !== 'succeeded' && outcome !== 'failed') throw new Error('corrupt_state')
  const failureCode = last ? optionalText(last.failureCode) : undefined
  const out: Writable<AutomationStepWorker> = { enabled: value.enabled === true }
  const worktreeId = optionalText(value.worktreeId)
  if (worktreeId !== undefined) out.worktreeId = worktreeId
  if (value.builtInsContained === true) out.builtInsContained = true
  const briefSources = value.briefSources
  if (typeof briefSources === 'number' && briefSources >= 0) out.briefSources = briefSources
  if (current) {
    out.current = {
      runId: text(current.runId),
      stepId: text(current.stepId),
      title: text(current.title),
      startedAt: text(current.startedAt),
    }
  }
  if (last) {
    const lastOut: Writable<NonNullable<AutomationStepWorker['last']>> = {
      runId: text(last.runId),
      stepId: text(last.stepId),
      title: text(last.title),
      outcome: outcome as 'succeeded' | 'failed',
      at: text(last.at),
    }
    if (failureCode !== undefined) lastOut.failureCode = failureCode
    out.last = lastOut
  }
  return out
}

/** The host's `{ background, finishing }` answer (adea#442). */
function decodeBackgroundWork(value: unknown): BackgroundWorkHold {
  const answer = record(value)
  const item = record(answer.background)
  const state = item.state
  if (state !== 'running' && state !== 'paused') throw new Error('corrupt_state')
  const lead = item.lead
  if (typeof lead !== 'boolean') throw new Error('corrupt_state')
  const out: Writable<BackgroundWorkHold> = {
    state,
    revision: count(item.revision),
    lead,
    finishing: count(answer.finishing),
  }
  const pausedAt = optionalText(item.pausedAt)
  if (pausedAt !== undefined) out.pausedAt = pausedAt
  const resumedAt = optionalText(item.resumedAt)
  if (resumedAt !== undefined) out.resumedAt = resumedAt
  return out
}

function decodeCheckout(value: unknown): AutomationCheckout {
  const item = record(value)
  return { worktreeId: text(item.worktreeId), label: text(item.label) }
}

const call = async (workspaceId: string, operation: string, input: Fields = {}) =>
  record(await invoke<unknown>('automations', { workspaceId, operation, input }))
/** An answer's automation or automations, under the host's old field name or the new one. */
const one = (answer: Fields) => answer.automation ?? answer.workflow
const many = (answer: Fields) => answer.automations ?? answer.workflows

export const desktopAutomationsService: AutomationsService = Object.freeze({
  available: async (workspaceId) =>
    (await call(workspaceId, 'available').catch(() => ({}) as Fields)).available === true,
  list: async (workspaceId) => {
    const automations = many(await call(workspaceId, 'list'))
    if (!Array.isArray(automations)) throw new Error('corrupt_state')
    return automations.map(decodeAutomation)
  },
  save: async (workspaceId, spec, existing, options) =>
    decodeAutomation(
      one(
        await call(workspaceId, 'save', {
          ...(existing
            ? { workflowId: existing.automationId, expectedVersion: existing.expectedVersion }
            : {}),
          spec: spec as unknown as Fields,
          ...(!existing && options?.builtIn ? { builtIn: options.builtIn } : {}),
        })
      )
    ),
  approve: async (workspaceId, automationId, version, grant) =>
    decodeAutomation(
      one(await call(workspaceId, 'approve', { workflowId: automationId, version, grant }))
    ),
  remove: async (workspaceId, automationId, expectedVersion) => {
    await call(workspaceId, 'delete', { workflowId: automationId, expectedVersion })
  },
  run: async (workspaceId, automationId, version, inputs) =>
    decodeAutomationRun(
      (
        await call(workspaceId, 'run', {
          workflowId: automationId,
          version,
          inputs: { ...inputs },
        })
      ).run
    ),
  runs: async (workspaceId, automationId) => {
    const runs = (await call(workspaceId, 'runs', automationId ? { workflowId: automationId } : {}))
      .runs
    if (!Array.isArray(runs)) throw new Error('corrupt_state')
    return runs.map(decodeAutomationRun)
  },
  cancel: async (workspaceId, runId) =>
    decodeAutomationRun((await call(workspaceId, 'cancel', { runId })).run),
  pause: async (workspaceId, runId) =>
    decodeAutomationRun((await call(workspaceId, 'pause', { runId })).run),
  resume: async (workspaceId, runId) =>
    decodeAutomationRun((await call(workspaceId, 'resume', { runId })).run),
  decide: async (workspaceId, runId, stepId, decision, note) =>
    decodeAutomationRun(
      (
        await call(workspaceId, 'decide', {
          runId,
          stepId,
          decision,
          ...(note?.trim() ? { note: note.trim() } : {}),
        })
      ).run
    ),
  enableWebhook: async (workspaceId, automationId) => {
    const answer = await call(workspaceId, 'webhook', { workflowId: automationId, enabled: true })
    return {
      automation: decodeAutomation(one(answer)),
      secret: text(answer.secret),
      endpoint: decodeEndpoint(answer.endpoint),
    }
  },
  disableWebhook: async (workspaceId, automationId) =>
    decodeAutomation(
      one(await call(workspaceId, 'webhook', { workflowId: automationId, enabled: false }))
    ),
  webhookEndpoint: async (workspaceId) => decodeEndpoint(await call(workspaceId, 'endpoint')),
  stepWorker: async (workspaceId) => decodeStepWorker(await call(workspaceId, 'worker')),
  setStepWorker: async (workspaceId, worktreeId) =>
    decodeStepWorker(await call(workspaceId, 'workerSet', { worktreeId })),
  background: async (workspaceId, agent) =>
    decodeBackgroundWork(
      await call(workspaceId, 'background', { agentId: agent.id, lead: agent.lead })
    ),
  setBackground: async (workspaceId, agent, state, expectedRevision) =>
    decodeBackgroundWork(
      await call(workspaceId, 'backgroundSet', {
        agentId: agent.id,
        lead: agent.lead,
        state,
        expectedRevision,
      })
    ),
  checkouts: async (workspaceId) => {
    const checkouts = (await call(workspaceId, 'checkouts')).checkouts
    if (!Array.isArray(checkouts)) throw new Error('corrupt_state')
    return checkouts.map(decodeCheckout)
  },
})
