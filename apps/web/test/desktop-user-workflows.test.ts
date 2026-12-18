// The Workflows section's replies are decoded strictly to the fields the window shows.
import { expect, test } from 'bun:test'

import { decodeUserWorkflow, decodeUserWorkflowRun } from '../src/lib/desktop-user-workflows'

const DIGEST = `sha256:${'a'.repeat(64)}`
const stored = {
  workflowId: 'uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
  workspaceId: 'wsp_01JABCDEF0123456789ABCDEFG',
  version: 2,
  specDigest: DIGEST,
  createdBy: 'svc_agent-hq',
  createdAt: '2026-12-15T10:00:00Z',
  updatedAt: '2026-12-15T10:00:00Z',
  spec: {
    name: 'Nightly',
    inputs: [{ name: 'branch', type: 'string', required: false }],
    steps: [{ id: 'check', title: 'Check', kind: 'agent', prompt: 'Check', maxAttempts: 1 }],
    schedule: { cron: '0 2 * * *', timeZone: 'UTC', overlap: 'queue' },
    maxConcurrentRuns: 1,
  },
  approval: {
    version: 2,
    specDigest: DIGEST,
    approvedBy: 'svc_agent-hq',
    approvedAt: '2026-12-15T10:01:00Z',
  },
  nextRunAt: '2026-12-16T02:00:00Z',
}

test('a workflow keeps only what the section shows', () => {
  const workflow = decodeUserWorkflow(stored)
  expect(workflow).toEqual({
    workflowId: stored.workflowId,
    version: 2,
    specDigest: DIGEST,
    updatedAt: stored.updatedAt,
    spec: stored.spec,
    approval: { version: 2, specDigest: DIGEST, approvedAt: '2026-12-15T10:01:00Z' },
    nextRunAt: stored.nextRunAt,
  } as typeof workflow)
  expect(() => decodeUserWorkflow({ ...stored, version: '2' })).toThrow('corrupt_state')
  expect(() =>
    decodeUserWorkflow({ ...stored, spec: { ...stored.spec, steps: [{ kind: 'shell' }] } })
  ).toThrow('corrupt_state')
})

test('a run decodes its state and trigger, nothing unknown', () => {
  const run = {
    runId: 'uwr_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
    workflowId: stored.workflowId,
    workspaceId: stored.workspaceId,
    version: 2,
    specDigest: DIGEST,
    trigger: 'schedule',
    state: 'queued',
    inputs: {},
    requestedBy: 'svc_agent-hq',
    createdAt: '2026-12-16T02:00:01Z',
    updatedAt: '2026-12-16T02:00:01Z',
    scheduledFor: '2026-12-16T02:00:00Z',
  }
  expect(decodeUserWorkflowRun(run)).toEqual({
    runId: run.runId,
    workflowId: run.workflowId,
    version: 2,
    trigger: 'schedule',
    state: 'queued',
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    scheduledFor: run.scheduledFor,
  })
  expect(() => decodeUserWorkflowRun({ ...run, state: 'paused' })).toThrow('corrupt_state')
  expect(() => decodeUserWorkflowRun({ ...run, trigger: 'email' })).toThrow('corrupt_state')
})

