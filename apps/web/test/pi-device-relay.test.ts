import { expect, test } from 'bun:test'
import { ServiceCredentialClaimsSchema } from '@adea-ai/contracts'
import {
  parsePiDeviceRelayRequest,
  PI_DEVICE_RELAY_AUDIENCE,
  piRelayKeyFingerprint,
  type PiDeviceRelayRequest,
} from '@adea-ai/types/pi-device-relay'
import { runtimeNodeServiceIssuer } from '../src/server/lead-product-service-auth'
import {
  handleRelayObjectRequest,
  PiDeviceOffline,
  piDeviceRelayFetch,
  PiDeviceRelayHub,
  RELAY_REPLACED_CLOSE_CODE,
  type RelayNamespace,
} from '../src/server/pi-device-relay'
import { handlePiDeviceRelayConnect } from '../src/server/pi-device-relay-connect'
import { readEnvelope } from '../src/server/control-plane-client'
import { installedModelMetadataPort } from '../src/server/model-connections-sdk'

const workspaceId = `wsp_${'0'.repeat(26)}`
const runtimeNodeRefId = `rnr_${'2'.repeat(26)}`

class FakeSocket {
  sent: string[] = []
  closed: { code?: number; reason?: string } | undefined
  #attachment: unknown = null
  send(message: string) {
    if (this.closed) throw new Error('closed')
    this.sent.push(message)
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason }
  }
  serializeAttachment(value: unknown) {
    this.#attachment = structuredClone(value)
  }
  deserializeAttachment() {
    return this.#attachment
  }
}

function state() {
  const sockets: FakeSocket[] = []
  return {
    sockets,
    getWebSockets: () => sockets.filter((socket) => !socket.closed),
    acceptWebSocket: (socket: FakeSocket) => {
      sockets.push(socket)
    },
  }
}

const accept = () => ({ client: {}, server: new FakeSocket() })
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

const frame = (id = 'a'.repeat(32)): PiDeviceRelayRequest => ({
  type: 'request',
  id,
  path: '/v3/pi-durable/lead-dispatches/prepare',
  headers: { authorization: 'Bearer cp-credential' },
  body: '{"requestId":"req"}',
})

test('the hub delivers to the connected machine and resolves only its own answer', async () => {
  let at = 1_000
  const hub = new PiDeviceRelayHub(state(), 50, () => at)
  // No machine: nothing is delivered.
  expect(await hub.forward(frame())).toBeUndefined()

  const socket = new FakeSocket()
  hub.connect(socket, runtimeNodeRefId, at + 60_000)
  const pending = hub.forward(frame())
  expect(socket.sent.map((text) => parsePiDeviceRelayRequest(text))).toEqual([frame()])
  // A malformed answer, an answer to another id and an answer from another socket are ignored.
  hub.message(socket, 'not json')
  hub.message(
    socket,
    JSON.stringify({ type: 'response', id: 'b'.repeat(32), status: 200, body: '' })
  )
  hub.message(
    new FakeSocket(),
    JSON.stringify({ type: 'response', id: 'a'.repeat(32), status: 200, body: 'forged' })
  )
  hub.message(
    socket,
    JSON.stringify({ type: 'response', id: 'a'.repeat(32), status: 201, body: '{}' })
  )
  expect(await pending).toEqual({ status: 201, body: '{}' })

  // Unanswered requests fail after the timeout, and fail at once when the socket closes.
  expect(await hub.forward(frame('c'.repeat(32)))).toBeNull()
  const waiting = hub.forward(frame('d'.repeat(32)))
  hub.closed(socket)
  expect(await waiting).toBeNull()

  // Past its connect assertion's expiry the socket no longer serves the workspace.
  at += 60_000
  expect(await hub.forward(frame('e'.repeat(32)))).toBeUndefined()
  expect(socket.closed).toEqual({ code: RELAY_REPLACED_CLOSE_CODE, reason: 'expired' })
})

