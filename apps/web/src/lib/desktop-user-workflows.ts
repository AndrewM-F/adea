// Settings › Machines › Octy › Workflows (adea#400): the workspace's user-authored workflows, kept by
// this machine's Pi host's Control Plane (apps/desktop/shell/src/pi-device/local-workflows.ts).
// Every reply is decoded strictly to the fields the window shows; a refusal is its code only.
import type {
  UserWorkflow,
  UserWorkflowCheckout,
  UserWorkflowInput,
  UserWorkflowOutputField,
  UserWorkflowOutputValues,
  UserWorkflowRun,
  UserWorkflowRunState,
  UserWorkflowSkipReason,
  UserWorkflowSpec,
  UserWorkflowStep,
  UserWorkflowStepRun,
  UserWorkflowStepRunState,
  UserWorkflowStepWorker,
  UserWorkflowWebhookEndpoint,
  UserWorkflowsService,
} from '@adea-ai/workspace-ui/platform'

import { invoke } from './desktop-bridge'

type Fields = Record<string, unknown>
const RUN_STATES: readonly UserWorkflowRunState[] = [
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'skipped',
]
/** Who the agent host names as having paused a run whose agent step met a used-up budget. */
const BUDGET_PAUSER = 'workspace-budget'
const SKIP_REASONS: readonly UserWorkflowSkipReason[] = [
  'overlap',
  'concurrency_limit',
  'expired',
  'precheck',
]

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
const STEP_STATES: readonly UserWorkflowStepRunState[] = [
  'pending',
  'waiting',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'skipped',
]
/** Optional text fields, kept only when present. */
function texts<K extends string>(item: Fields, keys: readonly K[]): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {}
  for (const key of keys) {
    const value = optionalText(item[key])
    if (value !== undefined) out[key] = value
  }
  return out
}

function decodeInput(value: unknown): UserWorkflowInput {
  const item = record(value)
  if (item.type !== 'string' && item.type !== 'number' && item.type !== 'boolean')
    throw new Error('corrupt_state')
  const description = optionalText(item.description)
  return {
    name: text(item.name),
    type: item.type,
    required: item.required === true,
    ...(description === undefined ? {} : { description }),
  }
}

function decodeOutputField(value: unknown): UserWorkflowOutputField {
  const { name, type, required, description } = decodeInput(value)
  return { name, type, required, ...(description === undefined ? {} : { description }) }
}

function decodeStep(value: unknown): UserWorkflowStep {
  const item = record(value)
  if (item.kind !== 'agent' && item.kind !== 'approval') throw new Error('corrupt_state')
  const prompt = optionalText(item.prompt)
  const output = item.output === undefined ? undefined : record(item.output)
  if (output && !Array.isArray(output.fields)) throw new Error('corrupt_state')
  const timeout = item.timeout === undefined ? undefined : record(item.timeout)
  if (timeout && timeout.onTimeout !== 'fail' && timeout.onTimeout !== 'reject')
    throw new Error('corrupt_state')
  return {
    id: text(item.id),
    title: text(item.title),
    kind: item.kind,
    ...(prompt === undefined ? {} : { prompt }),
    maxAttempts: count(item.maxAttempts),
    ...(output ? { output: { fields: (output.fields as unknown[]).map(decodeOutputField) } } : {}),
    ...(timeout
      ? {
          timeout: {
            afterMinutes: count(timeout.afterMinutes),
            onTimeout: timeout.onTimeout as 'fail' | 'reject',
          },
        }
      : {}),
    ...(Array.isArray(item.reasonRequiredOn) && item.reasonRequiredOn.includes('reject')
      ? { reasonRequiredOn: ['reject' as const] }
      : {}),
    ...(typeof item.continueIf === 'string' ? { continueIf: item.continueIf } : {}),
  }
}

/** Reported output values: text, finite numbers, and true or false only. */
function decodeOutputValues(value: unknown): UserWorkflowOutputValues {
  const out: Record<string, string | number | boolean> = {}
  for (const [name, entry] of Object.entries(record(value))) {
    if (
      typeof entry !== 'string' &&
      typeof entry !== 'boolean' &&
      !(typeof entry === 'number' && Number.isFinite(entry))
    )
      throw new Error('corrupt_state')
    out[name] = entry
  }
  return out
}

