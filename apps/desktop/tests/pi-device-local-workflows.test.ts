// User-authored workflows: the shell asks this machine's Pi host only, as a principal, workspace
// and scope it names itself, builds the command envelope (ids and payload hash) itself, and hands
// the window a diagnostic code for any refusal. A host without the routes reads as unsupported.
import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'

import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import type { PiDeviceLocalHost } from '../shell/src/pi-device/local-credentials'
import { createUserWorkflowsHost } from '../shell/src/pi-device/local-workflows'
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
    const answer = options.answer?.(call) ?? {
      status: 200,
      body: { requestId: body.requestId, data: { workflows: [], ok: true } },
    }
    return Response.json(answer.body ?? {}, { status: answer.status })
  }) as typeof fetch
  const host = createUserWorkflowsHost({
    host: () => (options.running === false ? undefined : local),
    fetchImpl,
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

describe('user workflows on this machine’s Pi host', () => {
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

  test('a host without the routes is unsupported, so the window hides Workflows', async () => {
    const { host, calls } = harness({
      answer: () => ({ status: 404, body: { message: 'Not Found' } }),
    })
    expect(await host.call(WORKSPACE, 'available', {})).toEqual({ available: false })
    expect(await refusal(host.call(WORKSPACE, 'list', {}))).toBe('user_workflows_unsupported')
    // The answer is kept for a while rather than asked again on every call.
    expect(calls.length).toBe(1)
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
})
