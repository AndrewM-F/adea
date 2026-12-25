// The machine's Pi device plumbing: the keychain seed and the keys derived from it, pairing as a
// local_device runtime node, the node-signed relay assertion, and the relay client that forwards
// Adea's lead calls to the loopback Pi host.
import { PI_DEVICE_RELAY_HANDOVER_HEADER } from '../../../packages/types/src/pi-device-relay'
import { hostContentKeyWrapsPath } from '../shell/src/pi-device/host-content-keys'
import type { PiSyncKinds } from '../shell/src/pi-device/sync/surface'
import type { OctySpendCapUsd } from '../../../packages/types/src/octy-spend-cap'
import { piSyncWrapsPath } from '../shell/src/pi-device/sync/content-keys'
import { describe, expect, test } from 'bun:test'
import { createHash, createPublicKey, verify } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  classifySecurityFailure,
  createInMemoryVaultKeyStore,
  createSystemVaultKeyStore,
  KeychainAccessError,
  type VaultKeyStore,
} from '../shell/src/dev-runtime/vault'
import { resolveBootCredentialStore } from '../shell/src/bun/boot-credential-store'
import { CredentialStorePendingError } from '../shell/src/desktop-auth-store'
import { signPiDeviceAssertion } from '../shell/src/pi-device/assertion'
import {
  PI_HOST_READY_RECHECK_MS,
  PI_HOST_READY_TIMEOUT_MS,
  piHostEnvironment,
  parsePiHostSpendAlert,
  piHostSecrets,
  isPiHostWarningLine,
  startPiHost,
  verifyPiHostBundle,
  type PiHostState,
  piHostLogPath,
  piHostLogWriter,
  pumpPiHostLines,
  redactPiHostLogLine,
} from '../shell/src/pi-device/host'
import {
  PAIRING_RECHECK_MS,
  PI_HOST_BUNDLE_PIN,
  createPiDeviceManager,
  freeLoopbackPort,
  packagedPiHostBundlePath,
  readPiHostBundlePin,
  releaseAsksForOcty,
  releaseHasEngineSwitch,
  resolvePiHostBundle,
} from '../shell/src/pi-device/index'
import {
  PI_DEVICE_SEED_ACCOUNT,
  PI_DEVICE_SEED_SERVICE,
  derivePiDeviceIdentity,
  loadPiDeviceSeed,
} from '../shell/src/pi-device/identity'
import { hostIdFor } from '../shell/src/pi-device/host-id'
import {
  PiDevicePairingError,
  pairPiDevice,
  type PiDevicePairing,
} from '../shell/src/pi-device/pairing'
import {
  RELAY_ASSERTION_LIFETIME_MS,
  RELAY_HOST_READY_POLL_MS,
  RELAY_REVOKED_CLOSE_CODE,
  RELAY_ROTATE_BEFORE_MS,
  answerRelayEnvelope,
  relayConnectUrl,
  startPiDeviceRelay,
  type RelaySocket,
} from '../shell/src/pi-device/relay-client'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'
import { desktopHeaders } from '../shell/src/pi-device/relay-keyring'
import type { startPiDeviceSync } from '../shell/src/pi-device/sync'
import { stagePiHostBundle } from '../scripts/stage-shell.ts'

const WORKSPACE = '3f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const NODE_REF = 'rnr_01JABCDEF0123456789ABCDEFH'
const KEY_ID = '6f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a'
const ISSUER = `https://runtime-nodes.adea.invalid/${NODE_REF}`
const seed = Buffer.alloc(32, 7)
const CHATS_ONLY: PiSyncKinds = { chats: true, agents: false, artifacts: false }
const onKinds = (kinds: PiSyncKinds) =>
  Object.entries(kinds)
    .flatMap(([kind, on]) => (on ? [kind] : []))
    .join('+')
const identity = derivePiDeviceIdentity(seed)
const publicKey = createPublicKey(identity.signingKey)

function decode(segment: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
}

function verifyToken(token: string) {
  const [header, claims, signature] = token.split('.') as [string, string, string]
  return {
    header: decode(header),
    claims: decode(claims),
    valid: verify(
      null,
      Buffer.from(`${header}.${claims}`),
      publicKey,
      Buffer.from(signature, 'base64url')
    ),
  }
}

/** The device-local principal is a derived user UUID, which the Pi host's intent contract requires. */
const DEVICE_LOCAL_PRINCIPAL = /^user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

describe('Pi device identity', () => {
  test('mints the seed once, keeps it, and derives distinct keys deterministically', () => {
    const store = createInMemoryVaultKeyStore()
    const first = loadPiDeviceSeed(store)
    expect(first.byteLength).toBe(32)
    expect(loadPiDeviceSeed(store).equals(first)).toBe(true)
    expect(store.get(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT)?.equals(first)).toBe(true)

    const again = derivePiDeviceIdentity(Buffer.alloc(32, 7))
    expect(again.signingPublicKey).toBe(identity.signingPublicKey)
    expect(again.hostSecret).toBe(identity.hostSecret)
    const other = derivePiDeviceIdentity(Buffer.alloc(32, 8))
    expect(other.signingPublicKey).not.toBe(identity.signingPublicKey)
    for (const value of [identity.signingPublicKey, identity.encryptionPublicKey])
      expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(identity.signingPublicKey).not.toBe(identity.encryptionPublicKey)
    expect(Buffer.from(identity.hostSecret, 'base64').byteLength).toBe(32)
    expect(identity.hostSecret).not.toBe(seed.toString('base64'))
  })

  test('backs off a timed-out seed write without losing the retained seed', async () => {
    let time = 0
    let writes = 0
    let available = false
    const retained = Buffer.alloc(32, 9)
    const readClock = () => time
    const legacyStore = createSystemVaultKeyStore({
      runSecurity(args) {
        if (args[0] === 'find-generic-password') {
          if (available) return Buffer.from(retained.toString('base64'))
          throw new KeychainAccessError('item_not_found', 'missing')
        }
        writes++
        const failure = classifySecurityFailure({ code: 'ETIMEDOUT', stderr: '' })
        throw new KeychainAccessError(failure.reason, failure.message)
      },
    })
    const { store } = await resolveBootCredentialStore({ legacyStore, runtimeVersion: '1.4.3' })

    expect(() => loadPiDeviceSeed(store, readClock)).toThrow(
      'the OS credential store is unavailable'
    )
    time = 100
    expect(() => loadPiDeviceSeed(store, readClock)).toThrow(
      'the OS credential store is unavailable'
    )
    expect(writes).toBe(1)
    expect(loadPiDeviceSeed(createInMemoryVaultKeyStore(), readClock)).toHaveLength(32)

    available = true
    time = 30_001
    expect(loadPiDeviceSeed(store, readClock)).toEqual(retained)
    expect(writes).toBe(1)
  })

  test('fails closed on a store that cannot keep the seed or holds a malformed one', () => {
    const store = createInMemoryVaultKeyStore()
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, Buffer.alloc(16))
    expect(() => loadPiDeviceSeed(store)).toThrow('PI_DEVICE_SEED_INVALID')
    const forgetful = { get: () => undefined, set: () => undefined, delete: () => undefined }
    expect(() => loadPiDeviceSeed(forgetful)).toThrow('PI_DEVICE_SEED_NOT_RETAINED')
    expect(() => derivePiDeviceIdentity(Buffer.alloc(31))).toThrow('PI_DEVICE_SEED_INVALID')
  })
})

describe('Pi device assertion', () => {
  test('signs one workspace, Adea principal, node issuer and bounded lifetime', () => {
    const now = Date.parse('2026-10-30T12:00:00.000Z')
    const { token, expiresAt } = signPiDeviceAssertion({
      audience: 'adea-pi-relay',
      keyId: KEY_ID,
      issuer: ISSUER,
      controlPlaneWorkspaceId: CP_WORKSPACE,
      signingKey: identity.signingKey,
      now,
      lifetimeMs: 240_000,
    })
    const { header, claims, valid } = verifyToken(token)
    expect(valid).toBe(true)
    expect(header).toEqual({ alg: 'EdDSA', typ: 'JWT', kid: KEY_ID })
    expect(expiresAt).toBe(now + 240_000)
    expect(claims).toMatchObject({
      audience: 'adea-pi-relay',
      credentialKind: 'service',
      issuer: ISSUER,
      keyId: KEY_ID,
      principalId: 'svc_agent-hq',
      projectIds: [],
      scopes: ['execution:read'],
      workspaceIds: [CP_WORKSPACE],
      issuedAt: '2026-10-30T12:00:00.000Z',
      expiresAt: '2026-10-30T12:04:00.000Z',
    })
    for (const lifetimeMs of [0, 300_001])
      expect(() =>
        signPiDeviceAssertion({
          audience: 'adea-pi-relay',
          keyId: KEY_ID,
          issuer: ISSUER,
          controlPlaneWorkspaceId: CP_WORKSPACE,
          signingKey: identity.signingKey,
          now,
          lifetimeMs,
        })
      ).toThrow('PI_DEVICE_ASSERTION_LIFETIME_INVALID')
  })
})

const session = {
  credential: 'desktop-credential',
  sessionId: 'session-1',
  expiresAt: '2099-01-01T00:00:00.000Z',
}
const relayPrimary = {
  principalId: 'user:user-1',
  primaryDeviceId: NODE_REF,
  primarySigningPublicKey: identity.signingPublicKey,
}

function pairingCloud(
  overrides: { node?: Record<string, unknown>; piHost?: unknown; status?: number } = {}
) {
  const calls: Array<{ url: string; init: RequestInit; body: Record<string, unknown> }> = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>
    calls.push({ url, init, body })
    if (url.endsWith('/runtime-nodes'))
      return Response.json({ challenge: { challengeId: 'chal-1', nonce: 'nonce-1' }, node: null })
    if (overrides.status === 426)
      return Response.json({ code: 'update_required', minimumVersion: '0.113.0' }, { status: 426 })
    if (overrides.status) return Response.json({ code: 'revoked' }, { status: overrides.status })
    return Response.json({
      node: {
        id: 'node-1',
        controlPlaneRuntimeNodeRefId: NODE_REF,
        pairingState: 'paired',
        keys: [
          {
            keyId: '11111111-1111-4111-8111-111111111111',
            role: 'signing',
            publicKey: 'old',
            retiredAt: '2026-01-01T00:00:00.000Z',
          },
          { keyId: KEY_ID, role: 'signing', publicKey: identity.signingPublicKey, retiredAt: null },
          {
            keyId: '22222222-2222-4222-8222-222222222222',
            role: 'command_encryption',
            publicKey: identity.encryptionPublicKey,
            retiredAt: null,
          },
        ],
        ...overrides.node,
      },
      piHost:
        overrides.piHost === undefined
          ? {
              controlPlaneWorkspaceId: CP_WORKSPACE,
              assertionIssuer: ISSUER,
              relay: relayPrimary,
            }
          : overrides.piHost,
    })
  }) as unknown as typeof fetch
  const pair = (extra: Partial<Parameters<typeof pairPiDevice>[0]> = {}) =>
    pairPiDevice({
      cloudOrigin: 'https://octy.ink',
      shellOrigin: 'http://127.0.0.1:4789',
      session,
      workspaceId: WORKSPACE,
      identity,
      displayName: 'Test Mac',
      platform: 'darwin-arm64',
      softwareVersion: '0.111.0',
      fetchImpl,
      ...extra,
    })
  return { calls, pair }
}

