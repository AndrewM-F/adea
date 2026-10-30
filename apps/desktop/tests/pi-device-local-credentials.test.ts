// Keys for this machine's Pi host: the shell answers those cloud connection calls itself against
// the loopback host, so the key never reaches the cloud, and every other call still goes there.
import { describe, expect, test } from 'bun:test'
import { createHash, createPublicKey, verify } from 'node:crypto'

import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import {
  PI_DEVICE_LOCAL_KEY_ID,
  handlePiDeviceCredentialRequest,
  type PiDeviceLocalHost,
} from '../shell/src/pi-device/local-credentials'
import type { PiDevicePairing } from '../shell/src/pi-device/pairing'

const WORKSPACE = '0b5c1f7e-2d3a-4b6c-8d9e-0f1a2b3c4d5e'
const OTHER_WORKSPACE = '1c6d2a8f-3e4b-4c7d-9e0f-1a2b3c4d5e6f'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const HELD = 'crd_01JABCDEF0123456789ABCDEFG'
const ELSEWHERE = 'crd_01JABCDEF0123456789ABCDEFH'
const SECRET = 'sk-test-0123456789abcdef'
const TRUST_ISSUER = 'https://octy.ink'
const session = { sessionId: 'dss_1', credential: 'desktop-credential-1' }
const identity = derivePiDeviceIdentity(Buffer.alloc(32, 9))
const pairing: PiDevicePairing = {
  runtimeNodeId: '6f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a',
  runtimeNodeRefId: 'rnr_01JABCDEF0123456789ABCDEFG',
  assertionIssuer: 'https://runtime-nodes.adea.invalid/rnr_01JABCDEF0123456789ABCDEFG',
  keyId: '7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
  controlPlaneWorkspaceId: CP_WORKSPACE,
  serviceTrust: { issuer: TRUST_ISSUER, keyId: 'adea-1', publicKey: 'A'.repeat(43) },
}
const local: PiDeviceLocalHost = {
  workspaceId: WORKSPACE,
  hostOrigin: 'http://127.0.0.1:3210',
  pairing,
  identity,
}

const record = (credentialId: string, extra: Record<string, unknown> = {}) => ({
  workspaceId: CP_WORKSPACE,
  credentialId,
  provider: 'openai',
  connectorRef: 'openai:default',
  revision: 1,
  createdAt: '2026-10-30T15:00:00.000Z',
  status: 'active',
  ...extra,
})

function harness(
  options: { canManage?: boolean; held?: string[]; cloudCursor?: string; running?: boolean } = {}
) {
  const cloudCalls: Request[] = []
  const cloudBodies: string[] = []
  const hostCalls: Array<{ path: string; headers: Headers; body: Record<string, any> }> = []
  const held = options.held ?? [HELD]
  const cloud = async (request: Request) => {
    cloudCalls.push(request)
    cloudBodies.push(request.method === 'GET' ? '' : await request.text())
    if (request.method === 'GET')
      return Response.json({
        canManage: options.canManage ?? true,
        connections: [record('crd_01JABCDEF0123456789CLOUD0', { provider: 'github' })],
        ...(options.cloudCursor ? { nextCursor: options.cloudCursor } : {}),
      })
    return Response.json({ forwarded: true }, { status: 201 })
  }
  const fetchImpl = (async (url: URL | string, init?: RequestInit) => {
    const path = new URL(url).pathname
    const body = JSON.parse(String(init?.body))
    hostCalls.push({ path, headers: new Headers(init?.headers), body })
    const answer = (data: unknown) =>
      Response.json({ requestId: body.requestId, correlation: body.correlation, data })
    if (path === '/v1/credentials/list')
      return answer({ credentials: held.map((id) => record(id)) })
    // The host echoing the secret back must never reach the window.
    return answer({ credential: { ...record(HELD), secret: SECRET, revision: 2 } })
  }) as typeof fetch
  const context = {
    host: () => (options.running === false ? undefined : local),
    session: () => session,
    cloud,
    fetchImpl,
  }
  return { context, cloudCalls, cloudBodies, hostCalls }
}

