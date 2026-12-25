// Provider keys: the shell answers every provider key call itself, against the loopback host, so a
// key never reaches the cloud; one the host cannot take is refused.
import { describe, expect, test } from 'bun:test'
import { createHash, createPublicKey, verify } from 'node:crypto'

import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import {
  boundedText,
  MAX_BODY_BYTES,
  PI_DEVICE_LOCAL_KEY_ID,
  handlePiDeviceCredentialRequest,
  type PiDeviceLocalHost,
} from '../shell/src/pi-device/local-credentials'
import type { OctySpendCapUsd } from '../../../packages/types/src/octy-spend-cap'
import type { PiDevicePairing } from '../shell/src/pi-device/pairing'

const WORKSPACE = '0b5c1f7e-2d3a-4b6c-8d9e-0f1a2b3c4d5e'
const OTHER_WORKSPACE = '1c6d2a8f-3e4b-4c7d-9e0f-1a2b3c4d5e6f'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const HELD = 'crd_01JABCDEF0123456789ABCDEFG'
const SECRET = 'sk-test-0123456789abcdef'
const session = { sessionId: 'dss_1', credential: 'desktop-credential-1' }
const identity = derivePiDeviceIdentity(Buffer.alloc(32, 9))
const pairing: PiDevicePairing = {
  runtimeNodeId: '6f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a',
  runtimeNodeRefId: 'rnr_01JABCDEF0123456789ABCDEFG',
  assertionIssuer: 'https://runtime-nodes.adea.invalid/rnr_01JABCDEF0123456789ABCDEFG',
  keyId: '7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
  controlPlaneWorkspaceId: CP_WORKSPACE,
}
const localHost = (ready = true, rechecks: string[] = []): PiDeviceLocalHost => ({
  workspaceId: WORKSPACE,
  hostOrigin: 'http://127.0.0.1:3210',
  pairing,
  identity,
  ready: () => ready,
  recheck: () => rechecks.push('recheck'),
})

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
  options: {
    manager?: boolean
    /** A plain member in a group, who may pair a machine of their own. */
    groupMember?: boolean
    /** The signing key of the one machine Adea lists for them. */
    listedKey?: string | null
    running?: boolean
    cloudStatus?: number
    ready?: boolean
    hostDown?: boolean
  } = {}
) {
  const rechecks: string[] = []
  const local = localHost(options.ready ?? true, rechecks)
  const cloudCalls: Request[] = []
  const hostCalls: Array<{ path: string; headers: Headers; body: Record<string, any> }> = []
  const cloud = async (request: Request) => {
    cloudCalls.push(request)
    const status =
      options.cloudStatus ??
      (options.manager === false &&
      !(options.groupMember && new URL(request.url).pathname.endsWith('/runtime-nodes'))
        ? 404
        : 200)
    if (options.groupMember && status === 200) {
      const publicKey =
        options.listedKey === undefined ? identity.signingPublicKey : options.listedKey
      const keys = [{ role: 'signing', publicKey, retiredAt: null }]
      return Response.json({ nodes: publicKey ? [{ pairingState: 'paired', keys }] : [] })
    }
    return Response.json(status === 200 ? { invitations: [] } : { code: 'x' }, { status })
  }
  const fetchImpl = (async (url: URL | string, init?: RequestInit) => {
    const path = new URL(url).pathname
    if (options.hostDown) throw new Error('connection refused')
    const body = JSON.parse(String(init?.body))
    hostCalls.push({ path, headers: new Headers(init?.headers), body })
    const answer = (data: unknown) =>
      Response.json({ requestId: body.requestId, correlation: body.correlation, data })
    if (path === '/v1/credentials/list') return answer({ credentials: [record(HELD)] })
    // The host echoing the secret back must never reach the window.
    return answer({ credential: { ...record(HELD), secret: SECRET, revision: 2 } })
  }) as typeof fetch
  const context = {
    host: () => (options.running === false ? undefined : local),
    session: () => session,
    cloud,
    fetchImpl,
  }
  return { context, cloudCalls, hostCalls, rechecks }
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

const KEYS = `/api/workspaces/${WORKSPACE}/provider-keys`
const rotateBody = JSON.stringify({
  expectedRevision: 1,
  idempotencyKey: 'rotate-key-0123456789',
  secret: SECRET,
})
const revokeBody = JSON.stringify({ idempotencyKey: 'revoke-key-0123456789' })

/** The only cloud call the shell makes: who may manage the workspace, never a key. */
function expectOnlyManagerCheck(calls: Request[]) {
  for (const call of calls) {
    expect(call.method).toBe('GET')
    expect([
      `/api/v1/workspaces/${WORKSPACE}/invitations`,
      `/api/v1/workspaces/${WORKSPACE}/runtime-nodes`,
    ]).toContain(new URL(call.url).pathname)
  }
}

describe('provider keys stay on the machine', () => {
  test('an OpenAI key goes to the loopback host only, signed by the local key', async () => {
    const h = harness()
    const response = await handlePiDeviceCredentialRequest(
      request(KEYS, { method: 'POST', body: create() }),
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
    expect(h.cloudCalls).toHaveLength(1)
    expectOnlyManagerCheck(h.cloudCalls)
    expect(h.cloudCalls[0]!.headers.get('authorization')).toBe(`Desktop ${session.credential}`)

    const [call] = h.hostCalls
    expect(call!.path).toBe('/v1/credentials/create')
    expect(call!.body.payload.secret).toBe(SECRET)
    expect(call!.body.contractVersion).toEqual({ major: 4, minor: 0 })
    expect(call!.body.workspaceId).toBe(CP_WORKSPACE)
    expect(call!.body.payloadHash).toBe(
      createHash('sha256')
        .update('{"connectorRef":"connector:openai","provider":"openai"}')
        .digest('hex')
    )
    expect(call!.body.idempotencyKey).toBe('provider-key-create:create-key-0123456789')
    const token = call!.headers.get('authorization')!.replace(/^Bearer /, '')
    const parsed = claims(token)
    expect(parsed.signed).toBe(true)
    expect(parsed.header.kid).toBe(PI_DEVICE_LOCAL_KEY_ID)
    expect(parsed.claims).toMatchObject({
      audience: 'control-plane',
      // Signed with the origin-only issuer the host is configured with.
      issuer: new URL(pairing.assertionIssuer).origin + '/',
      keyId: PI_DEVICE_LOCAL_KEY_ID,
      principalId: 'svc_agent-hq',
      scopes: ['credential:write'],
      workspaceIds: [CP_WORKSPACE],
    })
    expect(Date.parse(parsed.claims.expiresAt) - Date.parse(parsed.claims.issuedAt)).toBe(60_000)
  })

  test('nobody names the connector: a sent connector reference is refused, Anthropic is taken', async () => {
    const h = harness()
    const named = await handlePiDeviceCredentialRequest(
      request(KEYS, { method: 'POST', body: create('openai', { connectorRef: 'mine' }) }),
      h.context
    )
    expect(named?.status).toBe(400)
    expect(h.hostCalls).toHaveLength(0)
    const anthropic = await handlePiDeviceCredentialRequest(
      request(KEYS, { method: 'POST', body: create('anthropic') }),
      h.context
    )
    expect(anthropic?.status).toBe(201)
    expect(h.hostCalls[0]!.body.payload.connectorRef).toBe('connector:anthropic')
  })

  test('a second key of a provider is told apart by its name; a name that is not a slug is refused', async () => {
    const h = harness()
    const work = await handlePiDeviceCredentialRequest(
      request(KEYS, { method: 'POST', body: create('openai', { name: 'Work' }) }),
      h.context
    )
    expect(work?.status).toBe(201)
    expect(h.hostCalls[0]!.body.payload.connectorRef).toBe('connector:openai:work')
    for (const name of ['', 'two words', '-x', 'x'.repeat(41), 7]) {
      const refused = await handlePiDeviceCredentialRequest(
        request(KEYS, { method: 'POST', body: create('openai', { name }) }),
        h.context
      )
      expect(refused?.status).toBe(400)
    }
    expect(h.hostCalls).toHaveLength(1)
  })

  test('a key the host cannot take is refused, never sent anywhere', async () => {
    // Providers the pinned host cannot use, whether or not a host runs for the workspace.
    for (const provider of ['amazon-bedrock', 'github']) {
      for (const running of [true, false]) {
        const h = harness({ running })
        const refused = await handlePiDeviceCredentialRequest(
          request(KEYS, { method: 'POST', body: create(provider) }),
          h.context
        )
        expect(refused?.status).toBe(422)
        const text = await refused!.text()
        expect(JSON.parse(text).code).toBe('provider_not_supported_on_device')
        expect(text).not.toContain(SECRET)
        expect(h.cloudCalls).toEqual([])
        expect(h.hostCalls).toEqual([])
      }
    }

    // No host for the workspace: another workspace, or the host stopped. Every call is refused.
    for (const [path, running] of [
      [`/api/workspaces/${OTHER_WORKSPACE}/provider-keys`, true],
      [KEYS, false],
    ] as const) {
      for (const init of [
        { method: 'GET' },
        { method: 'POST', body: create() },
        { method: 'POST', body: rotateBody, suffix: `/${HELD}/rotate` },
        { method: 'POST', body: revokeBody, suffix: `/${HELD}/revoke` },
      ]) {
        const h = harness({ running })
        const { suffix = '', ...rest } = init as RequestInit & { suffix?: string }
        const refused = await handlePiDeviceCredentialRequest(
          request(`${path}${suffix}`, rest),
          h.context
        )
        expect(refused?.status).toBe(503)
        const body = await refused!.json()
        expect(body.code).toBe('pi_device_unavailable')
        // A host that serves another workspace says so, rather than "not running".
        if (running) expect(body.reason).toBe('host_other_workspace')
        expect(h.cloudCalls).toEqual([])
        expect(h.hostCalls).toEqual([])
      }
    }

    // A body without a provider, or a malformed key id, is invalid, not passed on.
    for (const [path, body] of [
      [KEYS, JSON.stringify({ secret: SECRET })],
      [`${KEYS}/crd_bad/rotate`, rotateBody],
    ] as const) {
      const h = harness()
      const invalid = await handlePiDeviceCredentialRequest(
        request(path, { method: 'POST', body }),
        h.context
      )
      expect(invalid?.status).toBe(400)
      expect(h.cloudCalls).toEqual([])
      expect(h.hostCalls).toEqual([])
    }

    const deleted = harness()
    expect(
      (await handlePiDeviceCredentialRequest(request(KEYS, { method: 'DELETE' }), deleted.context))
        ?.status
    ).toBe(405)

    // Any other path is not a provider key call.
    expect(
      await handlePiDeviceCredentialRequest(
        request(`/api/workspaces/${WORKSPACE}/skills`, { method: 'POST', body: '{}' }),
        harness().context
      )
    ).toBeUndefined()
  })

  test('a member in a group chooses the keys of the machine they are signed in on (adea#503)', async () => {
    const member = harness({ manager: false, groupMember: true })
    const saved = await handlePiDeviceCredentialRequest(
      request(KEYS, { method: 'POST', body: create() }),
      member.context
    )
    expect(saved?.status).toBe(201)
    expect(member.hostCalls).toHaveLength(1)
    expectOnlyManagerCheck(member.cloudCalls)
    // Signed in on a machine that is not theirs: none is listed, or only another one.
    for (const listedKey of [null, 'another-machine']) {
      const guest = harness({ manager: false, groupMember: true, listedKey })
      const refused = await handlePiDeviceCredentialRequest(
        request(KEYS, { method: 'POST', body: create() }),
        guest.context
      )
      expect(refused?.status).toBe(403)
      expect(guest.hostCalls).toEqual([])
    }
    // Their own machine is known by its key while its host is off, so they can turn it on again.
    const off = harness({ manager: false, groupMember: true, running: false })
    const started: string[] = []
    const start = (signingPublicKey?: string) =>
      handlePiDeviceCredentialRequest(request(`${KEYS}/host/start`, { method: 'POST' }), {
        ...off.context,
        ...(signingPublicKey ? { signingPublicKey: () => signingPublicKey } : {}),
        control: {
          status: () => 'host_starting',
          start: async () => {
            started.push('start')
            return 'host_starting'
          },
        },
      })
    expect((await start())?.status).toBe(403)
    expect((await start(identity.signingPublicKey))?.status).toBe(200)
    expect(started).toEqual(['start'])
  })

  test('a caller without this machine session, or not a manager, never reaches the host', async () => {
    const anonymous = harness()
    const refused = await handlePiDeviceCredentialRequest(
      request(KEYS, { method: 'POST', body: create(), auth: false }),
      anonymous.context
    )
    expect(refused?.status).toBe(401)
    expect(anonymous.cloudCalls).toEqual([])
    expect(anonymous.hostCalls).toEqual([])

    for (const [path, body] of [
      [KEYS, create()],
      [`${KEYS}/${HELD}/rotate`, rotateBody],
      [`${KEYS}/${HELD}/revoke`, revokeBody],
    ] as const) {
      const member = harness({ manager: false })
      const forbidden = await handlePiDeviceCredentialRequest(
        request(path, { method: 'POST', body }),
        member.context
      )
      expect(forbidden?.status).toBe(403)
      expectOnlyManagerCheck(member.cloudCalls)
      expect(member.hostCalls).toEqual([])
    }

    const offline = harness({ cloudStatus: 502 })
    const unreachable = await handlePiDeviceCredentialRequest(
      request(KEYS, { method: 'POST', body: create() }),
      offline.context
    )
    expect(unreachable?.status).toBe(503)
    expect(offline.hostCalls).toEqual([])

    const malformed = harness()
    const invalid = await handlePiDeviceCredentialRequest(
      request(KEYS, { method: 'POST', body: create('openai', { secret: 'short' }) }),
      malformed.context
    )
    expect(invalid?.status).toBe(400)
    expect(malformed.hostCalls).toEqual([])

    const large = harness()
    const tooLarge = await handlePiDeviceCredentialRequest(
      request(KEYS, {
        method: 'POST',
        body: create('openai', { secret: 'x'.repeat(200_000) }),
      }),
      large.context
    )
    expect(tooLarge?.status).toBe(413)
    expect(large.cloudCalls).toEqual([])
    expect(large.hostCalls).toEqual([])
  })

  test('rotation and revocation go to the host', async () => {
    const h = harness()
    const rotated = await handlePiDeviceCredentialRequest(
      request(`${KEYS}/${HELD}/rotate`, { method: 'POST', body: rotateBody }),
      h.context
    )
    expect(rotated?.status).toBe(200)
    expect(await rotated!.text()).not.toContain(SECRET)
    expect(h.hostCalls.map((call) => call.path)).toEqual(['/v1/credentials/rotate'])
    expect(h.hostCalls[0]!.body.payload).toEqual({
      credentialId: HELD,
      expectedRevision: 1,
      secret: SECRET,
    })
    expect(h.hostCalls[0]!.body.idempotencyKey).toBe('provider-key-rotate:rotate-key-0123456789')

    const revoked = await handlePiDeviceCredentialRequest(
      request(`${KEYS}/${HELD}/revoke`, { method: 'POST', body: revokeBody }),
      h.context
    )
    expect(revoked?.status).toBe(200)
    expect(h.hostCalls.at(-1)!.path).toBe('/v1/credentials/revoke')
    expect(h.hostCalls.at(-1)!.body.payload).toEqual({ credentialId: HELD })
    expectOnlyManagerCheck(h.cloudCalls)
  })

  test("listing shows this machine's keys only, with whether the caller may manage them", async () => {
    for (const manager of [true, false]) {
      const h = harness({ manager })
      const listed = await handlePiDeviceCredentialRequest(
        request(KEYS, { method: 'GET' }),
        h.context
      )
      expect(listed?.status).toBe(200)
      expect(listed!.headers.get('cache-control')).toBe('private, no-store')
      const body = await listed!.json()
      expect(body).toEqual({
        canManage: manager,
        connections: [
          {
            connectorRef: 'openai:default',
            createdAt: '2026-10-30T15:00:00.000Z',
            credentialId: HELD,
            provider: 'openai',
            revision: 1,
            status: 'active',
          },
        ],
      })
      expectOnlyManagerCheck(h.cloudCalls)
      expect(claims(h.hostCalls[0]!.headers.get('authorization')!.slice(7)).claims.scopes).toEqual([
        'credential:read',
      ])
    }

    const anonymous = harness()
    const refused = await handlePiDeviceCredentialRequest(
      request(KEYS, { method: 'GET', auth: false }),
      anonymous.context
    )
    expect(refused?.status).toBe(401)
    expect(anonymous.hostCalls).toEqual([])
  })

  test('a host that is not ready is never called; every key call answers pi_device_unavailable', async () => {
    const notReady = harness({ ready: false })
    const answers = [
      await handlePiDeviceCredentialRequest(
        request(`/api/workspaces/${WORKSPACE}/provider-keys`, { method: 'POST', body: create() }),
        notReady.context
      ),
      await handlePiDeviceCredentialRequest(
        request(`/api/workspaces/${WORKSPACE}/provider-keys/${HELD}/rotate`, {
          method: 'POST',
          body: JSON.stringify({
            expectedRevision: 1,
            idempotencyKey: 'rotate-key-0123456789',
            secret: SECRET,
          }),
        }),
        notReady.context
      ),
      await handlePiDeviceCredentialRequest(
        request(`/api/workspaces/${WORKSPACE}/provider-keys/${HELD}/revoke`, {
          method: 'POST',
          body: JSON.stringify({ idempotencyKey: 'revoke-key-0123456789' }),
        }),
        notReady.context
      ),
      await handlePiDeviceCredentialRequest(
        request(`/api/workspaces/${WORKSPACE}/provider-keys`, { method: 'GET' }),
        notReady.context
      ),
    ]
    for (const answer of answers) {
      expect(answer?.status).toBe(503)
      expect((await answer!.json()).code).toBe('pi_device_unavailable')
    }
    expect(notReady.hostCalls).toEqual([])
    expect(notReady.cloudCalls).toEqual([])

    // A host that stops answering is re-checked before the next call.
    const down = harness({ hostDown: true })
    const failed = await handlePiDeviceCredentialRequest(
      request(`/api/workspaces/${WORKSPACE}/provider-keys`, { method: 'POST', body: create() }),
      down.context
    )
    expect(failed?.status).toBe(503)
    expect((await failed!.json()).code).toBe('pi_device_unavailable')
    expect(down.rechecks).toEqual(['recheck'])
  })

  test('the machine owner over the shell bridge manages keys with no session and no cloud', async () => {
    const owner = harness({ cloudStatus: 500 })
    const context = { ...owner.context, session: () => undefined, localOwner: true }
    const created = await handlePiDeviceCredentialRequest(
      request(KEYS, { method: 'POST', body: create(), auth: false }),
      context
    )
    expect(created?.status).toBe(201)
    expect(JSON.stringify(await created!.json())).not.toContain(SECRET)
    const listed = await handlePiDeviceCredentialRequest(
      request(KEYS, { method: 'GET', auth: false }),
      context
    )
    expect((await listed!.json()).canManage).toBe(true)
    expect(owner.cloudCalls).toEqual([])
    // Without the flag, a request with no session is still refused: a proxy request is not the owner.
    const proxied = await handlePiDeviceCredentialRequest(
      request(KEYS, { method: 'POST', body: create(), auth: false }),
      { ...owner.context, session: () => undefined }
    )
    expect(proxied?.status).toBe(401)
  })
})

describe("Settings › Providers names the host's reason and can start it", () => {
  const START = `${KEYS}/host/start`
  const control = (status: string | undefined, after = status) => {
    const starts: string[] = []
    return {
      starts,
      control: {
        status: () => status,
        start: async () => {
          starts.push('start')
          return after ?? 'idle'
        },
      },
    }
  }

  test('a refusal carries the reason the manager reports, and nothing else', async () => {
    const h = harness({ running: false })
    const named = await handlePiDeviceCredentialRequest(request(KEYS, { method: 'GET' }), {
      ...h.context,
      control: control('no_bundle').control,
    })
    expect(named?.status).toBe(503)
    expect(await named!.json()).toMatchObject({
      code: 'pi_device_unavailable',
      reason: 'no_bundle',
    })
    // A status that is not a plain name is never handed to the window.
    const odd = await handlePiDeviceCredentialRequest(request(KEYS, { method: 'GET' }), {
      ...h.context,
      control: control('<b>x</b>').control,
    })
    expect((await odd!.json()).reason).toBeUndefined()
  })

  test('Start asks the manager, and answers the status it reached', async () => {
    const h = harness({ running: false })
    const up = control('host_not_ready', 'running')
    const started = await handlePiDeviceCredentialRequest(request(START, { method: 'POST' }), {
      ...h.context,
      control: up.control,
    })
    expect(started?.status).toBe(200)
    expect(await started!.json()).toEqual({ status: 'running' })
    expect(up.starts).toEqual(['start'])
    expectOnlyManagerCheck(h.cloudCalls)

    const stuck = control('idle', 'no_bundle')
    const refused = await handlePiDeviceCredentialRequest(request(START, { method: 'POST' }), {
      ...h.context,
      control: stuck.control,
    })
    expect(refused?.status).toBe(503)
    expect(await refused!.json()).toMatchObject({ reason: 'no_bundle' })
  })

  test('only a manager may start the host, and only with POST', async () => {
    const outsider = harness({ running: false, manager: false })
    const asked = control('host_not_ready', 'running')
    const forbidden = await handlePiDeviceCredentialRequest(request(START, { method: 'POST' }), {
      ...outsider.context,
      control: asked.control,
    })
    expect(forbidden?.status).toBe(403)
    const got = await handlePiDeviceCredentialRequest(request(START, { method: 'GET' }), {
      ...outsider.context,
      control: asked.control,
    })
    expect(got?.status).toBe(405)
    expect(asked.starts).toEqual([])
  })
})

describe('Settings › Machines › Octy turns the Pi host on or off', () => {
  const SWITCH = `${KEYS}/host`
  const switchable = (initial: boolean) => {
    let enabled = initial
    const calls: boolean[] = []
    return {
      calls,
      control: {
        status: () => (enabled ? 'running' : 'disabled'),
        start: async () => 'running',
        enabled: () => enabled,
        setEnabled: async (next: boolean) => {
          calls.push(next)
          enabled = next
          return next ? 'running' : 'disabled'
        },
      },
    }
  }

  test('answers the switch and the status, and a manager can turn it off and on', async () => {
    const h = harness({ running: false })
    const host = switchable(true)
    const read = await handlePiDeviceCredentialRequest(request(SWITCH, { method: 'GET' }), {
      ...h.context,
      control: host.control,
    })
    expect(read?.status).toBe(200)
    expect(await read!.json()).toEqual({ status: 'running', enabled: true })
    const off = await handlePiDeviceCredentialRequest(
      request(SWITCH, { method: 'POST', body: JSON.stringify({ enabled: false }) }),
      { ...h.context, control: host.control }
    )
    expect(await off!.json()).toEqual({ status: 'disabled', enabled: false })
    const on = await handlePiDeviceCredentialRequest(
      request(SWITCH, { method: 'POST', body: JSON.stringify({ enabled: true }) }),
      { ...h.context, control: host.control }
    )
    expect(await on!.json()).toEqual({ status: 'running', enabled: true })
    expect(host.calls).toEqual([false, true])
  })

  test('refuses a non-manager and a malformed body', async () => {
    const outsider = harness({ running: false, manager: false })
    const host = switchable(true)
    const forbidden = await handlePiDeviceCredentialRequest(
      request(SWITCH, { method: 'POST', body: JSON.stringify({ enabled: false }) }),
      { ...outsider.context, control: host.control }
    )
    expect(forbidden?.status).toBe(403)
    const h = harness({ running: false })
    const bad = await handlePiDeviceCredentialRequest(
      request(SWITCH, { method: 'POST', body: JSON.stringify({ enabled: 'no' }) }),
      { ...h.context, control: host.control }
    )
    expect(bad?.status).toBe(400)
    expect(host.calls).toEqual([])
  })
})

describe('Settings › Octy › Who pays sets the workspace spend cap', () => {
  const SWITCH = `${KEYS}/host`
  const capped = () => {
    const caps = new Map<string, string>()
    const calls: Array<[string, string]> = []
    return {
      calls,
      control: {
        status: () => 'running',
        start: async () => 'running',
        enabled: () => true,
        spendCapUsd: (workspaceId: string) => caps.get(workspaceId) ?? '50',
        setSpendCapUsd: async (workspaceId: string, capUsd: OctySpendCapUsd) => {
          calls.push([workspaceId, capUsd])
          caps.set(workspaceId, capUsd)
          return 'host_starting'
        },
      },
    }
  }

  test('reads the cap with the switch, and a manager can pick a preset', async () => {
    const h = harness({ running: false })
    const host = capped()
    const read = await handlePiDeviceCredentialRequest(request(SWITCH, { method: 'GET' }), {
      ...h.context,
      control: host.control,
    })
    expect(await read!.json()).toEqual({ status: 'running', enabled: true, spendCapUsd: '50' })
    const raised = await handlePiDeviceCredentialRequest(
      request(SWITCH, { method: 'POST', body: JSON.stringify({ spendCapUsd: '100' }) }),
      { ...h.context, control: host.control }
    )
    expect(await raised!.json()).toEqual({ status: 'running', enabled: true, spendCapUsd: '100' })
    expect(host.calls).toEqual([[WORKSPACE, '100']])
  })

  test('refuses a cap that is not a preset, a mixed body and a non-manager', async () => {
    const h = harness({ running: false })
    const host = capped()
    for (const body of [
      { spendCapUsd: '75' },
      { spendCapUsd: 100 },
      { spendCapUsd: '1000' },
      { spendCapUsd: '100', enabled: false },
    ]) {
      const refused = await handlePiDeviceCredentialRequest(
        request(SWITCH, { method: 'POST', body: JSON.stringify(body) }),
        { ...h.context, control: host.control }
      )
      expect(refused?.status).toBe(400)
    }
    const outsider = harness({ running: false, manager: false })
    const forbidden = await handlePiDeviceCredentialRequest(
      request(SWITCH, { method: 'POST', body: JSON.stringify({ spendCapUsd: '500' }) }),
      { ...outsider.context, control: host.control }
    )
    expect(forbidden?.status).toBe(403)
    expect(host.calls).toEqual([])
  })
})

describe('request bodies on loopback', () => {
  test('a chunked body with no declared length is cut off at the cap, not buffered whole', async () => {
    let pulled = 0
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1
        controller.enqueue(new Uint8Array(16 * 1024))
      },
    })
    const streamed = new Request('http://127.0.0.1/x', {
      method: 'POST',
      body: endless,
    })
    expect(streamed.headers.get('content-length')).toBeNull()
    expect(await boundedText(streamed)).toBeNull()
    expect(pulled * 16 * 1024).toBeLessThan(MAX_BODY_BYTES + 64 * 1024)
  })

  test('a body within the cap reads whole', async () => {
    const small = new Request('http://127.0.0.1/x', { method: 'POST', body: '{"a":1}' })
    expect(await boundedText(small)).toBe('{"a":1}')
    expect(await boundedText(new Request('http://127.0.0.1/x'))).toBe('')
  })
})
