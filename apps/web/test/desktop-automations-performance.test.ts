// Correctness, strict projection and operation bounds for the Automations decoder hot paths.
// The decoder is pure: every projected field, key order, refusal and unknown/secret boundary must
// match the previous implementation, and a 500-record reply must visit each input element once.
import { afterEach, expect, test } from 'bun:test'

import {
  decodeAutomation,
  decodeAutomationRun,
  desktopAutomationsService,
} from '../src/lib/desktop-automations'

type Raw = Record<string, any>

const DIGEST = `sha256:${'a'.repeat(64)}`

function makeAutomation(index: number): Raw {
  const id = `uwf_${String(index).padStart(4, '0')}`
  const steps: Raw[] = [
    {
      id: 'gather',
      title: `Gather ${index}`,
      kind: 'agent',
      prompt: `Gather information for case ${index}`,
      maxAttempts: 1 + (index % 2),
      ...(index % 5 === 0 ? { continueIf: 'proceed' } : {}),
      ...(index % 3 === 0
        ? {
            output: {
              fields: [
                { name: 'title', type: 'string', required: true, description: 'Short title' },
                { name: 'count', type: 'number', required: false },
              ],
            },
          }
        : {}),
    },
  ]
  if (index % 4 === 0) {
    steps.push({
      id: 'approve',
      title: 'Approve',
      kind: 'approval',
      maxAttempts: 2,
      timeout: { afterMinutes: 60, onTimeout: index % 8 === 0 ? 'fail' : 'reject' },
      ...(index % 3 === 0 ? { reasonRequiredOn: ['reject'] } : {}),
    })
  } else if (index % 5 === 1) {
    steps.push({
      id: 'attention',
      title: 'Anything that needs you',
      kind: 'check',
      check: { id: 'automations.attention', inputs: {} },
      maxAttempts: 1,
    })
  } else if (index % 2 === 0) {
    steps.push({
      id: 'finish',
      title: 'Finish',
      kind: 'agent',
      prompt: 'Finish',
      maxAttempts: 1,
    })
  }
  const inputs = Array.from({ length: index % 3 }, (_, slot) => ({
    name: `input${slot}`,
    type: (['string', 'number', 'boolean'] as const)[(index + slot) % 3],
    required: (index + slot) % 2 === 0,
    ...((index + slot) % 3 === 0 ? { description: 'Input description' } : {}),
  }))
  const approval = index % 10 < 7
  const schedule = index % 10 < 8
  const webhook = index % 5 === 0
  return {
    workflowId: id,
    workspaceId: 'wsp_01JABCDEF0123456789ABCDEFG',
    version: 1 + (index % 5),
    specDigest: DIGEST,
    createdBy: 'svc_agent-hq',
    createdAt: '2026-12-15T10:00:00Z',
    updatedAt: '2026-12-15T10:00:00Z',
    origin: index < 2 ? 'built-in' : 'user',
    ...(index < 2 ? { builtIn: index === 0 ? 'morning-brief' : 'check-ins' } : {}),
    spec: {
      name: `Automation ${index}`,
      ...(index % 2 === 0 ? { description: `Description ${index}` } : {}),
      inputs,
      steps,
      ...(schedule
        ? {
            schedule: {
              cron: index % 2 === 0 ? '0 2 * * *' : '30 8 * * 1-5',
              timeZone: 'UTC',
              overlap: index % 3 === 0 ? 'queue' : 'skip',
              ...(index % 4 === 0 ? { expireAfterMinutes: 30 } : {}),
            },
          }
        : {}),
      maxConcurrentRuns: 1 + (index % 2),
      env: { TOKEN: 'not-read' },
    },
    ...(approval
      ? {
          approval: {
            version: 1 + (index % 5),
            specDigest: DIGEST,
            approvedBy: 'svc_agent-hq',
            approvedAt: '2026-12-15T10:01:00Z',
            credential: 'not-read',
          },
        }
      : {}),
    ...(schedule ? { nextRunAt: '2026-12-16T02:00:00Z' } : {}),
    ...(webhook
      ? {
          webhook: {
            configuredBy: 'svc_agent-hq',
            configuredAt: '2026-12-16T01:00:00Z',
            secret: 'not-read',
          },
        }
      : {}),
  }
}

