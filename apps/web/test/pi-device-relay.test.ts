import { expect, test } from 'bun:test'
import { SYNC_RATE_LIMIT } from '../src/server/device-sync-rate-limit'
import { ServiceCredentialClaimsSchema } from '@adea-ai/contracts'
import {
  encodeBase64Url,
  generateRelayEncryptionKeyPair,
  generateRelaySigningKeyPair,
  sealAuthenticatedRelayCommand,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  parsePiDeviceRelayFrame,
  PI_DEVICE_RELAY_AUDIENCE,
  PI_RELAY_SESSION_APPROVAL_LIMIT,
  parsePiDeviceOctyHost,
  parsePiDeviceRelayPresence,
  piRelayKeyFingerprint,
  piRelayDeviceDenialSigningInput,
  verifyPiRelayDeviceDenial,
  type PiDeviceRelayEnvelopeFrame,
} from '@adea-ai/types/pi-device-relay'
import { runtimeNodeServiceIssuer } from '../src/server/lead-product-service-auth'
import {
  handleRelayObjectRequest,
  PiDeviceRelayHub,
  PRESENCE_MACHINES,
  RELAY_REPLACED_CLOSE_CODE,
  RELAY_REVOKED_CLOSE_CODE,
  type RelayNamespace,
} from '../src/server/pi-device-relay'
import { handlePiDeviceRelayConnect } from '../src/server/pi-device-relay-connect'
import {
  contentKeyRelay,
  keyHolder,
  managedKeyring,
  primaryKeyring,
  signedWrap,
} from './helpers/content-key-relay'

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

