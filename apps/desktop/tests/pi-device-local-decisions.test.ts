// Launch decisions: the shell resolves them against this machine's Pi host, never the cloud, as a
// principal and workspace it names itself, with a decision:resolve-only assertion.
import { describe, expect, test } from 'bun:test'
import { createPublicKey, verify } from 'node:crypto'

import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import {
  PI_DEVICE_LOCAL_KEY_ID,
  type PiDeviceLocalHost,
} from '../shell/src/pi-device/local-credentials'
import { handlePiDeviceDecisionRequest } from '../shell/src/pi-device/local-decisions'
import type { PiDevicePairing } from '../shell/src/pi-device/pairing'

const WORKSPACE = '0b5c1f7e-2d3a-4b6c-8d9e-0f1a2b3c4d5e'
const OTHER_WORKSPACE = '1c6d2a8f-3e4b-4c7d-9e0f-1a2b3c4d5e6f'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const session = { sessionId: 'dss_1', credential: 'desktop-credential-1' }
const identity = derivePiDeviceIdentity(Buffer.alloc(32, 9))
const pairing: PiDevicePairing = {
  runtimeNodeId: '6f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a',
  runtimeNodeRefId: 'rnr_01JABCDEF0123456789ABCDEFG',
  assertionIssuer: 'https://runtime-nodes.adea.invalid/rnr_01JABCDEF0123456789ABCDEFG',
  keyId: '7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
  controlPlaneWorkspaceId: CP_WORKSPACE,
}
const ROUTE = `/api/workspaces/${WORKSPACE}/decisions/resolve`
const REQUEST = 'req_01K9Z4M2Q8W6T3N5R7V1X0B2CD'
const TRACE = 'trc_01K9Z4M2Q8W6T3N5R7V1X0B2CD'
const envelope = (overrides: Record<string, unknown> = {}) => ({
  caller: { servicePrincipalId: 'svc_someone-else' },
  contractVersion: { major: 9, minor: 9 },
  requestId: REQUEST,
  workspaceId: 'workspace-in-the-window',
  projectId: 'adea-project',
  correlation: { traceId: TRACE },
  operation: 'decision.resolve',
  requestedAt: '2026-11-01T00:00:00.000Z',
  parameters: { objective: 'Fix the failing test', mode: 'auto' },
  ...overrides,
})
const resolution = { resolutionDigest: 'sha256:abc', mode: 'auto' }

function harness(
  options: {
    ready?: boolean
    running?: boolean
    hostDown?: boolean
    hostStatus?: number
    hostBody?: (request: Record<string, any>) => unknown
  } = {}
) {
  const rechecks: string[] = []
  const hostCalls: Array<{ path: string; headers: Headers; body: Record<string, any> }> = []
  const cloudCalls: Request[] = []
  const local: PiDeviceLocalHost = {
    workspaceId: WORKSPACE,
    hostOrigin: 'http://127.0.0.1:3210',
    pairing,
    identity,
    ready: () => options.ready ?? true,
    recheck: () => rechecks.push('recheck'),
  }
  const fetchImpl = (async (url: URL | string, init?: RequestInit) => {
    if (options.hostDown) throw new Error('connection refused')
    const body = JSON.parse(String(init?.body))
    hostCalls.push({ path: new URL(url).pathname, headers: new Headers(init?.headers), body })
    const payload = options.hostBody
      ? options.hostBody(body)
      : { requestId: body.requestId, correlation: body.correlation, data: resolution }
    return Response.json(payload, { status: options.hostStatus ?? 200 })
  }) as typeof fetch
  const context = {
    host: () => (options.running === false ? undefined : local),
    session: () => session,
    cloud: async (request: Request) => {
      cloudCalls.push(request)
      return new Response(null, { status: 200 })
    },
    fetchImpl,
  }
  return { context, hostCalls, cloudCalls, rechecks }
}