function makeRun(index: number): Raw {
  const state = (['queued', 'running', 'succeeded', 'failed', 'cancelled', 'skipped'] as const)[
    index % 6
  ]
  const steps: Raw[] = [
    {
      stepId: 'gather',
      kind: 'agent',
      state: state === 'running' ? 'running' : state === 'failed' ? 'failed' : 'succeeded',
      attempts: 1 + (index % 2),
      ...(index % 5 === 0 ? { releases: 1 } : {}),
      startedAt: '2026-12-16T02:00:05Z',
      ...(index % 3 === 0 ? { waitingSince: '2026-12-16T02:01:00Z' } : {}),
      ...(index % 4 === 0 ? {} : { finishedAt: '2026-12-16T02:03:00Z' }),
      summary: `Step finished for run ${index}`,
      ...(index % 2 === 0 ? { outputReference: `dev-session:ses_${index}` } : {}),
      ...(state === 'failed' ? { failureCode: 'STEP_FAILED' } : {}),
      ...(index % 2 === 0
        ? { output: { title: `Title ${index}`, count: index, urgent: index % 3 === 0 } }
        : {}),
      ...(index % 7 === 0 ? { verdict: 'quiet' } : {}),
    },
  ]
  if (index % 2 === 0) {
    steps.push({
      stepId: 'ship',
      kind: 'approval',
      state: 'waiting',
      attempts: 0,
      waitingSince: '2026-12-16T02:03:00Z',
    })
  }
  return {
    runId: `uwr_${String(index).padStart(4, '0')}`,
    workflowId: `uwf_${String(index % 500).padStart(4, '0')}`,
    workspaceId: 'wsp_01JABCDEF0123456789ABCDEFG',
    version: 1 + (index % 5),
    specDigest: DIGEST,
    trigger: (['manual', 'schedule', 'webhook'] as const)[index % 3],
    state,
    inputs: { input0: 'value' },
    requestedBy: 'svc_agent-hq',
    createdAt: '2026-12-16T02:00:01Z',
    updatedAt: '2026-12-16T02:05:00Z',
    scheduledFor: '2026-12-16T02:00:00Z',
    ...(index % 11 === 0
      ? {
          paused: {
            by: index % 22 === 0 ? 'workspace-budget' : 'svc_agent-hq',
            at: '2026-12-16T02:04:00Z',
          },
        }
      : {}),
    steps,
    ...(state === 'failed' ? { failure: { stepId: 'gather', code: 'STEP_FAILED' } } : {}),
    ...(state === 'skipped'
      ? {
          skipReason: (
            ['overlap', 'concurrency_limit', 'expired', 'precheck', 'background_paused'] as const
          )[index % 5],
        }
      : {}),
    ...(index % 9 === 0 ? { coalesced: 3 } : {}),
  }
}

const automations = Array.from({ length: 500 }, (_, index) => makeAutomation(index))
const runs = Array.from({ length: 500 }, (_, index) => makeRun(index))

// Literal reference projection matching the previous decoder's field selection and key order.
function referenceValues(value: Raw): Raw {
  const out: Raw = {}
  for (const [name, entry] of Object.entries(value)) {
    if (
      typeof entry === 'string' ||
      typeof entry === 'boolean' ||
      (typeof entry === 'number' && Number.isFinite(entry))
    )
      out[name] = entry
  }
  return out
}

function referenceField(item: Raw): Raw {
  return {
    name: item.name,
    type: item.type,
    required: item.required === true,
    ...(typeof item.description === 'string' ? { description: item.description } : {}),
  }
}