describe('Pi device pairing', () => {
  test('pairs as a local_device with a signed challenge and returns what the Pi host serves', async () => {
    const cloud = pairingCloud()
    const pairing = await cloud.pair()
    expect(pairing).toEqual({
      runtimeNodeId: 'node-1',
      runtimeNodeRefId: NODE_REF,
      assertionIssuer: ISSUER,
      keyId: KEY_ID,
      controlPlaneWorkspaceId: CP_WORKSPACE,
      relay: relayPrimary,
    })
    expect(cloud.calls.map((call) => call.url)).toEqual([
      `https://octy.ink/api/v1/workspaces/${WORKSPACE}/runtime-nodes`,
      `https://octy.ink/api/v1/workspaces/${WORKSPACE}/runtime-nodes/pair`,
    ])
    expect(cloud.calls[0]!.body).toEqual({ kind: 'local_device' })
    const headers = cloud.calls[1]!.init.headers as Record<string, string>
    expect(headers.authorization).toBe('Desktop desktop-credential')
    expect(headers['x-adea-desktop-session']).toBe('session-1')
    expect(headers.origin).toBe('http://127.0.0.1:4789')
    const registration = cloud.calls[1]!.body
    expect(registration.keys).toEqual([
      { role: 'signing', algorithm: 'ed25519', publicKey: identity.signingPublicKey },
      { role: 'command_encryption', algorithm: 'x25519', publicKey: identity.encryptionPublicKey },
    ])
    const message = `adea-runtime-node-pairing:v1:local_device:${WORKSPACE}:chal-1:nonce-1`
    expect(
      verify(
        null,
        Buffer.from(message),
        publicKey,
        Buffer.from(String(registration.signature), 'base64url')
      )
    ).toBe(true)
    // Nothing secret leaves the machine.
    const sent = JSON.stringify(cloud.calls.map((call) => call.body))
    expect(sent).not.toContain(identity.hostSecret)
    expect(sent).not.toContain(seed.toString('base64'))
    expect(sent).not.toContain(identity.relaySecrets.signingSeed)
    expect(sent).not.toContain(identity.relaySecrets.encryptionPrivateKey)
  })

  test('says which install pairs (Adea Desktop or Adea Server) in its trust metadata', async () => {
    const plain = pairingCloud()
    await plain.pair()
    expect(plain.calls[1]!.body.trustMetadata).toBeUndefined()
    const server = pairingCloud()
    await server.pair({ install: 'server' })
    expect(server.calls[1]!.body).toMatchObject({
      softwareVersion: '0.111.0',
      trustMetadata: { install: 'server' },
    })
  })

  test('sends a workspace-salted host id and never the raw machine id', async () => {
    const machineId = '4c4c4544-0042-3510-8051-c4c04f4e4a32'
    const cloud = pairingCloud()
    await cloud.pair({ machineId: () => machineId })
    const hostId = cloud.calls[1]!.body.hostId
    expect(hostId).toBe(hostIdFor(WORKSPACE, machineId))
    expect(String(hostId)).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(cloud.calls.map((call) => call.body))).not.toContain(machineId)
    // Another workspace sees an unrelated digest for the same computer.
    expect(hostIdFor('00000000-0000-4000-8000-000000000001', machineId)).not.toBe(hostId)
    const unknown = pairingCloud()
    await unknown.pair({ machineId: () => undefined })
    expect(unknown.calls[1]!.body.hostId).toBeUndefined()
  })

  test('keeps the keyring head Adea hands a machine at pairing, to trust the chain from', async () => {
    const keyringHead = {
      keyringVersion: 2,
      revision: 9,
      digest: `sha256:${'a'.repeat(64)}`,
      chain: { index: 3, digest: `sha256:${'b'.repeat(64)}` },
      revoked: [{ senderKeyId: `spk_${'c'.repeat(32)}`, revokedAt: '2026-10-30T12:00:00.000Z' }],
    }
    const cloud = pairingCloud({
      piHost: {
        controlPlaneWorkspaceId: CP_WORKSPACE,
        assertionIssuer: ISSUER,
        relay: { ...relayPrimary, keyringHead },
      },
    })
    expect((await cloud.pair()).relay).toEqual({ ...relayPrimary, keyringHead })
  })

  test('refuses a revoked node, an unsigning deployment, and any malformed answer', async () => {
    const code = async (cloud: ReturnType<typeof pairingCloud>) =>
      cloud.pair().then(
        () => 'paired',
        (error: unknown) => (error instanceof PiDevicePairingError ? error.code : 'thrown')
      )
    expect(await code(pairingCloud({ status: 409 }))).toBe('revoked')
    expect(await code(pairingCloud({ status: 426 }))).toBe('update_required')
    expect(await code(pairingCloud({ node: { pairingState: 'revoked' } }))).toBe('revoked')
    expect(
      await code(
        pairingCloud({
          piHost: { controlPlaneWorkspaceId: null, assertionIssuer: ISSUER },
        })
      )
    ).toBe('malformed')
    expect(await code(pairingCloud({ node: { keys: [] } }))).toBe('malformed')
    for (const assertionIssuer of [
      'https://runtime-nodes.adea.invalid/rnr_01JABCDEF0123456789ABCDEFZ',
      `http://runtime-nodes.adea.invalid/${NODE_REF}`,
      undefined,
    ])
      expect(
        await code(
          pairingCloud({
            piHost: { controlPlaneWorkspaceId: CP_WORKSPACE, assertionIssuer },
          })
        )
      ).toBe('malformed')
    expect(await code(pairingCloud({ node: { controlPlaneRuntimeNodeRefId: 'rnr_bad' } }))).toBe(
      'malformed'
    )
    for (const broken of [
      null,
      { ...relayPrimary, principalId: 'svc_agent-hq' },
      { ...relayPrimary, primaryDeviceId: 'rnr_bad' },
      { ...relayPrimary, primarySigningPublicKey: 'short' },
      { ...relayPrimary, keyringHead: { revision: 'newest' } },
    ])
      expect(
        await code(
          pairingCloud({
            piHost: {
              controlPlaneWorkspaceId: CP_WORKSPACE,
              assertionIssuer: ISSUER,
              relay: broken,
            },
          })
        )
      ).toBe('malformed')
  })
})

const pairing: PiDevicePairing = {
  runtimeNodeId: 'node-1',
  runtimeNodeRefId: NODE_REF,
  assertionIssuer: ISSUER,
  keyId: KEY_ID,
  controlPlaneWorkspaceId: CP_WORKSPACE,
  relay: relayPrimary,
}

function frame(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: 'envelope',
    id: 'envelope-0123456789ab',
    envelope: '{"opaque":"sealed"}',
    ...overrides,
  })
}

class FakeSocket implements RelaySocket {
  sent: string[] = []
  closed: number[] = []
  readonly listeners = new Map<string, (event?: unknown) => void>()
  constructor(
    readonly url: string,
    readonly headers: Record<string, string>
  ) {}
  send(text: string) {
    this.sent.push(text)
  }
  close(code = 1000) {
    this.closed.push(code)
  }
  addEventListener(type: string, listener: (event: never) => void) {
    this.listeners.set(type, listener as (event?: unknown) => void)
  }
  emit(type: 'open' | 'close' | 'message', event?: { data?: unknown; code?: number }) {
    this.listeners.get(type)!(event)
  }
}

