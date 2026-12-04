// The signed-in desktop session lives in the Keychain (desktop-auth-store.ts). Every identity
// consumer (the Pi device manager, the loopback provider-key route, and the identity authority's
// eligibility re-check) reads it through the one shared loader. Pins the regression where they read
// a retired `desktop-state/session.sealed` file instead, found it absent, and fell back to local mode
// while the user was signed in: a valid Keychain session with no legacy file is seen, an absent
// session is local mode, and a Keychain failure fails closed. No legacy file is ever written.
import { afterEach, describe, expect, test } from 'bun:test'
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createDesktopAuthStore,
  createDesktopSessionLoader,
  createMemoryKeychainPort,
  createSecretsKeychainPort,
  prepareDesktopAuthStore,
  DESKTOP_AUTH_ACCOUNTS,
  type DesktopAuthKeychainPort,
} from '../shell/src/desktop-auth-store'
import { ChannelRejection } from '../shell/src/dev-runtime/channel/authority'
import {
  createDesktopIdentityAuthority,
  type DesktopIdentityVerifier,
  type Scope,
} from '../shell/src/dev-runtime/channel/identity'
import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { createPiDeviceManager } from '../shell/src/pi-device'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import {
  handlePiDeviceCredentialRequest,
  type LocalCredentialContext,
  type PiDeviceLocalHost,
} from '../shell/src/pi-device/local-credentials'

const SESSION = {
  credential: 'k'.repeat(43),
  expiresAt: '2099-01-01T00:00:00.000Z',
  sessionId: '11111111-1111-4111-8111-111111111111',
} as const
const WORKSPACE = '0b5c1f7e-2d3a-4b6c-8d9e-0f1a2b3c4d5e'
const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: WORKSPACE,
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const cleanup: string[] = []
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'adea-session-loader-'))
  cleanup.push(dir)
  return dir
}

/** A Keychain holding the signed-in session, as the client's `desktop_user_session_save` leaves it. */
function signedIn(): DesktopAuthKeychainPort {
  return createMemoryKeychainPort({
    [DESKTOP_AUTH_ACCOUNTS.userSession]: JSON.stringify(SESSION),
  })
}

/** A Keychain that is locked or denies access: every read throws. */
function failing(): DesktopAuthKeychainPort {
  const refuse = () => {
    throw new Error('credential store unavailable (keychain_locked)')
  }
  return { get: refuse, set: refuse, delete: refuse }
}

function loader(dir: string, port: DesktopAuthKeychainPort) {
  return createDesktopSessionLoader(createDesktopAuthStore({ dataDir: dir, port }))
}

/** No legacy sealed credential exists, and none was created by reading. */
function expectNoLegacyFiles(dir: string) {
  const stateDir = join(dir, 'desktop-state')
  const sealed = existsSync(stateDir)
    ? readdirSync(stateDir).filter((name) => name.endsWith('.sealed'))
    : []
  expect(sealed).toEqual([])
}

describe('the shared desktop session loader', () => {
  test('reads a valid Keychain session with no legacy session file, and never writes one', () => {
    const dir = dataDir()
    expect(loader(dir, signedIn())()).toEqual(SESSION)
    expectNoLegacyFiles(dir)
  })

  test('an empty Keychain is signed out (local mode); a Keychain failure throws', () => {
    expect(loader(dataDir(), createMemoryKeychainPort())()).toBeNull()
    expect(() => loader(dataDir(), failing())()).toThrow('credential store unavailable')
  })
})