function referenceStep(item: Raw): Raw {
  return {
    id: item.id,
    title: item.title,
    kind: item.kind,
    ...(typeof item.prompt === 'string' ? { prompt: item.prompt } : {}),
    ...(item.kind === 'check'
      ? {
          check: {
            id: item.check.id,
            inputs: item.check.inputs === undefined ? {} : referenceValues(item.check.inputs),
          },
        }
      : {}),
    maxAttempts: item.maxAttempts,
    ...(item.output ? { output: { fields: item.output.fields.map(referenceField) } } : {}),
    ...(item.timeout
      ? {
          timeout: {
            afterMinutes: item.timeout.afterMinutes,
            onTimeout: item.timeout.onTimeout,
          },
        }
      : {}),
    ...(Array.isArray(item.reasonRequiredOn) && item.reasonRequiredOn.includes('reject')
      ? { reasonRequiredOn: ['reject'] }
      : {}),
    ...(typeof item.continueIf === 'string' ? { continueIf: item.continueIf } : {}),
  }
}

function referenceAutomation(item: Raw): Raw {
  return {
    automationId: item.automationId ?? item.workflowId,
    version: item.version,
    spec: {
      name: item.spec.name,
      ...(typeof item.spec.description === 'string' ? { description: item.spec.description } : {}),
      inputs: item.spec.inputs.map(referenceField),
      steps: item.spec.steps.map(referenceStep),
      ...(item.spec.schedule
        ? {
            schedule: {
              cron: item.spec.schedule.cron,
              timeZone: item.spec.schedule.timeZone,
              overlap: item.spec.schedule.overlap === 'queue' ? 'queue' : 'skip',
              ...(item.spec.schedule.expireAfterMinutes !== undefined
                ? { expireAfterMinutes: item.spec.schedule.expireAfterMinutes }
                : {}),
            },
          }
        : {}),
      maxConcurrentRuns: item.spec.maxConcurrentRuns,
    },
    specDigest: item.specDigest,
    updatedAt: item.updatedAt,
    ...(item.approval
      ? {
          approval: {
            version: item.approval.version,
            specDigest: item.approval.specDigest,
            approvedAt: item.approval.approvedAt,
          },
        }
      : {}),
    ...(typeof item.nextRunAt === 'string' ? { nextRunAt: item.nextRunAt } : {}),
    ...(item.webhook ? { webhook: { configuredAt: item.webhook.configuredAt } } : {}),
    ...(item.origin === 'built-in' ? { builtIn: true } : {}),
    ...(item.origin === 'built-in' &&
    (item.builtIn === 'morning-brief' || item.builtIn === 'check-ins')
      ? { builtInKind: item.builtIn }
      : {}),
  }
}

function referenceStepRun(item: Raw): Raw {
  return {
    stepId: item.stepId,
    kind: item.kind,
    state: item.state,
    attempts: item.attempts,
    ...(item.releases !== undefined ? { releases: item.releases } : {}),
    ...(typeof item.startedAt === 'string' ? { startedAt: item.startedAt } : {}),
    ...(typeof item.waitingSince === 'string' ? { waitingSince: item.waitingSince } : {}),
    ...(typeof item.finishedAt === 'string' ? { finishedAt: item.finishedAt } : {}),
    ...(typeof item.summary === 'string' ? { summary: item.summary } : {}),
    ...(typeof item.outputReference === 'string' ? { outputReference: item.outputReference } : {}),
    ...(typeof item.failureCode === 'string' ? { failureCode: item.failureCode } : {}),
    ...(item.output !== undefined ? { output: referenceValues(item.output) } : {}),
    ...(['quiet', 'actionable', 'failure'].includes(item.verdict) ? { verdict: item.verdict } : {}),
  }
}