test('a newer machine connection replaces the previous one and fails its pending requests', async () => {
  const hub = new PiDeviceRelayHub(state(), 1_000, () => 0)
  const first = new FakeSocket()
  hub.connect(first, runtimeNodeRefId, 60_000)
  const pending = hub.forward(frame())
  const second = new FakeSocket()
  hub.connect(second, `rnr_${'3'.repeat(26)}`, 60_000)
  expect(await pending).toBeNull()
  expect(first.closed).toEqual({ code: RELAY_REPLACED_CLOSE_CODE, reason: 'replaced' })
  const next = hub.forward(frame('f'.repeat(32)))
  expect(second.sent).toHaveLength(1)
  hub.message(
    second,
    JSON.stringify({ type: 'response', id: 'f'.repeat(32), status: 200, body: '{}' })
  )
  expect(await next).toEqual({ status: 200, body: '{}' })
})

test('the relay object accepts only verified connects and well-formed frames', async () => {
  const hub = new PiDeviceRelayHub(state(), 50, () => 0)
  const connect = (headers: Record<string, string>) =>
    handleRelayObjectRequest(
      hub,
      new Request('https://pi-device-relay.invalid/connect', { headers }),
      accept
    ).catch(() => new Response(null, { status: 101 }))
  const valid = {
    upgrade: 'websocket',
    'x-pi-relay-node': runtimeNodeRefId,
    'x-pi-relay-expires': new Date(60_000).toISOString(),
  }
  for (const headers of [
    { ...valid, upgrade: 'h2c' },
    { ...valid, 'x-pi-relay-node': 'rnr_short' },
    { ...valid, 'x-pi-relay-expires': new Date(0).toISOString() },
  ])
    expect((await connect(headers)).status).toBe(400)
  const forward = (body: string) =>
    handleRelayObjectRequest(
      hub,
      new Request('https://pi-device-relay.invalid/forward', { method: 'POST', body }),
      accept
    )
  // Offline is distinguishable from a failed delivery, and frames outside the surface are refused.
  expect((await forward(JSON.stringify(frame()))).status).toBe(409)
  expect((await forward(JSON.stringify({ ...frame(), path: '/v1/credentials' }))).status).toBe(400)
  expect(
    (await forward(JSON.stringify({ ...frame(), headers: { cookie: 'session=1' } }))).status
  ).toBe(400)
})

function namespace(answer: (frame: PiDeviceRelayRequest) => Response) {
  const seen: PiDeviceRelayRequest[] = []
  const relay: RelayNamespace = {
    idFromName: (name) => name,
    get: () => ({
      async fetch(request: Request) {
        const parsed = parsePiDeviceRelayRequest(await request.text())
        if (!parsed) return new Response(null, { status: 400 })
        seen.push(parsed)
        return answer(parsed)
      },
    }),
  }
  return { relay, seen }
}

test('the SDK relay fetch carries only the allowed path, headers and body', async () => {
  const { relay, seen } = namespace(
    (request) =>
      new Response(
        JSON.stringify({ type: 'response', id: request.id, status: 200, body: '{"ok":1}' })
      )
  )
  const relayFetch = piDeviceRelayFetch(relay, workspaceId)
  const response = await relayFetch(
    'https://pi-device-relay.invalid/v3/pi-durable/lead-dispatches/status',
    {
      method: 'POST',
      headers: {
        authorization: 'Bearer cp-credential',
        'x-request-id': 'req_1',
        cookie: 'session=1',
        'x-forwarded-for': '10.0.0.1',
      },
      body: '{"requestId":"req_1"}',
    }
  )
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ ok: 1 })
  expect(seen[0]!.headers).toEqual({
    authorization: 'Bearer cp-credential',
    'x-request-id': 'req_1',
  })
  for (const [url, method] of [
    ['https://pi-device-relay.invalid/v1/credentials', 'POST'],
    ['https://pi-device-relay.invalid/v3/pi-durable/lead-dispatches/status', 'GET'],
    ['https://pi-device-relay.invalid/v3/pi-durable/lead-dispatches/status?x=1', 'POST'],
  ] as const)
    await expect(relayFetch(url, { method, body: '{}' })).rejects.toThrow(
      'PI_DEVICE_RELAY_REQUEST_REFUSED'
    )
  expect(seen).toHaveLength(1)

  const offline = namespace(() => new Response(null, { status: 409 }))
  await expect(
    piDeviceRelayFetch(offline.relay, workspaceId)(
      'https://pi-device-relay.invalid/v3/pi-durable/lead-dispatches/status',
      { method: 'POST', body: '{}' }
    )
  ).rejects.toBeInstanceOf(PiDeviceOffline)
  // A delivered request that failed is not "offline": the caller must not retry it elsewhere.
  const failed = namespace(() => new Response(null, { status: 502 }))
  const error = await piDeviceRelayFetch(failed.relay, workspaceId)(
    'https://pi-device-relay.invalid/v3/pi-durable/lead-dispatches/dispatch',
    { method: 'POST', body: '{}' }
  ).catch((caught: unknown) => caught)
  expect(error).not.toBeInstanceOf(PiDeviceOffline)
  // An answer to another frame is refused.
  const swapped = namespace(
    () =>
      new Response(
        JSON.stringify({ type: 'response', id: 'z'.repeat(32), status: 200, body: '{}' })
      )
  )
  await expect(
    piDeviceRelayFetch(swapped.relay, workspaceId)(
      'https://pi-device-relay.invalid/v3/pi-durable/lead-dispatches/status',
      { method: 'POST', body: '{}' }
    )
  ).rejects.toThrow('PI_DEVICE_RELAY_UNAVAILABLE')
})