describe('the Pi device manager reads the Keychain session', () => {
  function manager(dir: string, port: DesktopAuthKeychainPort) {
    const started: string[] = []
    const pairingCalls: string[] = []
    const bundle = join(dir, 'pi-host.js')
    writeFileSync(bundle, 'console.log("pi-host")')
    const sha256 = createHash('sha256').update(readFileSync(bundle)).digest('hex')
    const instance = createPiDeviceManager({
      port: 3210,
      dataDir: dir,
      cloudOrigin: 'https://octy.ink',
      shellOrigin: 'http://127.0.0.1:4789',
      credentialStore: createInMemoryVaultKeyStore(),
      bundle: { path: bundle, sha256 },
      readSession: loader(dir, port),
      currentWorkspaceId: () => WORKSPACE,
      displayName: 'Test Mac',
      platform: 'darwin-arm64',
      softwareVersion: '0.111.0',
      // The hosted pairing is attempted only for a signed-in session; refusing it here keeps the
      // test on what the manager decided, not on the pairing protocol.
      fetchImpl: (async (url: string, init?: RequestInit) => {
        pairingCalls.push(String(new Headers(init?.headers).get('authorization')))
        return Response.json({ code: 'unavailable' }, { status: 503 })
      }) as unknown as typeof fetch,
      start: {
        host: (input) => {
          started.push(`host:${input.dataDir}`)
          return { stop: () => true, ready: () => true, recheck: () => undefined }
        },
        relay: () => {
          started.push('relay')
          return { stop: () => undefined }
        },
        keyring: async () => 'published',
        sync: () => ({ stop: () => undefined }),
      },
    })
    return { instance, started, pairingCalls }
  }

  test('slow legacy migration completes before Pi starts with the signed-in session', async () => {
    const dir = dataDir()
    const state = join(dir, 'desktop-state')
    mkdirSync(state)
    const key = randomBytes(32)
    writeFileSync(join(state, 'device.key'), key)
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const sealed = Buffer.concat([cipher.update(JSON.stringify(SESSION), 'utf8'), cipher.final()])
    writeFileSync(
      join(state, 'session.sealed'),
      Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64')
    )
    const items = new Map<string, string>()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const port = await createSecretsKeychainPort({
      secrets: {
        get: async ({ name }) => items.get(name) ?? null,
        set: async ({ name, value }) => {
          await gate
          items.set(name, value)
        },
        delete: async ({ name }) => items.delete(name),
      },
    })
    const store = createDesktopAuthStore({ dataDir: dir, port })
    const boot = prepareDesktopAuthStore(store)
    expect(() => createDesktopSessionLoader(store)()).toThrow(/operation pending/)
    release()
    await boot
    const { instance, pairingCalls } = manager(dir, port)
    try {
      await instance.reconcile()
      expect(pairingCalls).toContain(`Desktop ${SESSION.credential}`)
    } finally {
      await instance.stop()
    }
  })

  test('a valid Keychain session with no legacy file pairs to the signed-in workspace', async () => {
    const dir = dataDir()
    const { instance, pairingCalls } = manager(dir, signedIn())
    try {
      await instance.reconcile()
      // The manager saw the session: it asked the cloud to pair with it instead of staying local.
      expect(pairingCalls.length).toBeGreaterThan(0)
      expect(pairingCalls).toContain(`Desktop ${SESSION.credential}`)
      expectNoLegacyFiles(dir)
    } finally {
      await instance.stop()
    }
  })

  test('with no Keychain session the machine stays in local mode', async () => {
    const dir = dataDir()
    const { instance, started, pairingCalls } = manager(dir, createMemoryKeychainPort())
    try {
      expect(await instance.reconcile()).toBe('running')
      expect(pairingCalls).toEqual([])
      expect(started.filter((entry) => entry.startsWith('host'))).toHaveLength(1)
      expect(started).not.toContain('relay')
    } finally {
      await instance.stop()
    }
  })

  test('a Keychain failure fails closed: no local fallback, no host', async () => {
    const dir = dataDir()
    const { instance, started, pairingCalls } = manager(dir, failing())
    try {
      expect(await instance.reconcile()).toBe('credential_store_unavailable')
      expect(started).toEqual([])
      expect(pairingCalls).toEqual([])
      expect(instance.localHost()).toBeUndefined()
    } finally {
      await instance.stop()
    }
  })
})