function referenceRun(item: Raw): Raw {
  return {
    runId: item.runId,
    automationId: item.automationId ?? item.workflowId,
    version: item.version,
    trigger: item.trigger,
    state: item.state,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    ...(typeof item.scheduledFor === 'string' ? { scheduledFor: item.scheduledFor } : {}),
    ...(typeof item.finishedAt === 'string' ? { finishedAt: item.finishedAt } : {}),
    ...(item.paused
      ? {
          paused: {
            at: item.paused.at,
            ...(item.paused.by === 'workspace-budget' ? { budget: true } : {}),
          },
        }
      : {}),
    ...(Array.isArray(item.steps) ? { steps: item.steps.map(referenceStepRun) } : {}),
    ...(item.failure
      ? {
          failure: {
            code: item.failure.code,
            ...(typeof item.failure.stepId === 'string' ? { stepId: item.failure.stepId } : {}),
          },
        }
      : {}),
    ...(item.skipReason !== undefined ? { skipReason: item.skipReason } : {}),
    ...(item.coalesced !== undefined ? { coalesced: item.coalesced } : {}),
  }
}

test('500-automation and 500-run fixtures project exactly like the previous decoder', () => {
  const mismatches: unknown[] = []
  automations.forEach((raw, index) => {
    const actual = decodeAutomation(raw)
    const expected = referenceAutomation(raw)
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      mismatches.push({ kind: 'automation', index, actual, expected })
  })
  runs.forEach((raw, index) => {
    const actual = decodeAutomationRun(raw)
    const expected = referenceRun(raw)
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      mismatches.push({ kind: 'run', index, actual, expected })
  })
  expect(mismatches).toEqual([])
})

