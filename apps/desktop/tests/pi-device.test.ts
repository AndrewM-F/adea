// The machine's Pi device plumbing: the keychain seed and the keys derived from it, pairing as a
// local_device runtime node, the node-signed relay assertion, and the relay client that forwards
// Adea's lead calls to the loopback Pi host.
import { describe, expect, test } from 'bun:test'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { signPiDeviceAssertion } from '../shell/src/pi-device/assertion'
import {
  piHostEnvironment,
  piHostSecrets,
  startPiHost,
  verifyPiHostBundle,
} from '../shell/src/pi-device/host'
import {
  PI_HOST_BUNDLE_PIN,
  createPiDeviceManager,
  readPiHostBundlePin,
  resolvePiHostBundle,
} from '../shell/src/pi-device/index'
import {
  PI_DEVICE_SEED_ACCOUNT,
  PI_DEVICE_SEED_SERVICE,
  derivePiDeviceIdentity,
  loadPiDeviceSeed,
} from '../shell/src/pi-device/identity'
import {
  PiDevicePairingError,
  pairPiDevice,
  type PiDevicePairing,
} from '../shell/src/pi-device/pairing'
import {
  RELAY_ASSERTION_LIFETIME_MS,
  RELAY_ROTATE_BEFORE_MS,
  answerRelayEnvelope,
  answerRelayRequest,
  relayConnectUrl,
  startPiDeviceRelay,
  type RelaySocket,
} from '../shell/src/pi-device/relay-client'
import { stagePiHostBundle } from '../scripts/stage-shell.mjs'