describe('the loopback provider-key route reads the Keychain session', () => {
  const route = `http://127.0.0.1:5199/api/workspaces/${WORKSPACE}/provider-keys`
  const request = () =>
    new Request(route, {
      headers: {
        authorization: `Desktop ${SESSION.credential}`,
        'x-adea-desktop-session': SESSION.sessionId,
      },
    })
  const host: PiDeviceLocalHost = {
    workspaceId: WORKSPACE,
    hostOrigin: 'http://127.0.0.1:3210',
    pairing: {
      runtimeNodeId: '6f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a',
      runtimeNodeRefId: 'rnr_01JABCDEF0123456789ABCDEFG',
      assertionIssuer: 'https://runtime-nodes.adea.invalid/rnr_01JABCDEF0123456789ABCDEFG',
      keyId: '7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
      controlPlaneWorkspaceId: 'wsp_01JABCDEF0123456789ABCDEFG',
    },
    identity: derivePiDeviceIdentity(Buffer.alloc(32, 9)),
    ready: () => true,
    recheck: () => undefined,
  }
  function context(session: LocalCredentialContext['session']) {
    const cloudCalls: Request[] = []
    const value: LocalCredentialContext = {
      host: () => host,
      session,
      cloud: async (forwarded) => {
        cloudCalls.push(forwarded)
        return Response.json({ invitations: [] })
      },
      fetchImpl: (async (_url: URL | string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        return Response.json({
          requestId: body.requestId,
          correlation: body.correlation,
          data: { credentials: [] },
        })
      }) as typeof fetch,
    }
    return { value, cloudCalls }
  }

  test('a Keychain session with no legacy file is this machine’s session', async () => {
    const dir = dataDir()
    const { value, cloudCalls } = context(loader(dir, signedIn()))
    const response = await handlePiDeviceCredentialRequest(request(), value)
    // Not refused as unauthenticated: the shell matched the presented session to the Keychain's
    // and asked the cloud whether that session may manage keys.
    expect(response?.status).toBe(200)
    expect(cloudCalls).toHaveLength(1)
    expect(cloudCalls[0]!.headers.get('authorization')).toBe(`Desktop ${SESSION.credential}`)
    expectNoLegacyFiles(dir)
  })

  test('with no Keychain session the presented session is refused', async () => {
    const { value, cloudCalls } = context(loader(dataDir(), createMemoryKeychainPort()))
    const response = await handlePiDeviceCredentialRequest(request(), value)
    expect(response?.status).toBe(401)
    expect(cloudCalls).toEqual([])
  })

  test('a Keychain failure is refused as unavailable, never as signed out', async () => {
    const { value, cloudCalls } = context(loader(dataDir(), failing()))
    const response = await handlePiDeviceCredentialRequest(request(), value)
    expect(response?.status).toBe(503)
    expect((await response!.json()).code).toBe('credential_store_unavailable')
    expect(cloudCalls).toEqual([])
  })
})

describe('the identity authority re-proves eligibility with the Keychain session', () => {
  function verifier(calls: string[]): DesktopIdentityVerifier {
    return {
      async verifySession() {
        return [WORKSPACE]
      },
      async verifyNodeEligibility(input) {
        calls.push(input.session.sessionId)
      },
    }
  }

  test('a paired binding re-proves eligibility from a Keychain session with no legacy file', async () => {
    const dir = dataDir()
    const calls: string[] = []
    const identity = createDesktopIdentityAuthority({
      dataDir: dir,
      verifier: verifier(calls),
      readSession: loader(dir, signedIn()),
    })
    await identity.bind({ session: SESSION, claimed: SCOPE })
    calls.length = 0
    await identity.ensureNodeEligible()
    expect(calls).toEqual([SESSION.sessionId])
    expectNoLegacyFiles(dir)
  })

  test('a Keychain failure refuses the command instead of reading as signed out', async () => {
    const dir = dataDir()
    const calls: string[] = []
    let port: DesktopAuthKeychainPort = signedIn()
    const identity = createDesktopIdentityAuthority({
      dataDir: dir,
      verifier: verifier(calls),
      readSession: createDesktopSessionLoader(
        createDesktopAuthStore({
          dataDir: dir,
          port: {
            get: (account) => port.get(account),
            set: (account, value) => port.set(account, value),
            delete: (account) => port.delete(account),
          },
        })
      ),
    })
    await identity.bind({ session: SESSION, claimed: SCOPE })
    calls.length = 0
    port = failing()
    const refusal = await identity.ensureNodeEligible().catch((error: unknown) => error)
    expect(refusal).toBeInstanceOf(ChannelRejection)
    expect((refusal as ChannelRejection).httpStatus).toBe(503)
    expect((refusal as ChannelRejection).retryable).toBe(true)
    expect(calls).toEqual([])
  })
})