test('all statuses, triggers, schedules, steps, actions and refusals keep their semantics', () => {
  const automation = makeAutomation(17)
  const run = makeRun(0)

  for (const state of ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'skipped']) {
    expect(decodeAutomationRun({ ...run, state }).state).toBe(state)
  }
  expect(() => decodeAutomationRun({ ...run, state: 'paused' })).toThrow('corrupt_state')
  for (const trigger of ['manual', 'schedule', 'webhook']) {
    expect(decodeAutomationRun({ ...run, trigger }).trigger).toBe(trigger)
  }
  expect(() => decodeAutomationRun({ ...run, trigger: 'email' })).toThrow('corrupt_state')
  for (const skipReason of [
    'overlap',
    'concurrency_limit',
    'expired',
    'precheck',
    'background_paused',
  ]) {
    expect(decodeAutomationRun({ ...run, skipReason }).skipReason).toBe(skipReason)
  }
  expect(() => decodeAutomationRun({ ...run, skipReason: 'bored' })).toThrow('corrupt_state')
  expect(() => decodeAutomationRun({ ...run, steps: {} })).toThrow('corrupt_state')
  expect(decodeAutomationRun({ ...run, coalesced: 0 }).coalesced).toBe(0)
  expect(() => decodeAutomationRun({ ...run, coalesced: -1 })).toThrow('corrupt_state')

  for (const state of [
    'pending',
    'waiting',
    'running',
    'succeeded',
    'failed',
    'cancelled',
    'skipped',
  ]) {
    expect(
      decodeAutomationRun({ ...run, steps: [{ ...run.steps![0], state }] }).steps?.[0]!.state
    ).toBe(state)
  }
  expect(() =>
    decodeAutomationRun({ ...run, steps: [{ ...run.steps![0], state: 'paused' }] })
  ).toThrow('corrupt_state')
  expect(
    decodeAutomationRun({
      ...run,
      steps: [{ ...run.steps![0], verdict: 'actionable' }],
    }).steps?.[0]!.verdict
  ).toBe('actionable')
  expect(
    decodeAutomationRun({
      ...run,
      steps: [{ ...run.steps![0], verdict: 'bogus' }],
    }).steps?.[0]!.verdict
  ).toBeUndefined()
  expect(
    decodeAutomationRun({
      ...run,
      paused: { by: 'workspace-budget', at: '2026-12-16T02:04:00Z' },
    }).paused
  ).toEqual({ at: '2026-12-16T02:04:00Z', budget: true })
  expect(
    decodeAutomationRun({
      ...run,
      paused: { by: 'svc_agent-hq', at: '2026-12-16T02:04:00Z' },
    }).paused
  ).toEqual({ at: '2026-12-16T02:04:00Z' })
  expect(
    decodeAutomationRun({ ...run, state: 'failed', failure: { code: 'STEP_FAILED' } }).failure
  ).toEqual({ code: 'STEP_FAILED' })
  expect(
    decodeAutomationRun({
      ...run,
      state: 'failed',
      failure: { stepId: 7, code: 'STEP_FAILED' },
    }).failure
  ).toEqual({ code: 'STEP_FAILED' })

  const schedule = automation.spec.schedule
  expect(
    decodeAutomation({
      ...automation,
      spec: { ...automation.spec, schedule: { ...schedule, overlap: 'queue' } },
    }).spec.schedule
  ).toEqual({ ...schedule, overlap: 'queue' })
  expect(
    decodeAutomation({
      ...automation,
      spec: { ...automation.spec, schedule: { ...schedule, overlap: 'bogus' } },
    }).spec.schedule?.overlap
  ).toBe('skip')
  expect(
    decodeAutomation({
      ...automation,
      spec: { ...automation.spec, schedule: { ...schedule, expireAfterMinutes: 0 } },
    }).spec.schedule?.expireAfterMinutes
  ).toBe(0)
  expect(() =>
    decodeAutomation({
      ...automation,
      spec: { ...automation.spec, schedule: { ...schedule, expireAfterMinutes: -1 } },
    })
  ).toThrow('corrupt_state')

  const step = automation.spec.steps[0]
  expect(
    decodeAutomation({
      ...automation,
      workflowId: undefined,
      automationId: automation.workflowId,
    }).automationId
  ).toBe(automation.workflowId)
  const optionalSource = makeAutomation(18)
  const ignoredOptional = decodeAutomation({
    ...optionalSource,
    nextRunAt: 42,
    spec: { ...optionalSource.spec, description: 7 },
  })
  expect(ignoredOptional).not.toHaveProperty('nextRunAt')
  expect(ignoredOptional.spec).not.toHaveProperty('description')
  expect(
    decodeAutomation({
      ...automation,
      origin: 'built-in',
      builtIn: 'check-ins',
    })
  ).toMatchObject({ builtIn: true, builtInKind: 'check-ins' })
  expect(decodeAutomation({ ...automation, origin: 'built-in', builtIn: 'bogus' })).toEqual({
    ...decodeAutomation({ ...automation, origin: 'built-in' }),
  })
  expect(
    decodeAutomation({ ...automation, origin: 'user', builtIn: 'check-ins' })
  ).not.toHaveProperty('builtIn')

  expect(
    decodeAutomation({
      ...automation,
      spec: {
        ...automation.spec,
        steps: [
          {
            ...step,
            prompt: 5,
            continueIf: 5,
            reasonRequiredOn: ['reject', 'other'],
          },
        ],
      },
    }).spec.steps[0]
  ).toMatchObject({ id: step.id, reasonRequiredOn: ['reject'] })
  expect(() =>
    decodeAutomation({
      ...automation,
      spec: { ...automation.spec, steps: [{ ...step, kind: 'check', check: undefined }] },
    })
  ).toThrow('corrupt_state')
  expect(() =>
    decodeAutomation({
      ...automation,
      spec: { ...automation.spec, steps: [{ ...step, kind: 'shell' }] },
    })
  ).toThrow('corrupt_state')
  expect(() =>
    decodeAutomation({
      ...automation,
      spec: { ...automation.spec, steps: [{ ...step, kind: 'check', check: null }] },
    })
  ).toThrow('corrupt_state')
  expect(() =>
    decodeAutomation({
      ...automation,
      spec: {
        ...automation.spec,
        steps: [{ ...step, timeout: { afterMinutes: 1, onTimeout: 'wait' } }],
      },
    })
  ).toThrow('corrupt_state')
  expect(() =>
    decodeAutomation({
      ...automation,
      spec: { ...automation.spec, steps: [{ ...step, output: { fields: {} } }] },
    })
  ).toThrow('corrupt_state')

  const outputStep = {
    ...run.steps![0],
    output: { title: 'ok', count: 3, urgent: false, zero: 0, negative: -0, fraction: 1.5 },
  }
  expect(decodeAutomationRun({ ...run, steps: [outputStep] }).steps?.[0]!.output).toEqual({
    title: 'ok',
    count: 3,
    urgent: false,
    zero: 0,
    negative: -0,
    fraction: 1.5,
  })
  for (const bad of [NaN, Infinity, -Infinity, null, undefined, {}, [], 1n]) {
    expect(() =>
      decodeAutomationRun({
        ...run,
        steps: [{ ...run.steps![0], output: { title: bad } }],
      })
    ).toThrow('corrupt_state')
  }
})