function decodeSpec(value: unknown): UserWorkflowSpec {
  const item = record(value)
  if (!Array.isArray(item.inputs) || !Array.isArray(item.steps)) throw new Error('corrupt_state')
  const description = optionalText(item.description)
  const schedule = item.schedule === undefined ? undefined : record(item.schedule)
  return {
    name: text(item.name),
    ...(description === undefined ? {} : { description }),
    inputs: item.inputs.map(decodeInput),
    steps: item.steps.map(decodeStep),
    ...(schedule
      ? {
          schedule: {
            cron: text(schedule.cron),
            timeZone: text(schedule.timeZone),
            overlap: schedule.overlap === 'queue' ? 'queue' : 'skip',
            ...(schedule.expireAfterMinutes === undefined
              ? {}
              : { expireAfterMinutes: count(schedule.expireAfterMinutes) }),
          },
        }
      : {}),
    maxConcurrentRuns: count(item.maxConcurrentRuns),
  }
}

export function decodeUserWorkflow(value: unknown): UserWorkflow {
  const item = record(value)
  const approval = item.approval === undefined ? undefined : record(item.approval)
  const nextRunAt = optionalText(item.nextRunAt)
  const webhook = item.webhook === undefined ? undefined : record(item.webhook)
  return {
    workflowId: text(item.workflowId),
    version: count(item.version),
    spec: decodeSpec(item.spec),
    specDigest: text(item.specDigest),
    updatedAt: text(item.updatedAt),
    ...(approval
      ? {
          approval: {
            version: count(approval.version),
            specDigest: text(approval.specDigest),
            approvedAt: text(approval.approvedAt),
          },
        }
      : {}),
    ...(nextRunAt === undefined ? {} : { nextRunAt }),
    ...(webhook ? { webhook: { configuredAt: text(webhook.configuredAt) } } : {}),
  }
}

function decodeStepRun(value: unknown): UserWorkflowStepRun {
  const item = record(value)
  if (item.kind !== 'agent' && item.kind !== 'approval') throw new Error('corrupt_state')
  if (!STEP_STATES.includes(item.state as UserWorkflowStepRunState))
    throw new Error('corrupt_state')
  return {
    stepId: text(item.stepId),
    kind: item.kind,
    state: item.state as UserWorkflowStepRunState,
    attempts: count(item.attempts),
    ...(item.releases === undefined ? {} : { releases: count(item.releases) }),
    ...texts(item, [
      'startedAt',
      'waitingSince',
      'finishedAt',
      'summary',
      'outputReference',
      'failureCode',
    ] as const),
    ...(item.output === undefined ? {} : { output: decodeOutputValues(item.output) }),
  }
}

export function decodeUserWorkflowRun(value: unknown): UserWorkflowRun {
  const item = record(value)
  if (!RUN_STATES.includes(item.state as UserWorkflowRunState)) throw new Error('corrupt_state')
  if (item.trigger !== 'manual' && item.trigger !== 'schedule' && item.trigger !== 'webhook')
    throw new Error('corrupt_state')
  const paused = item.paused === undefined ? undefined : record(item.paused)
  const failure = item.failure === undefined ? undefined : record(item.failure)
  if (item.steps !== undefined && !Array.isArray(item.steps)) throw new Error('corrupt_state')
  const failedStep = failure ? optionalText(failure.stepId) : undefined
  if (
    item.skipReason !== undefined &&
    !SKIP_REASONS.includes(item.skipReason as UserWorkflowSkipReason)
  )
    throw new Error('corrupt_state')
  return {
    runId: text(item.runId),
    workflowId: text(item.workflowId),
    version: count(item.version),
    trigger: item.trigger,
    state: item.state as UserWorkflowRunState,
    createdAt: text(item.createdAt),
    updatedAt: text(item.updatedAt),
    ...texts(item, ['scheduledFor', 'finishedAt'] as const),
    ...(paused
      ? {
          paused: {
            at: text(paused.at),
            // The agent host names itself as the pauser when the spend budget is used up.
            ...(paused.by === BUDGET_PAUSER ? { budget: true as const } : {}),
          },
        }
      : {}),
    ...(Array.isArray(item.steps) ? { steps: item.steps.map(decodeStepRun) } : {}),
    ...(failure
      ? {
          failure: {
            code: text(failure.code),
            ...(failedStep === undefined ? {} : { stepId: failedStep }),
          },
        }
      : {}),
    ...(item.skipReason === undefined
      ? {}
      : { skipReason: item.skipReason as UserWorkflowSkipReason }),
    ...(item.coalesced === undefined ? {} : { coalesced: count(item.coalesced) }),
  }
}

function decodeEndpoint(value: unknown): UserWorkflowWebhookEndpoint {
  const item = record(value)
  return {
    url: text(item.url),
    workspaceId: text(item.workspaceId),
    signatureHeader: text(item.signatureHeader),
  }
}

