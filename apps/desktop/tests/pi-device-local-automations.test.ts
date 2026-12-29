// Automations (adea#445): the shell asks this machine's Pi host only, as a principal, workspace
// and scope it names itself, builds the command envelope (ids and payload hash) itself, and hands
// the window a diagnostic code for any refusal. A host without the routes reads as unsupported.
import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'

import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import type { PiDeviceLocalHost } from '../shell/src/pi-device/local-credentials'
import {
  controlPlaneAgentId,
  createAutomationsHost,
} from '../shell/src/pi-device/local-automations'
import type { PiDevicePairing } from '../shell/src/pi-device/pairing'

const WORKSPACE = '0b5c1f7e-2d3a-4b6c-8d9e-0f1a2b3c4d5e'
const OTHER_WORKSPACE = '1c6d2a8f-3e4b-4c7d-9e0f-1a2b3c4d5e6f'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const WORKFLOW = 'uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD'
const RUN = 'uwr_01K9Z4M2Q8W6T3N5R7V1X0B2CD'
const identity = derivePiDeviceIdentity(Buffer.alloc(32, 9))
const pairing: PiDevicePairing = {
  runtimeNodeId: '6f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a',
  runtimeNodeRefId: 'rnr_01JABCDEF0123456789ABCDEFG',
  assertionIssuer: 'https://runtime-nodes.adea.invalid/rnr_01JABCDEF0123456789ABCDEFG',
  keyId: '7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
  controlPlaneWorkspaceId: CP_WORKSPACE,
}

type HostCall = { path: string; scopes: string[]; body: Record<string, any> }

function harness(
  options: {
    ready?: boolean
    running?: boolean
    answer?: (call: HostCall) => { status: number; body?: unknown }
    /** Whether the connection closes before the host's answer to this call arrives. */
    drop?: (call: HostCall) => boolean
    worker?: Parameters<typeof createAutomationsHost>[0]['worker']
  } = {}
) {
  const calls: HostCall[] = []
  const rechecks: string[] = []
  const local: PiDeviceLocalHost = {
    workspaceId: WORKSPACE,
    hostOrigin: 'http://127.0.0.1:3210',
    pairing,
    identity,
    ready: () => options.ready ?? true,
    recheck: () => rechecks.push('recheck'),
  }
  const fetchImpl = (async (url: URL | string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    const token = new Headers(init?.headers).get('authorization')!.replace('Bearer ', '')
    const claims = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString())
    const call = { path: new URL(url).pathname, scopes: claims.scopes, body }
    calls.push(call)
    if (options.drop?.(call)) throw new TypeError('connection closed')
    const answer = options.answer?.(call) ?? {
      status: 200,
      body: { requestId: body.requestId, data: { workflows: [], ok: true } },
    }
    return Response.json(answer.body ?? {}, { status: answer.status })
  }) as typeof fetch
  let secrets = 0
  const host = createAutomationsHost({
    host: () => (options.running === false ? undefined : local),
    fetchImpl,
    // A fixed fake per call, built by concatenation so no fixture looks like a real secret.
    webhookSecret: () => `${'s'.repeat(40)}-${'n'.repeat(2)}${(secrets += 1)}`,
    ...(options.worker ? { worker: options.worker } : {}),
  })
  return { host, calls, rechecks }
}

const refusal = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    return (error as Error).message
  }
  return 'resolved'
}