test('strict projections keep secrets, inherited values and host-only ids out', () => {
  const canary = `canary-${'s'.repeat(40)}`
  const inherited = Object.assign(Object.create({ inherited: canary }), { ok: 'kept' })
  const protoKey = JSON.parse(`{"__proto__":"${canary}","title":"kept"}`)
  const sourceRun = makeRun(0)
  const decodedOutput = decodeAutomationRun({
    ...sourceRun,
    automationId: sourceRun.workflowId,
    workflowId: canary,
    requestedBy: canary,
    inputs: { token: canary },
    steps: [{ ...sourceRun.steps![0], output: inherited, secret: canary }],
  })
  expect(decodedOutput.steps?.[0]!.output).toEqual({ ok: 'kept' })
  expect(Object.getPrototypeOf(decodedOutput.steps?.[0]!.output)).toBe(Object.prototype)
  expect(
    decodeAutomationRun({
      ...sourceRun,
      steps: [{ ...sourceRun.steps![0], output: protoKey }],
    }).steps?.[0]!.output
  ).toEqual({ title: 'kept' })

  const sourceAutomation = makeAutomation(0)
  const automation = decodeAutomation({
    ...sourceAutomation,
    secret: canary,
    automationId: sourceAutomation.workflowId,
    workflowId: canary,
    approval: { ...sourceAutomation.approval, credential: canary },
    webhook: { configuredAt: '2026-12-16T01:00:00Z', secret: canary },
    spec: {
      ...sourceAutomation.spec,
      env: { TOKEN: canary },
      steps: [{ ...sourceAutomation.spec.steps[0], env: { TOKEN: canary } }],
    },
  })
  const run = decodeAutomationRun({
    ...sourceRun,
    automationId: sourceRun.workflowId,
    workflowId: canary,
    deliveryId: canary,
    requestedBy: canary,
    inputs: { token: canary },
    paused: { by: canary, at: '2026-12-16T02:04:00Z' },
    steps: [{ ...sourceRun.steps![0], claimedBy: canary, secret: canary }],
  })
  expect(JSON.stringify([automation, run])).not.toContain(canary)
  expect(Object.keys(automation)).toEqual([
    'automationId',
    'version',
    'spec',
    'specDigest',
    'updatedAt',
    'approval',
    'nextRunAt',
    'webhook',
    'builtIn',
    'builtInKind',
  ])
})

type Counter = {
  gets: number
  numeric: number
  lengths: number
  ownKeys: number
  descriptors: number
}
const emptyCounter = (): Counter => ({
  gets: 0,
  numeric: 0,
  lengths: 0,
  ownKeys: 0,
  descriptors: 0,
})
function resetCounter(counter: Counter): void {
  counter.gets = 0
  counter.numeric = 0
  counter.lengths = 0
  counter.ownKeys = 0
  counter.descriptors = 0
}
function counted<T>(value: T, counter: Counter, cache = new WeakMap<object, unknown>()): T {
  if (value === null || typeof value !== 'object') return value
  const cached = cache.get(value as object)
  if (cached !== undefined) return cached as T
  const proxy = new Proxy(value as object, {
    get(target, property, receiver) {
      if (typeof property === 'string') {
        counter.gets += 1
        if (/^\d+$/.test(property)) counter.numeric += 1
        if (property === 'length') counter.lengths += 1
      }
      return counted(Reflect.get(target, property, receiver), counter, cache)
    },
    ownKeys(target) {
      counter.ownKeys += 1
      return Reflect.ownKeys(target)
    },
    getOwnPropertyDescriptor(target, property) {
      counter.descriptors += 1
      return Reflect.getOwnPropertyDescriptor(target, property)
    },
  }) as T
  cache.set(value as object, proxy)
  return proxy
}
function countArrayElements(value: unknown): number {
  if (Array.isArray(value))
    return (
      value.length + value.reduce((total: number, entry) => total + countArrayElements(entry), 0)
    )
  if (value !== null && typeof value === 'object')
    return Object.values(value).reduce(
      (total: number, entry) => total + countArrayElements(entry),
      0
    )
  return 0
}