function decodeStepWorker(value: Fields): UserWorkflowStepWorker {
  const current = value.current === undefined ? undefined : record(value.current)
  const last = value.last === undefined ? undefined : record(value.last)
  if (last && last.outcome !== 'succeeded' && last.outcome !== 'failed')
    throw new Error('corrupt_state')
  const failureCode = last ? optionalText(last.failureCode) : undefined
  return {
    enabled: value.enabled === true,
    ...texts(value, ['worktreeId'] as const),
    ...(current
      ? {
          current: {
            runId: text(current.runId),
            stepId: text(current.stepId),
            title: text(current.title),
            startedAt: text(current.startedAt),
          },
        }
      : {}),
    ...(last
      ? {
          last: {
            runId: text(last.runId),
            stepId: text(last.stepId),
            title: text(last.title),
            outcome: last.outcome as 'succeeded' | 'failed',
            at: text(last.at),
            ...(failureCode === undefined ? {} : { failureCode }),
          },
        }
      : {}),
  }
}

function decodeCheckout(value: unknown): UserWorkflowCheckout {
  const item = record(value)
  return { worktreeId: text(item.worktreeId), label: text(item.label) }
}

const call = (workspaceId: string, operation: string, input: Fields = {}) =>
  invoke<unknown>('user_workflows', { workspaceId, operation, input }).then(record)

export const desktopUserWorkflowsService: UserWorkflowsService = Object.freeze({
  available: async (workspaceId) =>
    (await call(workspaceId, 'available').catch(() => ({}) as Fields)).available === true,
  list: async (workspaceId) => {
    const workflows = (await call(workspaceId, 'list')).workflows
    if (!Array.isArray(workflows)) throw new Error('corrupt_state')
    return workflows.map(decodeUserWorkflow)
  },
  save: async (workspaceId, spec, existing) =>
    decodeUserWorkflow(
      (await call(workspaceId, 'save', { ...existing, spec: spec as unknown as Fields })).workflow
    ),
  approve: async (workspaceId, workflowId, version, grant) =>
    decodeUserWorkflow(
      (await call(workspaceId, 'approve', { workflowId, version, grant })).workflow
    ),
  run: async (workspaceId, workflowId, version, inputs) =>
    decodeUserWorkflowRun(
      (await call(workspaceId, 'run', { workflowId, version, inputs: { ...inputs } })).run
    ),
  runs: async (workspaceId, workflowId) => {
    const runs = (await call(workspaceId, 'runs', workflowId ? { workflowId } : {})).runs
    if (!Array.isArray(runs)) throw new Error('corrupt_state')
    return runs.map(decodeUserWorkflowRun)
  },
  cancel: async (workspaceId, runId) =>
    decodeUserWorkflowRun((await call(workspaceId, 'cancel', { runId })).run),
  pause: async (workspaceId, runId) =>
    decodeUserWorkflowRun((await call(workspaceId, 'pause', { runId })).run),
  resume: async (workspaceId, runId) =>
    decodeUserWorkflowRun((await call(workspaceId, 'resume', { runId })).run),
  decide: async (workspaceId, runId, stepId, decision, note) =>
    decodeUserWorkflowRun(
      (
        await call(workspaceId, 'decide', {
          runId,
          stepId,
          decision,
          ...(note?.trim() ? { note: note.trim() } : {}),
        })
      ).run
    ),
  enableWebhook: async (workspaceId, workflowId) => {
    const answer = await call(workspaceId, 'webhook', { workflowId, enabled: true })
    return {
      workflow: decodeUserWorkflow(answer.workflow),
      secret: text(answer.secret),
      endpoint: decodeEndpoint(answer.endpoint),
    }
  },
  disableWebhook: async (workspaceId, workflowId) =>
    decodeUserWorkflow(
      (await call(workspaceId, 'webhook', { workflowId, enabled: false })).workflow
    ),
  webhookEndpoint: async (workspaceId) => decodeEndpoint(await call(workspaceId, 'endpoint')),
  stepWorker: async (workspaceId) => decodeStepWorker(await call(workspaceId, 'worker')),
  setStepWorker: async (workspaceId, worktreeId) =>
    decodeStepWorker(await call(workspaceId, 'workerSet', { worktreeId })),
  checkouts: async (workspaceId) => {
    const checkouts = (await call(workspaceId, 'checkouts')).checkouts
    if (!Array.isArray(checkouts)) throw new Error('corrupt_state')
    return checkouts.map(decodeCheckout)
  },
})
