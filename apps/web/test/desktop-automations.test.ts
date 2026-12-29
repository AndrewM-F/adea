// The Automations section's replies are decoded strictly to the fields the window shows.
import { afterEach, expect, test } from 'bun:test'

import {
  decodeAutomation,
  decodeAutomationRun,
  desktopAutomationsService,
} from '../src/lib/desktop-automations'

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

test('an automation keeps only what the section shows', () => {
  const automation = decodeAutomation(stored)
  expect(automation).toEqual({
    automationId: stored.workflowId,
    version: 2,
    specDigest: DIGEST,
    updatedAt: stored.updatedAt,
    spec: stored.spec,
    approval: { version: 2, specDigest: DIGEST, approvedAt: '2026-12-15T10:01:00Z' },
    nextRunAt: stored.nextRunAt,
  } as typeof automation)
  expect(() => decodeAutomation({ ...stored, version: '2' })).toThrow('corrupt_state')
  expect(() =>
    decodeAutomation({ ...stored, spec: { ...stored.spec, steps: [{ kind: 'shell' }] } })
  ).toThrow('corrupt_state')
})

test('an automation the host ships with reads as built in; any other origin does not', () => {
  expect(decodeAutomation({ ...stored, origin: 'built-in' }).builtIn).toBe(true)
  expect(decodeAutomation(stored).builtIn).toBeUndefined()
  expect(decodeAutomation({ ...stored, origin: 'user' }).builtIn).toBeUndefined()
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
  expect(decodeAutomationRun(run)).toEqual({
    runId: run.runId,
    automationId: run.workflowId,
    version: 2,
    trigger: 'schedule',
    state: 'queued',
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    scheduledFor: run.scheduledFor,
  })
  expect(() => decodeAutomationRun({ ...run, state: 'paused' })).toThrow('corrupt_state')
  expect(() => decodeAutomationRun({ ...run, trigger: 'email' })).toThrow('corrupt_state')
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
  expect(decodeAutomationRun(run)).toEqual({
    runId: run.runId,
    automationId: run.workflowId,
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
    decodeAutomationRun({
      ...run,
      state: 'failed',
      failure: { stepId: 'ship', code: 'STEP_REJECTED' },
    }).failure
  ).toEqual({ stepId: 'ship', code: 'STEP_REJECTED' })
  expect(() =>
    decodeAutomationRun({ ...run, steps: [{ ...run.steps[0], state: 'paused' }] })
  ).toThrow('corrupt_state')
})

test('an automation with a webhook says when it was set, never its secret', () => {
  const automation = decodeAutomation({
    ...stored,
    webhook: { configuredBy: 'svc_agent-hq', configuredAt: '2026-12-16T01:00:00Z' },
  })
  expect(automation.webhook).toEqual({ configuredAt: '2026-12-16T01:00:00Z' })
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
  expect(decodeAutomation({ ...stored, spec: { ...stored.spec, steps } }).spec.steps).toEqual(steps)
  expect(() =>
    decodeAutomation({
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
  expect(decodeAutomationRun(run).steps![0]!.output).toEqual({
    title: 'Login bug',
    count: 3,
    urgent: false,
  })
  expect(() =>
    decodeAutomationRun({ ...run, steps: [{ ...run.steps[0], output: { title: { x: 1 } } }] })
  ).toThrow('corrupt_state')
})

test('a skipped run, its reason, folded due times and released attempts are read (adea#400)', () => {
  const skipped = decodeAutomationRun({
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
    decodeAutomationRun({ ...skipped, workspaceId: stored.workspaceId, skipReason: 'bored' })
  ).toThrow('corrupt_state')
  const gated = decodeAutomation({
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
    decodeAutomationRun({
      ...run,
      paused: { by: 'workspace-budget', at: '2026-12-16T02:04:00Z' },
    }).paused
  ).toEqual({ at: '2026-12-16T02:04:00Z', budget: true })
  expect(
    decodeAutomationRun({ ...run, paused: { by: 'svc_agent-hq', at: '2026-12-16T02:04:00Z' } })
      .paused
  ).toEqual({ at: '2026-12-16T02:04:00Z' })
  const refused = decodeAutomationRun({
    ...run,
    state: 'failed',
    failure: { code: 'WORKSPACE_BUDGET_EXHAUSTED' },
    coalesced: 4,
  })
  expect(refused).toMatchObject({ failure: { code: 'WORKSPACE_BUDGET_EXHAUSTED' }, coalesced: 4 })
})

test('nothing secret a host record might carry reaches the window (secrets canary)', () => {
  const canary = `canary-${'s'.repeat(40)}`
  const automation = decodeAutomation({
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
  const run = decodeAutomationRun({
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
  expect(JSON.stringify([automation, run])).not.toContain(canary)
})

test('a host that already names the id `automationId` is read the same (adea#445)', () => {
  const { workflowId, ...renamed } = stored
  expect(decodeAutomation({ ...renamed, automationId: workflowId }).automationId).toBe(workflowId)
})

afterEach(() => {
  delete (globalThis as { window?: unknown }).window
})

test('a current shell is asked by the new command, and its renamed answer is read', async () => {
  const commands: string[] = []
  const { workflowId, ...renamed } = stored
  ;(globalThis as { window?: unknown }).window = {
    __adeaDesktop: {
      invoke: async (cmd: string, args?: Record<string, unknown>) => {
        commands.push(`${cmd}:${String(args?.operation)}`)
        return { automations: [{ ...renamed, automationId: workflowId }] }
      },
      listen: async () => () => undefined,
    },
  }
  const [automation] = await desktopAutomationsService.list('w')
  expect(automation!.automationId).toBe(workflowId)
  expect(commands).toEqual(['automations:list'])
})

test('an older shell is asked by the old command after refusing the new one', async () => {
  const commands: string[] = []
  ;(globalThis as { window?: unknown }).window = {
    __adeaDesktop: {
      invoke: async (cmd: string, args?: Record<string, unknown>) => {
        commands.push(`${cmd}:${String(args?.operation)}:${JSON.stringify(args?.input ?? {})}`)
        // A shell from before adea#445 knows only `user_workflows`.
        if (cmd !== 'user_workflows') throw new Error(`unknown command: ${cmd}`)
        if (args?.operation === 'list') return { workflows: [stored] }
        return { workflow: stored }
      },
      listen: async () => () => undefined,
    },
  }
  const [automation] = await desktopAutomationsService.list('w')
  expect(automation!.automationId).toBe(stored.workflowId)
  await desktopAutomationsService.approve('w', stored.workflowId, 2, 'unattended')
  expect(commands).toEqual([
    'automations:list:{}',
    'user_workflows:list:{}',
    `user_workflows:approve:{"workflowId":"${stored.workflowId}","version":2,"grant":"unattended"}`,
  ])
})

test('a delete names the automation and the version shown (adea#529)', async () => {
  const asked: unknown[] = []
  ;(globalThis as { window?: unknown }).window = {
    __adeaDesktop: {
      invoke: async (_cmd: string, args?: Record<string, unknown>) => {
        asked.push([args?.operation, args?.input])
        return { workflowId: stored.workflowId, deletedAt: stored.updatedAt }
      },
      listen: async () => () => undefined,
    },
  }
  expect(await desktopAutomationsService.remove!('w', stored.workflowId, 2)).toBeUndefined()
  expect(asked).toEqual([['delete', { workflowId: stored.workflowId, expectedVersion: 2 }]])
})

test('background work (adea#442): the agent and revision go to the shell; the hold is decoded strictly', async () => {
  const asked: unknown[] = []
  let answer: unknown = {
    background: {
      workspaceId: stored.workspaceId,
      agentId: 'agt_01JABCDEF0123456789ABCDEFA',
      state: 'paused',
      lead: true,
      revision: 3,
      changedBy: 'svc_agent-hq',
      pausedAt: '2026-12-19T13:40:00Z',
    },
    finishing: 1,
  }
  ;(globalThis as { window?: unknown }).window = {
    __adeaDesktop: {
      invoke: async (_cmd: string, args?: Record<string, unknown>) => {
        asked.push([args?.operation, args?.input])
        return answer
      },
      listen: async () => () => undefined,
    },
  }
  const agent = { id: 'agent-octy', lead: true }
  expect(await desktopAutomationsService.background!('w', agent)).toEqual({
    state: 'paused',
    revision: 3,
    lead: true,
    finishing: 1,
    pausedAt: '2026-12-19T13:40:00Z',
  })
  await desktopAutomationsService.setBackground!('w', agent, 'running', 3)
  expect(asked).toEqual([
    ['background', { agentId: 'agent-octy', lead: true }],
    ['backgroundSet', { agentId: 'agent-octy', lead: true, state: 'running', expectedRevision: 3 }],
  ])
  answer = { background: { state: 'stopped', lead: true, revision: 1 }, finishing: 0 }
  await expect(desktopAutomationsService.background!('w', agent)).rejects.toThrow('corrupt_state')
})

test('built-ins and check steps (adea#446): the marker, the check and its verdict are read', async () => {
  const checkIns = decodeAutomation({
    ...stored,
    origin: 'built-in',
    builtIn: 'check-ins',
    spec: {
      ...stored.spec,
      inputs: [],
      steps: [
        {
          id: 'attention',
          title: 'Anything that needs you',
          kind: 'check',
          check: { id: 'automations.attention', inputs: {} },
          maxAttempts: 2,
        },
        { id: 'check-in', title: 'Check in', kind: 'agent', prompt: 'Check in', maxAttempts: 1 },
      ],
    },
  })
  expect(checkIns).toMatchObject({ builtIn: true, builtInKind: 'check-ins' })
  expect(checkIns.spec.steps[0]).toEqual({
    id: 'attention',
    title: 'Anything that needs you',
    kind: 'check',
    check: { id: 'automations.attention', inputs: {} },
    maxAttempts: 2,
  })
  expect(decodeAutomation({ ...stored, builtIn: 'check-ins' })).not.toHaveProperty('builtIn')
  expect(() =>
    decodeAutomation({
      ...stored,
      spec: { ...stored.spec, steps: [{ id: 'a', title: 'A', kind: 'check', maxAttempts: 1 }] },
    })
  ).toThrow('corrupt_state')
  const run = decodeAutomationRun({
    runId: 'uwr_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
    workflowId: stored.workflowId,
    version: 1,
    trigger: 'schedule',
    state: 'skipped',
    skipReason: 'precheck',
    createdAt: '2026-12-19T12:00:00Z',
    updatedAt: '2026-12-19T12:00:01Z',
    steps: [
      { stepId: 'attention', kind: 'check', state: 'succeeded', attempts: 1, verdict: 'quiet' },
    ],
  })
  expect(run.steps?.[0]).toMatchObject({ kind: 'check', verdict: 'quiet' })

  const sent: unknown[] = []
  ;(globalThis as { window?: unknown }).window = {
    __adeaDesktop: {
      invoke: async (_cmd: string, args?: Record<string, unknown>) => {
        sent.push(args?.input)
        return { workflow: { ...stored, origin: 'built-in', builtIn: 'morning-brief' } }
      },
      listen: async () => () => undefined,
    },
  }
  const created = await desktopAutomationsService.save('w', stored.spec as never, undefined, {
    builtIn: 'morning-brief',
  })
  expect(created.builtInKind).toBe('morning-brief')
  expect(sent).toEqual([{ spec: stored.spec, builtIn: 'morning-brief' }])
})

const stepWorkerFrom = async (answer: Record<string, unknown>) => {
  ;(globalThis as { window?: unknown }).window = {
    __adeaDesktop: {
      invoke: async () => ({ enabled: true, worktreeId: 'wt_1', ...answer }),
      listen: async () => () => undefined,
    },
  }
  return desktopAutomationsService.stepWorker('w')
}

test('the step worker says whether built-ins start no agent; anything malformed reads as unsaid', async () => {
  expect(await stepWorkerFrom({ builtInsContained: true, briefSources: 0 })).toEqual({
    enabled: true,
    worktreeId: 'wt_1',
    builtInsContained: true,
    briefSources: 0,
  })
  expect(await stepWorkerFrom({ builtInsContained: 'yes', briefSources: '2' })).toEqual({
    enabled: true,
    worktreeId: 'wt_1',
  })
})
