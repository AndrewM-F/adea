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
const RUN_STATES: readonly AutomationRunState[] = [
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'skipped',
]
/** Who the agent host names as having paused a run whose agent step met a used-up budget. */
const BUDGET_PAUSER = 'workspace-budget'
const SKIP_REASONS: readonly AutomationSkipReason[] = [
  'overlap',
  'concurrency_limit',
  'expired',
  'precheck',
  'background_paused',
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
const STEP_STATES: readonly AutomationStepRunState[] = [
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

function decodeInput(value: unknown): AutomationInput {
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

function decodeOutputField(value: unknown): AutomationOutputField {
  const { name, type, required, description } = decodeInput(value)
  return { name, type, required, ...(description === undefined ? {} : { description }) }
}

/** A check step's check: its id and the values of its declared inputs. */
function decodeCheck(value: unknown): AutomationCheck {
  const item = record(value)
  return {
    id: text(item.id),
    inputs: item.inputs === undefined ? {} : decodeOutputValues(item.inputs),
  }
}

function decodeStep(value: unknown): AutomationStep {
  const item = record(value)
  if (item.kind !== 'agent' && item.kind !== 'approval' && item.kind !== 'check')
    throw new Error('corrupt_state')
  if (item.kind === 'check' && item.check === undefined) throw new Error('corrupt_state')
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
    ...(item.kind === 'check' ? { check: decodeCheck(item.check) } : {}),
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
function decodeOutputValues(value: unknown): AutomationOutputValues {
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

function decodeSpec(value: unknown): AutomationSpec {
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

export function decodeAutomation(value: unknown): Automation {
  const item = record(value)
  const approval = item.approval === undefined ? undefined : record(item.approval)
  const nextRunAt = optionalText(item.nextRunAt)
  const webhook = item.webhook === undefined ? undefined : record(item.webhook)
  return {
    automationId: text(item.automationId ?? item.workflowId),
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
    ...(item.origin === 'built-in' ? { builtIn: true as const } : {}),
    ...(item.origin === 'built-in' && BUILT_IN_KINDS.includes(item.builtIn as AutomationBuiltInKind)
      ? { builtInKind: item.builtIn as AutomationBuiltInKind }
      : {}),
  }
}

const BUILT_IN_KINDS: readonly AutomationBuiltInKind[] = ['morning-brief', 'check-ins']
const VERDICTS = ['quiet', 'actionable', 'failure'] as const

function decodeStepRun(value: unknown): AutomationStepRun {
  const item = record(value)
  if (item.kind !== 'agent' && item.kind !== 'approval' && item.kind !== 'check')
    throw new Error('corrupt_state')
  if (!STEP_STATES.includes(item.state as AutomationStepRunState)) throw new Error('corrupt_state')
  return {
    stepId: text(item.stepId),
    kind: item.kind,
    state: item.state as AutomationStepRunState,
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
    ...(VERDICTS.includes(item.verdict as (typeof VERDICTS)[number])
      ? { verdict: item.verdict as (typeof VERDICTS)[number] }
      : {}),
  }
}

export function decodeAutomationRun(value: unknown): AutomationRun {
  const item = record(value)
  if (!RUN_STATES.includes(item.state as AutomationRunState)) throw new Error('corrupt_state')
  if (item.trigger !== 'manual' && item.trigger !== 'schedule' && item.trigger !== 'webhook')
    throw new Error('corrupt_state')
  const paused = item.paused === undefined ? undefined : record(item.paused)
  const failure = item.failure === undefined ? undefined : record(item.failure)
  if (item.steps !== undefined && !Array.isArray(item.steps)) throw new Error('corrupt_state')
  const failedStep = failure ? optionalText(failure.stepId) : undefined
  if (
    item.skipReason !== undefined &&
    !SKIP_REASONS.includes(item.skipReason as AutomationSkipReason)
  )
    throw new Error('corrupt_state')
  return {
    runId: text(item.runId),
    automationId: text(item.automationId ?? item.workflowId),
    version: count(item.version),
    trigger: item.trigger,
    state: item.state as AutomationRunState,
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
      : { skipReason: item.skipReason as AutomationSkipReason }),
    ...(item.coalesced === undefined ? {} : { coalesced: count(item.coalesced) }),
  }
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
  const current = value.current === undefined ? undefined : record(value.current)
  const last = value.last === undefined ? undefined : record(value.last)
  if (last && last.outcome !== 'succeeded' && last.outcome !== 'failed')
    throw new Error('corrupt_state')
  const failureCode = last ? optionalText(last.failureCode) : undefined
  return {
    enabled: value.enabled === true,
    ...texts(value, ['worktreeId'] as const),
    ...(value.builtInsContained === true ? { builtInsContained: true } : {}),
    ...(typeof value.briefSources === 'number' && value.briefSources >= 0
      ? { briefSources: value.briefSources }
      : {}),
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

/** The host's `{ background, finishing }` answer (adea#442). */
function decodeBackgroundWork(value: unknown): BackgroundWorkHold {
  const answer = record(value)
  const item = record(answer.background)
  if (item.state !== 'running' && item.state !== 'paused') throw new Error('corrupt_state')
  if (typeof item.lead !== 'boolean') throw new Error('corrupt_state')
  return {
    state: item.state,
    revision: count(item.revision),
    lead: item.lead,
    finishing: count(answer.finishing),
    ...texts(item, ['pausedAt', 'resumedAt'] as const),
  }
}

function decodeCheckout(value: unknown): AutomationCheckout {
  const item = record(value)
  return { worktreeId: text(item.worktreeId), label: text(item.label) }
}

/**
 * The shell command: `automations`, or `user_workflows` on a shell from before the rename, which
 * answers the new name as an unknown command. TODO(#445): drop the fallback after one release.
 */
let command: 'automations' | 'user_workflows' = 'automations'
const call = async (workspaceId: string, operation: string, input: Fields = {}) => {
  const args = { workspaceId, operation, input }
  try {
    return record(
      command === 'automations'
        ? await invoke<unknown>('automations', args)
        : await invoke<unknown>('user_workflows', args)
    )
  } catch (error) {
    if (
      command !== 'automations' ||
      !(error instanceof Error) ||
      error.message !== 'unknown command: automations'
    )
      throw error
    command = 'user_workflows'
    return record(await invoke<unknown>('user_workflows', args))
  }
}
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