test('a machine connects only with its own node key, for its own workspace, on the relay audience', async () => {
  const at = Date.parse('2026-10-30T12:00:00.000Z')
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
  const publicKey = (await crypto.subtle.exportKey('jwk', pair.publicKey)).x!
  const keyId = '6f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a'
  const node = { publicKey, runtimeNodeRefId, controlPlaneWorkspaceId: workspaceId }
  const forwarded: Request[] = []
  const relay: RelayNamespace = {
    idFromName: (name) => name,
    get: (id) => ({
      async fetch(request: Request) {
        expect(id as unknown).toBe(workspaceId)
        forwarded.push(request)
        return new Response('accepted')
      },
    }),
  }
  const token = async (overrides: Record<string, unknown> = {}) => {
    const claims = ServiceCredentialClaimsSchema.parse({
      audience: PI_DEVICE_RELAY_AUDIENCE,
      credentialId: 'synthetic-connect',
      credentialKind: 'service',
      expiresAt: new Date(at + 240_000).toISOString(),
      issuedAt: new Date(at).toISOString(),
      issuer: runtimeNodeServiceIssuer(runtimeNodeRefId),
      keyId,
      principalId: 'svc_agent-hq',
      projectIds: [],
      scopes: ['execution:read'],
      workspaceIds: [workspaceId],
      ...overrides,
    })
    const input = `${encode({ alg: 'EdDSA', typ: 'JWT', kid: keyId })}.${encode(claims)}`
    const signature = await crypto.subtle.sign(
      'Ed25519',
      pair.privateKey,
      new TextEncoder().encode(input)
    )
    return `${input}.${Buffer.from(signature).toString('base64url')}`
  }
  const connect = async (
    bearer: string,
    search = `?workspaceId=${workspaceId}`,
    dependencies: Partial<Parameters<typeof handlePiDeviceRelayConnect>[1]> = {}
  ) =>
    handlePiDeviceRelayConnect(
      new Request(`https://octy.ink/api/v1/pi-relay/connect${search}`, {
        headers: { upgrade: 'websocket', authorization: `Bearer ${bearer}` },
      }),
      {
        namespace: relay,
        readTrust: async (id) => (id === keyId ? node : null),
        now: () => at,
        ...dependencies,
      }
    )

  const accepted = await connect(await token())
  expect(await accepted.text()).toBe('accepted')
  expect(forwarded).toHaveLength(1)
  expect(forwarded[0]!.headers.get('x-pi-relay-node')).toBe(runtimeNodeRefId)
  expect(forwarded[0]!.headers.get('x-pi-relay-expires')).toBe(new Date(at + 240_000).toISOString())
  expect(forwarded[0]!.headers.get('authorization')).toBeNull()

  for (const response of [
    // Another route's audience, another workspace, a revoked node, no relay binding, extra query.
    await connect(await token({ audience: 'adea-lead-product' })),
    await connect(
      await token({ workspaceIds: [`wsp_${'1'.repeat(26)}`] }),
      `?workspaceId=wsp_${'1'.repeat(26)}`
    ),
    await connect(await token(), undefined, { readTrust: async () => null }),
    await connect(await token(), undefined, { namespace: undefined }),
    await connect(await token(), `?workspaceId=${workspaceId}&node=x`),
    await connect('not.a.token'),
  ])
    expect(response.status).toBe(404)
  expect(forwarded).toHaveLength(1)
})