const WORKSPACE = '3f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const NODE_REF = 'rnr_01JABCDEF0123456789ABCDEFH'
const KEY_ID = '6f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a'
const ISSUER = `https://runtime-nodes.adea.invalid/${NODE_REF}`
const seed = Buffer.alloc(32, 7)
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
const trust = {
  issuer: 'https://octy.ink/control-plane',
  keyId: 'adea-signer',
  publicKey: 'A'.repeat(43),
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
              serviceTrust: trust,
              relay: relayPrimary,
            }
          : overrides.piHost,
    })
  }) as unknown as typeof fetch
  const pair = () =>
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
      serviceTrust: trust,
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

  test('refuses a revoked node, an unsigning deployment, and any malformed answer', async () => {
    const code = async (cloud: ReturnType<typeof pairingCloud>) =>
      cloud.pair().then(
        () => 'paired',
        (error: unknown) => (error instanceof PiDevicePairingError ? error.code : 'thrown')
      )
    expect(await code(pairingCloud({ status: 409 }))).toBe('revoked')
    expect(await code(pairingCloud({ node: { pairingState: 'revoked' } }))).toBe('revoked')
    expect(
      await code(
        pairingCloud({
          piHost: {
            controlPlaneWorkspaceId: CP_WORKSPACE,
            assertionIssuer: ISSUER,
            serviceTrust: null,
          },
        })
      )
    ).toBe('unconfigured')
    expect(
      await code(
        pairingCloud({
          piHost: { controlPlaneWorkspaceId: null, assertionIssuer: ISSUER, serviceTrust: trust },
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
            piHost: { controlPlaneWorkspaceId: CP_WORKSPACE, assertionIssuer, serviceTrust: trust },
          })
        )
      ).toBe('malformed')
    expect(await code(pairingCloud({ node: { controlPlaneRuntimeNodeRefId: 'rnr_bad' } }))).toBe(
      'malformed'
    )
    expect(
      await code(
        pairingCloud({
          piHost: {
            controlPlaneWorkspaceId: CP_WORKSPACE,
            serviceTrust: { ...trust, issuer: 'http://octy.ink' },
          },
        })
      )
    ).toBe('malformed')
    for (const broken of [
      null,
      { ...relayPrimary, principalId: 'svc_agent-hq' },
      { ...relayPrimary, primaryDeviceId: 'rnr_bad' },
      { ...relayPrimary, primarySigningPublicKey: 'short' },
    ])
      expect(
        await code(
          pairingCloud({
            piHost: {
              controlPlaneWorkspaceId: CP_WORKSPACE,
              assertionIssuer: ISSUER,
              serviceTrust: trust,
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
  serviceTrust: trust,
  relay: relayPrimary,
}

function frame(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: 'request',
    id: 'request-0123456789ab',
    path: '/v3/pi-durable/lead-dispatches/status',
    headers: { authorization: 'Bearer adea-signed', 'x-request-id': 'r-1' },
    body: '{"leadId":"l-1"}',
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
  emit(type: 'open' | 'close' | 'message', event?: { data: unknown }) {
    this.listeners.get(type)!(event)
  }
}

function relayHarness(hostFetch: typeof fetch) {
  let clock = Date.parse('2026-10-30T12:00:00.000Z')
  const sockets: FakeSocket[] = []
  const timers: Array<{ callback: () => void; ms: number; cleared: boolean }> = []
  const relay = startPiDeviceRelay({
    cloudOrigin: 'https://octy.ink',
    pairing,
    identity,
    hostOrigin: 'http://127.0.0.1:3210',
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
  return { relay, sockets, timers, fire }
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

  test('forwards allowed frames to the loopback host and answers on the same socket', async () => {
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
    expect(seen[0]!.url).toBe('http://127.0.0.1:3210/v3/pi-durable/lead-dispatches/status')
    expect(seen[0]!.method).toBe('POST')
    expect(seen[0]!.headers.get('authorization')).toBe('Bearer adea-signed')
    expect(await seen[0]!.text()).toBe('{"leadId":"l-1"}')
    expect(socket.sent.map((text) => JSON.parse(text))).toEqual([
      { type: 'response', id: 'request-0123456789ab', status: 200, body: '{"state":"running"}' },
    ])

    // Frames outside the surface are dropped without reaching the host.
    for (const data of [
      frame({ path: '/v1/credentials' }),
      frame({ headers: { cookie: 'x' } }),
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

  test('answers an unreachable or oversized host with 502, never the host error', async () => {
    const down = (async () => {
      throw new Error('ECONNREFUSED 127.0.0.1:3210 secret-path')
    }) as unknown as typeof fetch
    const request = JSON.parse(frame())
    expect(await answerRelayRequest(request, 'http://127.0.0.1:3210', down)).toEqual({
      type: 'response',
      id: 'request-0123456789ab',
      status: 502,
      body: '',
    })
    const huge = (async () => new Response('x'.repeat(1_048_577))) as unknown as typeof fetch
    expect((await answerRelayRequest(request, 'http://127.0.0.1:3210', huge)).status).toBe(502)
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
      cloudOrigin: 'https://octy.ink',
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
      PI_HOST_ADEA_ORIGIN: 'https://octy.ink',
      PI_HOST_ADEA_PRINCIPAL_ID: 'svc_agent-hq',
      PI_HOST_ASSERTION_ISSUER: ISSUER,
      PI_HOST_ASSERTION_KEY_ID: KEY_ID,
      PI_HOST_CHILD_WORKSPACE_ID: CP_WORKSPACE,
      PI_HOST_SPEND_CAP_USD: '25',
      PI_HOST_SPEND_ALERT_USD: '10',
      CONTROL_PLANE_SERVICE_AUTH_ISSUER: trust.issuer,
      PI_HOST_RELAY_WORKSPACE_ID: CP_WORKSPACE,
    })
    expect(JSON.parse(env.CONTROL_PLANE_SERVICE_AUTH_TRUSTED_KEYS!)).toEqual([
      { keyId: trust.keyId, publicKey: trust.publicKey },
      { keyId: 'pi-device-local-v1', publicKey: identity.localServicePublicKey },
    ])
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
      'PI_HOST_ASSERTION_PRIVATE_KEY',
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
      cloudOrigin: 'https://octy.ink',
      pairing,
      identity,
      runtime: '/Applications/Adea.app/bun',
      spawn: (argv, _env, stdin) => {
        let exit!: (code: number) => void
        const exited = new Promise<number>((resolve) => (exit = resolve))
        launches.push({ argv, stdin, exit })
        return { exited, kill: () => exit(143) }
      },
      setTimer: (callback, ms) => timers.push({ callback, ms }),
      clearTimer: () => undefined,
      onState: (state) => states.push(state),
    })
    expect(launches[0]!.argv).toEqual(['/Applications/Adea.app/bun', bundle])
    expect(launches[0]!.stdin).toBe(piHostSecrets(identity, pairing))
    launches[0]!.exit(1)
    await settle()
    expect(timers.map((timer) => timer.ms)).toEqual([1_000])
    timers[0]!.callback()
    expect(launches).toHaveLength(2)

    // A bundle changed on disk is never launched.
    writeFileSync(bundle, 'console.log("tampered")')
    launches[1]!.exit(1)
    await settle()
    timers[1]!.callback()
    expect(launches).toHaveLength(2)
    expect(states).toEqual(['running', 'exited', 'running', 'exited', 'unverified'])
    host.stop()
    expect(verifyPiHostBundle({ path: bundle, sha256 })).toBe(false)
    expect(verifyPiHostBundle({ path: bundle, sha256: 'not-a-digest' })).toBe(false)
    rmSync(directory, { recursive: true, force: true })
  })
})

describe('Pi device manager', () => {
  function manager(overrides: Partial<Parameters<typeof createPiDeviceManager>[0]> = {}) {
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
    const instance = createPiDeviceManager({
      dataDir: directory,
      cloudOrigin: 'https://octy.ink',
      shellOrigin: 'http://127.0.0.1:4789',
      credentialStore: createInMemoryVaultKeyStore(),
      bundle: { path: bundle, sha256 },
      readSession: () => state.session,
      currentWorkspaceId: () => state.workspace,
      displayName: 'Test Mac',
      platform: 'darwin-arm64',
      softwareVersion: '0.111.0',
      fetchImpl: (async (url: string) => pairingFetch(url)) as unknown as typeof fetch,
      start: {
        host: (input) => {
          started.push(`host:${input.dataDir.endsWith(CP_WORKSPACE)}`)
          return { stop: () => stopped.push('host') }
        },
        relay: (input) => {
          started.push(`relay:${input.hostOrigin}`)
          return { stop: () => stopped.push('relay') }
        },
        keyring: async (input) => {
          started.push(`keyring:${input.statePath.endsWith(`${CP_WORKSPACE}.keyring.json`)}`)
          return 'published'
        },
      },
      ...overrides,
    })
    return { instance, state, started, stopped, directory }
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
            serviceTrust: trust,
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
    state.session = undefined
    expect(await instance.reconcile()).toBe('idle')
    expect(stopped).toEqual(['relay', 'host'])
  })

  test('pins the primary device at first pairing and refuses a different one later', async () => {
    const store = createInMemoryVaultKeyStore()
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
    const { instance, state, started } = manager({ credentialStore: store })
    expect(await instance.reconcile()).toBe('running')
    state.session = undefined
    expect(await instance.reconcile()).toBe('idle')
    presentedRelay = { ...relayPrimary, primarySigningPublicKey: 'B'.repeat(43) }
    try {
      state.session = session
      expect(await instance.reconcile()).toBe('relay_primary_changed')
      expect(started).toHaveLength(3)
    } finally {
      presentedRelay = relayPrimary
    }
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
    expect(await guest.instance.reconcile()).toBe('idle')
    expect(guest.started).toEqual([])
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
        ? { path: '/Applications/Adea.app/pi-host.js', sha256: PI_HOST_BUNDLE_PIN.sha256 }
        : undefined
    )
  })

  test('the pin names one workspace release and its sha256, or pins nothing', () => {
    const sha256 = 'b'.repeat(64)
    expect(readPiHostBundlePin({ release: 'workspace-v1.134.0', sha256 })).toEqual({
      release: 'workspace-v1.134.0',
      sha256,
    })
    for (const pin of [
      null,
      { release: null, sha256: null },
      { release: 'workspace-v1.134.0', sha256: 'B'.repeat(64) },
      { release: 'local-control-plane-v1.44.0', sha256 },
      { release: 'workspace-v1.134.0-rc.1', sha256 },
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
        'https://github.com/adea-ai/control-plane/releases/download/workspace-v1.134.0/pi-host.js',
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