const request = (path: string, init: RequestInit & { auth?: boolean } = {}) =>
  new Request(`http://127.0.0.1:5199${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(init.auth === false
        ? {}
        : {
            authorization: `Desktop ${session.credential}`,
            'x-adea-desktop-session': session.sessionId,
          }),
    },
  })

const create = (provider = 'openai', extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    provider,
    connectorRef: `${provider}:default`,
    idempotencyKey: 'create-key-0123456789',
    secret: SECRET,
    ...extra,
  })

function claims(token: string) {
  const [header, payload, signature] = token.split('.')
  const signed = verify(
    null,
    Buffer.from(`${header}.${payload}`),
    createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: identity.localServicePublicKey },
      format: 'jwk',
    }),
    Buffer.from(signature!, 'base64url')
  )
  return {
    signed,
    header: JSON.parse(Buffer.from(header!, 'base64url').toString()),
    claims: JSON.parse(Buffer.from(payload!, 'base64url').toString()),
  }
}

describe('Pi device keys stay on the machine', () => {
  test('an OpenAI key goes to the loopback host only, signed by the local key', async () => {
    const h = harness()
    const response = await handlePiDeviceCredentialRequest(
      request(`/api/workspaces/${WORKSPACE}/cloud-connections`, { method: 'POST', body: create() }),
      h.context
    )
    expect(response?.status).toBe(201)
    const text = await response!.text()
    expect(text).not.toContain(SECRET)
    expect(JSON.parse(text).connection).toEqual({
      connectorRef: 'openai:default',
      createdAt: '2026-10-30T15:00:00.000Z',
      credentialId: HELD,
      provider: 'openai',
      revision: 2,
      status: 'active',
    })
    // The cloud saw only the metadata read that decides who may manage connections.
    expect(h.cloudCalls.map((call) => call.method)).toEqual(['GET'])
    expect(h.cloudBodies.join('')).not.toContain(SECRET)
    expect(new URL(h.cloudCalls[0]!.url).pathname).toBe(
      `/api/workspaces/${WORKSPACE}/cloud-connections`
    )

    const [call] = h.hostCalls
    expect(call!.path).toBe('/v1/credentials/create')
    expect(call!.body.payload.secret).toBe(SECRET)
    expect(call!.body.workspaceId).toBe(CP_WORKSPACE)
    expect(call!.body.payloadHash).toBe(
      createHash('sha256')
        .update('{"connectorRef":"openai:default","provider":"openai"}')
        .digest('hex')
    )
    expect(call!.body.idempotencyKey).toBe('cloud-connection-create:create-key-0123456789')
    const token = call!.headers.get('authorization')!.replace(/^Bearer /, '')
    const parsed = claims(token)
    expect(parsed.signed).toBe(true)
    expect(parsed.header.kid).toBe(PI_DEVICE_LOCAL_KEY_ID)
    expect(parsed.claims).toMatchObject({
      audience: 'control-plane',
      issuer: TRUST_ISSUER,
      keyId: PI_DEVICE_LOCAL_KEY_ID,
      principalId: 'svc_agent-hq',
      scopes: ['credential:write'],
      workspaceIds: [CP_WORKSPACE],
    })
    expect(Date.parse(parsed.claims.expiresAt) - Date.parse(parsed.claims.issuedAt)).toBe(60_000)
  })

  test('other providers, other workspaces and a stopped host all go to the cloud', async () => {
    const other = harness()
    const forwarded = await handlePiDeviceCredentialRequest(
      request(`/api/workspaces/${WORKSPACE}/cloud-connections`, {
        method: 'POST',
        body: create('github'),
      }),
      other.context
    )
    expect(await forwarded!.json()).toEqual({ forwarded: true })
    expect(other.cloudBodies).toEqual([create('github')])
    expect(other.hostCalls).toEqual([])

    const elsewhere = harness()
    expect(
      await handlePiDeviceCredentialRequest(
        request(`/api/workspaces/${OTHER_WORKSPACE}/cloud-connections`, {
          method: 'POST',
          body: create(),
        }),
        elsewhere.context
      )
    ).toBeUndefined()
    const stopped = harness({ running: false })
    expect(
      await handlePiDeviceCredentialRequest(
        request(`/api/workspaces/${WORKSPACE}/cloud-connections`, {
          method: 'POST',
          body: create(),
        }),
        stopped.context
      )
    ).toBeUndefined()
    expect(
      await handlePiDeviceCredentialRequest(
        request(`/api/workspaces/${WORKSPACE}/skills`, { method: 'POST', body: '{}' }),
        harness().context
      )
    ).toBeUndefined()
  })

  test('a caller without this machine session, or not allowed to manage, never reaches the host', async () => {
    const anonymous = harness()
    const refused = await handlePiDeviceCredentialRequest(
      request(`/api/workspaces/${WORKSPACE}/cloud-connections`, {
        method: 'POST',
        body: create(),
        auth: false,
      }),
      anonymous.context
    )
    expect(refused?.status).toBe(401)
    expect(anonymous.cloudCalls).toEqual([])
    expect(anonymous.hostCalls).toEqual([])

    const member = harness({ canManage: false })
    const forbidden = await handlePiDeviceCredentialRequest(
      request(`/api/workspaces/${WORKSPACE}/cloud-connections`, { method: 'POST', body: create() }),
      member.context
    )
    expect(forbidden?.status).toBe(403)
    expect(member.hostCalls).toEqual([])

    const malformed = harness()
    const invalid = await handlePiDeviceCredentialRequest(
      request(`/api/workspaces/${WORKSPACE}/cloud-connections`, {
        method: 'POST',
        body: create('openai', { secret: 'short' }),
      }),
      malformed.context
    )
    expect(invalid?.status).toBe(400)
    expect(malformed.cloudCalls).toEqual([])

    const large = harness()
    const tooLarge = await handlePiDeviceCredentialRequest(
      request(`/api/workspaces/${WORKSPACE}/cloud-connections`, {
        method: 'POST',
        body: create('openai', { secret: 'x'.repeat(200_000) }),
      }),
      large.context
    )
    expect(tooLarge?.status).toBe(413)
    expect(large.cloudCalls).toEqual([])
    expect(large.hostCalls).toEqual([])
  })

  test('rotation and revocation stay with the vault that holds the key', async () => {
    const h = harness()
    const rotate = JSON.stringify({
      expectedRevision: 1,
      idempotencyKey: 'rotate-key-0123456789',
      secret: SECRET,
    })
    const rotated = await handlePiDeviceCredentialRequest(
      request(`/api/workspaces/${WORKSPACE}/cloud-connections/${HELD}/rotate`, {
        method: 'POST',
        body: rotate,
      }),
      h.context
    )
    expect(rotated?.status).toBe(200)
    expect(await rotated!.text()).not.toContain(SECRET)
    expect(h.hostCalls.map((call) => call.path)).toEqual([
      '/v1/credentials/list',
      '/v1/credentials/rotate',
    ])
    expect(h.hostCalls[1]!.body.payload).toEqual({
      credentialId: HELD,
      expectedRevision: 1,
      secret: SECRET,
    })
    expect(h.cloudBodies.join('')).not.toContain(SECRET)

    const revoked = await handlePiDeviceCredentialRequest(
      request(`/api/workspaces/${WORKSPACE}/cloud-connections/${HELD}/revoke`, {
        method: 'POST',
        body: JSON.stringify({ idempotencyKey: 'revoke-key-0123456789' }),
      }),
      h.context
    )
    expect(revoked?.status).toBe(200)
    expect(h.hostCalls.at(-1)!.path).toBe('/v1/credentials/revoke')
    expect(h.hostCalls.at(-1)!.body.payload).toEqual({ credentialId: HELD })

    // A key the host does not hold is the cloud's, body intact.
    const cloudKey = harness()
    const forwarded = await handlePiDeviceCredentialRequest(
      request(`/api/workspaces/${WORKSPACE}/cloud-connections/${ELSEWHERE}/rotate`, {
        method: 'POST',
        body: rotate,
      }),
      cloudKey.context
    )
    expect(await forwarded!.json()).toEqual({ forwarded: true })
    expect(cloudKey.cloudBodies).toEqual([rotate])
    expect(cloudKey.hostCalls.map((call) => call.path)).toEqual(['/v1/credentials/list'])
  })

  test('listing adds this machine keys after the cloud last page only', async () => {
    const last = harness()
    const listed = await handlePiDeviceCredentialRequest(
      request(`/api/workspaces/${WORKSPACE}/cloud-connections`, { method: 'GET' }),
      last.context
    )
    const body = await listed!.json()
    expect(body.canManage).toBe(true)
    expect(body.connections.map((value: { credentialId: string }) => value.credentialId)).toEqual([
      'crd_01JABCDEF0123456789CLOUD0',
      HELD,
    ])
    expect(last.hostCalls[0]!.headers.get('authorization')).toStartWith('Bearer ')
    expect(claims(last.hostCalls[0]!.headers.get('authorization')!.slice(7)).claims.scopes).toEqual(
      ['credential:read']
    )

    const paged = harness({ cloudCursor: 'next-page' })
    const first = await handlePiDeviceCredentialRequest(
      request(`/api/workspaces/${WORKSPACE}/cloud-connections`, { method: 'GET' }),
      paged.context
    )
    expect((await first!.json()).connections).toHaveLength(1)
    expect(paged.hostCalls).toEqual([])
  })
})