test('model connections go to the machine; credentials never cross the relay', async () => {
  const credential = { token: 'cp-credential', workspaceId }
  const body = readEnvelope(
    credential,
    { requestId: `req_${'3'.repeat(26)}`, traceId: `trc_${'4'.repeat(26)}` },
    'model-defaults.get',
    {},
    Date.parse('2026-10-30T15:00:00.000Z')
  )
  const answer = {
    requestId: body.requestId,
    correlation: body.correlation,
    contractVersion: body.contractVersion,
    data: { defaults: null },
  }
  const machine = namespace(
    (request) =>
      new Response(
        JSON.stringify({
          type: 'response',
          id: request.id,
          status: 200,
          body: JSON.stringify(answer),
        })
      )
  )
  const origin: string[] = []
  const originFetch = (async (input: RequestInfo | URL) => {
    origin.push(String(input instanceof Request ? input.url : input))
    return Response.json(answer)
  }) as typeof fetch
  const environment = { CONTROL_PLANE_ORIGIN: 'https://cp.example.test' }
  await installedModelMetadataPort
    .invoke('getModelDefaults', credential, body, {
      environment,
      fetch: originFetch,
      piDeviceRelay: machine.relay,
    } as never)
    .catch(() => undefined)
  expect(machine.seen.map((sent) => sent.path)).toEqual(['/v1/model-connections/defaults/get'])
  expect(origin).toEqual([])

  // No machine connected: the call goes to the Control Plane origin instead.
  const offline = namespace(() => new Response(null, { status: 409 }))
  await installedModelMetadataPort
    .invoke('getModelDefaults', credential, body, {
      environment,
      fetch: originFetch,
      piDeviceRelay: offline.relay,
    } as never)
    .catch(() => undefined)
  expect(origin).toHaveLength(1)
  expect(new URL(origin[0]!).pathname).toBe('/v1/model-connections/defaults/get')

  // A key is only ever entered on the machine itself.
  for (const path of ['create', 'rotate', 'revoke', 'list'])
    await expect(
      piDeviceRelayFetch(machine.relay, workspaceId)(
        `https://pi-device-relay.invalid/v1/credentials/${path}`,
        { method: 'POST', body: '{"secret":"sk-x"}' }
      )
    ).rejects.toThrow('PI_DEVICE_RELAY_REQUEST_REFUSED')
})