const post = (body: unknown, init: { path?: string; auth?: boolean; method?: string } = {}) =>
  new Request(`http://127.0.0.1:5199${init.path ?? ROUTE}`, {
    method: init.method ?? 'POST',
    headers: {
      'content-type': 'application/json',
      ...(init.auth === false
        ? {}
        : {
            authorization: `Desktop ${session.credential}`,
            'x-adea-desktop-session': session.sessionId,
          }),
    },
    ...(init.method === 'GET'
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  })

function claims(token: string) {
  const [header, payload, signature] = token.split('.')
  return {
    signed: verify(
      null,
      Buffer.from(`${header}.${payload}`),
      createPublicKey({
        key: { kty: 'OKP', crv: 'Ed25519', x: identity.localServicePublicKey },
        format: 'jwk',
      }),
      Buffer.from(signature!, 'base64url')
    ),
    header: JSON.parse(Buffer.from(header!, 'base64url').toString()),
    claims: JSON.parse(Buffer.from(payload!, 'base64url').toString()),
  }
}

describe('launch decisions on this machine', () => {
  test('a call over the shell bridge needs no session, a proxy request still does', async () => {
    const { context, hostCalls } = harness()
    const owner = await handlePiDeviceDecisionRequest(post(envelope(), { auth: false }), {
      ...context,
      localOwner: true,
      session: () => undefined,
    })
    expect(owner?.status).toBe(200)
    expect(hostCalls).toHaveLength(1)
    const proxied = await handlePiDeviceDecisionRequest(post(envelope(), { auth: false }), {
      ...context,
      session: () => undefined,
    })
    expect(proxied?.status).toBe(401)
    expect(hostCalls).toHaveLength(1)
  })

  test('resolves through the Pi host as the shell names it, with a decision-only credential', async () => {
    const { context, hostCalls, cloudCalls } = harness()
    const response = await handlePiDeviceDecisionRequest(post(envelope()), context)
    expect(response?.status).toBe(200)
    expect(await response!.json()).toEqual({
      requestId: REQUEST,
      data: resolution,
    })
    expect(cloudCalls).toEqual([])
    expect(hostCalls).toHaveLength(1)
    const call = hostCalls[0]!
    expect(call.path).toBe('/v1/decisions/resolve')
    // The window's caller, workspace and project never reach the Control Plane.
    expect(call.body.caller).toEqual({ servicePrincipalId: 'svc_agent-hq' })
    expect(call.body.workspaceId).toBe(CP_WORKSPACE)
    expect(call.body.contractVersion).toEqual({ major: 4, minor: 0 })
    expect('projectId' in call.body).toBe(false)
    expect(call.body.parameters).toEqual({ objective: 'Fix the failing test', mode: 'auto' })
    const token = call.headers.get('authorization')!.replace('Bearer ', '')
    const { signed, header, claims: assertion } = claims(token)
    expect(signed).toBe(true)
    expect(header.kid).toBe(PI_DEVICE_LOCAL_KEY_ID)
    expect(assertion.scopes).toEqual(['decision:resolve'])
    expect(assertion.workspaceIds).toEqual([CP_WORKSPACE])
  })

  test('cuts a long objective to what the Control Plane accepts and passes the rest as is', async () => {
    const { context, hostCalls } = harness()
    await handlePiDeviceDecisionRequest(
      post(envelope({ parameters: { objective: 'x'.repeat(5000), mode: 'auto' } })),
      context
    )
    expect(hostCalls[0]!.body.parameters.objective).toHaveLength(4096)
    expect(hostCalls[0]!.body.parameters.mode).toBe('auto')
  })

  test('a denial reaches the composer as its diagnostic code and nothing else', async () => {
    const { context } = harness({
      hostStatus: 422,
      hostBody: (request) => ({
        requestId: request.requestId,
        error: { code: 'AUTO_MODE_EXPLICIT_PIN', message: 'internal detail', trace: 'x' },
      }),
    })
    const response = await handlePiDeviceDecisionRequest(post(envelope()), context)
    expect(response?.status).toBe(422)
    expect(await response!.json()).toEqual({
      requestId: REQUEST,
      error: { code: 'AUTO_MODE_EXPLICIT_PIN' },
    })
  })

  test('every other host answer is unavailable and the host is rechecked after a failure', async () => {
    for (const options of [
      {
        hostStatus: 500,
        hostBody: (r: Record<string, any>) => ({ requestId: r.requestId, error: { code: 'BOOM' } }),
      },
      {
        hostStatus: 422,
        hostBody: (r: Record<string, any>) => ({
          requestId: r.requestId,
          error: { code: 'not a code' },
        }),
      },
      { hostBody: () => ({ requestId: 'req_other', data: resolution }) },
      { hostBody: (r: Record<string, any>) => ({ requestId: r.requestId, data: 'text' }) },
      { hostDown: true },
    ]) {
      const { context, rechecks } = harness(options)
      const response = await handlePiDeviceDecisionRequest(post(envelope()), context)
      expect(response?.status).toBe(503)
      expect(await response!.json()).toMatchObject({ code: 'pi_device_unavailable' })
      if (options.hostDown || options.hostStatus === 500) expect(rechecks).toEqual(['recheck'])
    }
  })

  test('refuses what is not this machine, this workspace or a decision request', async () => {
    const cases: Array<[Request, number]> = [
      [post(envelope(), { auth: false }), 401],
      [post(envelope(), { method: 'GET' }), 405],
      [post(envelope({ operation: 'credential.create' })), 400],
      [post(envelope({ parameters: 'nope' })), 400],
      [post(envelope({ requestId: 'req_short' })), 400],
      [post(envelope({ correlation: { traceId: 'trace' } })), 400],
      [post('{not json'), 400],
      [post(envelope(), { path: `/api/workspaces/${OTHER_WORKSPACE}/decisions/resolve` }), 503],
    ]
    for (const [request, status] of cases) {
      const { context, hostCalls } = harness()
      const response = await handlePiDeviceDecisionRequest(request, context)
      expect(response?.status).toBe(status)
      expect(hostCalls).toEqual([])
    }
    expect(
      await handlePiDeviceDecisionRequest(
        post(envelope(), { path: '/api/other' }),
        harness().context
      )
    ).toBeUndefined()
  })

  test('no running or ready host is unavailable, never forwarded to the cloud', async () => {
    for (const options of [{ running: false }, { ready: false }]) {
      const { context, hostCalls, cloudCalls } = harness(options)
      const response = await handlePiDeviceDecisionRequest(post(envelope()), context)
      expect(response?.status).toBe(503)
      expect(hostCalls).toEqual([])
      expect(cloudCalls).toEqual([])
    }
  })
})