test('a run keeps its step evidence, pause and failure, and a webhook run is read', () => {
  const run = {
    runId: 'uwr_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
    workflowId: stored.workflowId,
    workspaceId: stored.workspaceId,
    version: 2,
    specDigest: DIGEST,
    trigger: 'webhook',
    deliveryId: 'delivery-0000000001',
    state: 'running',
    inputs: {},
    requestedBy: 'svc_agent-hq',
    createdAt: '2026-12-16T02:00:01Z',
    updatedAt: '2026-12-16T02:05:00Z',
    paused: { by: 'svc_agent-hq', at: '2026-12-16T02:04:00Z' },
    steps: [
      {
        stepId: 'check',
        kind: 'agent',
        state: 'succeeded',
        attempts: 2,
        startedAt: '2026-12-16T02:00:05Z',
        finishedAt: '2026-12-16T02:03:00Z',
        claimedBy: 'svc_agent-hq',
        leaseExpiresAt: '2026-12-16T02:30:05Z',
        summary: 'The agent finished its turn in a Dev session on this computer.',
        outputReference: 'dev-session:ses_1',
      },
      {
        stepId: 'ship',
        kind: 'approval',
        state: 'waiting',
        attempts: 0,
        waitingSince: '2026-12-16T02:03:00Z',
      },
    ],
  }
  expect(decodeUserWorkflowRun(run)).toEqual({
    runId: run.runId,
    workflowId: run.workflowId,
    version: 2,
    trigger: 'webhook',
    state: 'running',
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    paused: { at: '2026-12-16T02:04:00Z' },
    steps: [
      {
        stepId: 'check',
        kind: 'agent',
        state: 'succeeded',
        attempts: 2,
        startedAt: '2026-12-16T02:00:05Z',
        finishedAt: '2026-12-16T02:03:00Z',
        summary: 'The agent finished its turn in a Dev session on this computer.',
        outputReference: 'dev-session:ses_1',
      },
      {
        stepId: 'ship',
        kind: 'approval',
        state: 'waiting',
        attempts: 0,
        waitingSince: '2026-12-16T02:03:00Z',
      },
    ],
  })
  expect(
    decodeUserWorkflowRun({
      ...run,
      state: 'failed',
      failure: { stepId: 'ship', code: 'STEP_REJECTED' },
    }).failure
  ).toEqual({ stepId: 'ship', code: 'STEP_REJECTED' })
  expect(() =>
    decodeUserWorkflowRun({ ...run, steps: [{ ...run.steps[0], state: 'paused' }] })
  ).toThrow('corrupt_state')
})

test('a workflow with a webhook says when it was set, never its secret', () => {
  const workflow = decodeUserWorkflow({
    ...stored,
    webhook: { configuredBy: 'svc_agent-hq', configuredAt: '2026-12-16T01:00:00Z' },
  })
  expect(workflow.webhook).toEqual({ configuredAt: '2026-12-16T01:00:00Z' })
})

test('typed outputs, approval deadlines and reasons are read (control-plane#216)', () => {
  const steps = [
    {
      id: 'triage',
      title: 'Triage',
      kind: 'agent',
      prompt: 'Triage',
      maxAttempts: 1,
      output: {
        fields: [
          { name: 'title', type: 'string', required: true, description: 'Short title' },
          { name: 'count', type: 'number', required: false },
        ],
      },
    },
    {
      id: 'ship',
      title: 'Ship',
      kind: 'approval',
      maxAttempts: 1,
      timeout: { afterMinutes: 60, onTimeout: 'reject' },
      reasonRequiredOn: ['reject'],
    },
  ]
  expect(decodeUserWorkflow({ ...stored, spec: { ...stored.spec, steps } }).spec.steps).toEqual(
    steps
  )
  expect(() =>
    decodeUserWorkflow({
      ...stored,
      spec: {
        ...stored.spec,
        steps: [{ ...steps[1], timeout: { afterMinutes: 5, onTimeout: 'wait' } }],
      },
    })
  ).toThrow('corrupt_state')
  const run = {
    runId: 'uwr_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
    workflowId: 'uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
    version: 2,
    trigger: 'manual',
    state: 'running',
    createdAt: '2026-12-15T10:05:00Z',
    updatedAt: '2026-12-15T10:05:00Z',
    steps: [
      {
        stepId: 'triage',
        kind: 'agent',
        state: 'succeeded',
        attempts: 1,
        output: { title: 'Login bug', count: 3, urgent: false },
      },
    ],
  }
  expect(decodeUserWorkflowRun(run).steps![0]!.output).toEqual({
    title: 'Login bug',
    count: 3,
    urgent: false,
  })
  expect(() =>
    decodeUserWorkflowRun({ ...run, steps: [{ ...run.steps[0], output: { title: { x: 1 } } }] })
  ).toThrow('corrupt_state')
})