function relayHarness(
  hostFetch: typeof fetch,
  host: { ready: boolean; rechecks: number } = { ready: true, rechecks: 0 },
  gate?: Parameters<typeof startPiDeviceRelay>[0]['gate'],
  onRefused?: () => void
) {
  let clock = Date.parse('2026-10-30T12:00:00.000Z')
  const sockets: FakeSocket[] = []
  const timers: Array<{ callback: () => void; ms: number; cleared: boolean }> = []
  const relay = startPiDeviceRelay({
    cloudOrigin: 'https://octy.ink',
    pairing,
    identity,
    hostOrigin: 'http://127.0.0.1:3210',
    hostReady: () => host.ready,
    recheckHost: () => {
      host.rechecks += 1
    },
    ...(gate ? { gate } : {}),
    ...(onRefused ? { onRefused } : {}),
    now: () => clock,
    fetchImpl: hostFetch,
    open: (url, headers) => {
      const socket = new FakeSocket(url, headers)
      sockets.push(socket)
      return socket
    },
    setTimer: (callback, ms) => {
      const timer = { callback, ms, cleared: false }
      timers.push(timer)
      return timer
    },
    clearTimer: (timer) => {
      ;(timer as { cleared: boolean }).cleared = true
    },
  })
  const fire = () => {
    const timer = timers.filter((candidate) => !candidate.cleared).at(-1)!
    timer.cleared = true
    clock += timer.ms
    timer.callback()
    return timer.ms
  }
  /** Time passes with no timer running, as on a machine that sleeps. */
  const sleep = (ms: number) => {
    clock += ms
  }
  return { relay, sockets, timers, fire, sleep }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

describe('Pi device relay client', () => {
  test('dials the workspace socket with a node-signed connect assertion', () => {
    const { sockets, relay } = relayHarness(fetch)
    expect(sockets).toHaveLength(1)
    expect(sockets[0]!.url).toBe(relayConnectUrl('https://octy.ink', CP_WORKSPACE))
    expect(sockets[0]!.url).toBe(
      `wss://octy.ink/api/v1/pi-relay/connect?workspaceId=${CP_WORKSPACE}`
    )
    const { claims, valid } = verifyToken(
      sockets[0]!.headers.authorization!.slice('Bearer '.length)
    )
    expect(valid).toBe(true)
    expect(claims.audience).toBe('adea-pi-relay')
    expect(claims.workspaceIds).toEqual([CP_WORKSPACE])
    relay.stop()
  })

  test("this machine's grants refuse a command before the host sees it; a keyring frame is never gated", async () => {
    const seen: string[] = []
    const host = (async (input: URL) => {
      seen.push(String(input))
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch
    const counts = { ready: true, rechecks: 0 }
    const answers: Array<Readonly<{ status: 403 | 503; code: string }> | undefined | 'throw'> = [
      { status: 403, code: 'CONTROL_GRANT_REVOKED' },
      'throw',
      undefined,
    ]
    const gated: string[] = []
    const { sockets, relay } = relayHarness(host, counts, async (envelope) => {
      gated.push(envelope)
      const answer = answers.shift()
      if (answer === 'throw') throw new Error('store unreadable')
      return answer
    })
    const socket = sockets[0]!
    socket.emit('open')
    for (const id of ['envelope-000000000001', 'envelope-000000000002', 'envelope-000000000003']) {
      socket.emit('message', { data: frame({ id }) })
      await settle()
    }
    socket.emit('message', {
      data: frame({
        type: 'keyring',
        id: 'keyring-000000000004',
        keyring: '{}',
        envelope: undefined,
      }),
    })
    await settle()
    expect(socket.sent.slice(0, 3).map((text) => JSON.parse(text))).toEqual([
      {
        type: 'response',
        id: 'envelope-000000000001',
        status: 403,
        body: '{"code":"CONTROL_GRANT_REVOKED"}',
      },
      {
        type: 'response',
        id: 'envelope-000000000002',
        status: 503,
        body: '{"code":"CONTROL_GRANTS_UNAVAILABLE"}',
      },
      { type: 'response', id: 'envelope-000000000003', status: 200, body: '{}' },
    ])
    // Only the envelope the gate let through reached the host, then the keyring, ungated.
    expect(gated).toEqual(['{"opaque":"sealed"}', '{"opaque":"sealed"}', '{"opaque":"sealed"}'])
    expect(seen).toHaveLength(2)
    // A refusal of this machine's own store is not a host failure.
    expect(counts.rechecks).toBe(0)
    relay.stop()
  })

  test('hands each envelope to the loopback host and answers on the same socket', async () => {
    const seen: Request[] = []
    const host = (async (input: URL, init: RequestInit) => {
      seen.push(new Request(input, init))
      return new Response('{"state":"running"}', { status: 200 })
    }) as unknown as typeof fetch
    const { sockets, relay } = relayHarness(host)
    const socket = sockets[0]!
    socket.emit('open')
    socket.emit('message', { data: frame() })
    await settle()
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe('http://127.0.0.1:3210/v1/relay/envelopes')
    expect(seen[0]!.method).toBe('POST')
    expect(await seen[0]!.text()).toBe('{"opaque":"sealed"}')
    expect(socket.sent.map((text) => JSON.parse(text))).toEqual([
      { type: 'response', id: 'envelope-0123456789ab', status: 200, body: '{"state":"running"}' },
    ])

    // Plaintext requests and malformed frames are dropped without reaching the host.
    for (const data of [
      JSON.stringify({
        type: 'request',
        id: 'request-0123456789ab',
        path: '/v3/pi-durable/lead-dispatches/status',
        headers: {},
        body: '{}',
      }),
      frame({ extra: 'x' }),
      frame({ id: 'short' }),
      '{not json',
      new Uint8Array([1, 2]),
    ])
      socket.emit('message', { data })
    await settle()
    expect(seen).toHaveLength(1)
    expect(socket.sent).toHaveLength(1)
    relay.stop()
  })

  test('a frame that follows a keyring reaches the host only after the host answered the keyring', async () => {
    const order: string[] = []
    let releaseKeyring: (() => void) | undefined
    const hostFetch = (async (input: URL) => {
      const path = new URL(String(input)).pathname
      order.push(`start ${path}`)
      if (path === '/v1/relay/keyring')
        await new Promise<void>((resolve) => {
          releaseKeyring = resolve
        })
      order.push(`end ${path}`)
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch
    const { sockets, relay } = relayHarness(hostFetch)
    const socket = sockets[0]!
    socket.emit('open')
    // The relay hands a reconnecting machine the keyring first, then a command kept while it was
    // offline. The host is slow to store the keyring.
    socket.emit('message', {
      data: frame({
        type: 'keyring',
        id: 'keyring-0123456789ab',
        keyring: '{}',
        envelope: undefined,
      }),
    })
    socket.emit('message', { data: frame() })
    await settle()
    expect(order).toEqual(['start /v1/relay/keyring'])
    releaseKeyring!()
    await settle()
    expect(order).toEqual([
      'start /v1/relay/keyring',
      'end /v1/relay/keyring',
      'start /v1/relay/envelopes',
      'end /v1/relay/envelopes',
    ])
    expect(socket.sent.map((text) => JSON.parse(text).id)).toEqual([
      'keyring-0123456789ab',
      'envelope-0123456789ab',
    ])
    relay.stop()
  })

  test('refuses every frame with 503 while the host is not ready, and re-checks after a failure', async () => {
    const seen: string[] = []
    let status = 200
    const hostFetch = (async (input: URL) => {
      seen.push(String(input))
      return new Response('{"sealed":"result"}', { status })
    }) as unknown as typeof fetch
    const host = { ready: false, rechecks: 0 }
    const { sockets, relay } = relayHarness(hostFetch, host)
    const socket = sockets[0]!
    socket.emit('open')
    socket.emit('message', { data: frame() })
    socket.emit('message', { data: frame({ type: 'keyring', keyring: '{}', envelope: undefined }) })
    await settle()
    expect(seen).toEqual([])
    expect(socket.sent.map((text) => JSON.parse(text).status)).toEqual([503, 503])
    host.ready = true
    status = 500
    socket.emit('message', { data: frame() })
    await settle()
    expect(seen).toHaveLength(1)
    expect(host.rechecks).toBe(1)
    relay.stop()
  })

  test('a keyring refused while the host was starting is asked for again on a new socket once it is ready', async () => {
    const host = { ready: false, rechecks: 0 }
    const { sockets, timers, relay } = relayHarness(fetch, host)
    sockets[0]!.emit('open')
    const keyring = { data: frame({ type: 'keyring', keyring: '{}', envelope: undefined }) }
    sockets[0]!.emit('message', keyring)
    sockets[0]!.emit('message', keyring)
    await settle()
    expect(sockets[0]!.sent.map((text) => JSON.parse(text).status)).toEqual([503, 503])
    const checks = () => timers.filter((timer) => timer.ms === RELAY_HOST_READY_POLL_MS)
    // One check at a time, however many frames it refused.
    expect(checks()).toHaveLength(1)
    // Still starting: it checks again later and opens nothing.
    checks()[0]!.callback()
    expect(sockets).toHaveLength(1)
    expect(checks()).toHaveLength(2)
    // Ready: a new socket, which Adea hands the keyring and the kept commands again.
    host.ready = true
    checks()[1]!.callback()
    expect(sockets).toHaveLength(2)
    expect(checks()).toHaveLength(2)
    relay.stop()
  })

  test('hands sealed envelopes and keyrings to the Pi host unchanged', async () => {
    const seen: { url: string; method: string; body: string }[] = []
    const host = (async (url: URL, init: RequestInit) => {
      seen.push({ url: String(url), method: String(init.method), body: String(init.body) })
      return new Response('{"sealed":"result"}', { status: 200 })
    }) as unknown as typeof fetch
    const envelope = '{"opaque":"sealed"}'
    expect(
      await answerRelayEnvelope(
        { type: 'envelope', id: 'envelope-0123456789ab', envelope },
        'http://127.0.0.1:3210',
        host
      )
    ).toEqual({
      type: 'response',
      id: 'envelope-0123456789ab',
      status: 200,
      body: '{"sealed":"result"}',
    })
    await answerRelayEnvelope(
      { type: 'keyring', id: 'keyring-0123456789ab', keyring: '{"revision":2}' },
      'http://127.0.0.1:3210',
      host
    )
    expect(seen).toEqual([
      { url: 'http://127.0.0.1:3210/v1/relay/envelopes', method: 'POST', body: envelope },
      { url: 'http://127.0.0.1:3210/v1/relay/keyring', method: 'PUT', body: '{"revision":2}' },
    ])
    const down = (async () => {
      throw new Error('down')
    }) as unknown as typeof fetch
    expect(
      (
        await answerRelayEnvelope(
          { type: 'envelope', id: 'envelope-0123456789ab', envelope },
          'http://127.0.0.1:3210',
          down
        )
      ).status
    ).toBe(502)
    const huge = (async () => new Response('x'.repeat(1_441_793))) as unknown as typeof fetch
    expect(
      (
        await answerRelayEnvelope(
          { type: 'envelope', id: 'envelope-0123456789ab', envelope },
          'http://127.0.0.1:3210',
          huge
        )
      ).status
    ).toBe(502)
  })

  test('opens the next socket before the assertion expires and drops the old one', () => {
    const { sockets, fire, relay } = relayHarness(fetch)
    sockets[0]!.emit('open')
    expect(fire()).toBe(RELAY_ASSERTION_LIFETIME_MS - RELAY_ROTATE_BEFORE_MS)
    expect(sockets).toHaveLength(2)
    expect(sockets[0]!.closed).toEqual([])
    sockets[1]!.emit('open')
    expect(sockets[0]!.closed).toEqual([1000])
    // The replaced socket's close does not trigger a reconnect.
    sockets[0]!.emit('close')
    expect(sockets).toHaveLength(2)
    relay.stop()
    expect(sockets[1]!.closed).toEqual([1000])
  })

  test('keeps the old socket until it has answered what it carried, then ends it', async () => {
    const asked = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<Response>()
    const host = (() => {
      asked.resolve()
      return answer.promise
    }) as unknown as typeof fetch
    const { sockets, fire, relay } = relayHarness(host)
    sockets[0]!.emit('open')
    expect(sockets[0]!.headers[PI_DEVICE_RELAY_HANDOVER_HEADER]).toBeUndefined()
    sockets[0]!.emit('message', { data: frame() })
    await asked.promise
    fire()
    // Adea is told that the last socket still works, so it does not fail what that one carries.
    expect(sockets[1]!.headers[PI_DEVICE_RELAY_HANDOVER_HEADER]).toBe('1')
    sockets[1]!.emit('open')
    expect(sockets[0]!.closed).toEqual([])
    answer.resolve(Response.json({ ok: true }))
    while (sockets[0]!.closed.length === 0) await Bun.sleep(0)
    expect(sockets[0]!.sent.map((text) => JSON.parse(text).body)).toEqual(['{"ok":true}'])
    expect(sockets[0]!.closed).toEqual([1000])
    expect(sockets[1]!.sent).toEqual([])
    relay.stop()
  })

  test('a machine that slept takes a new socket at its next tick, not minutes later', () => {
    const { sockets, fire, relay, sleep } = relayHarness(fetch)
    sockets[0]!.emit('open')
    sleep(60_000)
    relay.tick!()
    sleep(5_000)
    relay.tick!()
    // Ticks as they come while it is awake change nothing: the next socket is the planned one.
    expect(sockets).toHaveLength(1)
    sleep(10 * 60_000)
    relay.tick!()
    expect(fire()).toBe(0)
    expect(sockets).toHaveLength(2)
    sockets[1]!.emit('open')
    expect(sockets[0]!.closed).toEqual([1000])
    relay.stop()
    sleep(10 * 60_000)
    relay.tick!()
    expect(sockets).toHaveLength(2)
  })

  test('reconnects a dropped or refused socket with capped backoff, and stops for good', () => {
    const { sockets, fire, relay, timers } = relayHarness(fetch)
    sockets[0]!.emit('close')
    const delays = [fire()]
    for (let index = 0; index < 6; index += 1) {
      sockets.at(-1)!.emit('close')
      delays.push(fire())
    }
    expect(delays).toEqual([1_000, 2_000, 5_000, 10_000, 30_000, 30_000, 30_000])
    sockets.at(-1)!.emit('open')
    sockets.at(-1)!.emit('close')
    expect(fire()).toBe(1_000)
    relay.stop()
    const count = sockets.length
    sockets.at(-1)!.emit('close')
    expect(timers.filter((timer) => !timer.cleared)).toHaveLength(0)
    expect(sockets).toHaveLength(count)
  })

  test('a refused socket, or one Adea closes on a revoke, asks about the pairing; a dropped one does not', () => {
    let refused = 0
    const { sockets, fire } = relayHarness(fetch, undefined, undefined, () => {
      refused += 1
    })
    // Refused before it opened.
    sockets[0]!.emit('close')
    expect(refused).toBe(1)
    fire()
    // An open socket that drops is retried without asking.
    sockets.at(-1)!.emit('open')
    sockets.at(-1)!.emit('close', { code: 1006 })
    expect(refused).toBe(1)
    fire()
    // Adea closed it because the machine was revoked.
    sockets.at(-1)!.emit('open')
    sockets.at(-1)!.emit('close', { code: RELAY_REVOKED_CLOSE_CODE })
    expect(refused).toBe(2)
  })
})

describe('Pi device host', () => {
  test('configures the host on loopback with public settings only, and pipes the secrets', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'pi-host-'))
    const bundle = join(directory, 'pi-host.js')
    writeFileSync(bundle, 'console.log("pi-host")')
    const sha256 = createHash('sha256').update(readFileSync(bundle)).digest('hex')
    const env = piHostEnvironment({
      dataDir: '/data/pi',
      port: 3210,
      pairing,
      localServicePublicKey: identity.localServicePublicKey,
      inherited: {
        PATH: '/usr/bin',
        HOME: '/Users/a',
        AWS_SECRET_ACCESS_KEY: 'x',
        OPENAI_API_KEY: 'y',
      },
    })
    expect(env).toMatchObject({
      PATH: '/usr/bin',
      PI_DURABLE_HOSTED: '1',
      PI_HOST_SECRETS_STDIN: '1',
      CONTROL_PLANE_BIND_HOST: '127.0.0.1',
      LOCAL_CONTROL_PLANE_PORT: '3210',
      PI_HOST_CHILD_WORKSPACE_ID: CP_WORKSPACE,
      PI_HOST_SPEND_CAP_USD: '1000000',
      PI_HOST_SPEND_ALERT_USD: '1000000',
      // The packaged host accepts only an origin-only issuer; the node issuer's path is for Adea.
      CONTROL_PLANE_SERVICE_AUTH_ISSUER: 'https://runtime-nodes.adea.invalid/',
      PI_HOST_RELAY_WORKSPACE_ID: CP_WORKSPACE,
    })
    // Only this machine's own key signs calls its Pi host takes directly; Adea relays nothing.
    expect(JSON.parse(env.CONTROL_PLANE_SERVICE_AUTH_TRUSTED_KEYS!)).toEqual([
      { keyId: 'pi-device-local-v1', publicKey: identity.localServicePublicKey },
    ])
    for (const name of Object.keys(env)) expect(name).not.toMatch(/^PI_HOST_(ADEA|ASSERTION)_/)
    const text = JSON.stringify(env)
    for (const secret of [
      identity.hostSecret,
      identity.relaySecrets.signingSeed,
      identity.relaySecrets.encryptionPrivateKey,
      'PRIVATE KEY',
      'AWS_SECRET',
      'OPENAI_API_KEY',
    ])
      expect(text).not.toContain(secret)
    const secrets = JSON.parse(piHostSecrets(identity, pairing)) as Record<string, string>
    expect(Object.keys(secrets).toSorted()).toEqual([
      'CONTROL_PLANE_SECRET_ENCRYPTION_KEY',
      'PI_HOST_RELAY_CONTENT_KEY_SEED',
      'PI_HOST_RELAY_DEVICE_ID',
      'PI_HOST_RELAY_ENCRYPTION_PRIVATE_KEY',
      'PI_HOST_RELAY_PRIMARY_DEVICE_ID',
      'PI_HOST_RELAY_PRIMARY_SIGNING_PUBLIC_KEY',
      'PI_HOST_RELAY_PRINCIPAL_ID',
      'PI_HOST_RELAY_SIGNING_SEED',
    ])
    expect(secrets).toMatchObject({
      PI_HOST_RELAY_DEVICE_ID: NODE_REF,
      PI_HOST_RELAY_PRINCIPAL_ID: 'user:user-1',
      PI_HOST_RELAY_PRIMARY_DEVICE_ID: NODE_REF,
      PI_HOST_RELAY_PRIMARY_SIGNING_PUBLIC_KEY: identity.signingPublicKey,
    })
    // The relay keys are the device's own signing and encryption keys, as raw 32-byte halves.
    expect(Buffer.from(secrets.PI_HOST_RELAY_SIGNING_SEED!, 'base64url')).toHaveLength(32)
    expect(Buffer.from(secrets.PI_HOST_RELAY_ENCRYPTION_PRIVATE_KEY!, 'base64url')).toHaveLength(32)
    expect(secrets.PI_HOST_RELAY_CONTENT_KEY_SEED).toBe(identity.contentKeySeed)
    expect(Buffer.from(secrets.PI_HOST_RELAY_CONTENT_KEY_SEED!, 'base64url')).toHaveLength(32)

    const launches: Array<{ argv: string[]; stdin: string; exit: (code: number) => void }> = []
    const timers: Array<{ callback: () => void; ms: number }> = []
    const states: string[] = []
    const host = startPiHost({
      bundle: { path: bundle, sha256 },
      dataDir: join(directory, 'data'),
      port: 3210,
      pairing,
      identity,
      runtime: '/Applications/Adea.app/bun',
      spawn: (argv, _env, stdin) => {
        let exit!: (code: number) => void
        const exited = new Promise<number>((resolve) => (exit = resolve))
        launches.push({ argv, stdin, exit })
        return { exited, kill: () => exit(143) }
      },
      fetchImpl: (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch,
      setTimer: (callback, ms) => timers.push({ callback, ms }),
      clearTimer: () => undefined,
      onState: (state) => states.push(state),
    })
    // The parent guard rides along as a preload, so the host never outlives the shell.
    expect(launches[0]!.argv).toEqual([
      '/Applications/Adea.app/bun',
      '--no-install',
      '--preload',
      join(directory, 'parent-guard.mjs'),
      bundle,
    ])
    expect(launches[0]!.stdin).toBe(piHostSecrets(identity, pairing))
    expect(host.lastExitCode?.()).toBeUndefined()
    launches[0]!.exit(7)
    await settle()
    expect(host.lastExitCode?.()).toBe(7)
    // The first readiness probe, then the restart.
    expect(timers.map((timer) => timer.ms)).toEqual([100, 1_000])
    timers[1]!.callback()
    expect(launches).toHaveLength(2)

    // A bundle changed on disk is never launched.
    writeFileSync(bundle, 'console.log("tampered")')
    launches[1]!.exit(23)
    await settle()
    expect(host.lastExitCode?.()).toBe(23)
    expect(timers.map((timer) => timer.ms)).toEqual([100, 1_000, 100, 2_000])
    timers[3]!.callback()
    expect(launches).toHaveLength(2)
    expect(states).toEqual(['running', 'exited', 'running', 'exited', 'unverified'])
    host.stop()
    expect(verifyPiHostBundle({ path: bundle, sha256 })).toBe(false)
    expect(verifyPiHostBundle({ path: bundle, sha256: 'not-a-digest' })).toBe(false)
    rmSync(directory, { recursive: true, force: true })
  })
})

describe('Pi host bundle and stop', () => {
  test('a verified bundle is re-hashed only when its file changes, however the change is hidden', () => {
    const directory = mkdtempSync(join(tmpdir(), 'pi-host-bundle-'))
    try {
      const bundle = join(directory, 'pi-host.js')
      writeFileSync(bundle, 'console.log("pi-host-a")')
      const sha256 = createHash('sha256').update(readFileSync(bundle)).digest('hex')
      expect(verifyPiHostBundle({ path: bundle, sha256 })).toBe(true)
      expect(verifyPiHostBundle({ path: bundle, sha256 })).toBe(true)
      // Same size, and the modification time put back: the change still shows in ctime.
      const { mtime } = statSync(bundle)
      writeFileSync(bundle, 'console.log("pi-host-b")')
      utimesSync(bundle, mtime, mtime)
      expect(verifyPiHostBundle({ path: bundle, sha256 })).toBe(false)
      // A different pinned digest for the same file is checked, not taken from the memo.
      writeFileSync(bundle, 'console.log("pi-host-a")')
      expect(verifyPiHostBundle({ path: bundle, sha256 })).toBe(true)
      expect(verifyPiHostBundle({ path: bundle, sha256: 'f'.repeat(64) })).toBe(false)
      rmSync(bundle)
      expect(verifyPiHostBundle({ path: bundle, sha256 })).toBe(false)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('a host that ignores SIGTERM is killed, so its store is not held for good', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'pi-host-stop-'))
    try {
      const bundle = join(directory, 'pi-host.js')
      writeFileSync(bundle, 'console.log("pi-host")')
      const sha256 = createHash('sha256').update(readFileSync(bundle)).digest('hex')
      const signals: string[] = []
      const host = startPiHost({
        bundle: { path: bundle, sha256 },
        dataDir: join(directory, 'data'),
        port: 3210,
        pairing: deriveLocalPiDevicePairing(seed, identity),
        identity,
        spawn: () => {
          let exit!: (code: number) => void
          const exited = new Promise<number>((resolve) => (exit = resolve))
          return {
            exited,
            kill: () => void signals.push('SIGTERM'),
            forceKill: () => {
              signals.push('SIGKILL')
              exit(137)
            },
          }
        },
        fetchImpl: (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch,
        shutdownTimeoutMs: 10,
        errorLog: () => undefined,
      })
      expect(await host.stop()).toBe(true)
      expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('Pi device host output lines', () => {
  test('joins lines across reads, keeps split characters whole, and drops an overlong line', async () => {
    const encoded = new TextEncoder().encode(
      `first\nsecond half ✓\n${'x'.repeat(8193)}\nafter\n${'y'.repeat(8192)}\ntail`
    )
    // Cut every 7 bytes, so lines and the 3-byte check mark straddle reads.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < encoded.byteLength; at += 7)
          controller.enqueue(encoded.subarray(at, at + 7))
        controller.close()
      },
    })
    const lines: string[] = []
    await pumpPiHostLines(stream, (line) => lines.push(line))
    expect(lines).toEqual(['first', 'second half ✓', 'after', 'y'.repeat(8192)])
  })
})

describe('Pi device host log', () => {
  test('keeps the host stderr beside its store, redacted, and starts a new file past its size', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'pi-host-log-'))
    try {
      const bundle = join(directory, 'pi-host.js')
      writeFileSync(bundle, 'console.log("pi-host")')
      const sha256 = createHash('sha256').update(readFileSync(bundle)).digest('hex')
      const dataDir = join(directory, 'data')
      const lines: Array<((line: string) => void) | undefined> = []
      const host = startPiHost({
        bundle: { path: bundle, sha256 },
        dataDir,
        port: 3211,
        pairing,
        identity,
        spawn: (_argv, _env, _stdin, _onLine, onErrorLine) => {
          lines.push(onErrorLine)
          return { exited: new Promise<number>(() => undefined), kill: () => undefined }
        },
        fetchImpl: (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch,
        setTimer: () => undefined,
        clearTimer: () => undefined,
      })
      await settle()
      expect(lines).toHaveLength(1)
      lines[0]!(
        '{"event":"pi_durable.inference.failed","code":"PI_CONSERVATIVE_INPUT_BUDGET_EXHAUSTED","provider":"opencode-go","model":"deepseek-v4.1-flash"}'
      )
      host.stop()
      const log = readFileSync(piHostLogPath(dataDir), 'utf8')
      expect(log).toContain('"code":"PI_CONSERVATIVE_INPUT_BUDGET_EXHAUSTED"')
      expect(log).toContain('"model":"deepseek-v4.1-flash"')

      const path = join(directory, 'small.log')
      const write = piHostLogWriter(path, { maxBytes: 64, now: () => new Date(0) })
      write('Authorization: Bearer sk-live-0123456789abcdefghijklmnop failed')
      write('second line that is long enough to pass the limit of the first file')
      write('third')
      expect(readFileSync(`${path}.1`, 'utf8')).not.toContain('0123456789')
      expect(readFileSync(path, 'utf8')).toBe('1970-01-01T00:00:00.000Z third\n')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('keeps the host stdout warnings in the same log, and nothing else from stdout', async () => {
    // The 2026-11-27 Mac cert: every lead read returned 503 and the cause line
    // (`pi_lead.admission.unavailable`, warn level on stdout) was in no log.
    const directory = mkdtempSync(join(tmpdir(), 'pi-host-warn-'))
    try {
      const bundle = join(directory, 'pi-host.js')
      writeFileSync(bundle, 'console.log("pi-host")')
      const sha256 = createHash('sha256').update(readFileSync(bundle)).digest('hex')
      const dataDir = join(directory, 'data')
      const lines: Array<((line: string) => void) | undefined> = []
      const host = startPiHost({
        bundle: { path: bundle, sha256 },
        dataDir,
        port: 3212,
        pairing,
        identity,
        spawn: (_argv, _env, _stdin, onLine) => {
          lines.push(onLine)
          return { exited: new Promise<number>(() => undefined), kill: () => undefined }
        },
        fetchImpl: (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch,
        setTimer: () => undefined,
        clearTimer: () => undefined,
      })
      await settle()
      expect(lines).toHaveLength(1)
      const warning =
        '{"level":"warn","event":"pi_lead.admission.unavailable","details":{"step":"resolve_intent","reason":"PI_PRODUCTION_PRODUCT_DENIED"}}'
      lines[0]!('{"level":"info","event":"pi_host.ready"}')
      lines[0]!(warning)
      lines[0]!('{"level":50,"msg":"PI_LEAD_TERMINAL_SETTLEMENT_FAILED"}')
      lines[0]!('plain stdout text')
      host.stop()
      const log = readFileSync(piHostLogPath(dataDir), 'utf8')
      expect(log).toContain(warning)
      expect(log).toContain('PI_LEAD_TERMINAL_SETTLEMENT_FAILED')
      expect(log).not.toContain('pi_host.ready')
      expect(log).not.toContain('plain stdout text')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('reads a warning or error level from a host stdout line, and nothing else', () => {
    expect(isPiHostWarningLine('{"level":"warn","event":"x"}')).toBe(true)
    expect(isPiHostWarningLine('{"level":"error"}')).toBe(true)
    expect(isPiHostWarningLine('{"level":40}')).toBe(true)
    expect(isPiHostWarningLine('{"level":"info"}')).toBe(false)
    expect(isPiHostWarningLine('{"level":30}')).toBe(false)
    expect(isPiHostWarningLine('{"level":"warn"')).toBe(false)
    expect(isPiHostWarningLine('warn: something')).toBe(false)
    expect(isPiHostWarningLine('null')).toBe(false)
  })

  test('masks key-like runs and bearer values, and leaves codes and paths readable', () => {
    expect(redactPiHostLogLine('key sk-proj-AbCdEf0123456789GhIjKlMn rejected')).toBe(
      'key [redacted] rejected'
    )
    expect(redactPiHostLogLine('authorization: bearer abc')).toBe(
      'authorization: bearer [redacted]'
    )
    const kept =
      'Error: PI_CONSERVATIVE_INPUT_BUDGET_EXHAUSTED at /Applications/Adea.app/Contents/pi-host.js:184337'
    expect(redactPiHostLogLine(kept)).toBe(kept)
    const diagnostic =
      '{"event":"pi_durable.inference.failed","code":"PI_MODEL_ACCESS_DENIED","provider":"opencode-go","model":"deepseek-v4.1-flash"}'
    expect(redactPiHostLogLine(diagnostic)).toBe(diagnostic)
  })

  test('masks credential fields and long values without digits or with slashes', () => {
    const alphabetic = 'sk-ant-abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
    expect(redactPiHostLogLine(`x-api-key: ${alphabetic}`)).toBe('x-api-key: [redacted]')
    expect(redactPiHostLogLine(`provider said ${alphabetic} is invalid`)).toBe(
      'provider said [redacted] is invalid'
    )
    expect(redactPiHostLogLine('key abcdefghijklmnopqrstuvwxyzABCDEFGHIJ rejected')).toBe(
      'key [redacted] rejected'
    )
    const slashed = 'Ab3dEf/Gh1jKl/Mn0pQr/St7vWx/Yz2aBc'
    expect(redactPiHostLogLine(`key ${slashed} rejected`)).toBe('key [redacted] rejected')
    expect(redactPiHostLogLine('{"apiKey":"short"}')).toBe('{"apiKey":"[redacted]"}')
    expect(redactPiHostLogLine('password=hunter2 user=pi')).toBe('password=[redacted] user=pi')
    expect(redactPiHostLogLine('Authorization: Basic dXNlcjpwYXNz')).toBe(
      'Authorization: Basic [redacted]'
    )
    expect(redactPiHostLogLine('token ghp_abc123 and xoxb-1-2-abc')).toBe(
      'token [redacted] and [redacted]'
    )
  })
})

describe('Pi device host readiness', () => {
  function readinessHarness() {
    const directory = mkdtempSync(join(tmpdir(), 'pi-host-ready-'))
    const bundle = join(directory, 'pi-host.js')
    writeFileSync(bundle, 'console.log("pi-host")')
    const sha256 = createHash('sha256').update(readFileSync(bundle)).digest('hex')
    let clock = 0
    const probe = { status: 503 as number | 'down', urls: [] as string[] }
    const timers: Array<{ callback: () => void; ms: number; cleared: boolean }> = []
    const states: PiHostState[] = []
    const argv: string[][] = []
    const host = startPiHost({
      bundle: { path: bundle, sha256 },
      dataDir: join(directory, 'data'),
      port: 3210,
      pairing,
      identity,
      spawn: (command) => {
        argv.push(command)
        return { exited: new Promise<number>(() => undefined), kill: () => undefined }
      },
      fetchImpl: (async (url: string) => {
        probe.urls.push(String(url))
        if (probe.status === 'down') throw new Error('connection refused')
        return new Response('{}', { status: probe.status })
      }) as unknown as typeof fetch,
      now: () => clock,
      setTimer: (callback, ms) => {
        const timer = { callback, ms, cleared: false }
        timers.push(timer)
        return timer
      },
      clearTimer: (timer) => {
        ;(timer as { cleared: boolean }).cleared = true
      },
      onState: (state) => states.push(state),
    })
    // Fires the one pending probe and lets it answer.
    const fire = async () => {
      const pending = timers.filter((timer) => !timer.cleared)
      expect(pending).toHaveLength(1)
      pending[0]!.cleared = true
      clock += pending[0]!.ms
      pending[0]!.callback()
      await settle()
      return pending[0]!.ms
    }
    const done = () => {
      host.stop()
      rmSync(directory, { recursive: true, force: true })
    }
    return { host, probe, states, argv, timers, fire, done }
  }

  test('is available only once GET /ready answers 200, and again only after it does', async () => {
    const { host, probe, states, argv, fire, done } = readinessHarness()
    // Without an override the bundle runs on this process's own runtime.
    expect(argv[0]![0]).toBe(process.execPath)
    expect(host.ready()).toBe(false)
    expect(await fire()).toBe(100)
    expect(probe.urls).toEqual(['http://127.0.0.1:3210/ready'])
    expect(host.ready()).toBe(false)
    expect(states).toEqual(['running'])
    probe.status = 200
    await fire()
    expect(host.ready()).toBe(true)
    expect(states).toEqual(['running', 'ready'])
    // A ready host is asked again periodically; a refusal takes it out at once.
    probe.status = 503
    expect(await fire()).toBe(PI_HOST_READY_RECHECK_MS)
    expect(host.ready()).toBe(false)
    expect(states).toEqual(['running', 'ready', 'not_ready'])
    probe.status = 200
    await fire()
    expect(host.ready()).toBe(true)
    // A failed call re-checks at once, and the host is not ready until the answer comes back.
    probe.status = 'down'
    host.recheck()
    expect(host.ready()).toBe(false)
    await settle()
    expect(states.at(-1)).toBe('not_ready')
    probe.status = 200
    host.recheck()
    await settle()
    expect(host.ready()).toBe(true)
    host.stop()
    expect(host.ready()).toBe(false)
    done()
  })

  test('a host that stays 503 is reported not ready once its start times out, and stays unavailable', async () => {
    const { host, states, fire, done } = readinessHarness()
    const delays: number[] = []
    let elapsed = 0
    while (elapsed < PI_HOST_READY_TIMEOUT_MS + 10_000) {
      const ms = await fire()
      delays.push(ms)
      elapsed += ms
      expect(host.ready()).toBe(false)
    }
    // Short backoff, capped; not ready is said once.
    expect(delays.slice(0, 7)).toEqual([100, 100, 250, 500, 1_000, 2_000, 5_000])
    expect(states).toEqual(['running', 'not_ready'])
    done()
  })
})

describe('Pi device manager', () => {
  function manager(
    overrides: Partial<Parameters<typeof createPiDeviceManager>[0]> = {},
    hostReady = { ready: true },
    hostStop: () => boolean | Promise<boolean> = () => true,
    throwingCleanup: ReadonlySet<'relay' | 'sync'> = new Set()
  ) {
    const directory = mkdtempSync(join(tmpdir(), 'pi-device-'))
    const bundle = join(directory, 'pi-host.js')
    writeFileSync(bundle, 'console.log("pi-host")')
    const sha256 = createHash('sha256').update(readFileSync(bundle)).digest('hex')
    const state = {
      session: session as typeof session | undefined,
      workspace: WORKSPACE as string | undefined,
    }
    const started: string[] = []
    const stopped: string[] = []
    const statuses: string[] = []
    const hostInputs: Array<Parameters<typeof startPiHost>[0]> = []
    const relayInputs: Array<Parameters<typeof startPiDeviceRelay>[0]> = []
    const syncInputs: Array<Parameters<typeof startPiDeviceSync>[0]> = []
    const instance = createPiDeviceManager({
      // Fixed so the assertions do not depend on which loopback ports this machine has free.
      port: 3210,
      dataDir: directory,
      cloudOrigin: 'https://octy.ink',
      shellOrigin: 'http://127.0.0.1:4789',
      credentialStore: createInMemoryVaultKeyStore(),
      bundle: { path: bundle, sha256 },
      readSession: () => state.session ?? null,
      currentWorkspaceId: () => state.workspace,
      displayName: 'Test Mac',
      platform: 'darwin-arm64',
      softwareVersion: '0.111.0',
      fetchImpl: (async (url: string) => pairingFetch(url)) as unknown as typeof fetch,
      start: {
        host: (input) => {
          started.push(`host:${input.dataDir.endsWith(CP_WORKSPACE)}`)
          hostInputs.push(input)
          return {
            stop: () => {
              stopped.push('host')
              return hostStop()
            },
            ready: () => hostReady.ready,
            recheck: () => undefined,
          }
        },
        relay: (input) => {
          started.push(`relay:${input.hostOrigin}`)
          relayInputs.push(input)
          return {
            stop: () => {
              stopped.push('relay')
              if (throwingCleanup.has('relay')) throw new Error('relay stop failed')
            },
          }
        },
        keyring: async (input) => {
          started.push(`keyring:${input.statePath.endsWith(`${CP_WORKSPACE}.keyring.json`)}`)
          return 'published'
        },
        sync: (input) => {
          syncInputs.push(input)
          started.push(`sync:${onKinds(input.kinds)}:${input.dataDir === directory}`)
          return {
            stop: () => {
              stopped.push('sync')
              if (throwingCleanup.has('sync')) throw new Error('sync stop failed')
            },
          }
        },
      },
      onStatus: (status) => statuses.push(status),
      ...overrides,
    })
    return {
      instance,
      state,
      started,
      stopped,
      statuses,
      hostInputs,
      relayInputs,
      syncInputs,
      directory,
    }
  }
  let presentedRelay: typeof relayPrimary = relayPrimary
  const pairingFetch = (url: string) =>
    url.endsWith('/runtime-nodes')
      ? Response.json({ challenge: { challengeId: 'chal-1', nonce: 'nonce-1' } })
      : Response.json({
          node: {
            id: 'node-1',
            controlPlaneRuntimeNodeRefId: NODE_REF,
            pairingState: 'paired',
            keys: [
              {
                keyId: KEY_ID,
                role: 'signing',
                publicKey: identity.signingPublicKey,
                retiredAt: null,
              },
            ],
          },
          piHost: {
            controlPlaneWorkspaceId: CP_WORKSPACE,
            assertionIssuer: ISSUER,
            relay: presentedRelay,
          },
        })

  test('runs one host and relay per signed-in workspace and stops them on sign-out', async () => {
    const { instance, state, started, stopped } = manager({
      credentialStore: (() => {
        const store = createInMemoryVaultKeyStore()
        store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
        return store
      })(),
    })
    expect(await instance.reconcile()).toBe('running')
    expect(started).toEqual(['host:true', 'relay:http://127.0.0.1:3210', 'keyring:true'])
    expect(await instance.reconcile()).toBe('running')
    expect(started).toHaveLength(3)
    // Signing out ends the hosted pairing and its relay; the agent keeps running on the machine's
    // own device-local pairing, with no relay.
    state.session = undefined
    expect(await instance.reconcile()).toBe('running')
    expect(stopped).toEqual(['relay', 'host'])
    expect(started.filter((entry) => entry.startsWith('host'))).toHaveLength(2)
    expect(started.filter((entry) => entry.startsWith('relay'))).toHaveLength(1)
    expect(instance.localHost()?.pairing.relay.principalId).toMatch(DEVICE_LOCAL_PRINCIPAL)
    expect(await instance.reconcile()).toBe('running')
    expect(started).toHaveLength(4)
  })

  test('signing out withdraws the approval question the relay was asking', async () => {
    const asked: AbortSignal[] = []
    const store = createInMemoryVaultKeyStore()
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
    const { instance, state } = manager({
      credentialStore: store,
      confirmRelaySession: (_prompt, withdrawn) => {
        asked.push(withdrawn)
        return new Promise(() => undefined)
      },
      start: {
        host: () => ({ stop: async () => true, ready: () => true, recheck: () => undefined }),
        relay: () => ({ stop: () => undefined }),
        keyring: async () => 'published',
        approvals: async (input) => {
          await input.confirm({} as never, input.signal!)
          return { approved: 0, declined: 0 }
        },
      },
    })
    expect(await instance.reconcile()).toBe('running')
    instance.wakeRelayApprovals()
    await Bun.sleep(0)
    expect(asked.map((signal) => signal.aborted)).toEqual([false])
    state.session = undefined
    await instance.reconcile()
    expect(asked[0]!.aborted).toBe(true)
  })

  test('turned off in Settings › Machines › Octy, the host stops and stays off until turned on', async () => {
    let enabled = true
    const { instance, started, stopped } = manager({
      enabled: () => enabled,
      credentialStore: (() => {
        const store = createInMemoryVaultKeyStore()
        store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
        return store
      })(),
    })
    expect(await instance.reconcile()).toBe('running')
    enabled = false
    expect(await instance.reconcile()).toBe('disabled')
    expect(stopped).toEqual(['relay', 'host'])
    expect(await instance.reconcile()).toBe('disabled')
    expect(started.filter((entry) => entry.startsWith('host'))).toHaveLength(1)
    enabled = true
    expect(await instance.reconcile()).toBe('running')
    expect(started.filter((entry) => entry.startsWith('host'))).toHaveLength(2)
  })

  test('a session refresh keeps the host and relay, and later rounds present the new credential', async () => {
    const { instance, state, started, stopped, syncInputs } = manager({
      credentialStore: (() => {
        const store = createInMemoryVaultKeyStore()
        store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
        return store
      })(),
      deviceSync: CHATS_ONLY,
    })
    expect(await instance.reconcile()).toBe('running')
    expect(syncInputs).toHaveLength(1)
    expect(desktopHeaders(syncInputs[0]!).authorization).toBe('Desktop desktop-credential')
    // The same session with a rotated credential, as every refresh leaves it.
    state.session = { ...session, credential: 'rotated-credential' }
    expect(await instance.reconcile()).toBe('running')
    // Nothing restarted: a turn running on the host carries on.
    expect(stopped).toEqual([])
    expect(started.filter((entry) => entry.startsWith('host'))).toHaveLength(1)
    // The sync (and keyring) rounds already running present the new credential.
    expect(desktopHeaders(syncInputs[0]!).authorization).toBe('Desktop rotated-credential')
    // A different session is a different scope, and that one does restart.
    state.session = { ...session, sessionId: 'session-2' }
    expect(await instance.reconcile()).toBe('running')
    expect(stopped).toContain('host')
    await instance.stop()
  })

  test('a sign-in still being saved keeps the host; a store that failed stops it', async () => {
    let read: 'ok' | 'pending' | 'failed' = 'ok'
    const { instance, stopped, started } = manager({
      readSession: () => {
        if (read === 'pending') throw new CredentialStorePendingError()
        if (read === 'failed') throw new Error('credential store unavailable')
        return session
      },
      sessionSettled: async () => {
        await Promise.resolve()
        if (read === 'pending') read = 'ok'
      },
    })
    expect(await instance.reconcile()).toBe('running')
    const before = started.length
    read = 'pending'
    expect(await instance.reconcile()).toBe('running')
    expect(stopped).toEqual([])
    expect(started).toHaveLength(before)

    read = 'failed'
    expect(await instance.reconcile()).toBe('credential_store_unavailable')
    expect(stopped).toContain('host')
    await instance.stop()
  })

  test('keeps the old host tracked and starts no replacement until its exit is confirmed', async () => {
    let stopAttempts = 0
    const { instance, state, started } = manager({}, { ready: true }, () => ++stopAttempts > 1)
    state.session = undefined
    expect(await instance.reconcile()).toBe('running')
    expect(started).toHaveLength(1)

    state.session = session
    state.workspace = WORKSPACE
    expect(await instance.reconcile()).toBe('host_not_ready')
    expect(started).toHaveLength(1)

    expect(await instance.reconcile()).toBe('running')
    expect(started.filter((event) => event.startsWith('host:'))).toHaveLength(2)
    expect(await instance.stop()).toBe(true)
  })

  test('attempts sync and relay cleanup independently and waits for host exit confirmation', async () => {
    let finishHostStop!: (confirmed: boolean) => void
    const hostDrain = new Promise<boolean>((resolve) => (finishHostStop = resolve))
    const { instance, stopped } = manager(
      {
        deviceSync: CHATS_ONLY,
        credentialStore: (() => {
          const store = createInMemoryVaultKeyStore()
          store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
          return store
        })(),
      },
      { ready: true },
      () => hostDrain,
      new Set(['sync', 'relay'])
    )
    expect(await instance.reconcile()).toBe('running')

    let settled = false
    const stopping = instance.stop().then((confirmed) => {
      settled = true
      return confirmed
    })
    expect(stopped).toEqual(['sync', 'relay', 'host'])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(settled).toBe(false)

    finishHostStop(false)
    expect(await stopping).toBe(false)
    expect(settled).toBe(true)
  })

  for (const change of ['stop', 'workspace'] as const) {
    test(`discards loopback port discovery after ${change}`, async () => {
      const { instance, state, hostInputs } = manager({
        port: undefined,
        readSession: () => null,
      })
      try {
        const reconcile = instance.reconcile()
        // Let the queued reconcile enter asynchronous port discovery before superseding it.
        await Promise.resolve()
        if (change === 'stop') instance.stop()
        else state.workspace = '22222222-2222-4222-8222-222222222222'
        expect(await reconcile).toBe('idle')
        expect(hostInputs).toHaveLength(0)
        expect(instance.localHost()).toBeUndefined()
      } finally {
        instance.stop()
      }
    })
  }

  test('offline hosted retries preserve the local host until a current pairing succeeds', async () => {
    const store = createInMemoryVaultKeyStore()
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
    let online = false
    const { instance, hostInputs, relayInputs, stopped } = manager({
      credentialStore: store,
      fetchImpl: (async (url: string) => {
        if (!online) throw new TypeError('offline')
        return pairingFetch(url)
      }) as unknown as typeof fetch,
    })
    try {
      expect(await instance.reconcile()).toBe('running')
      const local = instance.localHost()
      expect(await instance.reconcile()).toBe('running')
      expect(await instance.reconcile()).toBe('running')
      expect(instance.localHost()).toBe(local)
      expect(hostInputs).toHaveLength(1)
      expect(stopped).toEqual([])
      expect(relayInputs).toHaveLength(0)
      online = true
      expect(await instance.reconcile()).toBe('running')
      expect(hostInputs).toHaveLength(2)
      expect(stopped).toEqual(['host'])
      expect(relayInputs).toHaveLength(1)
    } finally {
      instance.stop()
    }
  })

  test('a signed-in machine whose hosted pairing failed pairs again on its own', async () => {
    // Right after sign-in Adea may not answer yet: the machine serves locally meanwhile, and the
    // workspace gets it as soon as a later pairing goes through, with no relaunch.
    const store = createInMemoryVaultKeyStore()
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
    let online = false
    const failures: string[] = []
    const { instance, relayInputs } = manager({
      credentialStore: store,
      hostedPairingRetryMs: 5,
      onHostedPairingFailed: (code) => failures.push(code),
      fetchImpl: (async (url: string) => {
        if (!online) throw new TypeError('offline')
        return pairingFetch(url)
      }) as unknown as typeof fetch,
    })
    try {
      expect(await instance.reconcile()).toBe('running')
      expect(relayInputs).toHaveLength(0)
      expect(failures).toEqual(['unreachable'])
      online = true
      for (let wait = 0; wait < 100 && relayInputs.length === 0; wait += 1)
        await new Promise((resolve) => setTimeout(resolve, 5))
      expect(relayInputs).toHaveLength(1)
      expect(instance.relayAdmission()).toBe('paired')
    } finally {
      await instance.stop()
    }
  })

  test('the pairing retried on its own waits for a turn that runs on the device-local host', async () => {
    const store = createInMemoryVaultKeyStore()
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
    let online = false
    let turnRuns = true
    const { instance, relayInputs, stopped } = manager({
      credentialStore: store,
      hostedPairingRetryMs: 5,
      turnUnderWay: (runtimeNodeRefId) =>
        turnRuns && runtimeNodeRefId === instance.localHost()?.pairing.runtimeNodeRefId,
      fetchImpl: (async (url: string) => {
        if (!online) throw new TypeError('offline')
        return pairingFetch(url)
      }) as unknown as typeof fetch,
    })
    try {
      expect(await instance.reconcile()).toBe('running')
      online = true
      await new Promise((resolve) => setTimeout(resolve, 100))
      // Replacing the host now would end the turn, and nothing asked for that.
      expect(stopped).toEqual([])
      expect(relayInputs).toHaveLength(0)
      turnRuns = false
      for (let wait = 0; wait < 100 && relayInputs.length === 0; wait += 1)
        await new Promise((resolve) => setTimeout(resolve, 5))
      expect(relayInputs).toHaveLength(1)
      expect(instance.relayAdmission()).toBe('paired')
    } finally {
      await instance.stop()
    }
  })

  test('says why it serves locally, and when it joined the signed-in workspace', async () => {
    // The shell writes these to its log: a relaunch that kept the sign-in but never joined the
    // workspace left nothing there to tell "no workspace selected" from "never tried".
    const store = createInMemoryVaultKeyStore()
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
    const events: string[] = []
    const { instance, state } = manager({
      credentialStore: store,
      onHostedPaired: (workspaceId) => events.push(`hosted:${workspaceId}`),
      onServingLocally: (reason) => events.push(`local:${reason}`),
    })
    try {
      state.workspace = undefined
      expect(await instance.reconcile()).toBe('running')
      expect(events).toEqual(['local:no_signed_in_workspace'])
      state.workspace = WORKSPACE
      expect(await instance.reconcile()).toBe('running')
      expect(events.at(-1)).toBe(`hosted:${WORKSPACE}`)
      state.session = undefined
      await instance.reconcile()
      expect(events.at(-1)).toBe('local:signed_out')
    } finally {
      await instance.stop()
    }
  })

  for (const result of ['offline', 'refused', 'success'] as const) {
    for (const change of ['workspace', 'signout', 'stop'] as const) {
      test(`ignores a delayed ${result} pairing after ${change}`, async () => {
        const store = createInMemoryVaultKeyStore()
        store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
        let release!: () => void
        let entered!: () => void
        const pending = new Promise<void>((resolve) => {
          release = resolve
        })
        const fetching = new Promise<void>((resolve) => {
          entered = resolve
        })
        let localWorkspace = WORKSPACE
        const { instance, state, hostInputs, relayInputs } = manager({
          credentialStore: store,
          localWorkspaceId: () => localWorkspace,
          fetchImpl: (async (url: string) => {
            entered()
            await pending
            if (result === 'offline') throw new TypeError('offline')
            if (result === 'refused') return Response.json({ code: 'revoked' }, { status: 403 })
            return pairingFetch(url)
          }) as unknown as typeof fetch,
        })
        try {
          const reconcile = instance.reconcile()
          const queued = change === 'stop' ? instance.reconcile() : undefined
          await fetching
          if (change === 'workspace') {
            localWorkspace = '22222222-2222-4222-8222-222222222222'
            state.workspace = localWorkspace
          } else if (change === 'signout') {
            state.session = undefined
            localWorkspace = '33333333-3333-4333-8333-333333333333'
          } else {
            instance.stop()
          }
          release()
          expect(await reconcile).toBe('idle')
          if (queued) expect(await queued).toBe('idle')
          expect(hostInputs).toHaveLength(0)
          expect(relayInputs).toHaveLength(0)
          expect(instance.localHost()).toBeUndefined()
        } finally {
          release()
          instance.stop()
        }
      })
    }
  }

  for (const result of ['offline', 'refused', 'success'] as const) {
    test(`discards a stale hosted recheck ${result} without starting a fallback`, async () => {
      const store = createInMemoryVaultKeyStore()
      store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
      let clock = 1_000_000
      let rechecking = false
      let release!: () => void
      let entered!: () => void
      const pending = new Promise<void>((resolve) => {
        release = resolve
      })
      const fetching = new Promise<void>((resolve) => {
        entered = resolve
      })
      const { instance, state, hostInputs, stopped } = manager({
        credentialStore: store,
        now: () => clock,
        fetchImpl: (async (url: string) => {
          if (rechecking) {
            entered()
            await pending
            if (result === 'offline') throw new TypeError('offline')
            if (result === 'refused') return Response.json({ code: 'revoked' }, { status: 403 })
          }
          return pairingFetch(url)
        }) as unknown as typeof fetch,
      })
      try {
        expect(await instance.reconcile()).toBe('running')
        rechecking = true
        clock += PAIRING_RECHECK_MS
        const reconcile = instance.reconcile()
        await fetching
        state.session = undefined
        release()
        expect(await reconcile).toBe('idle')
        expect(instance.localHost()).toBeUndefined()
        expect(hostInputs).toHaveLength(1)
        expect(stopped).toEqual(['relay', 'host'])
      } finally {
        release()
        instance.stop()
      }
    })
  }

  test('local host lane changes restart once and never mix hosted and local scopes', async () => {
    let localWorkspace = WORKSPACE
    let token = 'lane-a'
    const { instance, hostInputs, stopped, state } = manager({
      localWorkspaceId: () => localWorkspace,
      // The add-on maps only WORKSPACE on this machine.
      cortanaLane: (workspaceId) =>
        workspaceId === WORKSPACE
          ? { contextEndpoint: 'http://127.0.0.1:4567/context', agentToken: token }
          : undefined,
      fetchImpl: (async () => {
        throw new TypeError('offline')
      }) as typeof fetch,
    })
    try {
      await instance.reconcile()
      expect(hostInputs[0]!.cortana?.agentToken).toBe('lane-a')
      token = 'lane-b'
      await instance.reconcile()
      await instance.reconcile()
      expect(hostInputs).toHaveLength(2)
      expect(stopped).toEqual(['host'])
      expect(hostInputs[1]!.cortana?.agentToken).toBe('lane-b')
      localWorkspace = '22222222-2222-4222-8222-222222222222'
      await instance.reconcile()
      expect(instance.localHost()?.workspaceId).toBe(localWorkspace)
      expect(hostInputs[2]!.cortana).toBeUndefined()
      state.session = undefined
      await instance.reconcile()
      expect(hostInputs[3]!.cortana).toBeUndefined()
      // With no account, the machine's own mapped workspace still gets its Cortana lane.
      localWorkspace = WORKSPACE
      await instance.reconcile()
      expect(hostInputs.at(-1)!.cortana?.agentToken).toBe('lane-b')
    } finally {
      instance.stop()
    }
  })

  test('a new spend cap restarts the host once, with that cap', async () => {
    let cap: OctySpendCapUsd = '50'
    const { instance, hostInputs, stopped } = manager({
      spendCapUsd: (workspaceId) => (workspaceId === WORKSPACE ? cap : undefined),
      fetchImpl: (async () => {
        throw new TypeError('offline')
      }) as typeof fetch,
    })
    try {
      await instance.reconcile()
      expect(hostInputs[0]!.spendCapUsd).toBe('50')
      cap = '250'
      await instance.reconcile()
      await instance.reconcile()
      expect(hostInputs).toHaveLength(2)
      expect(stopped).toEqual(['host'])
      expect(hostInputs[1]!.spendCapUsd).toBe('250')
    } finally {
      instance.stop()
    }
  })

  test('the Pi engine is left off only when asked, and only on a bundle that can', async () => {
    let engineOff = false
    const { instance, hostInputs, stopped } = manager({
      engineOff: () => engineOff,
      fetchImpl: (async () => {
        throw new TypeError('offline')
      }) as typeof fetch,
    })
    try {
      await instance.reconcile()
      expect(hostInputs[0]!.engineOff).toBeUndefined()
      engineOff = true
      await instance.reconcile()
      await instance.reconcile()
      expect(hostInputs).toHaveLength(2)
      expect(stopped).toEqual(['host'])
      expect(hostInputs[1]!.engineOff).toBe(true)
    } finally {
      instance.stop()
    }
    const engine = (off: boolean, engineSwitch?: 1) =>
      piHostEnvironment({
        dataDir: '/data/pi',
        port: 3210,
        pairing,
        localServicePublicKey: identity.localServicePublicKey,
        bundle: {
          path: '/b.js',
          sha256: 'a'.repeat(64),
          ...(engineSwitch ? { engineSwitch } : {}),
        },
        engineOff: off,
        inherited: {},
      }).PI_HOST_ENGINE
    expect(engine(true, 1)).toBe('off')
    expect(engine(false, 1)).toBeUndefined()
    expect(engine(true)).toBeUndefined()
    expect(releaseHasEngineSwitch('workspace-v10.28.1')).toBe(false)
    expect(releaseHasEngineSwitch('workspace-v10.29.0')).toBe(true)
  })

  test('a headless machine starts its host as a vps, and the desktop is the default', async () => {
    const seeded = () => {
      const store = createInMemoryVaultKeyStore()
      store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
      return store
    }
    const headless = manager({ credentialStore: seeded(), machine: 'vps' })
    expect(await headless.instance.reconcile()).toBe('running')
    expect(headless.hostInputs[0]!.machine).toBe('vps')
    expect(
      piHostEnvironment({
        dataDir: '/data/pi',
        port: 3210,
        pairing,
        localServicePublicKey: identity.localServicePublicKey,
        machine: headless.hostInputs[0]!.machine,
        inherited: {},
      }).PI_HOST_MACHINE
    ).toBe('vps')
    const desktop = manager({ credentialStore: seeded() })
    expect(await desktop.instance.reconcile()).toBe('running')
    expect(desktop.hostInputs[0]!.machine).toBeUndefined()
    expect(
      piHostEnvironment({
        dataDir: '/data/pi',
        port: 3210,
        pairing,
        localServicePublicKey: identity.localServicePublicKey,
        inherited: {},
      }).PI_HOST_MACHINE
    ).toBe('desktop')
  })

  test('a machine that is not the primary hands its host the file of its content key wraps', () => {
    const base = {
      dataDir: '/data/pi',
      port: 3210,
      pairing,
      localServicePublicKey: identity.localServicePublicKey,
      inherited: {},
    }
    expect(piHostEnvironment(base).PI_HOST_RELAY_CONTENT_KEY_WRAPS_FILE).toBeUndefined()
    expect(
      piHostEnvironment({ ...base, contentKeyWrapsFile: '/data/pi-sync/wrk.wraps.json' })
        .PI_HOST_RELAY_CONTENT_KEY_WRAPS_FILE
    ).toBe('/data/pi-sync/wrk.wraps.json')
    // The head of the keyring the desktop accepted, which the host's keyring must extend.
    expect(piHostEnvironment(base).PI_HOST_RELAY_KEYRING_HEAD_FILE).toBeUndefined()
    expect(
      piHostEnvironment({ ...base, keyringHeadFile: '/data/wrk.keyring.json.head.json' })
        .PI_HOST_RELAY_KEYRING_HEAD_FILE
    ).toBe('/data/wrk.keyring.json.head.json')
    // It is the file the synced folder keeps the same wraps in, on every machine.
    const other = { ...pairing, relay: { ...pairing.relay, primaryDeviceId: 'dev_main' } }
    expect(hostContentKeyWrapsPath('/data', other)).toBe(
      piSyncWrapsPath('/data', other.controlPlaneWorkspaceId)
    )
  })

  test('a running machine stops serving when Adea raises the minimum version or revokes it, and not when offline', async () => {
    const store = createInMemoryVaultKeyStore()
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
    let clock = 1_000_000
    let answer: 'ok' | 'outdated' | 'revoked' | 'offline' = 'ok'
    let pairCalls = 0
    const { instance, stopped } = manager({
      credentialStore: store,
      now: () => clock,
      fetchImpl: (async (url: string) => {
        if (url.endsWith('/runtime-nodes')) return pairingFetch(url)
        pairCalls += 1
        if (answer === 'offline') throw new TypeError('network down')
        if (answer === 'outdated')
          return Response.json(
            { code: 'update_required', minimumVersion: '0.200.0' },
            { status: 426 }
          )
        if (answer === 'revoked') return Response.json({ code: 'revoked' }, { status: 403 })
        return pairingFetch(url)
      }) as unknown as typeof fetch,
    })
    expect(await instance.reconcile()).toBe('running')
    expect(pairCalls).toBe(1)
    // Within the hour nothing is asked again.
    clock += PAIRING_RECHECK_MS - 1
    expect(await instance.reconcile()).toBe('running')
    expect(pairCalls).toBe(1)
    // Adea unreachable: keep serving.
    answer = 'offline'
    clock += 1
    expect(await instance.reconcile()).toBe('running')
    expect(pairCalls).toBe(2)
    expect(stopped).toEqual([])
    // Back online and still current: the window restarts.
    answer = 'ok'
    expect(await instance.reconcile()).toBe('running')
    expect(pairCalls).toBe(3)
    expect(await instance.reconcile()).toBe('running')
    expect(pairCalls).toBe(3)
    // A minimum version above this build refuses it at the next check.
    answer = 'outdated'
    clock += PAIRING_RECHECK_MS
    // The hosted pairing ends; the agent carries on with the device-local host.
    expect(await instance.reconcile()).toBe('running')
    expect(stopped).toEqual(['relay', 'host'])
    const localPrincipal = instance.localHost()?.pairing.relay.principalId
    expect(localPrincipal).toMatch(DEVICE_LOCAL_PRINCIPAL)
    // A revoked machine ends its hosted pairing the same way.
    answer = 'ok'
    expect(await instance.reconcile()).toBe('running')
    expect(instance.localHost()?.pairing.relay.principalId).not.toBe(localPrincipal)
    answer = 'revoked'
    clock += PAIRING_RECHECK_MS
    expect(await instance.reconcile()).toBe('running')
    expect(instance.localHost()?.pairing.relay.principalId).toBe(localPrincipal)
    expect(stopped).toEqual(['relay', 'host', 'host', 'relay', 'host'])
    // It says it was revoked, not merely unpaired, until a pairing succeeds again.
    expect(instance.relayAdmission()).toBe('revoked')
    answer = 'ok'
    expect(await instance.reconcile()).toBe('running')
    expect(instance.relayAdmission()).toBe('paired')
  })

  test('a relay Adea refuses or closes on a revoke has the machine ask about its pairing at once', async () => {
    const store = createInMemoryVaultKeyStore()
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
    let clock = 1_000_000
    let revoked = false
    let pairCalls = 0
    const { instance, relayInputs } = manager({
      credentialStore: store,
      now: () => clock,
      fetchImpl: (async (url: string) => {
        if (url.endsWith('/runtime-nodes')) return pairingFetch(url)
        if (!url.endsWith('/runtime-nodes/pair')) return pairingFetch(url)
        pairCalls += 1
        if (revoked) return Response.json({ code: 'revoked' }, { status: 403 })
        return pairingFetch(url)
      }) as unknown as typeof fetch,
    })
    expect(await instance.reconcile()).toBe('running')
    expect(instance.relayAdmission()).toBe('paired')
    const calls = pairCalls
    revoked = true
    // Well within the hour, the relay reports Adea closed it.
    clock += 1_000
    relayInputs.at(-1)!.onRefused!()
    await settle()
    expect(pairCalls).toBe(calls + 1)
    expect(instance.relayAdmission()).toBe('revoked')
    expect(instance.localHost()?.pairing.relay.principalId).toMatch(DEVICE_LOCAL_PRINCIPAL)
    // Another refusal within the minute does not ask again on its own.
    relayInputs.at(-1)!.onRefused!()
    await settle()
    expect(pairCalls).toBe(calls + 1)
  })

  test('a machine no manager has approved asks for approval once, says the code and names its approvers', async () => {
    const store = createInMemoryVaultKeyStore()
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
    presentedRelay = { ...relayPrimary, primaryDeviceId: 'rnr_01JABCDEF0123456789ABCDEFJ' }
    const events: unknown[] = []
    const asked: string[] = []
    let enrolled: 'not_enrolled' | 'enrolled' = 'not_enrolled'
    const { instance } = manager({
      credentialStore: store,
      onEnrollment: (event) => events.push(event),
      start: {
        host: () => ({ stop: () => true, ready: () => true, recheck: () => undefined }),
        relay: () => ({ stop: () => undefined }),
        keyring: async () => 'not_manager',
        enrolled: async () => enrolled,
        approvers: async () => [
          { deviceId: 'rnr_01JABCDEF0123456789ABCDEFJ', name: 'MacBook Pro' },
          { deviceId: 'rnr_01JABCDEF0123456789ABCDEFK', name: 'omarchy' },
        ],
        requestEnrollment: async (input) => {
          asked.push(input.label)
          return {
            requestId: 'req-1',
            fingerprint: 'ABCD-EFGH',
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
          }
        },
      },
    })
    try {
      expect(await instance.reconcile()).toBe('running')
      await settle()
      expect(asked).toEqual(['Test Mac'])
      // The machine names every device that can approve it, not one main machine.
      const approvers = [
        { deviceId: 'rnr_01JABCDEF0123456789ABCDEFJ', name: 'MacBook Pro' },
        { deviceId: 'rnr_01JABCDEF0123456789ABCDEFK', name: 'omarchy' },
      ]
      expect(events).toEqual([
        { state: 'waiting', code: 'ABCD-EFGH', expiresAt: expect.any(String), approvers },
      ])
      expect(instance.pendingEnrollment(WORKSPACE)).toEqual({
        code: 'ABCD-EFGH',
        expiresAt: expect.any(String),
        approvers,
      })
      expect(instance.pendingEnrollment('another-workspace')).toBeUndefined()
      await instance.stop()
      expect(instance.pendingEnrollment(WORKSPACE)).toBeUndefined()
    } finally {
      instance.stop()
      presentedRelay = relayPrimary
    }
  })

  test('a denied enrollment retries once and only in its active workspace', async () => {
    const store = createInMemoryVaultKeyStore()
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
    presentedRelay = { ...relayPrimary, primaryDeviceId: 'rnr_01JABCDEF0123456789ABCDEFJ' }
    const attempts: (string | undefined)[] = []
    const blocked = Promise.withResolvers<'not_enrolled'>()
    let pauseEnrollment = false
    const { instance, state } = manager({
      credentialStore: store,
      start: {
        host: () => ({ stop: () => true, ready: () => true, recheck: () => undefined }),
        relay: () => ({ stop: () => undefined }),
        keyring: async () => 'not_manager',
        enrolled: async () => (pauseEnrollment ? blocked.promise : 'not_enrolled'),
        approvers: async () => [],
        requestEnrollment: async (input) => {
          attempts.push(input.retryRequestId)
          const expiresAt = new Date(Date.now() + 600_000).toISOString()
          return input.retryRequestId
            ? { requestId: 'new', fingerprint: 'QRST-UVWX', expiresAt }
            : { requestId: 'denied', fingerprint: 'ABCD-EFGH', expiresAt, denied: true }
        },
      },
    })
    try {
      expect(await instance.reconcile()).toBe('running')
      await settle()
      expect(instance.pendingEnrollment(WORKSPACE)).toMatchObject({ denied: true })
      expect(await instance.retryEnrollment('another-workspace')).toBe(false)
      expect(attempts).toEqual([undefined])
      pauseEnrollment = true
      const oldWorkspaceRetry = instance.retryEnrollment(WORKSPACE)
      state.workspace = 'another-workspace'
      blocked.resolve('not_enrolled')
      expect(await oldWorkspaceRetry).toBe(false)
      expect(attempts).toEqual([undefined])
      pauseEnrollment = false
      state.workspace = WORKSPACE
      expect(
        await Promise.all([
          instance.retryEnrollment(WORKSPACE),
          instance.retryEnrollment(WORKSPACE),
        ])
      ).toEqual([true, false])
      expect(attempts).toEqual([undefined, 'denied'])
      expect(instance.pendingEnrollment(WORKSPACE)).toEqual({
        code: 'QRST-UVWX',
        expiresAt: expect.any(String),
        approvers: [],
      })
    } finally {
      await instance.stop()
      presentedRelay = relayPrimary
    }
  })

  test('the primary device never asks to be enrolled', async () => {
    const store = createInMemoryVaultKeyStore()
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
    const events: unknown[] = []
    let asks = 0
    const { instance } = manager({
      credentialStore: store,
      onEnrollment: (event) => events.push(event),
      start: {
        host: () => ({ stop: () => true, ready: () => true, recheck: () => undefined }),
        relay: () => ({ stop: () => undefined }),
        keyring: async () => 'published',
        enrolled: async () => 'manager',
        requestEnrollment: async () => {
          asks += 1
          return 'manager'
        },
      },
    })
    try {
      await instance.reconcile()
      await settle()
      expect(asks).toBe(0)
      expect(events).toEqual([])
    } finally {
      instance.stop()
    }
  })

  test('starts sync with the relay only when something is turned on, and stops it first', async () => {
    const store = createInMemoryVaultKeyStore()
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
    const { instance, state, started, stopped } = manager({
      credentialStore: store,
      deviceSync: CHATS_ONLY,
    })
    expect(await instance.reconcile()).toBe('running')
    expect(started).toEqual([
      'host:true',
      'relay:http://127.0.0.1:3210',
      'keyring:true',
      'sync:chats:true',
    ])
    state.session = undefined
    expect(await instance.reconcile()).toBe('running')
    expect(stopped).toEqual(['sync', 'relay', 'host'])
  })

  test('a sync setting read on each reconcile starts, changes and stops sync without the host', async () => {
    const store = createInMemoryVaultKeyStore()
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
    let target: PiSyncKinds | undefined
    const { instance, started, stopped } = manager({
      credentialStore: store,
      deviceSync: () => target,
    })
    expect(await instance.reconcile()).toBe('running')
    expect(started).toEqual(['host:true', 'relay:http://127.0.0.1:3210', 'keyring:true'])
    expect(instance.deviceSync()).toBeUndefined()
    target = CHATS_ONLY
    await instance.reconcile()
    expect(started.slice(3)).toEqual(['sync:chats:true'])
    expect(instance.deviceSync()?.kinds).toEqual(CHATS_ONLY)
    // The same choice keeps the running engine.
    target = { ...CHATS_ONLY }
    await instance.reconcile()
    expect(started).toHaveLength(4)
    target = { ...CHATS_ONLY, artifacts: true }
    await instance.reconcile()
    expect(started.slice(4)).toEqual(['sync:chats+artifacts:true'])
    expect(stopped).toEqual(['sync'])
    target = undefined
    await instance.reconcile()
    expect(stopped).toEqual(['sync', 'sync'])
    expect(instance.deviceSync()).toBeUndefined()
    // Neither the host nor the relay restarted.
    expect(started.filter((entry) => entry.startsWith('host'))).toHaveLength(1)
  })

  test('sync that ended by itself starts anew; deleting the copy stops it first', async () => {
    const store = createInMemoryVaultKeyStore()
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
    const calls: string[] = []
    let state: 'synced' | 'stopped' = 'synced'
    const { instance, state: signedIn } = manager({
      credentialStore: store,
      deviceSync: CHATS_ONLY,
      start: {
        host: () => ({ stop: () => true, ready: () => true, recheck: () => undefined }),
        relay: () => ({ stop: () => undefined }),
        keyring: async () => 'published',
        sync: () => {
          calls.push('start')
          return { stop: () => calls.push('stop'), status: () => ({ state }) }
        },
        eraseSync: async (input) => {
          calls.push(`erase:${input.pairing.controlPlaneWorkspaceId === CP_WORKSPACE}`)
          return 'deleted'
        },
      },
    })
    try {
      await instance.reconcile()
      await instance.reconcile()
      expect(calls).toEqual(['start'])
      state = 'stopped'
      await instance.reconcile()
      expect(calls).toEqual(['start', 'stop', 'start'])
      expect(await instance.eraseDeviceSync()).toBe('deleted')
      expect(calls.slice(3)).toEqual(['stop', 'erase:true'])
      expect(instance.deviceSync()).toBeUndefined()
      // Signed out there is no account to delete it with.
      signedIn.session = undefined
      await instance.reconcile()
      expect(await instance.eraseDeviceSync()).toBe('not_running')
    } finally {
      instance.stop()
    }
  })

  test('reports the host starting until it is ready, and not ready when /ready refuses', async () => {
    const store = createInMemoryVaultKeyStore()
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
    const host = { ready: false }
    const { instance, statuses, hostInputs, relayInputs } = manager(
      { credentialStore: store },
      host
    )
    expect(await instance.reconcile()).toBe('host_starting')
    // The host is known but gated: callers refuse rather than fall back to the cloud.
    expect(instance.localHost()?.ready()).toBe(false)
    expect(relayInputs[0]!.hostReady()).toBe(false)
    host.ready = true
    hostInputs[0]!.onState!('ready')
    expect(statuses).toEqual(['host_starting', 'running'])
    expect(instance.localHost()?.ready()).toBe(true)
    expect(relayInputs[0]!.hostReady()).toBe(true)
    host.ready = false
    hostInputs[0]!.onState!('not_ready')
    hostInputs[0]!.onState!('not_ready')
    expect(statuses).toEqual(['host_starting', 'running', 'host_not_ready'])
    expect(await instance.reconcile()).toBe('host_not_ready')
    instance.stop()
  })

  test('Start replaces a host that stopped being ready, and leaves a serving one alone', async () => {
    const store = createInMemoryVaultKeyStore()
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
    const host = { ready: true }
    const { instance, hostInputs } = manager({ credentialStore: store }, host)
    expect(instance.status()).toBeUndefined()
    expect(await instance.reconcile()).toBe('running')
    expect(instance.status()).toBe('running')
    // A serving host is not restarted.
    expect(await instance.start()).toBe('running')
    expect(hostInputs).toHaveLength(1)
    // One that stopped answering is stopped, and a fresh one starts.
    host.ready = false
    hostInputs[0]!.onState!('not_ready')
    expect(instance.status()).toBe('host_not_ready')
    host.ready = true
    expect(await instance.start()).toBe('running')
    expect(hostInputs).toHaveLength(2)
    instance.stop()
  })

  test('passes a runtime override to the host, and none by default', async () => {
    const store = createInMemoryVaultKeyStore()
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
    const named = manager({ credentialStore: store, runtime: '/usr/local/bin/adea' })
    expect(await named.instance.reconcile()).toBe('running')
    expect(named.hostInputs[0]!.runtime).toBe('/usr/local/bin/adea')
    named.instance.stop()
    const plain = manager({ credentialStore: store })
    expect(await plain.instance.reconcile()).toBe('running')
    expect(plain.hostInputs[0]!.runtime).toBeUndefined()
    plain.instance.stop()
  })

  test('pins the primary device at first pairing and refuses a different one later', async () => {
    const store = createInMemoryVaultKeyStore()
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
    const { instance, state, started } = manager({ credentialStore: store })
    expect(await instance.reconcile()).toBe('running')
    state.session = undefined
    expect(await instance.reconcile()).toBe('running')
    presentedRelay = { ...relayPrimary, primarySigningPublicKey: 'B'.repeat(43) }
    try {
      state.session = session
      expect(await instance.reconcile()).toBe('relay_primary_changed')
      // The untrusted relay never starts, but the agent keeps running on the device-local host.
      expect(started.filter((entry) => entry.startsWith('relay'))).toHaveLength(1)
      expect(instance.localHost()?.pairing.relay.principalId).toMatch(DEVICE_LOCAL_PRINCIPAL)
    } finally {
      presentedRelay = relayPrimary
    }
  })

  test('a store that cannot keep the pin says so, not that the workspace key changed', async () => {
    // The Linux keyring store before the pins moved to a sealed file: it refused any slot it had
    // not set up at boot, and the first pairing reported a changed key that never changed.
    const inner = createInMemoryVaultKeyStore()
    inner.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
    let refuse: 'read' | 'save' | undefined = 'save'
    const store: VaultKeyStore = {
      get: (service, account) => {
        if (refuse === 'read' && account.startsWith('relay-primary:')) throw new Error('locked')
        return inner.get(service, account)
      },
      set: (service, account, key) => {
        if (refuse === 'save' && account.startsWith('relay-primary:'))
          throw new Error('unknown key slot')
        inner.set(service, account, key)
      },
      delete: (service, account) => inner.delete(service, account),
    }
    const { instance, state, started } = manager({ credentialStore: store })
    expect(await instance.reconcile()).toBe('relay_pin_not_saved')
    expect(instance.status()).toBe('relay_pin_not_saved')
    // The relay is not started on an unkept pin, but the agent runs on the device-local host.
    expect(started.filter((entry) => entry.startsWith('relay'))).toHaveLength(0)
    expect(instance.localHost()?.pairing.relay.principalId).toMatch(DEVICE_LOCAL_PRINCIPAL)
    refuse = undefined
    expect(await instance.reconcile()).toBe('running')
    expect(started.filter((entry) => entry.startsWith('relay'))).toHaveLength(1)
    state.session = undefined
    expect(await instance.reconcile()).toBe('running')
    refuse = 'read'
    state.session = session
    expect(await instance.reconcile()).toBe('relay_pin_unreadable')
    expect(started.filter((entry) => entry.startsWith('relay'))).toHaveLength(1)
    instance.stop()
  })

  test('runs nothing without a verified bundle, an https cloud, or a usable credential store', async () => {
    expect(await manager({ bundle: undefined }).instance.reconcile()).toBe('no_bundle')
    expect(await manager({ cloudOrigin: 'http://localhost:3000' }).instance.reconcile()).toBe(
      'insecure_cloud'
    )
    const broken = {
      get: () => {
        throw new Error('locked')
      },
      set: () => undefined,
      delete: () => undefined,
    }
    expect(await manager({ credentialStore: broken }).instance.reconcile()).toBe(
      'credential_store_unavailable'
    )
    const guest = manager()
    guest.state.workspace = undefined
    // No hosted workspace is not a reason to stop: the agent runs on the device-local pairing.
    expect(await guest.instance.reconcile()).toBe('running')
    expect(guest.started.filter((entry) => entry.startsWith('relay'))).toEqual([])
    expect(guest.instance.localHost()?.pairing.relay.principalId).toMatch(DEVICE_LOCAL_PRINCIPAL)
  })

  test('the device-local host names a keyring head file, so it takes its local session keyring', async () => {
    // pi-host 10.3.7 and later refuse every keyring when no head file is named; the local session
    // installs one, so without the file every Agent view call failed (LOCAL_HOST_KEYRING_REFUSED).
    const guest = manager()
    guest.state.session = undefined
    guest.state.workspace = undefined
    expect(await guest.instance.reconcile()).toBe('running')
    expect(guest.started.filter((entry) => entry.startsWith('relay'))).toEqual([])
    const input = guest.hostInputs[0]!
    const workspaceId = input.pairing.controlPlaneWorkspaceId
    expect(input.pairing.relay.principalId).toMatch(DEVICE_LOCAL_PRINCIPAL)
    expect(input.keyringHeadFile).toBe(
      join(guest.directory, 'components', 'pi-relay', `${workspaceId}.keyring.json.head.json`)
    )
    // No desktop keyring backs a device-local pairing: nothing is seeded, and the host anchors its
    // first keyring to this machine's own key.
    expect(existsSync(input.keyringHeadFile!)).toBe(false)
  })

  test('a development override names a bundle; a release build only runs the pinned one', () => {
    const environment = {
      ADEA_PI_HOST_BUNDLE: '/tmp/pi-host.js',
      ADEA_PI_HOST_BUNDLE_SHA256: 'a'.repeat(64),
    }
    expect(resolvePiHostBundle(environment, undefined, false)).toEqual({
      path: '/tmp/pi-host.js',
      sha256: 'a'.repeat(64),
    })
    expect(resolvePiHostBundle(environment, '/Applications/Adea.app/pi-host.js', true)).toEqual(
      PI_HOST_BUNDLE_PIN
        ? {
            path: '/Applications/Adea.app/pi-host.js',
            sha256: PI_HOST_BUNDLE_PIN.sha256,
            release: PI_HOST_BUNDLE_PIN.release,
            // The pinned host takes the store-ownership protocol, so the release build asks for it.
            ...(PI_HOST_BUNDLE_PIN.storeOwnershipProtocol === 1
              ? { storeOwnershipProtocol: 1 }
              : {}),
            // A pinned host that takes the Octy machines bridge gets it too.
            ...(PI_HOST_BUNDLE_PIN.octyMachines === 1 ? { octyMachines: 1 } : {}),
            // One that asks before Octy changes a machine says so.
            ...(releaseAsksForOcty(PI_HOST_BUNDLE_PIN.release) ? { octyApprovals: 1 } : {}),
            ...(releaseHasEngineSwitch(PI_HOST_BUNDLE_PIN.release) ? { engineSwitch: 1 } : {}),
            // And the Pi runtime it embeds, recorded before it opens a store.
            ...(PI_HOST_BUNDLE_PIN.piRuntime ? { piRuntime: PI_HOST_BUNDLE_PIN.piRuntime } : {}),
          }
        : undefined
    )
  })

  test('finds the packaged Pi host beside the bundled Bun on every platform', () => {
    const seen: string[] = []
    const exists = (path: string) => {
      seen.push(path)
      return true
    }
    // macOS .app, Linux and Windows installs: Bun sits one level below the app root.
    expect(
      packagedPiHostBundlePath('/Applications/Adea.app/Contents/MacOS/bun', true, exists)
    ).toBe(join('/Applications/Adea.app/Contents', 'Resources', 'app', 'pi-host', 'pi-host.js'))
    expect(
      packagedPiHostBundlePath(
        '/home/a/.local/share/dev.adea.desktop/stable/app/bin/bun',
        true,
        exists
      )
    ).toBe(
      join(
        '/home/a/.local/share/dev.adea.desktop/stable/app',
        'Resources',
        'app',
        'pi-host',
        'pi-host.js'
      )
    )
    // Not packaged (a repo run): never looks, never answers.
    expect(packagedPiHostBundlePath('/usr/local/bin/bun', false, exists)).toBeUndefined()
    expect(seen).toHaveLength(2)
    // Packaged but the bundle is missing: no path, so the status says no_bundle truthfully.
    expect(packagedPiHostBundlePath('/opt/adea/app/bin/bun', true, () => false)).toBeUndefined()
  })

  test('the pin names one workspace release and its sha256, or pins nothing', () => {
    const sha256 = 'b'.repeat(64)
    expect(readPiHostBundlePin({ release: 'workspace-v1.134.0', sha256 })).toEqual({
      release: 'workspace-v1.134.0',
      sha256,
    })
    expect(
      readPiHostBundlePin({ release: 'workspace-v1.134.0', sha256, storeOwnershipProtocol: 1 })
    ).toEqual({
      release: 'workspace-v1.134.0',
      sha256,
      storeOwnershipProtocol: 1,
    })
    for (const pin of [
      null,
      { release: null, sha256: null },
      { release: 'workspace-v1.134.0', sha256: 'B'.repeat(64) },
      { release: 'local-control-plane-v1.44.0', sha256 },
      { release: 'workspace-v1.134.0-rc.1', sha256 },
      { release: 'workspace-v1.134.0', sha256, storeOwnershipProtocol: 2 },
    ])
      expect(readPiHostBundlePin(pin)).toBeNull()
  })
})

describe('the build stages exactly the pinned pi-host bundle', () => {
  const bytes = Buffer.from('console.log("pi-host")')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const pin = { release: 'workspace-v1.134.0', sha256 }

  test('downloads the pinned release asset and keeps it only at the pinned digest', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'pi-host-stage-'))
    try {
      const urls: string[] = []
      const fetchImpl = async (url: string) => {
        urls.push(url)
        return new Response(bytes)
      }
      const target = await stagePiHostBundle({ pin, directory, fetchImpl })
      expect(urls).toEqual([
        'https://adea.dev/releases/control-plane/workspace-v1.134.0/pi-host.js',
      ])
      expect(readFileSync(target)).toEqual(bytes)
      // A staged file at the pin is reused without a download.
      await stagePiHostBundle({ pin, directory, fetchImpl })
      expect(urls).toHaveLength(1)

      const tampered = async () => new Response('console.log("other")')
      rmSync(target)
      await expect(stagePiHostBundle({ pin, directory, fetchImpl: tampered })).rejects.toThrow(
        'does not match its pinned sha256'
      )
      expect(existsSync(target)).toBe(false)
      // A file on disk that no longer matches is replaced, never shipped.
      writeFileSync(target, 'console.log("other")')
      await expect(stagePiHostBundle({ pin, directory, fetchImpl: tampered })).rejects.toThrow(
        'does not match its pinned sha256'
      )
      expect(existsSync(target)).toBe(false)
      const missing = async () => new Response('', { status: 404 })
      await expect(stagePiHostBundle({ pin, directory, fetchImpl: missing })).rejects.toThrow(
        'download failed: 404'
      )
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('unpinned stages nothing; a malformed pin fails the build', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'pi-host-stage-'))
    try {
      const refuse = async () => {
        throw new Error('no download expected')
      }
      writeFileSync(join(directory, 'pi-host.js'), 'stale')
      expect(
        await stagePiHostBundle({
          pin: { release: null, sha256: null },
          directory,
          fetchImpl: refuse,
        })
      ).toBeUndefined()
      expect(existsSync(join(directory, 'pi-host.js'))).toBe(false)
      await expect(
        stagePiHostBundle({
          pin: { release: 'workspace-v1.134.0/../x', sha256 },
          directory,
          fetchImpl: refuse,
        })
      ).rejects.toThrow('malformed')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('the committed pin is what the shell runs', () => {
    const committed = JSON.parse(
      readFileSync(join(import.meta.dir, '../shell/src/pi-device/pi-host-pin.json'), 'utf8')
    )
    expect(PI_HOST_BUNDLE_PIN).toEqual(readPiHostBundlePin(committed))
  })
})

describe('Pi host spend alert', () => {
  const line = (metadata: Record<string, unknown>, event = 'pi_host.spend.alert') =>
    JSON.stringify({ timestamp: '2026-11-01T04:00:00.000Z', level: 'warn', event, metadata })
  const metadata = {
    workspaceId: 'w',
    committedMicrounits: 15_500_000,
    spentMicrounits: 10_500_000,
    heldMicrounits: 5_000_000,
    requestedMicrounits: 5_000_000,
    capMicrounits: 25_000_000,
    alertMicrounits: 10_000_000,
  }

  test('reads only a well-formed alert line from the host', () => {
    expect(parsePiHostSpendAlert(line(metadata))).toEqual({
      at: '2026-11-01T04:00:00.000Z',
      spentMicrounits: 10_500_000,
      heldMicrounits: 5_000_000,
      capMicrounits: 25_000_000,
      alertMicrounits: 10_000_000,
    })
    expect(parsePiHostSpendAlert(line(metadata, 'pi_host.ready'))).toBeNull()
    expect(parsePiHostSpendAlert(line({ ...metadata, capMicrounits: -1 }))).toBeNull()
    expect(parsePiHostSpendAlert(line({ ...metadata, capMicrounits: '25000000' }))).toBeNull()
    expect(parsePiHostSpendAlert(line({ ...metadata, spentMicrounits: 1.5 }))).toBeNull()
    // A host that reports only its committed total cannot say what was spent.
    expect(parsePiHostSpendAlert(line({ ...metadata, heldMicrounits: undefined }))).toBeNull()
    expect(parsePiHostSpendAlert(line({ ...metadata, alertMicrounits: undefined }))).toBeNull()
    expect(parsePiHostSpendAlert('pi_host.spend.alert but not json')).toBeNull()
    expect(parsePiHostSpendAlert('{"event":"pi_host.spend.alert"}')).toBeNull()
  })

  test('hands the supervisor each alert the running host writes, and none after stop', () => {
    const directory = mkdtempSync(join(tmpdir(), 'pi-host-spend-'))
    const bundle = join(directory, 'pi-host.js')
    writeFileSync(bundle, 'console.log("pi-host")')
    const sha256 = createHash('sha256').update(readFileSync(bundle)).digest('hex')
    const seen: unknown[] = []
    let emit: ((text: string) => void) | undefined
    const host = startPiHost({
      bundle: { path: bundle, sha256 },
      dataDir: join(directory, 'data'),
      port: 3210,
      pairing,
      identity,
      spawn: (_argv, _env, _stdin, onLine) => {
        emit = onLine
        return { exited: new Promise<number>(() => undefined), kill: () => undefined }
      },
      fetchImpl: (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch,
      setTimer: () => undefined,
      clearTimer: () => undefined,
      onSpendAlert: (alert) => seen.push(alert),
    })
    emit!('listening on 3210')
    emit!(line(metadata))
    expect(seen).toHaveLength(1)
    host.stop()
    emit!(line(metadata))
    expect(seen).toHaveLength(1)
    rmSync(directory, { recursive: true, force: true })
  })
})

describe('freeLoopbackPort', () => {
  test('keeps the preferred port while it is free and moves off it once something holds it', async () => {
    const { createServer } = await import('node:net')
    const probe = createServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const taken = (probe.address() as { port: number }).port
    try {
      const moved = await freeLoopbackPort(taken)
      expect(moved).not.toBe(taken)
      expect(moved).toBeGreaterThan(0)
    } finally {
      await new Promise((resolve) => probe.close(resolve))
    }
    expect(await freeLoopbackPort(taken)).toBe(taken)
  })
})