describe('automations on this machine’s Pi host', () => {
  test('a save is a command the shell builds: its own caller, workspace, ids and payload hash', async () => {
    const { host, calls } = harness()
    const spec = {
      name: 'Nightly',
      steps: [{ id: 'a', title: 'A', kind: 'approval', maxAttempts: 1 }],
    }
    await host.call(WORKSPACE, 'save', {
      spec,
      workflowId: WORKFLOW,
      expectedVersion: 3,
      caller: { servicePrincipalId: 'svc_someone-else' },
    })
    const save = calls.at(-1)!
    expect(save.path).toBe('/v1/user-workflows/save')
    expect(save.scopes).toEqual(['user-workflow:write'])
    expect(save.body.caller).toEqual({ servicePrincipalId: 'svc_agent-hq' })
    expect(save.body.workspaceId).toBe(CP_WORKSPACE)
    expect(save.body.operation).toBe('user-workflow.save')
    expect(save.body.commandId).toMatch(/^cmd_[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(save.body.idempotencyKey).toMatch(/^adea-user-workflow:k_[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(save.body.payload).toEqual({ workflowId: WORKFLOW, expectedVersion: 3, spec })
    // Keys in code-point order, as the Control Plane's canonical JSON hashes them.
    const canonical =
      `{"expectedVersion":3,"spec":{"name":"Nightly","steps":[{"id":"a","kind":"approval",` +
      `"maxAttempts":1,"title":"A"}]},"workflowId":"${WORKFLOW}"}`
    expect(save.body.payloadHash).toBe(createHash('sha256').update(canonical).digest('hex'))
  })

  test('a built-in (adea#446) is named only on create, and only by a known name', async () => {
    const { host, calls } = harness()
    const spec = { name: 'Morning brief', steps: [{ id: 'a', title: 'A', kind: 'approval' }] }
    await host.call(WORKSPACE, 'save', { spec, builtIn: 'morning-brief' })
    expect(calls.at(-1)!.body.payload).toEqual({ spec, builtIn: 'morning-brief' })
    expect(await refusal(host.call(WORKSPACE, 'save', { spec, builtIn: 'anything' }))).toBe(
      'invalid_request'
    )
    // A later version never carries it.
    await host.call(WORKSPACE, 'save', {
      spec,
      workflowId: WORKFLOW,
      expectedVersion: 1,
      builtIn: 'check-ins',
    })
    expect(calls.at(-1)!.body.payload).toEqual({ workflowId: WORKFLOW, expectedVersion: 1, spec })
  })

  test('each operation carries only its own scope', async () => {
    const { host, calls } = harness()
    await host.call(WORKSPACE, 'list', {})
    await host.call(WORKSPACE, 'get', { workflowId: WORKFLOW })
    await host.call(WORKSPACE, 'approve', { workflowId: WORKFLOW, version: 2, grant: 'unattended' })
    await host.call(WORKSPACE, 'run', { workflowId: WORKFLOW, version: 2 })
    await host.call(WORKSPACE, 'runs', { workflowId: WORKFLOW })
    await host.call(WORKSPACE, 'cancel', { runId: RUN })
    // The first list is the capability probe.
    expect(calls.map((call) => [call.path, call.scopes.join()])).toEqual([
      ['/v1/user-workflows/list', 'user-workflow:read'],
      ['/v1/user-workflows/list', 'user-workflow:read'],
      ['/v1/user-workflows/get', 'user-workflow:read'],
      ['/v1/user-workflows/approve', 'user-workflow:approve'],
      ['/v1/user-workflows/run', 'user-workflow:run'],
      ['/v1/user-workflows/runs/list', 'user-workflow:read'],
      ['/v1/user-workflows/runs/cancel', 'user-workflow:run'],
    ])
    expect(calls[4]!.body.payload).toEqual({ workflowId: WORKFLOW, version: 2, inputs: {} })
    expect(calls[5]!.body.parameters).toEqual({ limit: 100, workflowId: WORKFLOW })
  })

  test('only the running host of the asked workspace answers, and malformed asks never leave', async () => {
    const { host, calls } = harness()
    expect(await refusal(host.call(OTHER_WORKSPACE, 'list', {}))).toBe('pi_device_unavailable')
    expect(await refusal(harness({ running: false }).host.call(WORKSPACE, 'list', {}))).toBe(
      'pi_device_unavailable'
    )
    expect(await refusal(harness({ ready: false }).host.call(WORKSPACE, 'list', {}))).toBe(
      'pi_device_unavailable'
    )
    expect(await refusal(host.call(WORKSPACE, 'get', { workflowId: '../../admin' }))).toBe(
      'invalid_request'
    )
    expect(
      await refusal(
        host.call(WORKSPACE, 'approve', { workflowId: WORKFLOW, version: 1, grant: 'forever' })
      )
    ).toBe('invalid_request')
    expect(await refusal(host.call(WORKSPACE, 'delete', {}))).toBe('invalid_request')
    expect(await refusal(host.call(WORKSPACE, 'toString', {}))).toBe('invalid_request')
    expect(calls).toEqual([])
  })

  test('a host without the routes is unsupported, so the window hides Automations', async () => {
    const { host, calls } = harness({
      answer: () => ({ status: 404, body: { message: 'Not Found' } }),
    })
    expect(await host.call(WORKSPACE, 'available', {})).toEqual({ available: false })
    expect(await refusal(host.call(WORKSPACE, 'list', {}))).toBe('automations_unsupported')
    // The answer is kept for a while rather than asked again on every call.
    expect(calls.length).toBe(1)
  })

  test('a command whose answer was lost is asked again as the same command', async () => {
    let drops = 1
    const { host, calls } = harness({
      drop: (call) => call.path.endsWith('/save') && drops-- > 0,
    })
    await host.call(WORKSPACE, 'save', { spec: { name: 'Nightly', steps: [] } })
    const saves = calls.filter((call) => call.path.endsWith('/save'))
    expect(saves).toHaveLength(2)
    expect(saves[1]!.body).toEqual(saves[0]!.body)

    // Once only: a host that is down is reported at once.
    const down = harness({ drop: (call) => call.path.endsWith('/save') })
    expect(
      await refusal(down.host.call(WORKSPACE, 'save', { spec: { name: 'Nightly', steps: [] } }))
    ).toBe('pi_device_unavailable')
    expect(down.calls.filter((call) => call.path.endsWith('/save'))).toHaveLength(2)
  })

  test('a refusal passes on its diagnostic code only; anything else is unavailable', async () => {
    let status = 409
    let body: (call: HostCall) => unknown = (call) => ({
      requestId: call.body.requestId,
      error: { code: 'USER_WORKFLOW_VERSION_CONFLICT', message: 'secret host detail' },
    })
    const { host, rechecks } = harness({
      answer: (call) =>
        call.body.operation === 'user-workflow.list'
          ? { status: 200, body: { requestId: call.body.requestId, data: { workflows: [] } } }
          : { status, body: body(call) },
    })
    const spec = { name: 'x' }
    expect(await refusal(host.call(WORKSPACE, 'save', { spec }))).toBe(
      'USER_WORKFLOW_VERSION_CONFLICT'
    )
    body = (call) => ({ requestId: call.body.requestId, error: { code: 'not a code <b>' } })
    expect(await refusal(host.call(WORKSPACE, 'save', { spec }))).toBe('pi_device_unavailable')
    status = 503
    body = () => ({ requestId: 'req_someone-else' })
    expect(await refusal(host.call(WORKSPACE, 'save', { spec }))).toBe('pi_device_unavailable')
    expect(rechecks).toEqual(['recheck'])
  })

  test('pause, resume and a step decision carry their own scopes and fields only', async () => {
    const { host, calls } = harness()
    await host.call(WORKSPACE, 'pause', { runId: RUN })
    await host.call(WORKSPACE, 'resume', { runId: RUN })
    await host.call(WORKSPACE, 'decide', {
      runId: RUN,
      stepId: 'review',
      decision: 'reject',
      note: '  not today  ',
      decidedBy: 'svc_someone-else',
    })
    expect(calls.slice(1).map((call) => [call.path, call.scopes.join()])).toEqual([
      ['/v1/user-workflows/runs/pause', 'user-workflow:run'],
      ['/v1/user-workflows/runs/resume', 'user-workflow:run'],
      ['/v1/user-workflows/runs/steps/decide', 'user-workflow:approve'],
    ])
    expect(calls[3]!.body.payload).toEqual({
      runId: RUN,
      stepId: 'review',
      decision: 'reject',
      note: 'not today',
    })
    expect(
      await refusal(
        host.call(WORKSPACE, 'decide', { runId: RUN, stepId: 'Bad Id', decision: 'approve' })
      )
    ).toBe('invalid_request')
    expect(
      await refusal(host.call(WORKSPACE, 'decide', { runId: RUN, stepId: 'a', decision: 'maybe' }))
    ).toBe('invalid_request')
  })

  test('a webhook secret is the shell’s own, sent to the host and handed back once', async () => {
    const { host, calls } = harness({
      answer: (call) => ({
        status: 200,
        body: {
          requestId: call.body.requestId,
          data:
            call.body.operation === 'user-workflow.list'
              ? { workflows: [] }
              : { workflow: { workflowId: WORKFLOW } },
        },
      }),
    })
    const first = (await host.call(WORKSPACE, 'webhook', {
      workflowId: WORKFLOW,
      enabled: true,
      secret: 'chosen-by-the-window',
    })) as Record<string, any>
    const sent = calls.at(-1)!
    expect(sent.path).toBe('/v1/user-workflows/webhook')
    expect(sent.scopes).toEqual(['user-workflow:approve'])
    expect(sent.body.payload.secret).toBe(first.secret)
    expect(first.secret).not.toBe('chosen-by-the-window')
    expect(first.endpoint).toEqual({
      url: 'http://127.0.0.1:3210/v1/user-workflows/webhooks/deliver',
      workspaceId: CP_WORKSPACE,
      signatureHeader: 'x-user-workflow-signature',
    })
    // Rotating is turning it on again: a new secret each time.
    const second = (await host.call(WORKSPACE, 'webhook', {
      workflowId: WORKFLOW,
      enabled: true,
    })) as Record<string, any>
    expect(second.secret).not.toBe(first.secret)
    // Turning it off sends no secret and answers none.
    const off = (await host.call(WORKSPACE, 'webhook', {
      workflowId: WORKFLOW,
      enabled: false,
    })) as Record<string, any>
    expect(calls.at(-1)!.body.payload).toEqual({ workflowId: WORKFLOW, enabled: false })
    expect(off.secret).toBeUndefined()
    expect(await host.call(WORKSPACE, 'endpoint', {})).toEqual(first.endpoint)
  })

  test('step claims and reports are the worker’s lane, never a window operation', async () => {
    const claim = {
      runId: RUN,
      stepId: 'build',
      title: 'Build',
      prompt: 'Run the build',
      attempt: 1,
      inputs: {},
      leaseExpiresAt: '2026-12-16T12:30:00.000Z',
      workflowId: WORKFLOW,
    }
    const { host, calls } = harness({
      answer: (call) => ({
        status: 200,
        body: {
          requestId: call.body.requestId,
          data:
            call.body.operation === 'user-workflow.step.claim'
              ? { claim }
              : call.body.operation === 'user-workflow.list'
                ? { workflows: [] }
                : { run: {} },
        },
      }),
    })
    expect(await refusal(host.call(WORKSPACE, 'claim', {}))).toBe('invalid_request')
    expect(await refusal(host.call(WORKSPACE, 'report', {}))).toBe('invalid_request')
    expect(await host.claim(WORKSPACE)).toEqual(claim)
    await host.report(WORKSPACE, {
      runId: RUN,
      stepId: 'build',
      attempt: 1,
      outcome: 'succeeded',
      outputReference: 'dev-session:abc',
      output: { title: 'Login bug', count: 3 },
    })
    expect(calls.slice(1).map((call) => [call.path, call.scopes.join()])).toEqual([
      ['/v1/user-workflows/steps/claim', 'user-workflow:execute'],
      ['/v1/user-workflows/steps/report', 'user-workflow:execute'],
    ])
    expect(calls[1]!.body.payload).toEqual({})
    expect(calls[2]!.body.payload.outcome).toBe('succeeded')
    // A step's declared output (control-plane#216) reaches the host as the worker reported it.
    expect(calls[2]!.body.payload.output).toEqual({ title: 'Login bug', count: 3 })
  })

  test('a host from before step runs answers the new routes as outdated', async () => {
    const { host } = harness({
      answer: (call) =>
        call.body.operation === 'user-workflow.list'
          ? { status: 200, body: { requestId: call.body.requestId, data: { workflows: [] } } }
          : { status: 404, body: { message: 'Cannot POST' } },
    })
    expect(await refusal(host.call(WORKSPACE, 'pause', { runId: RUN }))).toBe(
      'automations_outdated'
    )
  })

  test('the worker’s controls answer only when the shell has a worker', async () => {
    expect(await refusal(harness().host.call(WORKSPACE, 'worker', {}))).toBe('invalid_request')
    const asked: unknown[] = []
    const { host, calls } = harness({
      worker: () => ({
        status: async (workspaceId) => (asked.push(['status', workspaceId]), { enabled: false }),
        configure: async (workspaceId, input) => (
          asked.push(['configure', workspaceId, input]),
          { enabled: true }
        ),
        checkouts: async (workspaceId) => (
          asked.push(['checkouts', workspaceId]),
          { checkouts: [] }
        ),
      }),
    })
    expect(await host.call(WORKSPACE, 'worker', {})).toEqual({ enabled: false })
    expect(await host.call(WORKSPACE, 'workerSet', { worktreeId: 'w1' })).toEqual({ enabled: true })
    expect(await host.call(WORKSPACE, 'checkouts', {})).toEqual({ checkouts: [] })
    expect(asked).toEqual([
      ['status', WORKSPACE],
      ['configure', WORKSPACE, { worktreeId: 'w1' }],
      ['checkouts', WORKSPACE],
    ])
    expect(calls).toEqual([])
  })
})

describe('deleting an automation (adea#529)', () => {
  test('names the automation and the version shown, with the approver scope only', async () => {
    const { host, calls } = harness()
    await host.call(WORKSPACE, 'delete', { workflowId: WORKFLOW, expectedVersion: 2, force: true })
    const call = calls.at(-1)!
    expect([call.path, call.scopes, call.body.operation]).toEqual([
      '/v1/automations/delete',
      ['user-workflow:approve'],
      'automation.delete',
    ])
    expect(call.body.payload).toEqual({ workflowId: WORKFLOW, expectedVersion: 2 })
  })

  test('a malformed ask never leaves, and an older host reads as outdated', async () => {
    const asked = harness()
    for (const input of [
      { workflowId: WORKFLOW },
      { workflowId: WORKFLOW, expectedVersion: 0 },
      { workflowId: RUN, expectedVersion: 1 },
    ])
      expect(await refusal(asked.host.call(WORKSPACE, 'delete', input))).toBe('invalid_request')
    expect(asked.calls).toEqual([])
    const older = harness({
      answer: (call) =>
        call.path === '/v1/automations/delete'
          ? { status: 404, body: { message: 'Cannot POST' } }
          : { status: 200, body: { requestId: call.body.requestId, data: { workflows: [] } } },
    })
    expect(
      await refusal(
        older.host.call(WORKSPACE, 'delete', { workflowId: WORKFLOW, expectedVersion: 1 })
      )
    ).toBe('automations_outdated')
  })
})

describe('background work on this machine’s Pi host (adea#442)', () => {
  const LEAD = '3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c'
  const OTHER = '4a3b2c1d-0e9f-4a8b-9c7d-6e5f4a3b2c1d'

  test('agents map to stable, distinct host ids; the Adea id never reaches the host', async () => {
    const lead = controlPlaneAgentId(CP_WORKSPACE, LEAD)
    expect(lead).toMatch(/^agt_[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(controlPlaneAgentId(CP_WORKSPACE, LEAD)).toBe(lead)
    expect(controlPlaneAgentId(CP_WORKSPACE, OTHER)).not.toBe(lead)
    expect(controlPlaneAgentId('wsp_01JABCDEF0123456789ABCDEFH', LEAD)).not.toBe(lead)

    const { host, calls } = harness()
    await host.call(WORKSPACE, 'background', { agentId: LEAD, lead: true })
    await host.call(WORKSPACE, 'backgroundSet', {
      agentId: LEAD,
      lead: true,
      state: 'paused',
      expectedRevision: 0,
    })
    const [, read, set] = calls
    expect(read!.path).toBe('/v1/automations/background/get')
    expect(read!.scopes).toEqual(['user-workflow:read'])
    expect(read!.body.parameters).toEqual({ agentId: lead })
    expect(set!.path).toBe('/v1/automations/background/set')
    expect(set!.scopes).toEqual(['user-workflow:approve'])
    expect(set!.body.operation).toBe('automation.background.set')
    expect(set!.body.payload).toEqual({
      agentId: lead,
      lead: true,
      state: 'paused',
      expectedRevision: 0,
    })
    expect(JSON.stringify(calls)).not.toContain(LEAD)
  })

  test('malformed asks never leave, and an older host reads as outdated', async () => {
    const { host, calls } = harness({
      answer: (call) =>
        call.path.startsWith('/v1/automations/background')
          ? { status: 404 }
          : {
              status: 200,
              body: { requestId: call.body.requestId, data: { workflows: [] } },
            },
    })
    for (const input of [
      { agentId: LEAD },
      { agentId: 'not an id!', lead: true },
      { agentId: LEAD, lead: true, state: 'stopped', expectedRevision: 0 },
      { agentId: LEAD, lead: true, state: 'paused', expectedRevision: -1 },
    ])
      expect(await refusal(host.call(WORKSPACE, 'backgroundSet', input))).toBe('invalid_request')
    expect(calls).toHaveLength(0)
    expect(await refusal(host.call(WORKSPACE, 'background', { agentId: LEAD, lead: true }))).toBe(
      'automations_outdated'
    )
  })
})

describe('what the step worker asks the host (adea#446)', () => {
  const answering = (data: unknown) =>
    harness({
      answer: (call) => ({ status: 200, body: { requestId: call.body.requestId, data } }),
    }).host

  test('whose automation it is: a built-in’s name, undefined for the person’s own, else a refusal', async () => {
    const named = (extra: Record<string, unknown>) =>
      answering({ workflow: { workflowId: WORKFLOW, ...extra } }).builtIn(WORKSPACE, WORKFLOW)
    expect(await named({ origin: 'built-in', builtIn: 'morning-brief' })).toBe('morning-brief')
    expect(await named({ origin: 'built-in' })).toBe('unknown')
    expect(await named({ builtIn: 7 })).toBe('unknown')
    expect(await named({})).toBeUndefined()
    expect(await refusal(named({ workflowId: 'uwf_other' }))).toBe('corrupt_state')
    expect(await refusal(answering({}).builtIn(WORKSPACE, WORKFLOW))).toBe('corrupt_state')
    expect(await refusal(answering({}).builtIn(WORKSPACE, 'nope'))).toBe('invalid_request')
  })

  test('a run’s state and steps; a run the host does not list is a refusal, never an empty run', async () => {
    const steps = [{ stepId: 'brief', failureCode: 'STEP_AGENT_CANCELLED' }]
    expect(
      await answering({ runs: [{ runId: RUN, state: 'running', steps }] }).readRun(
        WORKSPACE,
        WORKFLOW,
        RUN
      )
    ).toEqual({ state: 'running', steps })
    expect(await refusal(answering({ runs: [] }).readRun(WORKSPACE, WORKFLOW, RUN))).toBe(
      'corrupt_state'
    )
  })

  test('cancelling takes only the run scope', async () => {
    const { host, calls } = harness()
    await host.cancelRun(WORKSPACE, RUN)
    expect(calls.at(-1)).toMatchObject({
      path: '/v1/user-workflows/runs/cancel',
      scopes: ['user-workflow:run'],
      body: { payload: { runId: RUN } },
    })
  })
})