test('a skipped run, its reason, folded due times and released attempts are read (adea#400)', () => {
  const skipped = decodeUserWorkflowRun({
    runId: 'uwr_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
    workflowId: stored.workflowId,
    workspaceId: stored.workspaceId,
    version: 2,
    specDigest: DIGEST,
    trigger: 'schedule',
    state: 'skipped',
    skipReason: 'expired',
    coalesced: 3,
    inputs: {},
    requestedBy: 'schedule',
    createdAt: '2026-12-16T02:00:01Z',
    updatedAt: '2026-12-16T02:00:01Z',
    scheduledFor: '2026-12-16T02:00:00Z',
    steps: [{ stepId: 'check', kind: 'agent', state: 'skipped', attempts: 2, releases: 1 }],
  })
  expect(skipped).toMatchObject({
    state: 'skipped',
    skipReason: 'expired',
    coalesced: 3,
    steps: [{ state: 'skipped', attempts: 2, releases: 1 }],
  })
  expect(() =>
    decodeUserWorkflowRun({ ...skipped, workspaceId: stored.workspaceId, skipReason: 'bored' })
  ).toThrow('corrupt_state')
  const gated = decodeUserWorkflow({
    ...stored,
    spec: {
      ...stored.spec,
      steps: [{ ...stored.spec.steps[0], continueIf: 'proceed' }],
      schedule: { ...stored.spec.schedule, expireAfterMinutes: 30 },
    },
  })
  expect(gated.spec.steps[0]!.continueIf).toBe('proceed')
  expect(gated.spec.schedule?.expireAfterMinutes).toBe(30)
})

test('a budget pause and a budget refusal are read (adea#400)', () => {
  const run = {
    runId: 'uwr_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
    workflowId: stored.workflowId,
    workspaceId: stored.workspaceId,
    version: 2,
    specDigest: DIGEST,
    trigger: 'schedule',
    state: 'running',
    inputs: {},
    requestedBy: 'schedule',
    createdAt: '2026-12-16T02:00:01Z',
    updatedAt: '2026-12-16T02:05:00Z',
  }
  expect(
    decodeUserWorkflowRun({
      ...run,
      paused: { by: 'workspace-budget', at: '2026-12-16T02:04:00Z' },
    }).paused
  ).toEqual({ at: '2026-12-16T02:04:00Z', budget: true })
  expect(
    decodeUserWorkflowRun({ ...run, paused: { by: 'svc_agent-hq', at: '2026-12-16T02:04:00Z' } })
      .paused
  ).toEqual({ at: '2026-12-16T02:04:00Z' })
  const refused = decodeUserWorkflowRun({
    ...run,
    state: 'failed',
    failure: { code: 'WORKSPACE_BUDGET_EXHAUSTED' },
    coalesced: 4,
  })
  expect(refused).toMatchObject({ failure: { code: 'WORKSPACE_BUDGET_EXHAUSTED' }, coalesced: 4 })
})

test('nothing secret a host record might carry reaches the window (secrets canary)', () => {
  const canary = `canary-${'s'.repeat(40)}`
  const workflow = decodeUserWorkflow({
    ...stored,
    secret: canary,
    webhook: {
      configuredBy: 'svc_agent-hq',
      configuredAt: '2026-12-16T01:00:00Z',
      secret: canary,
      reference: { secretRef: canary },
    },
    approval: { ...stored.approval, credential: canary },
    spec: { ...stored.spec, env: { TOKEN: canary } },
  })
  const run = decodeUserWorkflowRun({
    runId: 'uwr_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
    workflowId: stored.workflowId,
    workspaceId: stored.workspaceId,
    version: 2,
    specDigest: DIGEST,
    trigger: 'webhook',
    deliveryId: canary,
    state: 'running',
    inputs: { token: canary },
    requestedBy: canary,
    createdAt: '2026-12-16T02:00:01Z',
    updatedAt: '2026-12-16T02:05:00Z',
    paused: { by: canary, at: '2026-12-16T02:04:00Z' },
    steps: [
      {
        stepId: 'check',
        kind: 'agent',
        state: 'running',
        attempts: 1,
        claimedBy: canary,
        leaseExpiresAt: '2026-12-16T02:30:05Z',
        secret: canary,
      },
    ],
  })
  expect(JSON.stringify([workflow, run])).not.toContain(canary)
})