/** A Durable Object's storage over a map, copying values the way the real one does. */
function memoryStorage(stored: Map<string, unknown>) {
  return {
    get: async (key: string) => structuredClone(stored.get(key)),
    put: async (key: string, value: unknown) => {
      stored.set(key, structuredClone(value))
    },
    delete: async (key: string) => stored.delete(key),
    list: async ({ prefix }: { prefix: string }) =>
      new Map(
        [...stored.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .toSorted(([left], [right]) => left.localeCompare(right))
          .map(([key, value]) => [key, structuredClone(value)])
      ),
  }
}

const accept = () => ({ client: {}, server: new FakeSocket() })
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

const to = (device: string) => ({
  'x-pi-relay-device': device,
  'x-pi-relay-principal': 'user:alice',
})

const frame = (id = 'a'.repeat(32)): PiDeviceRelayEnvelopeFrame => ({
  type: 'envelope',
  id,
  envelope: '{"opaque":"sealed"}',
})

const answerTo = (id: string) =>
  JSON.stringify({ type: 'response', id: id.repeat(32), status: 200, body: id })

test('a machine that hands over to its next socket still answers what the last one carried', async () => {
  let at = 0
  const hub = new PiDeviceRelayHub(state(), 20, () => at)
  const first = new FakeSocket()
  hub.connect(first, runtimeNodeRefId, 60_000)
  const running = hub.forward(frame(), runtimeNodeRefId)
  const second = new FakeSocket()
  hub.connect(second, runtimeNodeRefId, 120_000, true)
  // The last socket stays for its answer alone: one machine, and new requests go to the new one.
  expect(first.closed).toBeUndefined()
  expect(hub.connectedDevices()).toEqual([runtimeNodeRefId])
  const next = hub.forward(frame('b'.repeat(32)), runtimeNodeRefId)
  expect(first.sent).toHaveLength(1)
  expect(second.sent).toHaveLength(1)
  hub.message(second, answerTo('b'))
  expect(await next).toEqual({ status: 200, body: 'b' })
  hub.message(first, answerTo('a'))
  expect(await running).toEqual({ status: 200, body: 'a' })
  expect(first.closed).toEqual({ code: RELAY_REPLACED_CLOSE_CODE, reason: 'replaced' })

  // One that never answers ends with the wait, and a revoked machine loses both sockets at once.
  const silent = hub.forward(frame('c'.repeat(32)), runtimeNodeRefId)
  const third = new FakeSocket()
  hub.connect(third, runtimeNodeRefId, 120_000, true)
  expect(second.closed).toBeUndefined()
  expect(await silent).toBeNull()
  expect(second.closed).toBeDefined()
  const cut = hub.forward(frame('d'.repeat(32)), runtimeNodeRefId)
  const fourth = new FakeSocket()
  hub.connect(fourth, runtimeNodeRefId, 120_000, true)
  expect(hub.disconnect(runtimeNodeRefId)).toBe(2)
  expect(await cut).toBeNull()
  expect(hub.connectedDevices()).toEqual([])

  // Its own expiry still ends it.
  const fifth = new FakeSocket()
  hub.connect(fifth, runtimeNodeRefId, 60_000)
  const late = hub.forward(frame('e'.repeat(32)), runtimeNodeRefId)
  hub.connect(new FakeSocket(), runtimeNodeRefId, 120_000, true)
  at = 60_000
  expect(hub.connectedDevices()).toEqual([runtimeNodeRefId])
  expect(await late).toBeNull()
  expect(fifth.closed).toBeDefined()
})

test('the hub delivers to the connected machine and resolves only its own answer', async () => {
  let at = 1_000
  const hub = new PiDeviceRelayHub(state(), 50, () => at)
  // No machine: nothing is delivered.
  expect(await hub.forward(frame(), runtimeNodeRefId)).toBeUndefined()

  const socket = new FakeSocket()
  hub.connect(socket, runtimeNodeRefId, at + 60_000)
  const pending = hub.forward(frame(), runtimeNodeRefId)
  expect(socket.sent.map((text) => parsePiDeviceRelayFrame(text))).toEqual([frame()])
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
  expect(await hub.forward(frame('c'.repeat(32)), runtimeNodeRefId)).toBeNull()
  const waiting = hub.forward(frame('d'.repeat(32)), runtimeNodeRefId)
  hub.closed(socket)
  expect(await waiting).toBeNull()

  // Past its connect assertion's expiry the socket no longer serves the workspace.
  at += 60_000
  expect(await hub.forward(frame('e'.repeat(32)), runtimeNodeRefId)).toBeUndefined()
  expect(socket.closed).toEqual({ code: RELAY_REPLACED_CLOSE_CODE, reason: 'expired' })
})

test('each machine holds its own socket; a newer one from the same machine replaces only its own', async () => {
  const hub = new PiDeviceRelayHub(state(), 1_000, () => 0)
  const laptop = `rnr_${'3'.repeat(26)}`
  const first = new FakeSocket()
  hub.connect(first, runtimeNodeRefId, 60_000)
  const pending = hub.forward(frame(), runtimeNodeRefId)
  // A second machine connecting leaves the first one connected.
  const other = new FakeSocket()
  hub.connect(other, laptop, 60_000)
  expect(first.closed).toBeUndefined()
  expect(hub.connectedDevices().toSorted()).toEqual([runtimeNodeRefId, laptop])
  // The same machine reconnecting replaces its own socket and fails its pending requests.
  const second = new FakeSocket()
  hub.connect(second, runtimeNodeRefId, 60_000)
  expect(await pending).toBeNull()
  expect(first.closed).toEqual({ code: RELAY_REPLACED_CLOSE_CODE, reason: 'replaced' })
  expect(other.closed).toBeUndefined()
  const next = hub.forward(frame('f'.repeat(32)), runtimeNodeRefId)
  expect(second.sent).toHaveLength(1)
  expect(other.sent).toHaveLength(0)
  hub.message(
    second,
    JSON.stringify({ type: 'response', id: 'f'.repeat(32), status: 200, body: '{}' })
  )
  expect(await next).toEqual({ status: 200, body: '{}' })
})

test('a revoked machine is disconnected at once and told why; other machines stay connected', async () => {
  const hub = new PiDeviceRelayHub(state(), 1_000, () => 0)
  const laptop = `rnr_${'3'.repeat(26)}`
  const revoked = new FakeSocket()
  const other = new FakeSocket()
  hub.connect(revoked, runtimeNodeRefId, 60_000)
  hub.connect(other, laptop, 60_000)
  const pending = hub.forward(frame(), runtimeNodeRefId)
  const response = await handleRelayObjectRequest(
    hub,
    new Request('https://relay.invalid/disconnect', {
      method: 'POST',
      headers: { 'x-pi-relay-device': runtimeNodeRefId },
    }),
    accept
  )
  expect(await response.json()).toEqual({ closed: 1 })
  expect(revoked.closed).toEqual({ code: RELAY_REVOKED_CLOSE_CODE, reason: 'revoked' })
  expect(await pending).toBeNull()
  expect(other.closed).toBeUndefined()
  expect(hub.connectedDevices()).toEqual([laptop])
  // Nothing connected, or a malformed machine id, changes nothing.
  expect(hub.disconnect(runtimeNodeRefId)).toBe(0)
  const malformed = await handleRelayObjectRequest(
    hub,
    new Request('https://relay.invalid/disconnect', {
      method: 'POST',
      headers: { 'x-pi-relay-device': 'nope' },
    }),
    accept
  )
  expect(malformed.status).toBe(400)
})

test('a command that takes long is waited for past the usual limit', async () => {
  const hub = new PiDeviceRelayHub(state(), 20, () => 0)
  const socket = new FakeSocket()
  hub.connect(socket, runtimeNodeRefId, 60_000)
  const send = (id: string, headers: Record<string, string>) =>
    handleRelayObjectRequest(
      hub,
      new Request('https://relay.invalid/envelope', {
        method: 'POST',
        headers: {
          'x-pi-relay-device': runtimeNodeRefId,
          'x-pi-relay-principal': 'user:alice',
          ...headers,
        },
        body: JSON.stringify(frame(id.repeat(32))),
      }),
      accept
    )
  const slow = send('a', { 'x-pi-relay-wait': 'long' })
  // Without it the same silence ends the wait.
  expect((await send('b', {})).status).not.toBe(200)
  hub.message(socket, answerTo('a'))
  expect((await slow).status).toBe(200)
})

test('the relay object accepts only verified connects, and carries no plaintext request', async () => {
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
  // Adea only forwards sealed envelopes: a plaintext request has no route and no frame type.
  const request = {
    type: 'request',
    id: 'a'.repeat(32),
    path: '/v3/pi-durable/lead-dispatches/prepare',
    headers: {},
    body: '{}',
  }
  expect(parsePiDeviceRelayFrame(JSON.stringify(request))).toBeNull()
  expect(
    (
      await handleRelayObjectRequest(
        hub,
        new Request('https://pi-device-relay.invalid/forward', {
          method: 'POST',
          body: JSON.stringify(request),
        }),
        accept
      )
    ).status
  ).toBe(404)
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
  expect((await post('/envelope', envelope, to(runtimeNodeRefId))).status).toBe(409)
  const socket = new FakeSocket()
  hub.connect(socket, runtimeNodeRefId, 60_000)
  // Another machine's envelope is never handed to this one.
  expect((await post('/envelope', envelope, to(`rnr_${'9'.repeat(26)}`))).status).toBe(409)
  expect(socket.sent).toHaveLength(0)
  const answered = post('/envelope', envelope, to(runtimeNodeRefId))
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

test('a command sealed under a keyring that is no longer the newest is neither sent nor kept', async () => {
  const hub = new PiDeviceRelayHub(
    { ...state(), storage: memoryStorage(new Map()) },
    1_000,
    () => 0
  )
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
  const publish = (revision: number) =>
    post('/keyring', {
      type: 'keyring',
      id: `${revision}`.repeat(32),
      keyring: JSON.stringify({ workspaceId, revision }),
    })
  const envelope = { type: 'envelope', id: 'e'.repeat(32), envelope: '{"opaque":"sealed"}' }
  const under = (revision: number) =>
    post('/envelope', envelope, {
      ...to(runtimeNodeRefId),
      'x-pi-relay-keyring-revision': String(revision),
      'x-pi-relay-queue': '1',
    })
  const stale = { code: 'RELAY_KEYRING_STALE' }
  // Nothing is stored yet, so no revision is the newest.
  expect(await (await under(1)).json()).toEqual(stale)
  await publish(1)
  const socket = new FakeSocket()
  hub.connect(socket, runtimeNodeRefId, 60_000)
  const sent = () => socket.sent.filter((text) => JSON.parse(text).type === 'envelope')
  // The object that refuses also says so on every keyring read, whichever worker asks.
  const read = await handleRelayObjectRequest(
    hub,
    new Request('https://pi-device-relay.invalid/keyring'),
    accept
  )
  expect(read.headers.get('x-pi-relay-keyring-guard')).toBe('1')
  const answered = under(1)
  await Bun.sleep(0)
  expect(sent()).toHaveLength(1)
  hub.message(
    socket,
    JSON.stringify({ type: 'response', id: envelope.id, status: 200, body: '{}' })
  )
  expect((await answered).status).toBe(200)
  // A revocation is a new keyring: the very next command under the old one goes nowhere.
  const published = publish(2)
  // The relay gives the keyring frame an id of its own: answer that one, or the publish waits out
  // its whole deadline.
  await sentAtLeast(socket, 2)
  const handed = JSON.parse(socket.sent.at(-1)!)
  expect(handed.type).toBe('keyring')
  hub.message(socket, JSON.stringify({ type: 'response', id: handed.id, status: 200, body: '{}' }))
  await published
  const refused = await under(1)
  expect(refused.status).toBe(409)
  expect(await refused.json()).toEqual(stale)
  expect(sent()).toHaveLength(1)
})
test('the relay keeps the newest keyring and hands it to a machine when it connects', async () => {
  const stored = new Map<string, unknown>()
  const relayState = {
    ...state(),
    storage: memoryStorage(stored),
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
  // An older revision never replaces a newer one: it is refused as a conflict (412).
  expect((await publish(1)).status).toBe(412)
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
    storage: memoryStorage(stored),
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
  // Another of a member's machines asks the same way, naming itself; a malformed name is refused.
  const machine = await call('POST', 'principal=user:bob', {
    label: 'Studio desktop',
    ...keys,
    deviceId: 'rnr_01JABCDEF0123456789ABCDEFJ',
  })
  expect(machine.status).toBe(201)
  expect(await machine.json()).toMatchObject({ deviceId: 'rnr_01JABCDEF0123456789ABCDEFJ' })
  expect(
    (await call('POST', 'principal=user:bob', { label: 'x', ...keys, deviceId: 'no spaces' }))
      .status
  ).toBe(400)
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
  for (let index = 2; index < 16; index += 1)
    expect((await ask(`user:member-${index}`)).status).toBe(201)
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
      storage: memoryStorage(stored),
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
  const { hub, keep, publish, read } = contentKeyRelay()
  const primary = await keyHolder('rnr_01JABCDEF0123456789ABCDEFH')
  const member = await keyHolder()
  const session = member.signing.keyId
  const device = primary.signing.keyId
  const keyring = await primaryKeyring(primary, 1, [member.entry])
  await keep(keyring)
  const wrap = (recipient: typeof member, ckv: number) =>
    signedWrap(keyring, primary, recipient, ckv)

  const own = await wrap(primary, 1)
  expect(await publish([await wrap(member, 1), own])).toBe(204)
  for (let ckv = 2; ckv <= 10; ckv += 1) expect(await publish([await wrap(member, ckv)])).toBe(204)
  // A republished version replaces the earlier wrap of that version.
  const rewrapped = await wrap(member, 10)
  expect(await publish([rewrapped])).toBe(204)
  const kept = await read(session)
  expect(kept.map((entry) => entry.ckv)).toEqual([10, 9, 8, 7, 6, 5, 4, 3])
  expect(kept[0]).toEqual(rewrapped)
  expect(await read(device)).toEqual([own])
  expect(await read(`spk_${'c'.repeat(32)}`)).toEqual([])
  // Wraps for another workspace, malformed recipients and bad versions are refused whole.
  const next = await wrap(member, 11)
  expect(await publish([{ ...next, workspaceId: 'wsp_other' }])).toBe(400)
  expect(await publish([{ ...next, recipientKeyId: 'server-key' }])).toBe(400)
  expect(await publish([{ ...next, ckv: 0 }])).toBe(400)
  expect(await publish([])).toBe(400)
  expect(await read(session)).toEqual(kept)
  const malformed = await handleRelayObjectRequest(
    hub,
    new Request('https://pi-device-relay.invalid/content-keys?recipient=not-a-key'),
    accept as never
  )
  expect(malformed.status).toBe(400)
})

test('a command for an offline machine waits for that machine only and is delivered once, in order', async () => {
  const stored = new Map<string, unknown>()
  const relayState = { ...state(), storage: memoryStorage(stored) }
  let at = Date.parse('2026-10-31T12:00:00.000Z')
  const hub = new PiDeviceRelayHub(relayState, 1_000, () => at)
  const laptop = `rnr_${'3'.repeat(26)}`
  const sealed = (commandId: string, lifetimeMs = 10 * 60_000) =>
    JSON.stringify({
      targetDeviceId: runtimeNodeRefId,
      commandId,
      issuedAt: new Date(at).toISOString(),
      expiresAt: new Date(at + lifetimeMs).toISOString(),
      ciphertext: 'opaque',
    })
  const post = (id: string, envelope: string, queue = true, device = runtimeNodeRefId) =>
    handleRelayObjectRequest(
      hub,
      new Request('https://pi-device-relay.invalid/envelope', {
        method: 'POST',
        headers: {
          'x-pi-relay-device': device,
          'x-pi-relay-principal': 'user:alice',
          ...(queue ? { 'x-pi-relay-queue': '1' } : {}),
        },
        body: JSON.stringify({ type: 'envelope', id: id.repeat(32), envelope }),
      }),
      accept
    )
  const queued = (principal: string, command: string, method = 'GET') =>
    handleRelayObjectRequest(
      hub,
      new Request(
        `https://pi-device-relay.invalid/queued?principal=${principal}&command=${command}`,
        { method }
      ),
      accept
    )
  // The laptop is online; the desktop is not. Nothing for the desktop goes to the laptop.
  const other = new FakeSocket()
  hub.connect(other, laptop, at + 3_600_000)
  // Without asking, an offline machine's command is refused, not kept.
  expect((await post('a', sealed('cmd_refused00'), false)).status).toBe(409)
  // Asked, it is kept: twice, then a third that expires before the machine returns.
  const first = await post('a', sealed('cmd_first000'))
  expect(first.status).toBe(202)
  expect(await first.json()).toMatchObject({ queued: true })
  expect((await post('b', sealed('cmd_second00'))).status).toBe(202)
  expect((await post('c', sealed('cmd_expiring', 60_000))).status).toBe(202)
  expect(other.sent).toHaveLength(0)
  // A lifetime past 15 minutes, a repeated command and a missing command id are not kept.
  expect(await (await post('d', sealed('cmd_toolong0', 16 * 60_000))).json()).toEqual({
    code: 'RELAY_ENVELOPE_LIFETIME_INVALID',
  })
  expect((await post('e', sealed('cmd_first000'))).status).toBe(409)
  expect((await post('f', '{"opaque":true}')).status).toBe(409)
  // Only the sender sees its queued command.
  expect(await (await queued('user:alice', 'cmd_second00')).json()).toMatchObject({
    state: 'queued',
    deviceId: runtimeNodeRefId,
  })
  expect((await queued('user:mallory', 'cmd_second00')).status).toBe(404)

  // Five minutes on, the desktop reconnects: the expired command is dropped, the rest go in order.
  at += 5 * 60_000
  const socket = new FakeSocket()
  hub.connect(socket, runtimeNodeRefId, at + 3_600_000)
  const delivering = hub.deliverQueued(runtimeNodeRefId)
  await Bun.sleep(0)
  const answer = async (index: number, body: string) => {
    await sentAtLeast(socket, index + 1)
    const sent = JSON.parse(socket.sent[index]!)
    hub.message(socket, JSON.stringify({ type: 'response', id: sent.id, status: 200, body }))
    return JSON.parse(sent.envelope).commandId
  }
  expect(await answer(0, '{"sealed":"one"}')).toBe('cmd_first000')
  expect(await answer(1, '{"sealed":"two"}')).toBe('cmd_second00')
  expect(await delivering).toBe(2)
  expect(socket.sent).toHaveLength(2)
  expect(other.sent).toHaveLength(0)
  // A second reconnect delivers nothing again.
  expect(await hub.deliverQueued(runtimeNodeRefId)).toBe(0)
  // The sealed answer waits for its sender, and only for its sender.
  expect(await (await queued('user:alice', 'cmd_first000')).json()).toEqual({
    state: 'answered',
    deviceId: runtimeNodeRefId,
    status: 200,
    body: '{"sealed":"one"}',
  })
  expect((await queued('user:mallory', 'cmd_first000')).status).toBe(404)
  expect((await queued('user:alice', 'cmd_expiring')).status).toBe(404)
  // After 24 hours the answer is gone, whether or not its sender came back for it.
  const answers = () => [...stored.keys()].filter((key) => key.startsWith('result'))
  at += 24 * 60 * 60_000 - 1
  hub.connect(new FakeSocket(), runtimeNodeRefId, at + 60_000)
  await Bun.sleep(5)
  expect(answers()).toContain('result:cmd_second00')
  at += 1
  hub.connect(new FakeSocket(), runtimeNodeRefId, at + 60_000)
  await Bun.sleep(5)
  expect(answers()).toEqual([])
  expect((await queued('user:alice', 'cmd_first000')).status).toBe(404)
})

test('a queued command can be withdrawn, and a machine queue is bounded', async () => {
  const stored = new Map<string, unknown>()
  const at = Date.parse('2026-10-31T12:00:00.000Z')
  const hub = new PiDeviceRelayHub({ ...state(), storage: memoryStorage(stored) }, 1_000, () => at)
  const frameFor = (index: number, size = 16) => ({
    type: 'envelope' as const,
    id: `${index}`.padStart(32, '0'),
    envelope: JSON.stringify({
      commandId: `cmd_${String(index).padStart(8, '0')}`,
      issuedAt: new Date(at).toISOString(),
      expiresAt: new Date(at + 60_000).toISOString(),
      ciphertext: 'x'.repeat(size),
    }),
  })
  const keep = (index: number, size?: number) =>
    hub.enqueue({
      deviceId: runtimeNodeRefId,
      principalId: 'user:alice',
      frame: frameFor(index, size),
    })
  for (let index = 0; index < 32; index += 1) expect(await keep(index)).toMatchObject({})
  expect(await keep(32)).toBe('RELAY_QUEUE_FULL')
  // Withdrawn by its sender only; then it never reaches the machine.
  expect(await hub.withdraw('user:mallory', 'cmd_00000000')).toBe(false)
  expect(await hub.withdraw('user:alice', 'cmd_00000000')).toBe(true)
  expect(await hub.queuedResult('user:alice', 'cmd_00000000')).toBeUndefined()
  // The queue also holds at most 1 MiB.
  const big = new PiDeviceRelayHub(
    { ...state(), storage: memoryStorage(new Map()) },
    1_000,
    () => at
  )
  const enqueueBig = (index: number) =>
    big.enqueue({
      deviceId: runtimeNodeRefId,
      principalId: 'user:alice',
      frame: frameFor(index, 600_000),
    })
  expect(typeof (await enqueueBig(1))).toBe('object')
  expect(await enqueueBig(2)).toBe('RELAY_QUEUE_FULL')
})

test('presence lists each machine the relay has seen, online or with its last-seen time', async () => {
  const stored = new Map<string, unknown>()
  let at = Date.parse('2026-10-31T12:00:00.000Z')
  const hub = new PiDeviceRelayHub({ ...state(), storage: memoryStorage(stored) }, 1_000, () => at)
  const laptop = `rnr_${'3'.repeat(26)}`
  expect(await hub.presence()).toEqual([])
  const desk = new FakeSocket()
  hub.connect(desk, runtimeNodeRefId, at + 3_600_000)
  hub.connect(new FakeSocket(), laptop, at + 3_600_000)
  await Bun.sleep(0)
  at += 60_000
  desk.close()
  hub.closed(desk)
  await Bun.sleep(0)
  const response = await handleRelayObjectRequest(
    hub,
    new Request('https://pi-device-relay.invalid/presence'),
    accept
  )
  const listed = await response.json()
  expect(parsePiDeviceRelayPresence(listed)).toEqual([
    { deviceId: runtimeNodeRefId, online: false, lastSeenAt: '2026-10-31T12:01:00.000Z' },
    { deviceId: laptop, online: true, lastSeenAt: '2026-10-31T12:00:00.000Z' },
  ])
  // Malformed presence is refused by the parser clients use.
  expect(parsePiDeviceRelayPresence({ machines: [{ deviceId: 'x', online: true }] })).toBeNull()
})

test('the relay keeps one Octy host per workspace, and only a machine id, off or null', async () => {
  const stored = new Map<string, unknown>()
  const at = Date.parse('2026-12-12T16:00:00.000Z')
  const hub = new PiDeviceRelayHub({ ...state(), storage: memoryStorage(stored) }, 1_000, () => at)
  const ask = (method: string, body?: string) =>
    handleRelayObjectRequest(
      hub,
      new Request('https://pi-device-relay.invalid/octy-host', {
        method,
        ...(body === undefined ? {} : { body }),
      }),
      accept
    )
  // Before anyone chose, the workspace's first machine runs Octy.
  expect(await (await ask('GET')).json()).toEqual({ host: null, updatedAt: null })
  const kept = await ask('PUT', JSON.stringify({ host: runtimeNodeRefId }))
  expect(await kept.json()).toEqual({
    host: runtimeNodeRefId,
    updatedAt: '2026-12-12T16:00:00.000Z',
  })
  expect(parsePiDeviceOctyHost(await (await ask('GET')).json())).toEqual({
    host: runtimeNodeRefId,
    updatedAt: '2026-12-12T16:00:00.000Z',
  })
  expect((await (await ask('PUT', JSON.stringify({ host: 'off' }))).json()).host).toBe('off')
  for (const body of ['{"host":"desk"}', '{"host":1}', '{}', 'nope', '[]'])
    expect((await ask('PUT', body)).status).toBe(400)
  expect((await (await ask('GET')).json()).host).toBe('off')
})

test('background work is kept per agent, and a change against an older revision is refused', async () => {
  const at = Date.parse('2026-12-25T00:20:42.000Z')
  const hub = new PiDeviceRelayHub(
    { ...state(), storage: memoryStorage(new Map()) },
    1_000,
    () => at
  )
  const ask = (method: string, search = '', body?: unknown) =>
    handleRelayObjectRequest(
      hub,
      new Request(`https://pi-device-relay.invalid/background${search}`, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      () => {
        throw new Error('no socket')
      }
    )
  const read = async (agent: string) => (await ask('GET', `?agent=${agent}`)).json()
  const put = (change: unknown) => ask('PUT', '', change)
  const pause = { agentId: 'octy', state: 'paused', expectedRevision: 7 }
  expect(await read('octy')).toEqual({ state: 'running', revision: 0, changedAt: null })
  // The first change goes on from the revision of the person's own machine.
  const paused = { state: 'paused', revision: 8, changedAt: '2026-12-25T00:20:42.000Z' }
  expect(await (await put(pause)).json()).toEqual(paused)
  expect((await put({ ...pause, state: 'running' })).status).toBe(409)
  expect(await read('octy')).toEqual(paused)
  expect(await read('scout')).toMatchObject({ state: 'running', revision: 0 })
  const resumed = await put({ ...pause, state: 'running', expectedRevision: 8 })
  expect(await resumed.json()).toMatchObject({ state: 'running', revision: 9 })
  expect((await put({ ...pause, state: 'off' })).status).toBe(400)
  expect((await ask('GET')).status).toBe(400)
})

test("the picker's three relay reads come back in one call, each as its own path answers it", async () => {
  const stored = new Map<string, unknown>()
  const at = Date.parse('2026-12-21T15:00:00.000Z')
  const hub = new PiDeviceRelayHub({ ...state(), storage: memoryStorage(stored) }, 1_000, () => at)
  const get = async (path: string) => {
    const response = await handleRelayObjectRequest(
      hub,
      new Request(`https://pi-device-relay.invalid${path}`),
      accept
    )
    return { status: response.status, text: await response.text() }
  }
  // Before a keyring is published the batch says null, where `/keyring` answers 404.
  const empty = JSON.parse((await get('/machines')).text)
  expect(empty).toEqual({
    keyring: null,
    presence: JSON.parse((await get('/presence')).text),
    octyHost: JSON.parse((await get('/octy-host')).text),
  })
  expect((await get('/keyring')).status).toBe(404)
  hub.connect(new FakeSocket(), runtimeNodeRefId, at + 3_600_000)
  await Bun.sleep(0)
  await handleRelayObjectRequest(
    hub,
    new Request('https://pi-device-relay.invalid/octy-host', {
      method: 'PUT',
      body: JSON.stringify({ host: runtimeNodeRefId }),
    }),
    accept
  )
  const batch = JSON.parse((await get('/machines')).text)
  expect(batch.presence).toEqual(JSON.parse((await get('/presence')).text))
  expect(parsePiDeviceRelayPresence(batch.presence)).toHaveLength(1)
  expect(batch.octyHost).toEqual(JSON.parse((await get('/octy-host')).text))
  expect(batch.octyHost.host).toBe(runtimeNodeRefId)
})

test('a queued command and its answer never hold the plaintext: a canary prompt stays sealed', async () => {
  const stored = new Map<string, unknown>()
  const at = Date.parse('2026-10-31T12:00:00.000Z')
  const hub = new PiDeviceRelayHub({ ...state(), storage: memoryStorage(stored) }, 1_000, () => at)
  const canary = 'CANARY-7f3e-octy-prompt-never-on-the-server'
  const machine = await generateRelayEncryptionKeyPair()
  const session = await generateRelaySigningKeyPair('session')
  const envelope = await sealAuthenticatedRelayCommand({
    workspaceId,
    targetDeviceId: runtimeNodeRefId,
    commandId: `cmd_${'c'.repeat(32)}`,
    payloadType: 'device_request',
    payloadSchemaVersion: 1,
    issuedAt: new Date(at).toISOString(),
    expiresAt: new Date(at + 10 * 60_000).toISOString(),
    plaintext: new TextEncoder().encode(
      JSON.stringify({ method: 'POST', path: '/v1/x', body: canary })
    ),
    recipient: { keyId: machine.keyId, publicKey: machine.publicKey },
    sender: { keyId: session.keyId, principalId: 'user:alice', privateKey: session.privateKey },
    returnKey: await generateRelayEncryptionKeyPair(),
  })
  const response = await handleRelayObjectRequest(
    hub,
    new Request('https://pi-device-relay.invalid/envelope', {
      method: 'POST',
      headers: { ...to(runtimeNodeRefId), 'x-pi-relay-queue': '1' },
      body: JSON.stringify({
        type: 'envelope',
        id: 'q'.repeat(32),
        envelope: JSON.stringify(envelope),
      }),
    }),
    accept
  )
  expect(response.status).toBe(202)
  const everything = JSON.stringify([...stored.entries()])
  expect(everything).toContain(`cmd_${'c'.repeat(32)}`)
  expect(everything).not.toContain(canary)
  expect(everything).not.toContain(Buffer.from(canary).toString('base64url'))
})

/** A sealed-looking envelope with the routing fields the relay reads, and nothing it can open. */
function queuedEnvelope(commandId: string, at: number, lifetimeMs = 10 * 60_000) {
  return JSON.stringify({
    targetDeviceId: runtimeNodeRefId,
    commandId,
    issuedAt: new Date(at).toISOString(),
    expiresAt: new Date(at + lifetimeMs).toISOString(),
    ciphertext: 'opaque',
  })
}

/** Waits until the relay has sent `count` frames on `socket`, failing by name if it never does. */
async function sentAtLeast(socket: FakeSocket, count: number, withinMs = 5_000) {
  const deadline = performance.now() + withinMs
  while (socket.sent.length < count) {
    if (performance.now() > deadline)
      throw new Error(`the relay sent ${socket.sent.length} of ${count} expected frames`)
    await Bun.sleep(0)
  }
}

/** Answers each frame the socket was sent, in order, with what `reply` says for it. */
async function answerFrames(
  hub: PiDeviceRelayHub<FakeSocket>,
  socket: FakeSocket,
  count: number,
  reply: (sent: { type: string; id: string; envelope?: string; keyring?: string }) => number
) {
  for (let index = 0; index < count; index += 1) {
    await sentAtLeast(socket, index + 1)
    const sent = JSON.parse(socket.sent[index]!)
    hub.message(
      socket,
      JSON.stringify({ type: 'response', id: sent.id, status: reply(sent), body: '' })
    )
  }
}

test('a command kept while its machine was offline goes out only after the machine took the newest keyring', async () => {
  const stored = new Map<string, unknown>()
  const relayState = { ...state(), storage: memoryStorage(stored) }
  const at = Date.parse('2026-10-31T12:00:00.000Z')
  const hub = new PiDeviceRelayHub(relayState, 1_000, () => at)
  // While the machine is offline a session queues a command, and then the primary device revokes
  // that session and publishes the keyring that says so.
  expect(
    await hub.enqueue({
      deviceId: runtimeNodeRefId,
      principalId: 'user:alice',
      frame: { type: 'envelope', id: 'a'.repeat(32), envelope: queuedEnvelope('cmd_revoked0', at) },
    })
  ).toMatchObject({})
  expect(await hub.publishKeyring(JSON.stringify({ workspaceId, revision: 3 }), 3)).toBeUndefined()

  // The machine refuses the keyring (or does not answer): the command is not sent and stays
  // queued, so it is never checked against the keyring the machine held before.
  const refusing = new FakeSocket()
  hub.connect(refusing, runtimeNodeRefId, at + 3_600_000)
  const refused = hub.catchUp(refusing, runtimeNodeRefId)
  await answerFrames(hub, refusing, 1, () => 400)
  expect(await refused).toBe(0)
  expect(refusing.sent.map((text) => JSON.parse(text).type)).toEqual(['keyring'])
  expect(await hub.queuedResult('user:alice', 'cmd_revoked0')).toMatchObject({ state: 'queued' })

  // Next connection: the keyring goes first, and the command follows only once it was taken.
  const socket = new FakeSocket()
  hub.connect(socket, runtimeNodeRefId, at + 3_600_000)
  const caughtUp = hub.catchUp(socket, runtimeNodeRefId)
  await sentAtLeast(socket, 1)
  await Bun.sleep(5)
  expect(socket.sent).toHaveLength(1)
  expect(JSON.parse(socket.sent[0]!).type).toBe('keyring')
  // The machine verifies the revocation and refuses the command with its own code.
  await answerFrames(hub, socket, 2, (sent) => (sent.type === 'keyring' ? 204 : 401))
  expect(await caughtUp).toBe(1)
  expect(JSON.parse(socket.sent[1]!).type).toBe('envelope')
  expect(await hub.queuedResult('user:alice', 'cmd_revoked0')).toMatchObject({
    state: 'answered',
    status: 401,
  })
})

test('two quick reconnects deliver each queued command once and in order, including one kept meanwhile', async () => {
  const stored = new Map<string, unknown>()
  const at = Date.parse('2026-10-31T12:00:00.000Z')
  const hub = new PiDeviceRelayHub({ ...state(), storage: memoryStorage(stored) }, 1_000, () => at)
  const keep = (index: number) =>
    hub.enqueue({
      deviceId: runtimeNodeRefId,
      principalId: 'user:alice',
      frame: {
        type: 'envelope',
        id: `${index}`.padStart(32, '0'),
        envelope: queuedEnvelope(`cmd_${String(index).padStart(8, '0')}`, at),
      },
    })
  for (const index of [1, 2, 3]) expect(await keep(index)).toMatchObject({})
  const socket = new FakeSocket()
  hub.connect(socket, runtimeNodeRefId, at + 3_600_000)
  // Two deliveries start at once, as two connections in quick succession would start them.
  const first = hub.deliverQueued(runtimeNodeRefId)
  const second = hub.deliverQueued(runtimeNodeRefId)
  await sentAtLeast(socket, 1)
  // A fourth command is kept while the first is still out; it goes after the third.
  expect(await keep(4)).toMatchObject({})
  await answerFrames(hub, socket, 4, () => 200)
  expect((await first) + (await second)).toBe(4)
  expect(
    socket.sent.map((text) => JSON.parse(JSON.parse(text).envelope).commandId as string)
  ).toEqual(['cmd_00000001', 'cmd_00000002', 'cmd_00000003', 'cmd_00000004'])
})

test('a command sent while queued commands are still going out waits behind them', async () => {
  const stored = new Map<string, unknown>()
  const at = Date.parse('2026-10-31T12:00:00.000Z')
  const hub = new PiDeviceRelayHub({ ...state(), storage: memoryStorage(stored) }, 1_000, () => at)
  expect(
    await hub.enqueue({
      deviceId: runtimeNodeRefId,
      principalId: 'user:alice',
      frame: { type: 'envelope', id: 'q'.repeat(32), envelope: queuedEnvelope('cmd_queued00', at) },
    })
  ).toMatchObject({})
  const socket = new FakeSocket()
  hub.connect(socket, runtimeNodeRefId, at + 3_600_000)
  const draining = hub.deliverQueued(runtimeNodeRefId)
  await sentAtLeast(socket, 1)
  // The session sends its next command now; the relay holds it until the queued one is answered.
  const live = handleRelayObjectRequest(
    hub,
    new Request('https://pi-device-relay.invalid/envelope', {
      method: 'POST',
      headers: to(runtimeNodeRefId),
      body: JSON.stringify({
        type: 'envelope',
        id: 'l'.repeat(32),
        envelope: queuedEnvelope('cmd_live0000', at),
      }),
    }),
    accept
  )
  await Bun.sleep(5)
  expect(socket.sent).toHaveLength(1)
  await answerFrames(hub, socket, 2, () => 200)
  expect(await draining).toBe(1)
  expect((await live).status).toBe(200)
  expect(
    socket.sent.map((text) => JSON.parse(JSON.parse(text).envelope).commandId as string)
  ).toEqual(['cmd_queued00', 'cmd_live0000'])
})

test('a queued command whose machine dropped before answering stays queued and its result is collected later', async () => {
  const stored = new Map<string, unknown>()
  const at = Date.parse('2026-10-31T12:00:00.000Z')
  const hub = new PiDeviceRelayHub({ ...state(), storage: memoryStorage(stored) }, 1_000, () => at)
  for (const id of ['cmd_flapped0', 'cmd_behind00'])
    expect(
      await hub.enqueue({
        deviceId: runtimeNodeRefId,
        principalId: 'user:alice',
        frame: { type: 'envelope', id: id.padEnd(32, 'x'), envelope: queuedEnvelope(id, at) },
      })
    ).toMatchObject({})
  const first = new FakeSocket()
  hub.connect(first, runtimeNodeRefId, at + 3_600_000)
  const dropped = hub.deliverQueued(runtimeNodeRefId)
  await sentAtLeast(first, 1)
  // The socket drops while the first command is out: nothing is recorded as its result, and the
  // command behind it is not sent on a socket that is gone.
  first.close()
  hub.closed(first)
  expect(await dropped).toBe(0)
  expect(first.sent).toHaveLength(1)
  expect(await hub.queuedResult('user:alice', 'cmd_flapped0')).toMatchObject({ state: 'queued' })

  // The machine reconnects: the same command goes again first, and the machine's answer (here
  // the result it kept from the first run) waits for the session.
  const second = new FakeSocket()
  hub.connect(second, runtimeNodeRefId, at + 3_600_000)
  const redelivered = hub.deliverQueued(runtimeNodeRefId)
  await answerFrames(hub, second, 2, () => 200)
  expect(await redelivered).toBe(2)
  expect(
    second.sent.map((text) => JSON.parse(JSON.parse(text).envelope).commandId as string)
  ).toEqual(['cmd_flapped0', 'cmd_behind00'])
  expect(await hub.queuedResult('user:alice', 'cmd_flapped0')).toMatchObject({
    state: 'answered',
    status: 200,
  })
})

test('a queued command still reads as queued to its session while its machine runs it', async () => {
  const stored = new Map<string, unknown>()
  let at = Date.parse('2026-10-31T12:00:00.000Z')
  const hub = new PiDeviceRelayHub({ ...state(), storage: memoryStorage(stored) }, 1_000, () => at)
  const read = (principal: string) =>
    handleRelayObjectRequest(
      hub,
      new Request(
        `https://pi-device-relay.invalid/queued?principal=${principal}&command=cmd_running0`,
        { method: 'GET' }
      ),
      accept
    )
  expect(
    await hub.enqueue({
      deviceId: runtimeNodeRefId,
      principalId: 'user:alice',
      frame: { type: 'envelope', id: 'r'.repeat(32), envelope: queuedEnvelope('cmd_running0', at) },
    })
  ).toMatchObject({})
  const socket = new FakeSocket()
  hub.connect(socket, runtimeNodeRefId, at + 3_600_000)
  const delivering = hub.deliverQueued(runtimeNodeRefId)
  await sentAtLeast(socket, 1)
  // The machine is running it: the session that polls now must not read it as gone (a 404 made
  // the browser forget the command, so its answer was collected only after a reload).
  expect(await (await read('user:alice')).json()).toMatchObject({
    state: 'queued',
    deviceId: runtimeNodeRefId,
  })
  // Still only for its sender, and it is not queued a second time meanwhile.
  expect((await read('user:mallory')).status).toBe(404)
  expect(
    await hub.enqueue({
      deviceId: runtimeNodeRefId,
      principalId: 'user:alice',
      frame: { type: 'envelope', id: 's'.repeat(32), envelope: queuedEnvelope('cmd_running0', at) },
    })
  ).toBe('RELAY_QUEUE_FULL')
  // It cannot be withdrawn once it is out.
  expect(await hub.withdraw('user:alice', 'cmd_running0')).toBe(false)
  await answerFrames(hub, socket, 1, () => 200)
  expect(await delivering).toBe(1)
  expect(await (await read('user:alice')).json()).toMatchObject({ state: 'answered', status: 200 })
  expect([...stored.keys()].filter((key) => key.startsWith('flight:'))).toEqual([])

  // A marker left behind by a relay object that restarted mid-run does not read as queued forever.
  stored.set('flight:cmd_orphan00', {
    deviceId: runtimeNodeRefId,
    principalId: 'user:alice',
    expiresAt: at + 600_000,
    sentAt: at,
  })
  expect(await hub.queuedResult('user:alice', 'cmd_orphan00')).toMatchObject({ state: 'queued' })
  at += 1_000 + 60_000
  expect(await hub.queuedResult('user:alice', 'cmd_orphan00')).toBeUndefined()
  expect(stored.has('flight:cmd_orphan00')).toBe(false)
})

test('a queued command the machine could not take yet (its host was not ready) stays queued', async () => {
  const stored = new Map<string, unknown>()
  const at = Date.parse('2026-10-31T12:00:00.000Z')
  const hub = new PiDeviceRelayHub({ ...state(), storage: memoryStorage(stored) }, 1_000, () => at)
  expect(
    await hub.enqueue({
      deviceId: runtimeNodeRefId,
      principalId: 'user:alice',
      frame: { type: 'envelope', id: 'h'.repeat(32), envelope: queuedEnvelope('cmd_notready', at) },
    })
  ).toMatchObject({})
  const socket = new FakeSocket()
  hub.connect(socket, runtimeNodeRefId, at + 3_600_000)
  const refused = hub.deliverQueued(runtimeNodeRefId)
  await answerFrames(hub, socket, 1, () => 503)
  expect(await refused).toBe(0)
  expect(await hub.queuedResult('user:alice', 'cmd_notready')).toMatchObject({ state: 'queued' })
  // Once the host is ready, the next delivery runs it and its answer waits for the session.
  const retried = hub.deliverQueued(runtimeNodeRefId)
  await answerFrames(hub, socket, 2, () => 200)
  expect(await retried).toBe(1)
  expect(await hub.queuedResult('user:alice', 'cmd_notready')).toMatchObject({
    state: 'answered',
    status: 200,
  })
})

test('the relay object keeps one sync budget per account for its workspace', async () => {
  const hub = new PiDeviceRelayHub(state(), 50, () => 0)
  const take = (principal: string) =>
    handleRelayObjectRequest(
      hub,
      new Request(`https://pi-device-relay.invalid/sync-rate?principal=${principal}`, {
        method: 'POST',
      }),
      accept
    )
  for (let call = 0; call < SYNC_RATE_LIMIT; call++) expect((await take('user:a')).status).toBe(204)
  const refused = await take('user:a')
  expect(refused.status).toBe(429)
  expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0)
  expect((await take('user:b')).status).toBe(204)
  expect(
    (
      await handleRelayObjectRequest(
        hub,
        new Request('https://pi-device-relay.invalid/sync-rate', { method: 'POST' }),
        accept
      )
    ).status
  ).toBe(400)
})

test('a command sent while a reconnected machine is still taking the keyring waits behind the queued ones', async () => {
  const stored = new Map<string, unknown>()
  const at = Date.parse('2026-10-31T12:00:00.000Z')
  const hub = new PiDeviceRelayHub({ ...state(), storage: memoryStorage(stored) }, 1_000, () => at)
  expect(
    await hub.enqueue({
      deviceId: runtimeNodeRefId,
      principalId: 'user:alice',
      frame: { type: 'envelope', id: 'q'.repeat(32), envelope: queuedEnvelope('cmd_queued00', at) },
    })
  ).toMatchObject({})
  expect(await hub.publishKeyring(JSON.stringify({ workspaceId, revision: 2 }), 2)).toBeUndefined()
  const socket = new FakeSocket()
  hub.connect(socket, runtimeNodeRefId, at + 3_600_000)
  const caughtUp = hub.catchUp(socket, runtimeNodeRefId)
  await sentAtLeast(socket, 1)
  // The keyring is out and unanswered when the session sends its next command.
  const live = handleRelayObjectRequest(
    hub,
    new Request('https://pi-device-relay.invalid/envelope', {
      method: 'POST',
      headers: to(runtimeNodeRefId),
      body: JSON.stringify({
        type: 'envelope',
        id: 'l'.repeat(32),
        envelope: queuedEnvelope('cmd_live0000', at),
      }),
    }),
    accept
  )
  await Bun.sleep(5)
  expect(socket.sent).toHaveLength(1)
  await answerFrames(hub, socket, 3, (sent) => (sent.type === 'keyring' ? 204 : 200))
  expect(await caughtUp).toBe(1)
  expect((await live).status).toBe(200)
  expect(socket.sent.map((text) => JSON.parse(text).type)).toEqual([
    'keyring',
    'envelope',
    'envelope',
  ])
  expect(
    socket.sent.slice(1).map((text) => JSON.parse(JSON.parse(text).envelope).commandId as string)
  ).toEqual(['cmd_queued00', 'cmd_live0000'])
})

test('a command waiting on a replaced socket also waits for the new socket to take the keyring and catch up', async () => {
  const stored = new Map<string, unknown>()
  const at = Date.parse('2026-10-31T12:00:00.000Z')
  const hub = new PiDeviceRelayHub({ ...state(), storage: memoryStorage(stored) }, 1_000, () => at)
  expect(
    await hub.enqueue({
      deviceId: runtimeNodeRefId,
      principalId: 'user:alice',
      frame: { type: 'envelope', id: 'q'.repeat(32), envelope: queuedEnvelope('cmd_queued00', at) },
    })
  ).toMatchObject({})
  expect(await hub.publishKeyring(JSON.stringify({ workspaceId, revision: 2 }), 2)).toBeUndefined()
  // Socket A connects and gets the keyring; it has not answered when the session sends a command.
  const first = new FakeSocket()
  hub.connect(first, runtimeNodeRefId, at + 3_600_000)
  const firstCatchUp = hub.catchUp(first, runtimeNodeRefId)
  await sentAtLeast(first, 1)
  const live = handleRelayObjectRequest(
    hub,
    new Request('https://pi-device-relay.invalid/envelope', {
      method: 'POST',
      headers: to(runtimeNodeRefId),
      body: JSON.stringify({
        type: 'envelope',
        id: 'l'.repeat(32),
        envelope: queuedEnvelope('cmd_live0000', at),
      }),
    }),
    accept
  )
  await Bun.sleep(5)
  // Socket B replaces A before A answers; B's catch-up is chained behind A's delivery.
  const second = new FakeSocket()
  hub.connect(second, runtimeNodeRefId, at + 3_600_000)
  const secondCatchUp = hub.catchUp(second, runtimeNodeRefId)
  first.close()
  hub.closed(first)
  expect(await firstCatchUp).toBe(0)
  // A's delivery is over, but B has not taken the keyring: the live command still waits.
  await sentAtLeast(second, 1)
  await Bun.sleep(5)
  expect(second.sent.map((text) => JSON.parse(text).type)).toEqual(['keyring'])
  await answerFrames(hub, second, 3, (sent) => (sent.type === 'keyring' ? 204 : 200))
  expect(await secondCatchUp).toBe(1)
  expect((await live).status).toBe(200)
  expect(second.sent.map((text) => JSON.parse(text).type)).toEqual([
    'keyring',
    'envelope',
    'envelope',
  ])
  expect(
    second.sent.slice(1).map((text) => JSON.parse(JSON.parse(text).envelope).commandId as string)
  ).toEqual(['cmd_queued00', 'cmd_live0000'])
})

test('a command id already queued for one machine is not queued again for another', async () => {
  const stored = new Map<string, unknown>()
  const at = Date.parse('2026-10-31T12:00:00.000Z')
  const hub = new PiDeviceRelayHub({ ...state(), storage: memoryStorage(stored) }, 1_000, () => at)
  const otherDevice = `rnr_${'3'.repeat(26)}`
  const keep = (deviceId: string, principalId: string, id: string) =>
    hub.enqueue({
      deviceId,
      principalId,
      frame: { type: 'envelope', id: id.repeat(32), envelope: queuedEnvelope('cmd_shared00', at) },
    })
  expect(await keep(runtimeNodeRefId, 'user:alice', 'a')).toMatchObject({})
  // A second copy under the same id would share the one result slot and hide the first.
  expect(await keep(otherDevice, 'user:alice', 'b')).toBe('RELAY_QUEUE_FULL')
  expect(await keep(otherDevice, 'user:bob', 'c')).toBe('RELAY_QUEUE_FULL')
  expect(await hub.queuedResult('user:alice', 'cmd_shared00')).toMatchObject({
    state: 'queued',
    deviceId: runtimeNodeRefId,
  })
  // Once withdrawn, the session may queue it for the machine it picks instead.
  expect(await hub.withdraw('user:alice', 'cmd_shared00')).toBe(true)
  expect(await keep(otherDevice, 'user:alice', 'd')).toMatchObject({})
})

test('the presence list stays readable past its bound and keeps the machines online now', async () => {
  let at = Date.parse('2026-10-30T12:00:00.000Z')
  const stored = new Map<string, unknown>()
  const relayState = { ...state(), storage: memoryStorage(stored) }
  const hub = new PiDeviceRelayHub(relayState, 1_000, () => at)
  const online = new FakeSocket()
  hub.connect(online, runtimeNodeRefId, at + 3_600_000)
  await Bun.sleep(0)
  for (let index = 0; index < PRESENCE_MACHINES + 4; index += 1) {
    at += 1_000
    const socket = new FakeSocket()
    hub.connect(socket, `rnr_${String(index).padStart(26, '0')}`, at + 60_000)
    await Bun.sleep(0)
    socket.close()
  }
  const machines = await hub.presence()
  expect(parsePiDeviceRelayPresence({ machines })).toHaveLength(PRESENCE_MACHINES)
  expect(machines.find((machine) => machine.deviceId === runtimeNodeRefId)?.online).toBe(true)
  // The one seen longest ago gives way to the newest.
  const ids = machines.map((machine) => machine.deviceId)
  expect(ids).not.toContain(`rnr_${'0'.repeat(26)}`)
  expect(ids).toContain(`rnr_${String(PRESENCE_MACHINES + 3).padStart(26, '0')}`)
  expect(Object.keys(stored.get('machine-presence') as object)).toHaveLength(PRESENCE_MACHINES)
})

test('a signed device denial is scoped to one request and survives automatic enrollment', async () => {
  const relayState = { ...state(), storage: memoryStorage(new Map()) }
  let at = Date.parse('2026-10-30T12:00:00.000Z')
  const hub = new PiDeviceRelayHub(relayState, 1_000, () => at)
  const primary = await generateRelaySigningKeyPair('device')
  const requester = await generateRelaySigningKeyPair('device')
  const encryption = await generateRelayEncryptionKeyPair()
  const input = {
    principalId: 'user:alice',
    label: 'Studio desktop',
    deviceId: runtimeNodeRefId,
    signingPublicKey: requester.publicKey,
    encryptionPublicKey: encryption.publicKey,
    encryptionKeySignature: Buffer.alloc(64, 4).toString('base64url'),
  }
  const original = await hub.requestSessionApproval(input)
  expect(original).not.toBeNull()
  expect((await hub.requestSessionApproval(input))?.requestId).toBe(original!.requestId)
  const signature = encodeBase64Url(
    new Uint8Array(
      await crypto.subtle.sign(
        'Ed25519',
        primary.privateKey,
        piRelayDeviceDenialSigningInput(workspaceId, original!)
      )
    )
  )
  const denied = { ...original!, denialSignature: signature }
  expect(await verifyPiRelayDeviceDenial(workspaceId, denied, primary.publicKey)).toBe(true)
  expect(await verifyPiRelayDeviceDenial('elsewhere', denied, primary.publicKey)).toBe(false)
  expect(
    await verifyPiRelayDeviceDenial(
      workspaceId,
      { ...denied, principalId: 'user:bob' },
      primary.publicKey
    )
  ).toBe(false)
  expect(await verifyPiRelayDeviceDenial(workspaceId, denied, requester.publicKey)).toBe(false)
  expect(await hub.denySessionApproval('user:bob', original!.requestId, signature)).toBe(false)
  at += 599_000
  expect(await hub.denySessionApproval(input.principalId, original!.requestId, signature)).toBe(
    true
  )
  at += 2_000
  expect(await hub.allSessionApprovals()).toEqual([])
  expect(await hub.sessionApprovals('user:bob')).toEqual([])
  expect((await hub.requestSessionApproval(input))?.denialSignature).toBe(signature)
  expect(await hub.closeSessionApproval(input.principalId, original!.requestId)).toBe(false)
  expect((await hub.requestSessionApproval(input, 'invalid-request'))?.requestId).toBe(
    original!.requestId
  )
  const retried = await hub.requestSessionApproval(input, original!.requestId)
  expect(retried?.requestId).not.toBe(original!.requestId)
  expect(retried?.denialSignature).toBeUndefined()
  expect((await hub.requestSessionApproval(input, original!.requestId))?.requestId).toBe(
    retried?.requestId
  )
  expect(await hub.allSessionApprovals()).toEqual([retried])
  for (let index = 0; index <= PI_RELAY_SESSION_APPROVAL_LIMIT; index += 1) {
    const entry = await hub.requestSessionApproval({ ...input, deviceId: `other-device-${index}` })
    expect(entry).not.toBeNull()
    if (entry)
      expect(await hub.denySessionApproval(input.principalId, entry.requestId, signature)).toBe(
        true
      )
  }
  expect(
    (await hub.sessionApprovals(input.principalId)).filter((row) => row.denialSignature)
  ).toHaveLength(PI_RELAY_SESSION_APPROVAL_LIMIT)
  expect(await hub.allSessionApprovals()).toEqual([retried])
})

const keyringText = (revision: number, issuedAt = 'a') =>
  JSON.stringify({ workspaceId, revision, issuedAt })

test('the relay never stores a lower keyring or a second one at a revision it holds', async () => {
  const stored = new Map<string, unknown>()
  const hub = new PiDeviceRelayHub({ ...state(), storage: memoryStorage(stored) }, 1_000, () => 0)
  const keyring = keyringText
  expect(await hub.publishKeyring(keyring(5), 5, 0)).toBeUndefined()
  // A made-up conflict answer cannot be followed by a rollback: lower is refused, with or
  // without the revision the worker verified against.
  expect(await hub.publishKeyring(keyring(4), 4, 5)).toBe('conflict')
  expect(await hub.publishKeyring(keyring(4), 4)).toBe('conflict')
  // Two keyrings at one revision (equivocation) are refused; the same one is handed over again.
  expect(await hub.publishKeyring(keyring(5, 'b'), 5, 5)).toBe('conflict')
  expect(await hub.publishKeyring(keyring(5), 5, 5)).toBeUndefined()
  expect(stored.get('sender-keyring')).toBe(keyring(5))
  expect(await hub.publishKeyring(keyring(6), 6, 5)).toBeUndefined()
  expect(stored.get('sender-keyring')).toBe(keyring(6))
})

// CP190-F46: the relay keeps every revision, so a machine that skipped some walks each one.
test('the relay keeps each keyring revision and serves the ones after a revision in order', async () => {
  const stored = new Map<string, unknown>()
  const hub = new PiDeviceRelayHub({ ...state(), storage: memoryStorage(stored) }, 1_000, () => 0)
  // A keyring stored before revisions were kept is kept once a newer one replaces it.
  stored.set('sender-keyring', keyringText(3))
  for (const revision of [4, 5, 6]) await hub.publishKeyring(keyringText(revision), revision)
  expect(await hub.storedKeyringRevisions(3)).toEqual([keyringText(4), keyringText(5)])
  expect(await hub.storedKeyringRevisions(2)).toEqual([3, 4, 5].map((r) => keyringText(r)))
  expect(await hub.storedKeyringRevisions(5)).toEqual([])
  expect(await hub.storedKeyringRevision(6)).toBe(keyringText(6))
  // A revision the relay never kept ends the walk there.
  expect(await hub.storedKeyringRevisions(0)).toEqual([])
  const read = (after: string) =>
    handleRelayObjectRequest(
      hub,
      new Request(`https://pi-device-relay.invalid/keyring/revisions?after=${after}`),
      accept
    )
  expect(await (await read('4')).json()).toEqual({ keyrings: [keyringText(5)] })
  expect((await read('-1')).status).toBe(400)
  expect((await read('x')).status).toBe(400)
})

test('a machine that must walk from an older keyring is handed each kept revision, then the newest', async () => {
  const stored = new Map<string, unknown>()
  const relayState = { ...state(), storage: memoryStorage(stored) }
  const hub = new PiDeviceRelayHub(relayState, 1_000, () => 0)
  for (const revision of [4, 5, 6, 7]) await hub.publishKeyring(keyringText(revision), revision)
  const socket = new FakeSocket()
  hub.connect(socket, runtimeNodeRefId, 3_600_000)
  const taken = hub.sendStoredKeyring(socket)
  // The machine holds revision 4: it refuses a jump to 7 and takes each step after 4 in turn.
  const handed: number[] = []
  for (let index = 0; index < 4; index += 1) {
    await sentAtLeast(socket, index + 1)
    const sent = JSON.parse(socket.sent[index]!)
    const revision = JSON.parse(sent.keyring).revision as number
    handed.push(revision)
    const walk = index === 0
    hub.message(
      socket,
      JSON.stringify({
        type: 'response',
        id: sent.id,
        status: walk ? 409 : 200,
        body: JSON.stringify(
          walk ? { code: 'RELAY_KEYRING_PATH_REQUIRED', revision: 4 } : { revision }
        ),
      })
    )
  }
  expect(await taken).toBe(true)
  expect(handed).toEqual([7, 5, 6, 7])

  // A step the machine refuses (a fork) ends the walk with that refusal.
  const refusing = new FakeSocket()
  hub.connect(refusing, runtimeNodeRefId, 3_600_000)
  const refused = hub.sendStoredKeyring(refusing)
  for (let index = 0; index < 2; index += 1) {
    await sentAtLeast(refusing, index + 1)
    const sent = JSON.parse(refusing.sent[index]!)
    hub.message(
      refusing,
      JSON.stringify({
        type: 'response',
        id: sent.id,
        status: index === 0 ? 409 : 400,
        body: JSON.stringify(
          index === 0
            ? { code: 'RELAY_KEYRING_PATH_REQUIRED', revision: 4 }
            : { code: 'RELAY_KEYRING_INVALID' }
        ),
      })
    )
  }
  expect(await refused).toBe(false)
  await Bun.sleep(5)
  expect(refusing.sent).toHaveLength(2)
})

test('under a version 2 keyring a new content key version is kept only when named', async () => {
  const { keep, publish } = contentKeyRelay()
  const primary = await keyHolder('rnr_01JABCDEF0123456789ABCDEFH')
  const reader = await keyHolder()
  // A version 1 keyring (one signer): an older desktop may still start a version unnamed.
  const first = await primaryKeyring(primary, 1, [reader.entry])
  await keep(first)
  expect(await publish([await signedWrap(first, primary, reader, 1)])).toBe(204)
  // Several managers: a new version only with `creates`, so two never share a number.
  const second = await managedKeyring(first, primary, [primary], [primary.entry, reader.entry])
  await keep(second)
  const wrap = (ckv: number) => signedWrap(second, primary, reader, ckv)
  expect(await publish([await wrap(2)])).toBe(412)
  expect(await publish([await wrap(2)], 2)).toBe(204)
  // Re-wrapping a kept version needs no name.
  expect(await publish([await wrap(1)])).toBe(204)
  expect(await publish([await wrap(3)], 2)).toBe(412)
})
