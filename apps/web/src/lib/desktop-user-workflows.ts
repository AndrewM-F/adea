// Settings › Machines › Octy › Workflows (adea#400): the workspace's user-authored workflows, kept by
// this machine's Pi host's Control Plane (apps/desktop/shell/src/pi-device/local-workflows.ts).
// Every reply is decoded strictly to the fields the window shows; a refusal is its code only.
import type {
  UserWorkflow,
  UserWorkflowInput,
  UserWorkflowRun,
  UserWorkflowRunState,
  UserWorkflowSpec,
  UserWorkflowStep,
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

function decodeStep(value: unknown): UserWorkflowStep {
  const item = record(value)
  if (item.kind !== 'agent' && item.kind !== 'approval') throw new Error('corrupt_state')
  const prompt = optionalText(item.prompt)
  return {
    id: text(item.id),
    title: text(item.title),
    kind: item.kind,
    ...(prompt === undefined ? {} : { prompt }),
    maxAttempts: count(item.maxAttempts),
  }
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
  }
}

export function decodeUserWorkflowRun(value: unknown): UserWorkflowRun {
  const item = record(value)
  if (!RUN_STATES.includes(item.state as UserWorkflowRunState)) throw new Error('corrupt_state')
  if (item.trigger !== 'manual' && item.trigger !== 'schedule') throw new Error('corrupt_state')
  const scheduledFor = optionalText(item.scheduledFor)
  return {
    runId: text(item.runId),
    workflowId: text(item.workflowId),
    version: count(item.version),
    trigger: item.trigger,
    state: item.state as UserWorkflowRunState,
    createdAt: text(item.createdAt),
    updatedAt: text(item.updatedAt),
    ...(scheduledFor === undefined ? {} : { scheduledFor }),
  }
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
})