test('500-record loads read each input element once and stay under the previous operand bound', () => {
  const automationCounter = emptyCounter()
  const proxiedAutomations = counted(automations, automationCounter)
  resetCounter(automationCounter)
  const decodedAutomations = proxiedAutomations.map(decodeAutomation)
  expect(decodedAutomations).toHaveLength(500)
  expect(decodedAutomations[0]!.automationId).toBe('uwf_0000')
  expect(decodedAutomations[499]!.automationId).toBe('uwf_0499')
  expect(automationCounter.numeric).toBe(countArrayElements(automations))
  expect(automationCounter.lengths).toBeLessThanOrEqual(1300)
  // Previous decoder read 35,253 properties for this fixture; the streamed decoder reads <30k.
  expect(automationCounter.gets).toBeLessThan(30_000)

  const runCounter = emptyCounter()
  const proxiedRuns = counted(runs, runCounter)
  resetCounter(runCounter)
  const decodedRuns = proxiedRuns.map(decodeAutomationRun)
  expect(decodedRuns).toHaveLength(500)
  expect(decodedRuns[0]!.runId).toBe('uwr_0000')
  expect(decodedRuns[499]!.runId).toBe('uwr_0499')
  expect(runCounter.numeric).toBe(countArrayElements(runs))
  expect(runCounter.lengths).toBeLessThanOrEqual(600)
  // Previous decoder read 27,033 properties for this fixture; the streamed decoder reads <22k.
  expect(runCounter.gets).toBeLessThan(22_000)
})

afterEach(() => {
  delete (globalThis as { window?: unknown }).window
})

test('list, runs and run actions keep wire payloads, order and strict decoding', async () => {
  const calls: Array<{ operation: unknown; input: unknown }> = []
  ;(globalThis as { window?: unknown }).window = {
    __adeaDesktop: {
      invoke: async (_cmd: string, args?: { operation?: unknown; input?: unknown }) => {
        calls.push({ operation: args?.operation, input: args?.input })
        if (args?.operation === 'list') return { automations }
        if (args?.operation === 'runs') return { runs }
        if (args?.operation === 'run') return { run: runs[0] }
        if (args?.operation === 'cancel') return { run: runs[1] }
        if (args?.operation === 'decide') return { run: runs[2] }
        throw new Error('unexpected operation')
      },
      listen: async () => () => undefined,
    },
  }
  const listed = await desktopAutomationsService.list('w')
  expect(listed.map((entry) => entry.automationId)).toEqual(
    automations.map((entry) => entry.workflowId)
  )
  const allRuns = await desktopAutomationsService.runs('w')
  expect(allRuns.map((entry) => entry.runId)).toEqual(runs.map((entry) => entry.runId))
  const action = await desktopAutomationsService.run('w', 'uwf_0017', 2, { input0: 'x' })
  expect(action.runId).toBe(runs[0]!.runId)
  await desktopAutomationsService.cancel('w', 'uwr_0001')
  await desktopAutomationsService.decide('w', 'uwr_0002', 'gather', 'approve', ' note ')
  expect(calls).toEqual([
    { operation: 'list', input: {} },
    { operation: 'runs', input: {} },
    { operation: 'run', input: { workflowId: 'uwf_0017', version: 2, inputs: { input0: 'x' } } },
    { operation: 'cancel', input: { runId: 'uwr_0001' } },
    {
      operation: 'decide',
      input: { runId: 'uwr_0002', stepId: 'gather', decision: 'approve', note: 'note' },
    },
  ])
})