test('an end-to-end envelope reaches only the machine it names, and is answered unchanged', async () => {
  const hub = new PiDeviceRelayHub(state(), 1_000, () => 0)
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    handleRelayObjectRequest(
      hub,
      new Request(`https://pi-device-relay.invalid${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      }),
      accept
    )
  const envelope = { type: 'envelope', id: 'e'.repeat(32), envelope: '{"opaque":"sealed"}' }
  // No machine connected: nothing was delivered.
  expect(
    (await post('/envelope', envelope, { 'x-pi-relay-device': runtimeNodeRefId })).status
  ).toBe(409)
  const socket = new FakeSocket()
  hub.connect(socket, runtimeNodeRefId, 60_000)
  // Another machine's envelope is never handed to this one.
  expect(
    (await post('/envelope', envelope, { 'x-pi-relay-device': `rnr_${'9'.repeat(26)}` })).status
  ).toBe(409)
  expect(socket.sent).toHaveLength(0)
  const answered = post('/envelope', envelope, { 'x-pi-relay-device': runtimeNodeRefId })
  await Bun.sleep(0)
  expect(JSON.parse(socket.sent[0]!)).toEqual(envelope)
  hub.message(
    socket,
    JSON.stringify({ type: 'response', id: envelope.id, status: 401, body: '{"code":"X"}' })
  )
  expect(await (await answered).json()).toEqual({
    type: 'response',
    id: envelope.id,
    status: 401,
    body: '{"code":"X"}',
  })
})

test('the relay keeps the newest keyring and hands it to a machine when it connects', async () => {
  const stored = new Map<string, unknown>()
  const relayState = {
    ...state(),
    storage: {
      get: async (key: string) => stored.get(key),
      put: async (key: string, value: unknown) => {
        stored.set(key, value)
      },
    },
  }
  const hub = new PiDeviceRelayHub(relayState, 1_000, () => 0)
  const publish = (revision: number) =>
    handleRelayObjectRequest(
      hub,
      new Request('https://pi-device-relay.invalid/keyring', {
        method: 'POST',
        body: JSON.stringify({
          type: 'keyring',
          id: `${revision}`.repeat(32).slice(0, 32),
          keyring: JSON.stringify({ workspaceId, revision }),
        }),
      }),
      accept
    )
  expect((await publish(2)).status).toBe(409)
  expect((await publish(1)).status).toBe(409)
  // An older revision never replaces a newer one.
  expect(JSON.parse(stored.get('sender-keyring') as string).revision).toBe(2)
  const connected = await handleRelayObjectRequest(
    hub,
    new Request('https://pi-device-relay.invalid/connect', {
      headers: {
        upgrade: 'websocket',
        'x-pi-relay-node': runtimeNodeRefId,
        'x-pi-relay-expires': new Date(60_000).toISOString(),
      },
    }),
    accept
  ).catch(() => undefined)
  void connected
  const socket = relayState.sockets[0]!
  const sent = JSON.parse(socket.sent[0]!)
  expect(sent.type).toBe('keyring')
  expect(JSON.parse(sent.keyring).revision).toBe(2)
  // A keyring that is not one is refused before it is kept.
  const invalid = await handleRelayObjectRequest(
    hub,
    new Request('https://pi-device-relay.invalid/keyring', {
      method: 'POST',
      body: JSON.stringify({ type: 'keyring', id: 'k'.repeat(32), keyring: '{}' }),
    }),
    accept
  )
  expect(invalid.status).toBe(400)
})

test('sessions ask the primary device for approval; each member sees only their own requests', async () => {
  const stored = new Map<string, unknown>()
  const relayState = {
    ...state(),
    storage: {
      get: async (key: string) => structuredClone(stored.get(key)),
      put: async (key: string, value: unknown) => {
        stored.set(key, structuredClone(value))
      },
    },
  }
  let at = Date.parse('2026-10-30T12:00:00.000Z')
  const hub = new PiDeviceRelayHub(relayState, 1_000, () => at)
  const call = (method: string, query: string, body?: unknown) =>
    handleRelayObjectRequest(
      hub,
      new Request(`https://pi-device-relay.invalid/session-approvals?${query}`, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      accept
    )
  const signingPublicKey = Buffer.alloc(32, 7).toString('base64url')
  // The relay only stores the vouching signature; the primary device checks it.
  const keys = {
    signingPublicKey,
    encryptionPublicKey: Buffer.alloc(32, 8).toString('base64url'),
    encryptionKeySignature: Buffer.alloc(64, 9).toString('base64url'),
  }
  const ask = (principal: string, label = 'Laptop browser') =>
    call('POST', `principal=${principal}`, { label, ...keys })

  const created = await ask('user:alice')
  expect(created.status).toBe(201)
  const approval = await created.json()
  expect(approval).toEqual({
    requestId: expect.stringMatching(/^[0-9a-f]{32}$/),
    principalId: 'user:alice',
    label: 'Laptop browser',
    ...keys,
    requestedAt: '2026-10-30T12:00:00.000Z',
    expiresAt: '2026-10-30T12:10:00.000Z',
  })
  expect((await ask('user:bob')).status).toBe(201)
  // A member lists only their own requests.
  expect((await (await call('GET', 'principal=user:alice')).json()).approvals).toEqual([approval])
  // Malformed asks are refused: no principal, extra or missing fields, a key that is not raw.
  expect((await call('POST', 'principal=', { label: 'x', ...keys })).status).toBe(400)
  expect(
    (await call('POST', 'principal=user:alice', { label: 'x', ...keys, extra: 1 })).status
  ).toBe(400)
  expect(
    (await call('POST', 'principal=user:alice', { label: 'x', signingPublicKey })).status
  ).toBe(400)
  expect(
    (await call('POST', 'principal=user:alice', { label: 'x', ...keys, signingPublicKey: 'short' }))
      .status
  ).toBe(400)
  // Another member cannot close it; its own member can, once.
  const close = (principal: string) =>
    call('DELETE', `principal=${principal}&request=${approval.requestId}`)
  expect((await close('user:bob')).status).toBe(404)
  expect((await close('user:alice')).status).toBe(204)
  expect((await close('user:alice')).status).toBe(404)
  // The relay holds a bounded number of unexpired requests, and expired ones fall away.
  for (let index = 1; index < 16; index += 1) expect((await ask('user:alice')).status).toBe(201)
  expect((await ask('user:alice')).status).toBe(429)
  at += 10 * 60_000
  expect((await (await call('GET', 'principal=user:alice')).json()).approvals).toEqual([])
  expect((await ask('user:alice')).status).toBe(201)
})

test('a session reads the stored keyring, and the fingerprint is stable and long', async () => {
  const stored = new Map<string, unknown>()
  const hub = new PiDeviceRelayHub(
    {
      ...state(),
      storage: {
        get: async (key: string) => stored.get(key),
        put: async (key: string, value: unknown) => {
          stored.set(key, value)
        },
      },
    },
    1_000,
    () => 0
  )
  const read = () =>
    handleRelayObjectRequest(hub, new Request('https://pi-device-relay.invalid/keyring'), accept)
  expect((await read()).status).toBe(404)
  await hub.publishKeyring(JSON.stringify({ workspaceId, revision: 3 }), 3)
  expect(await (await read()).json()).toEqual({ workspaceId, revision: 3 })

  const key = Buffer.alloc(32, 7).toString('base64url')
  const fingerprint = await piRelayKeyFingerprint(key)
  expect(fingerprint).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/)
  expect(await piRelayKeyFingerprint(key)).toBe(fingerprint)
  expect(await piRelayKeyFingerprint(Buffer.alloc(32, 8).toString('base64url'))).not.toBe(
    fingerprint
  )
  await expect(piRelayKeyFingerprint('short')).rejects.toThrow('PI_RELAY_KEY_INVALID')
})

test('the relay keeps the newest content-key wraps per recipient and hands each its own', async () => {
  const stored = new Map<string, unknown>()
  const relayState = {
    ...state(),
    storage: {
      get: async (key: string) => structuredClone(stored.get(key)),
      put: async (key: string, value: unknown) => {
        stored.set(key, structuredClone(value))
      },
    },
  }
  const hub = new PiDeviceRelayHub(relayState, 1_000, () => 0)
  const workspace = 'wsp_content'
  const session = `spk_${'a'.repeat(32)}`
  const device = `dpk_${'b'.repeat(32)}`
  const wrap = (recipientKeyId: string, ckv: number, extra: Record<string, unknown> = {}) => ({
    wrapVersion: 1,
    workspaceId: workspace,
    ckv,
    recipientKeyId,
    ciphertext: `sealed-${recipientKeyId}-${ckv}`,
    ...extra,
  })
  const publish = (body: unknown, target = workspace) =>
    handleRelayObjectRequest(
      hub,
      new Request(`https://pi-device-relay.invalid/content-keys?workspace=${target}`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
      accept
    )
  const read = async (recipient: string) => {
    const answer = await handleRelayObjectRequest(
      hub,
      new Request(`https://pi-device-relay.invalid/content-keys?recipient=${recipient}`),
      accept
    )
    return answer.status === 200
      ? ((await answer.json()) as { wraps: unknown[] }).wraps
      : answer.status
  }

  expect((await publish({ wraps: [wrap(session, 1), wrap(device, 1)] })).status).toBe(204)
  for (let ckv = 2; ckv <= 10; ckv += 1)
    expect((await publish({ wraps: [wrap(session, ckv)] })).status).toBe(204)
  // A republished version replaces the earlier wrap of that version.
  await publish({ wraps: [wrap(session, 10, { ciphertext: 'rewrapped' })] })
  const own = (await read(session)) as { ckv: number; ciphertext: string }[]
  expect(own.map((entry) => entry.ckv)).toEqual([10, 9, 8, 7, 6, 5, 4, 3])
  expect(own[0]!.ciphertext).toBe('rewrapped')
  expect(await read(device)).toEqual([wrap(device, 1)])
  expect(await read(`spk_${'c'.repeat(32)}`)).toEqual([])
  // Wraps for another workspace, malformed recipients and bad versions are refused whole.
  expect((await publish({ wraps: [wrap(session, 11)] }, 'wsp_other')).status).toBe(400)
  expect((await publish({ wraps: [wrap('server-key', 11)] })).status).toBe(400)
  expect((await publish({ wraps: [wrap(session, 0)] })).status).toBe(400)
  expect((await publish({ wraps: [] })).status).toBe(400)
  expect((await read(session)) as unknown[]).toHaveLength(8)
  expect(await read('not-a-key')).toBe(400)
})
