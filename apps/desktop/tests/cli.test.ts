// The `adea` CLI (docs/specs/adea-cli.md): the secret stores and their refusals, sign-in by pasted
// return link, workspace choice, operator approval of relay sessions, and `adea serve` composing
// the desktop's own Pi device without a window.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

import { RelayLeadError } from '@adea-ai/api-client/relay-lead'
import {
  deriveContentKey,
  importContentKey,
  openContent,
  sealContent,
  wrapContentKey,
  type ContentKey,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  encodeBase64Url,
  generateRelayEncryptionKeyPair,
  generateRelaySigningKeyPair,
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyPairFromSeed,
  signAuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import {
  piRelayEncryptionKeySigningInput,
  piRelayKeyFingerprint,
} from '../../../packages/types/src/pi-device-relay'
import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { PI_HOST_DEFAULT_PORT } from '../shell/src/pi-device'
import {
  PI_DEVICE_SEED_ACCOUNT,
  PI_DEVICE_SEED_SERVICE,
  derivePiDeviceIdentity,
} from '../shell/src/pi-device/identity'
import { pinRelayPrimary } from '../shell/src/pi-device/relay-pin'
import type { PiDevicePairing } from '../shell/src/pi-device/pairing'
import {
  CLI_VERSION,
  parseArguments,
  runCli,
  waitForSignal,
  type CliIo,
} from '../shell/src/cli/main'
import {
  localRunContent,
  parseRunModel,
  readRunKeyring,
  runContentMode,
  runLeadTurnOnce,
  workspaceRunContent,
  type RunError,
} from '../shell/src/cli/run'
import {
  cachedSecretStore,
  CliSecretStoreError,
  createFileSecretStore,
  createSecretToolStore,
  openCliSecretStore,
  parseSecretStoreKind,
  type SecretToolRun,
} from '../shell/src/cli/secret-store'
import {
  approvalRoundLog,
  cliDeviceSync,
  createOperatorApproval,
  keepRelaySessions,
  revokedServeLine,
  serveStatusLine,
  startServe,
} from '../shell/src/cli/serve'
import {
  installService,
  selfCommand,
  servicePlan,
  uninstallService,
} from '../shell/src/cli/service'
import {
  CLI_SHELL_ORIGIN,
  beginCliSignIn,
  createCliSessionBroker,
  liveCliSession,
  refreshCliSession,
  saveCliSession,
} from '../shell/src/cli/sign-in'
import {
  cliDataDir,
  acquireServeLock,
  decideRelaySession,
  SERVE_LOCK_STALE_MS,
  readApprovedRelaySessions,
  readCliConfig,
  readDirectPairRequest,
  readRelayApprovals,
  readRelayRevocations,
  readServeStatus,
  requestRelayRevocation,
  writeApprovedRelaySessions,
  writeCliConfig,
  writeDirectPairCode,
  writeRelayApprovals,
  writeServeStatus,
} from '../shell/src/cli/state'
import { broadGrants, windowsOwnerAcl } from '../shell/src/windows-owner-acl'

const windows = process.platform === 'win32'

/** Owner-only as the platform means it: the POSIX mode, or on Windows the access list. */
function expectOwnerOnly(path: string, mode: number): void {
  if (windows) expect(() => windowsOwnerAcl().assert(path)).not.toThrow()
  else expect(lstatSync(path).mode & 0o777).toBe(mode)
}

/** Grants BUILTIN\Users read on a Windows path, the grant a folder outside the profile inherits. */
function grantUsersRead(path: string, inherit = ''): void {
  const result = Bun.spawnSync(['icacls', path, '/grant', `*S-1-5-32-545:${inherit}(R)`])
  expect(result.exitCode).toBe(0)
}

/** A link to a folder: a junction on Windows, which needs no symlink privilege. */
function linkFolder(target: string, path: string): void {
  if (windows) symlinkSync(target, path, 'junction')
  else symlinkSync(target, path)
}

/** A child process that stays alive for a few seconds, on every platform. */
function liveChild() {
  return Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 5000)'])
}

const directories: string[] = []
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'adea-cli-'))
  directories.push(directory)
  return directory
}
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const WORKSPACE = '0b4f3f5e-2f1a-4c39-8d2e-7a6b5c4d3e2f'
const SESSION = Object.freeze({
  credential: 'c'.repeat(43),
  sessionId: '6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f',
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
})

describe('file secret store', () => {
  test('round-trips owner-only secrets and never names the slot in the file name', () => {
    const directory = join(scratch(), 'secrets')
    const store = createFileSecretStore(directory)
    expect(store.get('svc', 'acct')).toBeUndefined()
    store.set('svc', 'acct', Buffer.from('seed-bytes'))
    expect(store.get('svc', 'acct')?.toString()).toBe('seed-bytes')
    expectOwnerOnly(directory, 0o700)
    const [file] = readdirSync(directory)
    expect(file).toMatch(/^[0-9a-f]{64}\.secret$/)
    expectOwnerOnly(join(directory, file!), 0o600)
    store.delete('svc', 'acct')
    expect(store.get('svc', 'acct')).toBeUndefined()
  })

  test('refuses a secret readable by others instead of reading or repairing it', () => {
    const directory = join(scratch(), 'secrets')
    const store = createFileSecretStore(directory)
    store.set('svc', 'acct', Buffer.from('x'))
    const [file] = readdirSync(directory)
    const path = join(directory, file!)
    if (windows) grantUsersRead(path)
    else chmodSync(path, 0o644)
    expect(() => store.get('svc', 'acct')).toThrow(CliSecretStoreError)
    // Refused, not repaired: the broad grant is still there.
    if (windows)
      expect(broadGrants(windowsOwnerAcl().read(path), windowsOwnerAcl().userSid())).toContain(
        'Users'
      )
    else expect(lstatSync(path).mode & 0o777).toBe(0o644)
  })

  test('refuses a group-readable or symlinked directory', () => {
    const root = scratch()
    const open = join(root, 'open')
    mkdirSync(open, { mode: 0o755 })
    if (windows) grantUsersRead(open, '(OI)(CI)')
    else chmodSync(open, 0o755)
    expect(() => createFileSecretStore(open).set('svc', 'acct', Buffer.from('x'))).toThrow(
      windows ? /open to Users/ : /mode 700/
    )
    const real = join(root, 'real')
    mkdirSync(real, { mode: 0o700 })
    const link = join(root, 'link')
    linkFolder(real, link)
    expect(() => createFileSecretStore(link).get('svc', 'acct')).toThrow(CliSecretStoreError)
  })
})

describe('Secret Service store', () => {
  const runner =
    (result: SecretToolRun, calls: Array<{ args: string[]; input?: string }> = []) =>
    (args: string[], input?: string) => {
      calls.push({ args, input })
      return result
    }

  test('reads exit 1 with no output as absent, and stores base64 over stdin', () => {
    const calls: Array<{ args: string[]; input?: string }> = []
    expect(
      createSecretToolStore(runner({ status: 1, stdout: '', stderr: '' }, calls)).get('s', 'a')
    ).toBeUndefined()
    createSecretToolStore(runner({ status: 0, stdout: '', stderr: '' }, calls)).set(
      's',
      'a',
      Buffer.from('k')
    )
    // Absent only once a search lists nothing either: a locked keyring answers a lookup the same way.
    expect(calls[1]!.args).toEqual(['search', 'service', 's', 'account', 'a'])
    expect(calls[2]!.args).toEqual(['store', '--label=Adea s', 'service', 's', 'account', 'a'])
    expect(calls[2]!.input).toBe(Buffer.from('k').toString('base64'))
    expect(
      createSecretToolStore(runner({ status: 0, stdout: 'aw==\n', stderr: '' }))
        .get('s', 'a')
        ?.toString()
    ).toBe('k')
  })

  test('fails closed on a missing binary or an unreachable service', () => {
    expect(() =>
      createSecretToolStore(runner({ status: null, stdout: '', stderr: '', missing: true })).get(
        's',
        'a'
      )
    ).toThrow(/--secret-store file/)
    expect(() =>
      createSecretToolStore(
        runner({ status: 1, stdout: '', stderr: 'Cannot autolaunch D-Bus' })
      ).get('s', 'a')
    ).toThrow(CliSecretStoreError)
  })

  test('the keychain choice never falls back to the file store', () => {
    const dataDir = scratch()
    expect(() =>
      openCliSecretStore({
        kind: 'keychain',
        dataDir,
        platform: 'linux',
        secretTool: () => ({ status: null, stdout: '', stderr: '', missing: true }),
      })
    ).toThrow(/choose --secret-store file/)
    expect(() => readdirSync(join(dataDir, 'secrets'))).toThrow()
    expect(() => openCliSecretStore({ kind: 'keychain', dataDir, platform: 'win32' })).toThrow(
      CliSecretStoreError
    )
    expect(parseSecretStoreKind(undefined)).toBeUndefined()
    expect(() => parseSecretStoreKind('plaintext')).toThrow(/unknown secret store/)
  })
})

describe('CLI state', () => {
  test('keeps its data apart from the desktop app on each platform', () => {
    expect(cliDataDir({}, 'linux', '/home/a')).toBe('/home/a/.local/share/adea-cli')
    expect(cliDataDir({ XDG_DATA_HOME: '/x' }, 'linux', '/home/a')).toBe('/x/adea-cli')
    expect(cliDataDir({}, 'darwin', '/Users/a')).toBe(
      '/Users/a/Library/Application Support/Adea CLI'
    )
    expect(cliDataDir({ ADEA_DATA_DIR: '/d' }, 'darwin', '/Users/a')).toBe('/d')
    expect(
      cliDataDir({ LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'win32', 'C:\\Users\\a')
    ).toBe('C:\\Users\\a\\AppData\\Local\\Adea CLI')
    expect(cliDataDir({}, 'win32', 'C:\\Users\\a')).toBe('C:\\Users\\a\\AppData\\Local\\Adea CLI')
  })

  test('decides only a session that is waiting now, by its exact code', () => {
    const dataDir = scratch()
    expect(decideRelaySession(dataDir, 'AAAA-BBBB', 'approve')).toBe(false)
    writeRelayApprovals(dataDir, {
      pending: [
        {
          label: 'Browser',
          sessionFingerprint: 'AAAA-BBBB',
          deviceFingerprint: 'CCCC',
          requestedAt: 'now',
        },
      ],
      decisions: { 'ZZZZ-ZZZZ': 'approve' },
    })
    // A decision for a code that is not pending is dropped on read.
    expect(readRelayApprovals(dataDir).decisions).toEqual({})
    expect(decideRelaySession(dataDir, 'AAAA-BBBB', 'deny')).toBe(true)
    expect(readRelayApprovals(dataDir).decisions).toEqual({ 'AAAA-BBBB': 'deny' })
  })
})

describe('one writer per relay approval file', () => {
  const request = (code: string, requestedAt = 'then') => ({
    label: 'Browser',
    sessionFingerprint: code,
    deviceFingerprint: 'CCCC',
    requestedAt,
  })

  test("an operator's decision survives serve rewriting the waiting requests", () => {
    const dataDir = scratch()
    writeRelayApprovals(dataDir, { pending: [request('AAAA-BBBB')], decisions: {} })
    // serve read the file for a second request...
    const seen = readRelayApprovals(dataDir)
    // ...the operator approves the first meanwhile...
    expect(decideRelaySession(dataDir, 'AAAA-BBBB', 'approve')).toBe(true)
    // ...and serve writes back what it read plus its new request.
    writeRelayApprovals(dataDir, {
      pending: [...seen.pending, request('DDDD-EEEE')],
      decisions: seen.decisions,
    })
    expect(readRelayApprovals(dataDir).decisions).toEqual({ 'AAAA-BBBB': 'approve' })
  })

  test('a decision answers only the request it was made for', () => {
    const dataDir = scratch()
    writeRelayApprovals(dataDir, { pending: [request('AAAA-BBBB', 'first')], decisions: {} })
    expect(decideRelaySession(dataDir, 'AAAA-BBBB', 'approve')).toBe(true)
    // The request times out and the same session asks again: the old approval does not answer it.
    writeRelayApprovals(dataDir, { pending: [request('AAAA-BBBB', 'second')], decisions: {} })
    expect(readRelayApprovals(dataDir).decisions).toEqual({})
  })
})

describe('the serve lock', () => {
  test('lets one serve run per data directory and frees on release', () => {
    const dataDir = scratch()
    const first = acquireServeLock(dataDir)
    expect('heldBy' in first).toBe(false)
    // Another serve (another pid) holding it: shown by writing a live pid that is not ours.
    const other = liveChild()
    try {
      writeFileSync(join(dataDir, 'cli', 'serve.lock'), `${other.pid}\n`)
      expect(acquireServeLock(dataDir)).toEqual({ heldBy: other.pid })
      // Not touched for longer than the stale window: a crashed serve whose pid was reused.
      expect(
        'heldBy' in acquireServeLock(dataDir, () => Date.now() + SERVE_LOCK_STALE_MS + 1)
      ).toBe(false)
    } finally {
      other.kill()
    }
    // A dead pid's lock is taken over at once, and released only by its holder.
    writeFileSync(join(dataDir, 'cli', 'serve.lock'), '999999999\n')
    const taken = acquireServeLock(dataDir)
    expect('heldBy' in taken).toBe(false)
    if (!('heldBy' in taken)) taken.release()
    expect(existsSync(join(dataDir, 'cli', 'serve.lock'))).toBe(false)
  })

  test('adea serve refuses to start while another serve holds the lock', async () => {
    const dataDir = scratch()
    const other = liveChild()
    try {
      mkdirSync(join(dataDir, 'cli'), { recursive: true })
      writeFileSync(join(dataDir, 'cli', 'serve.lock'), `${other.pid}\n`)
      const lines: string[] = []
      const code = await runCli(['serve', '--secret-store', 'file'], {
        out: (line) => lines.push(line),
        err: (line) => lines.push(line),
        readLine: async () => null,
        readSecret: async () => null,
        environment: { ADEA_DATA_DIR: dataDir, ADEA_CLOUD_ORIGIN: 'http://localhost:3000' },
        entryDir: scratch(),
        openStore: () => createInMemoryVaultKeyStore(),
        serve: () => {
          throw new Error('serve must not start')
        },
      })
      expect(code).toBe(1)
      expect(lines).toEqual([`adea serve is already running (pid ${other.pid})`])
    } finally {
      other.kill()
    }
  })
})

describe('sign-in by pasted return link', () => {
  const exchanged = (calls: Request[]) =>
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(new Request(input, init))
      return Response.json(SESSION)
    }) as typeof fetch

  test('checks the link against the attempt, exchanges it on the desktop lane and keeps the session', async () => {
    const store = createInMemoryVaultKeyStore()
    const calls: Request[] = []
    const signIn = await beginCliSignIn({
      cloudOrigin: 'https://adea.example',
      store,
      broker: createCliSessionBroker('https://adea.example', exchanged(calls)),
    })
    const url = new URL(signIn.authorizeUrl)
    expect(url.pathname).toBe('/api/auth/desktop/authorize')
    expect(url.searchParams.get('redirect_uri')).toBe('adea://auth/callback')
    await signIn.complete(
      `  adea://auth/callback?code=one-time-code&nonce=${signIn.attempt.nonce}&state=${signIn.attempt.state}\n`
    )
    expect(calls[0]!.url).toBe('https://adea.example/api/auth/desktop/exchange')
    expect(calls[0]!.headers.get('origin')).toBe(CLI_SHELL_ORIGIN)
    expect(calls[0]!.headers.get('x-adea-client')).toBe('desktop')
    const body = (await calls[0]!.json()) as Record<string, unknown>
    expect(body.codeVerifier).toBe(signIn.attempt.codeVerifier)
    expect(liveCliSession(store)).toEqual(SESSION)
  })

  test('refuses a link made for another attempt and a link carrying a credential', async () => {
    const store = createInMemoryVaultKeyStore()
    const calls: Request[] = []
    const signIn = await beginCliSignIn({
      cloudOrigin: 'https://adea.example',
      store,
      broker: createCliSessionBroker('https://adea.example', exchanged(calls)),
    })
    await expect(
      signIn.complete(
        `adea://auth/callback?code=one-time-code&nonce=${signIn.attempt.nonce}&state=${'s'.repeat(43)}`
      )
    ).rejects.toThrow(/state mismatch/)
    await expect(
      signIn.complete(`adea://auth/callback?code=x&nonce=n&state=s&access_token=t`)
    ).rejects.toThrow()
    expect(calls).toHaveLength(0)
    expect(liveCliSession(store)).toBeUndefined()
  })

  test('an expired session reads as signed out; refresh keeps it through an outage', async () => {
    const store = createInMemoryVaultKeyStore()
    saveCliSession(store, { ...SESSION, expiresAt: new Date(Date.now() - 1).toISOString() })
    expect(liveCliSession(store)).toBeUndefined()
    saveCliSession(store, SESSION)
    const offline = createCliSessionBroker('https://adea.example', (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch)
    expect(
      await refreshCliSession({ cloudOrigin: 'https://adea.example', store, broker: offline })
    ).toBe('offline')
    const refused = createCliSessionBroker(
      'https://adea.example',
      (async () => new Response(null, { status: 401 })) as unknown as typeof fetch
    )
    expect(
      await refreshCliSession({ cloudOrigin: 'https://adea.example', store, broker: refused })
    ).toBe('refused')
    // A failing cloud is not a refusal: the operator is not told to sign in again for it.
    const failing = createCliSessionBroker(
      'https://adea.example',
      (async () => new Response('<html>', { status: 503 })) as unknown as typeof fetch
    )
    expect(
      await refreshCliSession({ cloudOrigin: 'https://adea.example', store, broker: failing })
    ).toBe('offline')
    expect(liveCliSession(store)).toEqual(SESSION)
  })

  test('a logout or login in another process while serve refreshes is never written over', async () => {
    const shared = createInMemoryVaultKeyStore()
    const refreshed = { ...SESSION, credential: 'r'.repeat(43) }
    const refreshWhile = (change: () => void) => {
      saveCliSession(shared, SESSION)
      // Serve reads through its cache; the other process writes behind it.
      return refreshCliSession({
        cloudOrigin: 'https://adea.example',
        store: cachedSecretStore(shared),
        broker: createCliSessionBroker('https://adea.example', (async () => {
          change()
          return Response.json(refreshed)
        }) as unknown as typeof fetch),
      })
    }
    expect(await refreshWhile(() => {})).toBe('refreshed')
    expect(liveCliSession(shared)).toEqual(refreshed)
    const loggedOut = await refreshWhile(() =>
      shared.delete('com.adea.cli', 'desktop-user-session')
    )
    expect(loggedOut).toBe('replaced')
    expect(liveCliSession(shared)).toBeUndefined()
    const other = {
      ...SESSION,
      credential: 'o'.repeat(43),
      sessionId: '018fc7c8-4a45-7e7c-9b92-3e5eafca4ed9',
    }
    expect(await refreshWhile(() => saveCliSession(shared, other))).toBe('replaced')
    expect(liveCliSession(shared)).toEqual(other)
  })

  test('a server that cannot answer a refresh is an outage, not a refusal', async () => {
    const store = createInMemoryVaultKeyStore()
    saveCliSession(store, SESSION)
    for (const status of [408, 429, 500, 503]) {
      const failing = createCliSessionBroker(
        'https://adea.example',
        (async () => new Response(null, { status })) as unknown as typeof fetch
      )
      expect(
        await refreshCliSession({ cloudOrigin: 'https://adea.example', store, broker: failing })
      ).toBe('offline')
    }
    expect(liveCliSession(store)).toEqual(SESSION)
  })
})

describe('operator approval of relay sessions', () => {
  const prompt = {
    memberName: 'You',
    isSelf: true,
    label: 'Chrome on laptop',
    sessionFingerprint: 'ABCD-EFGH',
    deviceFingerprint: 'IJKL-MNOP',
    requestedAt: '2026-10-31T00:00:00.000Z',
  }

  test('waits for adea sessions approve, then forgets the request', async () => {
    const dataDir = scratch()
    const lines: string[] = []
    const confirm = createOperatorApproval({
      dataDir,
      log: (line) => lines.push(line),
      sleep: async () => {
        decideRelaySession(dataDir, 'ABCD-EFGH', 'approve')
      },
    })
    expect(await confirm(prompt)).toBe(true)
    expect(lines[0]).toContain('adea sessions approve ABCD-EFGH')
    expect(lines[0]).toContain('IJKL-MNOP')
    expect(readRelayApprovals(dataDir)).toEqual({ pending: [], decisions: {} })
  })

  test('declines when nobody answers in time, and on deny', async () => {
    const dataDir = scratch()
    let clock = 0
    const unanswered = createOperatorApproval({
      dataDir,
      log: () => {},
      waitMs: 3_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
      },
    })
    expect(await unanswered(prompt)).toBe(false)
    expect(readRelayApprovals(dataDir).pending).toEqual([])
    const denied = createOperatorApproval({
      dataDir,
      log: () => {},
      sleep: async () => {
        decideRelaySession(dataDir, 'ABCD-EFGH', 'deny')
      },
    })
    expect(await denied(prompt)).toBe('denied')
  })
})

describe('revoking an approved session', () => {
  test('serve revokes the code adea sessions revoke asked for in a signed revision, at once', async () => {
    const dataDir = scratch()
    const statePath = join(dataDir, 'components', 'pi-relay', 'wsp.keyring.json')
    const identity = derivePiDeviceIdentity(Buffer.alloc(32, 5))
    const nodeRef = 'rnr_01JABCDEF0123456789ABCDEFK'
    const pairing: PiDevicePairing = {
      runtimeNodeId: 'node-1',
      runtimeNodeRefId: nodeRef,
      assertionIssuer: `https://runtime-nodes.adea.invalid/${nodeRef}`,
      keyId: '33333333-3333-4333-8333-333333333333',
      controlPlaneWorkspaceId: 'wsp_01JABCDEF0123456789ABCDEFG',
      relay: {
        principalId: 'user:user-1',
        primaryDeviceId: nodeRef,
        primarySigningPublicKey: identity.signingPublicKey,
      },
    }
    const browser = await generateRelaySigningKeyPair('session')
    const encryption = await generateRelayEncryptionKeyPair()
    const signature = new Uint8Array(
      await crypto.subtle.sign(
        'Ed25519',
        browser.privateKey,
        piRelayEncryptionKeySigningInput(browser.publicKey, encryption.publicKey)
      )
    )
    let waiting = [
      {
        requestId: 'a'.repeat(32),
        principalId: 'user:user-1',
        label: 'Laptop browser',
        signingPublicKey: browser.publicKey,
        encryptionPublicKey: encryption.publicKey,
        encryptionKeySignature: encodeBase64Url(signature),
        requestedAt: '2026-10-31T09:59:00.000Z',
        expiresAt: '2026-10-31T10:09:00.000Z',
      },
    ]
    const published: string[] = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      if (init.method === 'GET' && url.endsWith('/members'))
        return Response.json({
          members: [{ displayName: 'Andrew', role: 'owner', userId: 'user-1' }],
        })
      if (init.method === 'GET') return Response.json({ approvals: waiting })
      if (init.method === 'DELETE') waiting = []
      if (init.method === 'PUT' && url.endsWith('/relay/keyring')) published.push(String(init.body))
      return Response.json({})
    }) as unknown as typeof fetch
    const logged: string[] = []
    const round = keepRelaySessions({ dataDir, log: (line) => logged.push(line) })
    const run = () =>
      round({
        cloudOrigin: 'https://adea.example',
        shellOrigin: CLI_SHELL_ORIGIN,
        session: SESSION,
        workspaceId: WORKSPACE,
        pairing,
        identity,
        statePath,
        now: () => new Date('2026-10-31T10:00:00.000Z'),
        fetchImpl,
        confirm: async () => true,
      })

    // The operator approved the browser: serve lists it for adea sessions, by the code compared.
    expect(await run()).toEqual({ approved: 1, declined: 0 })
    const code = await piRelayKeyFingerprint(browser.publicKey)
    expect(readApprovedRelaySessions(dataDir)).toEqual([
      {
        fingerprint: code,
        kind: 'session',
        access: 'commands',
        approvedAt: '2026-10-31T10:00:00.000Z',
      },
    ])
    // The primary's own key is never listed, and an unknown code asks for nothing.
    expect(
      requestRelayRevocation(dataDir, await piRelayKeyFingerprint(identity.signingPublicKey))
    ).toBe(false)
    expect(readRelayRevocations(dataDir)).toEqual([])

    expect(requestRelayRevocation(dataDir, code)).toBe(true)
    const before = published.length
    expect(await run()).toEqual({ approved: 0, declined: 0 })
    // The revoking revision was signed, kept and published; the entry stays, marked revoked.
    const keyring = JSON.parse(readFileSync(statePath, 'utf8'))
    expect(keyring.entries[1].revokedAt).toBe('2026-10-31T10:00:00.000Z')
    expect(published.length).toBe(before + 1)
    expect(JSON.parse(published.at(-1)!).entries[1].revokedAt).toBe('2026-10-31T10:00:00.000Z')
    expect(readApprovedRelaySessions(dataDir)[0]!.revokedAt).toBe('2026-10-31T10:00:00.000Z')
    expect(logged.at(-1)).toContain(`revoked ${code}`)
    // A revoked key cannot be revoked again, nor asked for again.
    expect(requestRelayRevocation(dataDir, code)).toBe(false)
    expect(await run()).toEqual({ approved: 0, declined: 0 })
    expect(published.length).toBe(before + 1)
  })

  test('a refused revocation stays requested and is retried', async () => {
    const dataDir = scratch()
    writeApprovedRelaySessions(dataDir, [
      { fingerprint: 'ABCD-EFGH', kind: 'session', access: 'commands', approvedAt: 't' },
    ])
    expect(requestRelayRevocation(dataDir, 'ABCD-EFGH')).toBe(true)
    const statePath = join(dataDir, 'keyring.json')
    const browser = await generateRelaySigningKeyPair('session')
    writeFileSync(
      statePath,
      JSON.stringify({
        primarySigningKeyId: 'primary',
        entries: [
          { senderKeyId: 'browser-key', signingPublicKey: browser.publicKey, approvedAt: 't' },
        ],
      })
    )
    writeApprovedRelaySessions(dataDir, [
      {
        fingerprint: await piRelayKeyFingerprint(browser.publicKey),
        kind: 'session',
        access: 'commands',
        approvedAt: 't',
      },
    ])
    const code = await piRelayKeyFingerprint(browser.publicKey)
    expect(requestRelayRevocation(dataDir, code)).toBe(true)
    const asked: string[] = []
    let answered = 0
    const round = keepRelaySessions({
      dataDir,
      log: () => {},
      revoke: async (input) => {
        asked.push(input.senderKeyId)
        return 'refused'
      },
      answer: async () => {
        answered += 1
        return { approved: 0, declined: 0 }
      },
    })
    const input = {
      statePath,
      identity: derivePiDeviceIdentity(Buffer.alloc(32, 6)),
      confirm: async () => false,
    } as unknown as Parameters<typeof round>[0]
    expect(await round(input)).toBe('refused')
    expect(await round(input)).toBe('refused')
    expect(asked).toEqual(['browser-key', 'browser-key'])
    expect(answered).toBe(0)
    expect(readRelayRevocations(dataDir)).toEqual([code])
  })
})

describe('adea serve', () => {
  test('requires a verified bundle both before and after sign-in', async () => {
    const dataDir = scratch()
    const store = createInMemoryVaultKeyStore()
    const handle = startServe({
      dataDir,
      cloudOrigin: 'https://adea.example',
      store,
      bundle: undefined,
      softwareVersion: CLI_VERSION,
      displayName: 'r266-vps',
      log: () => {},
    })
    try {
      expect(await handle.reconcile()).toBe('no_bundle')
      // Recorded so a later `adea provider` pairs under the same name.
      expect(readServeStatus(dataDir)?.displayName).toBe('r266-vps')
      saveCliSession(store, SESSION)
      writeCliConfig(dataDir, { workspaceId: WORKSPACE })
      // No verified Pi host bundle in a repo run: it says so and starts nothing.
      expect(await handle.reconcile()).toBe('no_bundle')
      const status = readServeStatus(dataDir)
      expect(status).toMatchObject({
        pid: process.pid,
        status: 'no_bundle',
        workspaceId: WORKSPACE,
      })
    } finally {
      await handle.stop()
    }
    expect(readServeStatus(dataDir)?.status).toBe('stopped')
  })

  test('says once when approval requests cannot be answered, and once when they can again', () => {
    const logged: string[] = []
    const round = approvalRoundLog((line) => logged.push(line))
    round('answered')
    round('not_manager')
    expect(logged).toEqual([])
    round('refused', 'commit_refused')
    round('refused', 'commit_refused')
    round('failed')
    round('answered')
    round('answered')
    expect(logged).toEqual([
      'answering approval requests refused (commit_refused); retrying',
      'answering approval requests failed; retrying',
      'answering approval requests again',
    ])
  })

  test('serves one device-local host without an account or any hosted calls', async () => {
    const dataDir = scratch()
    const bundle = join(dataDir, 'pi-host.js')
    writeFileSync(bundle, 'export {}')
    const sha256 = createHash('sha256').update(readFileSync(bundle)).digest('hex')
    const pairings: PiDevicePairing[] = []
    let stops = 0
    let hostedCalls = 0
    const logged: string[] = []
    const handle = startServe({
      dataDir,
      cloudOrigin: 'https://adea.example',
      store: createInMemoryVaultKeyStore(),
      bundle: { path: bundle, sha256 },
      softwareVersion: CLI_VERSION,
      log: (line) => logged.push(line),
      fetchImpl: (async () => {
        hostedCalls += 1
        throw new Error('unexpected hosted call')
      }) as typeof fetch,
      start: {
        host: (input) => {
          pairings.push(input.pairing)
          return {
            stop: () => {
              stops += 1
              return true
            },
            ready: () => true,
            recheck: () => undefined,
          }
        },
        relay: () => {
          hostedCalls += 1
          return { stop: () => {} }
        },
        keyring: async () => {
          hostedCalls += 1
          return 'published'
        },
      },
    })
    try {
      expect(await handle.reconcile()).toBe('running')
      expect(await handle.reconcile()).toBe('running')
      expect(pairings).toHaveLength(1)
      expect(pairings[0]!.relay.principalId).toMatch(/^user:[0-9a-f-]{36}$/)
      // adea run finds the running host's store by this, not by what else is on disk.
      expect(readServeStatus(dataDir)?.hostWorkspaceId).toBe(pairings[0]!.controlPlaneWorkspaceId)
      expect(hostedCalls).toBe(0)
      expect(stops).toBe(0)
      // The operator is told the agent serves this machine only, never that the relay reaches it.
      expect(logged.at(-1)).toContain('for this machine only')
      expect(logged.join('\n')).not.toContain('reachable through the relay')
      expect(logged.join('\n')).not.toContain('paired')
    } finally {
      await handle.stop()
    }
    expect(stops).toBe(1)
  })

  test('a stopping serve says stopped, not that its host is not ready yet', async () => {
    const dataDir = scratch()
    const bundle = join(dataDir, 'pi-host.js')
    writeFileSync(bundle, 'export {}')
    const sha256 = createHash('sha256').update(readFileSync(bundle)).digest('hex')
    const logged: string[] = []
    const handle = startServe({
      dataDir,
      cloudOrigin: 'https://adea.example',
      store: createInMemoryVaultKeyStore(),
      bundle: { path: bundle, sha256 },
      softwareVersion: CLI_VERSION,
      log: (line) => logged.push(line),
      start: {
        host: (input) => {
          let up = true
          return {
            // The host exits as serve stops it, and says so before the stop resolves.
            stop: () => {
              up = false
              input.onState?.('exited')
              return true
            },
            ready: () => up,
            recheck: () => undefined,
          }
        },
      },
    })
    expect(await handle.reconcile()).toBe('running')
    const before = logged.length
    expect(await handle.stop()).toBe(true)
    expect(logged.slice(before)).toEqual(['stopped'])
    expect(readServeStatus(dataDir)?.status).toBe('stopped')
  })

  test('serves on another loopback port when 3210 is taken, and records the port it uses', async () => {
    const dataDir = scratch()
    const bundle = join(dataDir, 'pi-host.js')
    writeFileSync(bundle, 'export {}')
    const sha256 = createHash('sha256').update(readFileSync(bundle)).digest('hex')
    // Another Adea on this machine (the desktop app or a second serve) already holds 3210.
    const other = createServer()
    const held = await new Promise<boolean>((resolve) => {
      other.once('error', () => resolve(false))
      other.listen(PI_HOST_DEFAULT_PORT, '127.0.0.1', () => resolve(true))
    })
    const ports: number[] = []
    const handle = startServe({
      dataDir,
      cloudOrigin: 'https://adea.example',
      store: createInMemoryVaultKeyStore(),
      bundle: { path: bundle, sha256 },
      softwareVersion: CLI_VERSION,
      log: () => {},
      start: {
        host: (input) => {
          ports.push(input.port)
          return { stop: () => {}, ready: () => true, recheck: () => undefined }
        },
      },
    })
    try {
      expect(await handle.reconcile()).toBe('running')
      expect(ports).toHaveLength(1)
      if (held) expect(ports[0]).not.toBe(PI_HOST_DEFAULT_PORT)
      // `adea status` and `adea provider` reach the host on the port serve recorded.
      expect(readServeStatus(dataDir)?.hostPort).toBe(ports[0]!)
    } finally {
      handle.stop()
      other.close()
    }
  })

  test('refuses a cloud that is not https before pairing', async () => {
    const dataDir = scratch()
    const store = createInMemoryVaultKeyStore()
    saveCliSession(store, SESSION)
    writeCliConfig(dataDir, { workspaceId: WORKSPACE })
    const handle = startServe({
      dataDir,
      cloudOrigin: 'http://localhost:3000',
      store,
      bundle: undefined,
      softwareVersion: CLI_VERSION,
      log: () => {},
    })
    try {
      expect(await handle.reconcile()).toBe('insecure_cloud')
    } finally {
      await handle.stop()
    }
  })

  test('hands the pi-host runtime it is given to the Pi host, and none by default', async () => {
    const seed = Buffer.alloc(32, 7)
    const identity = derivePiDeviceIdentity(seed)
    const nodeRef = 'rnr_01JABCDEF0123456789ABCDEFH'
    const cloudWorkspace = 'wsp_01JABCDEF0123456789ABCDEFG'
    const pairing = (async (url: string) =>
      url.endsWith('/runtime-nodes')
        ? Response.json({ challenge: { challengeId: 'chal-1', nonce: 'nonce-1' } })
        : Response.json({
            node: {
              id: 'node-1',
              controlPlaneRuntimeNodeRefId: nodeRef,
              pairingState: 'paired',
              keys: [
                {
                  keyId: '6f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a',
                  role: 'signing',
                  publicKey: identity.signingPublicKey,
                  retiredAt: null,
                },
              ],
            },
            piHost: {
              controlPlaneWorkspaceId: cloudWorkspace,
              assertionIssuer: `https://runtime-nodes.adea.invalid/${nodeRef}`,
              relay: {
                principalId: 'user:user-1',
                primaryDeviceId: nodeRef,
                primarySigningPublicKey: identity.signingPublicKey,
              },
            },
          })) as unknown as typeof fetch
    const accountDev: Array<unknown> = []
    const serveWith = async (runtime: string | undefined, headlessDev = false) => {
      const dataDir = scratch()
      const bundle = join(dataDir, 'pi-host.js')
      writeFileSync(bundle, 'console.log("pi-host")')
      const sha256 = createHash('sha256').update(readFileSync(bundle)).digest('hex')
      const store = createInMemoryVaultKeyStore()
      store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
      saveCliSession(store, SESSION)
      writeCliConfig(dataDir, { workspaceId: WORKSPACE })
      const hosts: Array<{ runtime?: string }> = []
      const handle = startServe({
        dataDir,
        cloudOrigin: 'https://adea.example',
        store,
        bundle: { path: bundle, sha256 },
        softwareVersion: CLI_VERSION,
        ...(runtime ? { runtime } : {}),
        log: () => {},
        fetchImpl: pairing,
        start: {
          host: (input) => {
            hosts.push(input)
            return { stop: () => true, ready: () => true, recheck: () => undefined }
          },
          relay: (input) => {
            accountDev.push(input.peerDev)
            return { stop: () => {} }
          },
          keyring: async () => 'published',
        },
        ...(headlessDev
          ? {
              listen: 'all' as const,
              startDevRuntime: () => ({
                dispatch: async () => ({ status: 200, body: {} }),
                dispatchAccount: async () => ({ status: 200, body: {} }),
                stop: async () => {},
              }),
            }
          : {}),
      })
      try {
        expect(await handle.reconcile()).toBe('running')
        // A choices file damaged under a running serve never unpairs it.
        writeFileSync(join(dataDir, 'cli', 'config.json'), '{"works')
        expect(await handle.reconcile()).toBe('running')
        expect(readServeStatus(dataDir)?.workspaceId).toBe(WORKSPACE)
        expect(hosts).toHaveLength(1)
      } finally {
        await handle.stop()
      }
      return hosts
    }
    const named = await serveWith('/opt/adea/lib/bun')
    expect(named).toHaveLength(1)
    // A headless machine is a VPS to the host's decision layer, not a desktop.
    expect(named[0]!.machine).toBe('vps')
    expect(named[0]!.runtime).toBe('/opt/adea/lib/bun')
    const plain = await serveWith(undefined)
    expect(plain).toHaveLength(1)
    expect(plain[0]!.runtime).toBeUndefined()
    // A phone or browser of the account reaches this machine's Dev Runtime over the relay only
    // where one runs: without it the request goes on to the Pi host, which refuses it (adea#407).
    expect(accountDev).toEqual([undefined, undefined])
    await serveWith(undefined, true)
    expect(accountDev[2]).toBeFunction()
  })

  test('enrolls this machine with public keys and a proof only: no secret reaches Adea', async () => {
    // #188: enrollment proves possession of the device key and sends no secret to Adea. Every
    // request serve makes is captured, with a provider key and the device seed in the store.
    const seed = Buffer.alloc(32, 9)
    const identity = derivePiDeviceIdentity(seed)
    const providerKey = 'sk-canary-provider-key-0123456789abcdef'
    const nodeRef = 'rnr_01JABCDEF0123456789ABCDEFJ'
    const sent: Array<{ url: string; headers: string; body: string }> = []
    const cloud = (async (input: string | URL | Request, init?: RequestInit) => {
      // The session refresh serve runs at start (its session is a day from expiry) passes a URL.
      const url = input instanceof Request ? input.url : String(input)
      sent.push({
        url,
        headers: JSON.stringify(Object.fromEntries(new Headers(init?.headers).entries())),
        body: typeof init?.body === 'string' ? init.body : String(init?.body ?? ''),
      })
      return url.endsWith('/runtime-nodes')
        ? Response.json({ challenge: { challengeId: 'chal-canary', nonce: 'nonce-canary' } })
        : Response.json({
            node: {
              id: 'node-canary',
              controlPlaneRuntimeNodeRefId: nodeRef,
              pairingState: 'paired',
              keys: [
                {
                  keyId: '7a1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a',
                  role: 'signing',
                  publicKey: identity.signingPublicKey,
                  retiredAt: null,
                },
              ],
            },
            piHost: {
              controlPlaneWorkspaceId: 'wsp_01JABCDEF0123456789ABCDEFK',
              assertionIssuer: `https://runtime-nodes.adea.invalid/${nodeRef}`,
              relay: {
                principalId: 'user:user-1',
                primaryDeviceId: nodeRef,
                primarySigningPublicKey: identity.signingPublicKey,
              },
            },
          })
    }) as unknown as typeof fetch
    const dataDir = scratch()
    const bundle = join(dataDir, 'pi-host.js')
    writeFileSync(bundle, 'console.log("pi-host")')
    const sha256 = createHash('sha256').update(readFileSync(bundle)).digest('hex')
    const store = createInMemoryVaultKeyStore()
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
    store.set('com.adea.provider', 'openai', Buffer.from(providerKey))
    saveCliSession(store, SESSION)
    writeCliConfig(dataDir, { workspaceId: WORKSPACE })
    const handle = startServe({
      dataDir,
      cloudOrigin: 'https://adea.example',
      store,
      bundle: { path: bundle, sha256 },
      softwareVersion: CLI_VERSION,
      log: () => {},
      fetchImpl: cloud,
      start: {
        host: () => ({ stop: () => true, ready: () => true, recheck: () => undefined }),
        relay: () => ({ stop: () => {} }),
        keyring: async () => 'published',
      },
    })
    try {
      expect(await handle.reconcile()).toBe('running')
    } finally {
      await handle.stop()
    }
    const pair = sent.find((request) => request.url.endsWith('/runtime-nodes/pair'))
    expect(pair).toBeDefined()
    // Possession: the pairing carries the challenge, a signature and the public signing key.
    const body = JSON.parse(pair!.body) as Record<string, unknown>
    expect(body.challengeId).toBe('chal-canary')
    expect(typeof body.signature).toBe('string')
    expect(JSON.stringify(body.keys)).toContain(identity.signingPublicKey)
    // The capture sees credentials: the only one sent is the session Adea itself issued.
    expect(JSON.stringify(sent).includes(SESSION.credential)).toBe(true)
    // No secret: neither the seed (in any encoding) nor the provider key appears anywhere.
    const everything = JSON.stringify(sent)
    for (const secret of [
      seed.toString('hex'),
      seed.toString('base64'),
      seed.toString('base64url'),
      providerKey,
      Buffer.from(providerKey).toString('base64'),
    ])
      expect(everything).not.toContain(secret)
  })

  test('refreshes a session older than 12 hours at start, not 12 hours after it', async () => {
    const refreshed = {
      credential: 'r'.repeat(43),
      sessionId: SESSION.sessionId,
      expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    }
    const serveWith = async (session: typeof SESSION, store = createInMemoryVaultKeyStore()) => {
      const refreshes: string[] = []
      saveCliSession(store, session)
      const logged: string[] = []
      const handle = startServe({
        dataDir: scratch(),
        cloudOrigin: 'https://adea.example',
        store,
        bundle: undefined,
        softwareVersion: CLI_VERSION,
        log: (line) => logged.push(line),
        fetchImpl: (async (input: string | URL | Request) => {
          refreshes.push(String(input))
          return Response.json(refreshed)
        }) as unknown as typeof fetch,
      })
      await new Promise((resolve) => setTimeout(resolve, 30))
      await handle.stop()
      return { refreshes, store, logged }
    }
    // A day from expiry: issued 29 days ago, long past the 12 hour refresh age.
    const due = await serveWith(SESSION)
    expect(due.refreshes).toEqual(['https://adea.example/api/auth/desktop/refresh'])
    expect(liveCliSession(due.store)).toEqual(refreshed)
    // Issued a moment ago: nothing to do.
    const fresh = await serveWith({
      ...SESSION,
      expiresAt: new Date(Date.now() + 30 * 86_400_000 - 60_000).toISOString(),
    })
    expect(fresh.refreshes).toEqual([])

    // The cloud rotated the credential but the store did not keep it: serve keeps the new one.
    const forgetful = createInMemoryVaultKeyStore()
    const set = forgetful.set.bind(forgetful)
    let keep = true
    forgetful.set = (service, account, value) => {
      if (keep) set(service, account, value)
    }
    saveCliSession(forgetful, SESSION)
    keep = false
    const unsaved = await serveWith(SESSION, forgetful)
    expect(unsaved.logged.some((line) => line.includes('did not keep the refreshed session'))).toBe(
      true
    )
    await expect(
      refreshCliSession({
        cloudOrigin: 'https://adea.example',
        store: forgetful,
        broker: createCliSessionBroker('https://adea.example', (async () =>
          Response.json(refreshed)) as unknown as typeof fetch),
      })
    ).rejects.toMatchObject({ name: 'CliSessionNotSavedError', session: refreshed })
  })

  test('a refresh whose answer was lost is asked for again with the same machine key', async () => {
    const refreshed = {
      credential: 'r'.repeat(43),
      sessionId: SESSION.sessionId,
      expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    }
    const store = createInMemoryVaultKeyStore()
    saveCliSession(store, SESSION)
    const keys: (string | null)[] = []
    const handle = startServe({
      dataDir: scratch(),
      cloudOrigin: 'https://adea.example',
      store,
      bundle: undefined,
      softwareVersion: CLI_VERSION,
      log: () => {},
      refreshRetryMs: [1, 1],
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        keys.push(new Headers(init?.headers).get('x-adea-refresh-retry-key'))
        if (keys.length < 3) throw new TypeError('the connection dropped')
        return Response.json(refreshed)
      }) as unknown as typeof fetch,
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    await handle.stop()
    expect(keys).toHaveLength(3)
    expect(keys[0]).toBeTruthy()
    expect(new Set(keys).size).toBe(1)
    expect(liveCliSession(store)).toEqual(refreshed)
  })

  test('a failing secret store is logged and retried, and never ends serve', async () => {
    const store = createInMemoryVaultKeyStore()
    store.get = () => {
      throw new Error('secret-tool timed out')
    }
    const logged: string[] = []
    const handle = startServe({
      dataDir: scratch(),
      cloudOrigin: 'https://adea.example',
      store,
      bundle: undefined,
      softwareVersion: CLI_VERSION,
      log: (line) => logged.push(line),
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    await handle.stop()
    expect(logged.some((line) => /failed: secret-tool timed out; retrying/.test(line))).toBe(true)
  })

  test('says what the operator can do for each status', () => {
    expect(serveStatusLine('pairing_revoked')).toContain('revoked')
    // Once revoked, a restart of the local Pi agent is said as that, never as a damaged store.
    for (const status of ['starting', 'host_starting', 'host_not_ready'])
      expect(revokedServeLine(status, serveStatusLine(status, 'workspace_unavailable'))).toBe(
        `${serveStatusLine('pairing_revoked')} Its Pi agent is restarting for this machine only, and its data is kept.`
      )
    expect(revokedServeLine('running', '')).toContain('still runs for this machine only')
    expect(revokedServeLine('host_not_ready', 'held', 'PI_HOST_PORT_IN_USE')).toBe(
      `${serveStatusLine('pairing_revoked')} held`
    )
    expect(serveStatusLine('pairing_update_required')).toContain('update')
    expect(serveStatusLine('idle')).toContain('adea login')
    expect(serveStatusLine('running')).toContain('reachable through the relay')
    expect(serveStatusLine('running', 'this_machine')).not.toContain('relay;')
    expect(serveStatusLine('running', 'this_machine')).toContain('adea login')
    expect(serveStatusLine('host_starting', 'this_machine')).not.toContain('paired')
    // A slow first start is the usual cause, so the line does not lead with a damaged store.
    expect(serveStatusLine('host_not_ready')).toStartWith('not serving yet')
    expect(serveStatusLine('host_not_ready')).toContain('first start')
    // A reason the host named replaces the guess.
    const held = serveStatusLine(
      'host_not_ready',
      'this_machine',
      'PI_HOST_STORE_HELD: in use by pid 4242'
    )
    expect(held).toContain('cannot start (PI_HOST_STORE_HELD: in use by pid 4242)')
    // No host ran, so its log has nothing to point at.
    expect(held).not.toContain('Pi host log')
    const refused = serveStatusLine(
      'host_not_ready',
      'this_machine',
      'PI_HOST_DATA_DIRECTORY_NOT_PRIVATE'
    )
    expect(refused).toContain('(PI_HOST_DATA_DIRECTORY_NOT_PRIVATE)')
    expect(refused).toContain('the Pi host log beside its store has the detail')
    const named = serveStatusLine('host_not_ready', 'relay', 'PI_HOST_X: why')
    expect(named).toContain('(PI_HOST_X: why)')
    expect(named).not.toContain('damaged')
    // A taken port says how to get past it, not that the store may be damaged.
    const port = serveStatusLine('host_not_ready', 'relay', 'PI_HOST_PORT_IN_USE')
    expect(port).toContain('adea serve --port <n>')
    expect(port).not.toContain('damaged')
  })
})

test('CLI signal waiting resolves after rejected or synchronous serve shutdown', async () => {
  const stopAttempts: Array<() => Promise<boolean>> = [
    () => Promise.reject(new Error('serve stop rejected')),
    () => {
      throw new Error('serve stop threw')
    },
  ]
  for (const attempt of stopAttempts) {
    const handlers: Array<() => void> = []
    let stopCalls = 0
    const waiting = waitForSignal(
      {
        reconcile: async () => 'idle' as const,
        refreshSession: async () => 'signed_out',
        stop: () => {
          stopCalls += 1
          return attempt()
        },
      },
      (_signal, listener) => handlers.push(listener)
    )
    handlers[0]!()
    handlers[1]!()
    await waiting
    expect(stopCalls).toBe(1)
  }
})

test('serve stops cleanly when its terminal closes (SIGHUP), as on SIGINT and SIGTERM', async () => {
  const signals: string[] = []
  const handlers: Array<() => void> = []
  let stopCalls = 0
  const waiting = waitForSignal(
    {
      reconcile: async () => 'idle' as const,
      refreshSession: async () => 'signed_out',
      stop: async () => {
        stopCalls += 1
        return true
      },
    },
    (signal, listener) => {
      signals.push(signal)
      handlers.push(listener)
    }
  )
  expect(signals).toEqual(
    process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP']
  )
  handlers.at(-1)!()
  await waiting
  expect(stopCalls).toBe(1)
})

test('a piped secret is its first line, read without waiting for the pipe to close', async () => {
  const script = join(scratch(), 'read-secret.ts')
  writeFileSync(
    script,
    `import { readSecretFromTerminal } from ${JSON.stringify(join(import.meta.dir, '../shell/src/cli/main.ts'))}\n` +
      'console.log(JSON.stringify(await readSecretFromTerminal("key: ")))\nprocess.exit(0)\n'
  )
  const child = Bun.spawn([process.execPath, script], { stdin: 'pipe', stdout: 'pipe' })
  child.stdin.write('sk-first-line\nnot this\n')
  child.stdin.flush()
  // The pipe stays open: a reader that waits for its end would hang here.
  const answer = await Promise.race([
    new Response(child.stdout).text(),
    new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 5_000)),
  ])
  child.kill()
  expect(answer.trim()).toBe('"sk-first-line"')
})

describe('adea commands', () => {
  function io(
    dataDir: string,
    overrides: Partial<CliIo> = {}
  ): CliIo & { stdout: string[]; stderr: string[] } {
    const stdout: string[] = []
    const stderr: string[] = []
    const store = createInMemoryVaultKeyStore()
    return {
      stdout,
      stderr,
      out: (line) => stdout.push(line),
      err: (line) => stderr.push(line),
      readLine: async () => null,
      readSecret: async () => null,
      environment: { ADEA_DATA_DIR: dataDir, ADEA_CLOUD_ORIGIN: 'http://localhost:3000' },
      entryDir: scratch(),
      openStore: () => store,
      ...overrides,
    }
  }

  test('a Pi host that names why it cannot start is reported by that reason, with UTC stamps', async () => {
    const dataDir = scratch()
    const bundle = join(dataDir, 'pi-host.js')
    writeFileSync(bundle, 'export {}')
    const sha256 = createHash('sha256').update(readFileSync(bundle)).digest('hex')
    const REASON = 'PI_HOST_STORE_INSPECTION_UNAVAILABLE: unsupported_platform'
    const written: string[] = []
    const error = console.error
    // The default log, as a service's serve.log receives it.
    console.error = (line: string) => written.push(line)
    let handle: ReturnType<typeof startServe> | undefined
    try {
      handle = startServe({
        dataDir,
        cloudOrigin: 'https://adea.example',
        store: createInMemoryVaultKeyStore(),
        bundle: { path: bundle, sha256 },
        softwareVersion: CLI_VERSION,
        now: () => Date.parse('2026-11-29T10:00:00.000Z'),
        start: {
          host: (input) => {
            // The store inspection refused this platform, so no host was launched.
            input.onState?.('store_held')
            return {
              stop: () => true,
              ready: () => false,
              recheck: () => undefined,
              notReadyReason: () => REASON,
            }
          },
        },
      })
      expect(await handle.reconcile()).toBe('host_not_ready')
      const status = readServeStatus(dataDir)
      expect(status).toMatchObject({ status: 'host_not_ready', reason: REASON })
      const terminal = io(dataDir)
      expect(await runCli(['status'], terminal)).toBe(0)
      expect(terminal.stdout).toContainEqual(expect.stringContaining(`host_not_ready (${REASON})`))
      expect(await handle.stop()).toBe(true)
    } finally {
      console.error = error
    }
    const line = written.find((entry) => entry.includes('cannot start'))
    expect(line).toBe(
      `2026-11-29T10:00:00.000Z adea: ${serveStatusLine('host_not_ready', 'this_machine', REASON)}`
    )
    expect(line).toContain(REASON)
    expect(line).not.toContain('damaged')
    // Every line is stamped, and the stop is the last one.
    expect(written.every((entry) => entry.startsWith('2026-11-29T10:00:00.000Z adea: '))).toBe(true)
    expect(written.at(-1)).toBe('2026-11-29T10:00:00.000Z adea: stopped')
    expect(readServeStatus(dataDir)?.reason).toBeUndefined()
  })

  test('parses flags and reports usage errors', async () => {
    expect(parseArguments(['serve', '--port', '4000', '--name=box']).flags.get('name')).toBe('box')
    expect(() => parseArguments(['serve', '--port'])).toThrow(/needs a value/)
    const terminal = io(scratch())
    expect(await runCli(['--version'], terminal)).toBe(0)
    expect(terminal.stdout).toEqual([CLI_VERSION])
    expect(await runCli(['launch'], terminal)).toBe(2)
    expect(terminal.stderr[0]).toContain('unknown command')
  })

  test('refuses an option or a word the command does not take, instead of ignoring it', async () => {
    expect(() => parseArguments(['serve', '-p', '4000'])).toThrow(/unknown option -p/)
    expect(() => parseArguments(['status', '--json=yes'])).toThrow(/takes no value/)
    expect(() => parseArguments(['status', '--'])).toThrow(/not an option/)
    for (const argv of [
      ['serve', '--prot', '4000'],
      ['status', '--jsno'],
      ['status', 'now'],
      ['login', '--port', '4000'],
      ['service', 'install', 'extra'],
      ['update', '--json'],
      ['sessions', 'approve', 'a', 'b'],
      ['model', 'list', '--jsno'],
      ['model', 'use', 'opus', '--provider', 'anthropic'],
      ['model', 'use', 'a', 'b'],
    ]) {
      const terminal = io(scratch())
      expect(await runCli(argv, terminal)).toBe(2)
      expect(terminal.stdout).toEqual([])
      expect(terminal.stderr[0]).toMatch(/has no --|unexpected|unknown option/)
    }
    // --secret-store is everyone's, and --help still answers for any command.
    const terminal = io(scratch())
    expect(await runCli(['status', '--json', '--secret-store', 'file'], terminal)).toBe(0)
    expect(await runCli(['serve', '--help'], terminal)).toBe(0)
  })

  test('login prints the authorize URL and keeps the session from the pasted link', async () => {
    const dataDir = scratch()
    let printed = ''
    const terminal = io(dataDir, {
      fetchImpl: (async () => Response.json(SESSION)) as unknown as typeof fetch,
    })
    const withLink: CliIo = {
      ...terminal,
      out: (line) => {
        terminal.out(line)
        if (line.includes('/api/auth/desktop/authorize')) printed = line.trim()
      },
      readLine: async () => {
        const url = new URL(printed)
        return `adea://auth/callback?code=one-time-code&nonce=${url.searchParams.get('nonce')}&state=${url.searchParams.get('state')}`
      },
    }
    expect(await runCli(['login'], withLink)).toBe(0)
    expect(printed.startsWith('http://localhost:3000/api/auth/desktop/authorize?')).toBe(true)
    expect(terminal.stdout.join('\n')).toContain('adea workspace use')
  })

  test('login --begin and --finish sign in across two runs, the attempt used once', async () => {
    const dataDir = scratch()
    const terminal = io(dataDir, {
      fetchImpl: (async () => Response.json(SESSION)) as unknown as typeof fetch,
    })
    expect(await runCli(['login', '--begin'], terminal)).toBe(0)
    const { authorizeUrl } = JSON.parse(terminal.stdout.at(-1)!) as {
      authorizeUrl: string
    }
    const url = new URL(authorizeUrl)
    expect(url.pathname).toBe('/api/auth/desktop/authorize')
    const attemptFile = join(dataDir, 'cli', 'sign-in-attempt.json')
    expect(existsSync(attemptFile)).toBe(true)
    if (process.platform !== 'win32') expect(statSync(attemptFile).mode & 0o777).toBe(0o600)
    const link = `adea://auth/callback?code=one-time-code&nonce=${url.searchParams.get('nonce')}&state=${url.searchParams.get('state')}`
    const finishing: CliIo = { ...terminal, readLine: async () => link }
    expect(await runCli(['login', '--finish'], finishing)).toBe(0)
    expect(terminal.stdout.at(-1)).toContain('Signed in.')
    expect(existsSync(attemptFile)).toBe(false)
    // A second --finish has no attempt left to complete.
    expect(await runCli(['login', '--finish'], finishing)).toBe(1)
    expect(terminal.stderr.at(-1)).toContain('adea login --begin')
  })

  test('workspace use requires membership the cloud lists', async () => {
    const dataDir = scratch()
    const calls: Request[] = []
    const terminal = io(dataDir, {
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push(new Request(input, init))
        return Response.json([{ id: WORKSPACE }])
      }) as unknown as typeof fetch,
    })
    expect(await runCli(['workspace', 'list'], terminal)).toBe(1)
    expect(terminal.stderr).toContain('not signed in: run adea login')
    saveCliSession(terminal.openStore!('keychain', dataDir), SESSION)
    expect(
      await runCli(['workspace', 'use', '11111111-2222-4333-8444-555555555555'], terminal)
    ).toBe(1)
    expect(readCliConfig(dataDir).workspaceId).toBeUndefined()
    expect(await runCli(['workspace', 'use', WORKSPACE], terminal)).toBe(0)
    expect(readCliConfig(dataDir).workspaceId).toBe(WORKSPACE)
    expect(calls[0]!.headers.get('authorization')).toBe(`Desktop ${SESSION.credential}`)
    expect(calls[0]!.headers.get('origin')).toBe(CLI_SHELL_ORIGIN)
  })

  test('workspace list names each workspace so a headless operator can choose one', async () => {
    const dataDir = scratch()
    const other = '11111111-2222-4333-8444-555555555555'
    const terminal = io(dataDir, {
      fetchImpl: (async () =>
        Response.json([
          { id: WORKSPACE, name: 'Home', isPersonal: true },
          { id: other, name: 'Ops\u001b[31m box‮' },
          { name: 'no id' },
        ])) as unknown as typeof fetch,
    })
    saveCliSession(terminal.openStore!('keychain', dataDir), SESSION)
    writeCliConfig(dataDir, { workspaceId: WORKSPACE })
    expect(await runCli(['workspace', 'list'], terminal)).toBe(0)
    // Control characters in a member-chosen name never reach the terminal.
    expect(terminal.stdout).toEqual([`* ${WORKSPACE}  Home  (personal)`, `  ${other}  Ops[31m box`])
  })

  test('workspace use with no id serves the personal workspace, and refuses when there is none', async () => {
    const dataDir = scratch()
    const other = '11111111-2222-4333-8444-555555555555'
    let listing: unknown[] = [
      { id: other, name: 'Home' },
      { id: WORKSPACE, name: 'Home', isPersonal: true },
    ]
    const terminal = io(dataDir, {
      fetchImpl: (async () => Response.json(listing)) as unknown as typeof fetch,
    })
    saveCliSession(terminal.openStore!('keychain', dataDir), SESSION)
    expect(await runCli(['workspace', 'use'], terminal)).toBe(0)
    expect(readCliConfig(dataDir).workspaceId).toBe(WORKSPACE)
    expect(terminal.stdout.at(-1)).toContain(`${WORKSPACE} (Home)`)
    listing = [{ id: other, name: 'Home' }]
    writeCliConfig(dataDir, {})
    expect(await runCli(['workspace', 'use'], terminal)).toBe(1)
    expect(terminal.stderr.join('\n')).toContain('no personal workspace')
    expect(readCliConfig(dataDir).workspaceId).toBeUndefined()
  })

  test('remembers an explicit secret store choice and reports headless-unavailable features', async () => {
    const dataDir = scratch()
    const terminal = io(dataDir)
    expect(await runCli(['status', '--json', '--secret-store', 'file'], terminal)).toBe(0)
    const status = JSON.parse(terminal.stdout[0]!) as Record<string, unknown>
    expect(status.secretStore).toBe('file')
    expect(status.unavailable).toContain('computer use')
    expect(status.serve).toBe('not running')
    expect(readCliConfig(dataDir).secretStore).toBe('file')
    expect(JSON.parse(readFileSync(join(dataDir, 'cli', 'config.json'), 'utf8'))).toEqual({
      secretStore: 'file',
    })
  })

  test('a damaged or unreadable choices file stops the command and is never written over', async () => {
    const dataDir = scratch()
    const terminal = io(dataDir)
    const opened: string[] = []
    const openStore = terminal.openStore!
    terminal.openStore = (kind, dir) => {
      opened.push(kind)
      return openStore(kind, dir)
    }
    const path = join(dataDir, 'cli', 'config.json')
    writeCliConfig(dataDir, { secretStore: 'file', workspaceId: WORKSPACE })
    const good = readFileSync(path, 'utf8')
    for (const damaged of ['', good.slice(0, 20), '[]', 'null', '<html>']) {
      writeFileSync(path, damaged)
      // Before, this opened the keychain in place of the file store: a new identity.
      expect(await runCli(['status'], terminal)).toBe(1)
      expect(await runCli(['sync', 'off'], terminal)).toBe(1)
      expect(await runCli(['status', '--secret-store', 'keychain'], terminal)).toBe(1)
      expect(terminal.stderr.at(-1)).toContain(`${path} is damaged`)
      expect(readFileSync(path, 'utf8')).toBe(damaged)
    }
    rmSync(path)
    mkdirSync(path)
    expect(await runCli(['status'], terminal)).toBe(1)
    expect(terminal.stderr.at(-1)).toBe(`cannot read ${path} (EISDIR)`)
    expect(opened).toEqual([])
  })

  test('a choice a newer version made survives a write by this one', async () => {
    const dataDir = scratch()
    const path = join(dataDir, 'cli', 'config.json')
    writeCliConfig(dataDir, { workspaceId: WORKSPACE, syncFolder: join(scratch(), 'Synced') })
    const stored = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    writeFileSync(path, JSON.stringify({ ...stored, updateChannel: 'weekly', region: 'eu' }))
    expect(await runCli(['sync', 'off'], io(dataDir))).toBe(0)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      workspaceId: WORKSPACE,
      updateChannel: 'weekly',
      region: 'eu',
    })
  })

  test('sync use keeps an owner-only folder choice that serve hands to the sync engine', async () => {
    const dataDir = scratch()
    const terminal = io(dataDir)
    expect(cliDeviceSync(dataDir)).toBeUndefined()
    expect(await runCli(['sync'], terminal)).toBe(0)
    expect(terminal.stdout.at(-1)).toBe('none (adea sync use <dir>)')

    const folder = join(scratch(), 'Synced', 'nested')
    expect(await runCli(['sync', 'use', folder], terminal)).toBe(0)
    expect(lstatSync(folder).isDirectory()).toBe(true)
    expectOwnerOnly(folder, 0o700)
    expect(readCliConfig(dataDir).syncFolder).toBe(folder)
    expect(cliDeviceSync(dataDir)).toEqual({ root: folder })
    expectOwnerOnly(join(dataDir, 'cli', 'config.json'), 0o600)

    expect(await runCli(['status', '--json'], terminal)).toBe(0)
    expect(JSON.parse(terminal.stdout.at(-1)!).syncFolder).toBe(folder)
    expect(await runCli(['status'], terminal)).toBe(0)
    expect(terminal.stdout).toContain(`synced folder:   ${folder}`)

    // The data directory and anything around it are refused; so are a file and the root.
    expect(await runCli(['sync', 'use', dataDir], terminal)).toBe(1)
    expect(await runCli(['sync', 'use', join(dataDir, 'cli')], terminal)).toBe(1)
    expect(await runCli(['sync', 'use', join(dataDir, '..')], terminal)).toBe(1)
    const file = join(scratch(), 'file.txt')
    writeFileSync(file, 'x')
    expect(await runCli(['sync', 'use', file], terminal)).toBe(1)
    expect(await runCli(['sync', 'use', '/'], terminal)).toBe(2)
    expect(await runCli(['sync', 'start'], terminal)).toBe(2)
    expect(readCliConfig(dataDir).syncFolder).toBe(folder)

    // A hand-edited relative path is ignored rather than synced from the working directory.
    writeCliConfig(dataDir, { ...readCliConfig(dataDir), syncFolder: 'relative/dir' })
    expect(cliDeviceSync(dataDir)).toBeUndefined()

    expect(await runCli(['sync', 'use', folder], terminal)).toBe(0)
    expect(await runCli(['sync', 'off'], terminal)).toBe(0)
    expect(readCliConfig(dataDir).syncFolder).toBeUndefined()
    expect(cliDeviceSync(dataDir)).toBeUndefined()
    // Turning sync off leaves the folder and its files alone.
    expect(lstatSync(folder).isDirectory()).toBe(true)
  })

  test('sync use and serve refuse a folder that aliases the data directory through a link', async () => {
    const dataDir = scratch()
    const terminal = io(dataDir)
    const links = scratch()
    // A link to the data directory, a folder under a linked ancestor, and a link to /.
    linkFolder(dataDir, join(links, 'data-link'))
    expect(await runCli(['sync', 'use', join(links, 'data-link')], terminal)).toBe(1)
    expect(await runCli(['sync', 'use', join(links, 'data-link', 'cli', 'new')], terminal)).toBe(1)
    linkFolder('/', join(links, 'root-link'))
    expect(await runCli(['sync', 'use', join(links, 'root-link')], terminal)).toBe(2)
    // A link to a parent of the data directory holds it.
    linkFolder(join(dataDir, '..'), join(links, 'parent-link'))
    expect(await runCli(['sync', 'use', join(links, 'parent-link')], terminal)).toBe(1)
    // A dangling link cannot be vouched for.
    linkFolder(join(links, 'nowhere'), join(links, 'dangling'))
    expect(await runCli(['sync', 'use', join(links, 'dangling')], terminal)).toBe(1)
    expect(readCliConfig(dataDir).syncFolder).toBeUndefined()

    // The data directory reached through a link is refused for an ordinary folder too.
    const aliasedData = join(links, 'aliased-data')
    linkFolder(dataDir, aliasedData)
    expect(await runCli(['sync', 'use', join(dataDir, 'inside')], io(aliasedData))).toBe(1)

    // A folder accepted earlier and later swapped for a link to the data directory is not served.
    const folder = join(scratch(), 'Synced')
    expect(await runCli(['sync', 'use', folder], terminal)).toBe(0)
    expect(cliDeviceSync(dataDir)).toEqual({ root: folder })
    rmSync(folder, { recursive: true })
    linkFolder(dataDir, folder)
    expect(cliDeviceSync(dataDir)).toBeUndefined()
    rmSync(folder)
    linkFolder('/', folder)
    expect(cliDeviceSync(dataDir)).toBeUndefined()
  })

  test('sessions approve answers only a waiting request', async () => {
    const dataDir = scratch()
    const terminal = io(dataDir)
    expect(await runCli(['sessions', 'approve', 'ABCD-EFGH'], terminal)).toBe(1)
    writeRelayApprovals(dataDir, {
      pending: [
        {
          label: 'Phone',
          sessionFingerprint: 'ABCD-EFGH',
          deviceFingerprint: 'X',
          requestedAt: 't',
        },
      ],
      decisions: {},
    })
    expect(await runCli(['sessions'], terminal)).toBe(0)
    expect(terminal.stdout.at(-1)).toContain('"Phone"')
    expect(await runCli(['sessions', 'approve', 'ABCD-EFGH'], terminal)).toBe(0)
    expect(readRelayApprovals(dataDir).decisions).toEqual({ 'ABCD-EFGH': 'approve' })
  })

  test('sessions revoke asks the running serve and waits for the signed revocation', async () => {
    const dataDir = scratch()
    const sessions = [
      { fingerprint: 'ABCD-EFGH', kind: 'session', access: 'commands', approvedAt: 't' },
    ] as const
    writeApprovedRelaySessions(dataDir, sessions)
    const stopped = io(dataDir)
    expect(await runCli(['sessions'], stopped)).toBe(0)
    expect(stopped.stdout.at(-1)).toBe('ABCD-EFGH  session, runs work, approved t')
    expect(await runCli(['sessions', 'revoke', 'WXYZ-WXYZ'], stopped)).toBe(1)
    expect(stopped.stderr.at(-1)).toContain('no approved session has that code')
    // Without a running serve nothing can sign the revision: it says so and fails.
    expect(await runCli(['sessions', 'revoke', 'ABCD-EFGH'], stopped)).toBe(1)
    expect(stopped.stdout.at(-1)).toContain('adea serve is not running')
    expect(readRelayRevocations(dataDir)).toEqual(['ABCD-EFGH'])

    writeServeStatus(dataDir, {
      pid: process.pid,
      status: 'running',
      workspaceId: WORKSPACE,
      hostPort: 3210,
      startedAt: 't',
      updatedAt: 't',
    })
    const running = io(dataDir, {
      sleep: async () => {
        writeApprovedRelaySessions(dataDir, [{ ...sessions[0], revokedAt: 'now' }])
      },
    })
    expect(await runCli(['sessions', 'revoke', 'ABCD-EFGH'], running)).toBe(0)
    expect(running.stdout.at(-1)).toContain('Revoked ABCD-EFGH')
    expect(await runCli(['sessions'], running)).toBe(0)
    expect(running.stdout.at(-1)).toBe('No session is waiting for approval.')
  })

  test('serve leaves the folder it was started in before it starts anything', async () => {
    const dataDir = scratch()
    const order: string[] = []
    const terminal = io(relative(process.cwd(), dataDir), {
      leaveStartFolder: () => order.push('left'),
      serve: (options) => {
        order.push('serve')
        // A relative data directory still names the same folder afterwards.
        expect(options.dataDir).toBe(dataDir)
        return {
          reconcile: async () => 'idle',
          refreshSession: async () => 'signed_out',
          stop: async () => true,
        }
      },
      waitForStop: async () => {},
    })
    expect(await runCli(['serve'], terminal)).toBe(0)
    expect(order).toEqual(['left', 'serve'])
  })

  test('serve hands the composed options to the Pi device and stops on signal', async () => {
    const dataDir = scratch()
    let seen: Parameters<typeof startServe>[0] | undefined
    let stopped = false
    const terminal = io(dataDir, {
      serve: (options) => {
        seen = options
        return {
          reconcile: async () => 'idle',
          refreshSession: async () => 'signed_out',
          stop: async () => true,
        }
      },
      waitForStop: async () => {
        stopped = true
      },
    })
    expect(await runCli(['serve', '--port', '4100', '--name', 'build-box'], terminal)).toBe(0)
    expect(stopped).toBe(true)
    expect(seen).toMatchObject({
      dataDir,
      cloudOrigin: 'http://localhost:3000',
      port: 4100,
      displayName: 'build-box',
      softwareVersion: CLI_VERSION,
      bundle: undefined,
    })
    // A repo run has no Bun beside its entry, so the Pi device keeps its own runtime.
    expect(seen?.runtime).toBeUndefined()
    expect(await runCli(['serve', '--port', '80'], terminal)).toBe(2)
  })

  test('serve writes each of its lines through stderr stamped in ISO-8601 UTC', async () => {
    // The writer `adea serve` hands startServe is what the Windows task appends to serve.log.
    const terminal = io(scratch(), {
      serve: (options) => {
        options.log?.('waiting for this machine’s Pi host to report ready')
        options.log?.('this machine’s Pi agent is running for this machine only')
        return {
          reconcile: async () => 'idle',
          refreshSession: async () => 'signed_out',
          stop: async () => true,
        }
      },
      waitForStop: async () => {},
    })
    expect(await runCli(['serve'], terminal)).toBe(0)
    const stamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z adea: /
    expect(terminal.stderr).toHaveLength(2)
    for (const line of terminal.stderr) expect(line).toMatch(stamp)
    expect(terminal.stderr[0]!.replace(stamp, '')).toBe(
      'waiting for this machine’s Pi host to report ready'
    )
  })

  test('serve runs the Pi host on the Bun a packaged install ships beside its entry', async () => {
    const entryDir = scratch()
    const runtime = join(entryDir, 'bun')
    writeFileSync(runtime, '')
    let seen: Parameters<typeof startServe>[0] | undefined
    const terminal = io(scratch(), {
      entryDir,
      platform: 'linux',
      serve: (options) => {
        seen = options
        return {
          reconcile: async () => 'idle',
          refreshSession: async () => 'signed_out',
          stop: async () => true,
        }
      },
      waitForStop: async () => {},
    })
    expect(await runCli(['serve'], terminal)).toBe(0)
    expect(seen?.runtime).toBe(runtime)
    // Without --port, serve leaves the port to the Pi device, which skips a busy 3210.
    expect(seen?.port).toBeUndefined()
  })

  test('serve listens for direct pairing only with --listen, on Tailscale unless told otherwise', async () => {
    const scopes: unknown[] = []
    const terminal = io(scratch(), {
      serve: (options) => {
        scopes.push(options.listen)
        return {
          reconcile: async () => 'idle',
          refreshSession: async () => 'signed_out',
          stop: async () => true,
        }
      },
      waitForStop: async () => {},
    })
    expect(await runCli(['serve'], terminal)).toBe(0)
    expect(await runCli(['serve', '--listen'], terminal)).toBe(0)
    expect(await runCli(['serve', '--listen=lan'], terminal)).toBe(0)
    expect(await runCli(['serve', '--listen=all'], terminal)).toBe(0)
    expect(scopes).toEqual([undefined, 'tailscale', 'lan', 'all'])
    expect(await runCli(['serve', '--listen=wifi'], terminal)).toBe(2)
    // A bare word after --listen is not its value: --listen takes one only inline.
    expect(await runCli(['serve', '--listen', 'all'], terminal)).toBe(2)
  })

  test('serve advertises on the LAN only when asked, and only with a LAN listener (adea#331)', async () => {
    const seen: Array<{ listen: unknown; advertise: unknown }> = []
    const terminal = io(scratch(), {
      serve: (options) => {
        seen.push({ listen: options.listen, advertise: options.advertise })
        return {
          reconcile: async () => 'idle',
          refreshSession: async () => 'signed_out',
          stop: async () => true,
        }
      },
      waitForStop: async () => {},
    })
    expect(await runCli(['serve', '--listen=lan'], terminal)).toBe(0)
    expect(await runCli(['serve', '--listen=lan', '--advertise'], terminal)).toBe(0)
    expect(seen).toEqual([
      { listen: 'lan', advertise: undefined },
      { listen: 'lan', advertise: true },
    ])
    // mDNS reaches only the LAN: without a LAN listener there is nothing to advertise.
    expect(await runCli(['serve', '--advertise'], terminal)).toBe(2)
    expect(await runCli(['serve', '--listen', '--advertise'], terminal)).toBe(2)
    expect(seen).toHaveLength(2)
  })

  test('serve that cannot bind its listen scope stops and says why', async () => {
    const terminal = io(scratch(), {
      serve: () => {
        throw new Error(
          'this machine has no Tailscale address: start Tailscale, or use --listen=lan'
        )
      },
      waitForStop: async () => {},
    })
    expect(await runCli(['serve', '--listen'], terminal)).toBe(1)
    expect(terminal.stderr.at(-1)).toContain('no Tailscale address')
  })

  test('adea pair shows the code a listening serve issues, and removes it from disk', async () => {
    const dataDir = scratch()
    const idle = io(dataDir)
    expect(await runCli(['pair'], idle)).toBe(1)
    expect(idle.stderr.at(-1)).toContain('adea serve --listen')
    const now = new Date().toISOString()
    writeServeStatus(dataDir, {
      pid: process.pid,
      status: 'running',
      workspaceId: null,
      hostPort: 3210,
      listening: ['100.88.1.2:3290'],
      startedAt: now,
      updatedAt: now,
    })
    // serve's poll round, standing in: it answers the request with a code.
    const terminal = io(dataDir, {
      sleep: async () => {
        const requestId = readDirectPairRequest(dataDir)
        if (requestId)
          writeDirectPairCode(dataDir, {
            requestId,
            code: 'ABCDE-FGHJK',
            expiresAt: now,
            routes: ['100.88.1.2:3290'],
          })
      },
    })
    expect(await runCli(['pair'], terminal)).toBe(0)
    expect(terminal.stdout[0]).toBe('Pairing code: ABCDE-FGHJK')
    expect(terminal.stdout.at(-1)).toBe('adea-pair:ABCDE-FGHJK@100.88.1.2:3290')
    expect(existsSync(join(dataDir, 'cli', 'direct-pair-code.json'))).toBe(false)
    expect(existsSync(join(dataDir, 'cli', 'direct-pair-request.json'))).toBe(false)
  })
})

describe('adea service', () => {
  const command = ['/opt/adea/bin/adea', 'serve', '--name', 'build box']

  test('a systemd user unit runs adea serve as this user with the data directory pinned', () => {
    const plan = servicePlan({
      platform: 'linux',
      command,
      dataDir: '/home/a/.local/share/adea-cli',
      home: '/home/a',
      user: 'a',
    })
    expect(plan.path).toBe('/home/a/.config/systemd/user/adea.service')
    expect(plan.contents).toContain('ExecStart=/opt/adea/bin/adea serve --name "build box"\n')
    expect(plan.contents).toContain('Environment=ADEA_DATA_DIR=/home/a/.local/share/adea-cli\n')
    expect(plan.contents).toContain('Restart=on-failure')
    expect(plan.contents).toContain('WantedBy=default.target')
    expect(plan.contents).not.toContain('User=')
    expect(plan.start).toEqual([
      ['systemctl', '--user', 'daemon-reload'],
      ['systemctl', '--user', 'enable', '--now', 'adea.service'],
    ])
    expect(plan.notes[0]).toContain('loginctl enable-linger a')
  })

  test('a LaunchAgent escapes its arguments and keeps adea serve alive', () => {
    const plan = servicePlan({
      platform: 'darwin',
      command: ['/Applications/A&B/adea', 'serve'],
      dataDir: '/Users/a/Library/Application Support/Adea CLI',
      home: '/Users/a',
      uid: 501,
    })
    expect(plan.path).toBe('/Users/a/Library/LaunchAgents/dev.adea.cli.plist')
    expect(plan.contents).toContain('<string>/Applications/A&amp;B/adea</string>')
    expect(plan.contents).toContain('<key>KeepAlive</key><true/>')
    expect(plan.start).toEqual([['launchctl', 'bootstrap', 'gui/501', plan.path]])
    expect(plan.stop).toEqual([['launchctl', 'bootout', 'gui/501/dev.adea.cli']])
  })

  test('a Windows logon task runs a script that pins the data directory', () => {
    const plan = servicePlan({ platform: 'win32', command, dataDir: 'C:\\Users\\a\\Adea CLI' })
    expect(plan.contents).toContain('set "ADEA_DATA_DIR=C:\\Users\\a\\Adea CLI"')
    expect(plan.start[0]).toContain('/XML')
    expect(plan.start[0]).not.toContain('ONLOGON')
    expect(() => servicePlan({ platform: 'aix', command, dataDir: '/d' })).toThrow(/not supported/)
  })

  test('install writes the unit owner-only and reports a failing service manager', async () => {
    const home = scratch()
    const plan = servicePlan({ platform: 'linux', command, dataDir: join(home, 'data'), home })
    const runs: string[] = []
    const failed = await installService(plan, (argv) => {
      runs.push(argv.join(' '))
      return argv.includes('enable')
        ? { status: 1, stderr: 'Failed to connect to bus' }
        : { status: 0, stderr: '' }
    })
    expect(failed.ok).toBe(false)
    expect(failed.lines.at(-1)).toContain('Failed to connect to bus')
    expectOwnerOnly(plan.path, 0o600)
    const removed = await uninstallService(plan, () => ({ status: 1, stderr: 'not loaded' }))
    expect(removed.ok).toBe(true)
    expect(() => lstatSync(plan.path)).toThrow()
    expect(runs).toEqual([
      'systemctl --user daemon-reload',
      'systemctl --user enable --now adea.service',
    ])
  })

  test('selfCommand runs a compiled binary alone and a repo run through its script', () => {
    expect(selfCommand('/usr/local/bin/adea', '/$bunfs/root/adea')).toEqual(['/usr/local/bin/adea'])
    expect(selfCommand('/usr/bin/bun', '/repo/apps/desktop/shell/src/cli/main.ts')).toEqual([
      '/usr/bin/bun',
      '/repo/apps/desktop/shell/src/cli/main.ts',
    ])
  })

  test('adea service install opens the chosen store first and passes serve flags through', async () => {
    const dataDir = scratch()
    const home = scratch()
    const serviceBin = scratch()
    const runs: string[] = []
    const stdout: string[] = []
    const stderr: string[] = []
    const base: CliIo = {
      out: (line) => stdout.push(line),
      err: (line) => stderr.push(line),
      readLine: async () => null,
      readSecret: async () => null,
      environment: { ADEA_DATA_DIR: dataDir, USER: 'a', PATH: serviceBin },
      entryDir: scratch(),
      platform: 'linux',
      home,
      selfCommand: () => ['/opt/adea/bin/adea'],
      serviceRunner: (argv) => {
        runs.push(argv.join(' '))
        return { status: 0, stderr: '' }
      },
    }
    // lsof is not a prerequisite: the PATH holds no lsof and the install still reaches the store.
    // A keychain that cannot answer stops the install before anything is written.
    const refused = await runCli(['service', 'install'], {
      ...base,
      openStore: () => {
        throw new CliSecretStoreError('unavailable', 'choose --secret-store file')
      },
    })
    expect(refused).toBe(1)
    expect(stderr.join('\n')).toContain('choose --secret-store file')
    expect(runs).toEqual([])
    const store = createInMemoryVaultKeyStore()
    expect(
      await runCli(['service', 'install', '--port', '4100', '--secret-store', 'file'], {
        ...base,
        openStore: () => store,
      })
    ).toBe(0)
    const unit = readFileSync(join(home, '.config', 'systemd', 'user', 'adea.service'), 'utf8')
    expect(unit).toContain('ExecStart=/opt/adea/bin/adea serve --port 4100\n')
    expect(readCliConfig(dataDir).secretStore).toBe('file')
    expect(stderr.join('\n')).toContain('no workspace is chosen yet')
    expect(await runCli(['service', 'uninstall'], { ...base, openStore: () => store })).toBe(0)
    expect(runs.at(-2)).toBe('systemctl --user disable --now adea.service')
  })

  test('adea service install on Windows uses the current token SID for the task', async () => {
    const dataDir = scratch()
    const calls: Array<readonly string[]> = []
    const sid = 'S-1-5-21-100-200-300-1001'
    const errors: string[] = []
    const io: CliIo = {
      out: () => {},
      err: (line) => errors.push(line),
      readLine: async () => null,
      readSecret: async () => null,
      environment: {
        ADEA_DATA_DIR: dataDir,
        SystemRoot: 'D:\\Windows',
        USERDOMAIN: 'WORKGROUP',
        USERNAME: 'test',
      },
      entryDir: scratch(),
      platform: 'win32',
      home: scratch(),
      selfCommand: () => ['C:\\Adea\\adea.cmd'],
      openStore: () => createInMemoryVaultKeyStore(),
      serviceRunner: (argv) => {
        calls.push(argv)
        return {
          status: 0,
          stderr: '',
          stdout: argv[0]?.endsWith('whoami.exe') ? `"PC\\test","${sid}"\r\n` : '',
        }
      },
    }
    expect(await runCli(['service', 'install', '--listen=lan', '--dev-runtime'], io)).toBe(0)
    expect(calls[0]).toEqual(['D:\\Windows\\System32\\whoami.exe', '/user', '/fo', 'csv', '/nh'])
    const taskFile = join(dataDir, 'cli', 'service-task.xml')
    const task = readFileSync(taskFile, 'utf16le')
    expect(task.match(/<UserId>[^<]+<\/UserId>/g)).toEqual([
      `<UserId>${sid}</UserId>`,
      `<UserId>${sid}</UserId>`,
    ])

    calls.length = 0
    expect(
      await runCli(['service', 'install'], {
        ...io,
        serviceRunner: (argv) => {
          calls.push(argv)
          return { status: 0, stderr: '', stdout: '"PC\\test","invalid"' }
        },
      })
    ).toBe(1)
    expect(errors.at(-1)).toContain('could not identify the current user')
    expect(calls).toHaveLength(1)
    expect(readFileSync(taskFile, 'utf16le')).toBe(task)
  })
})

describe('adea run (local check, adea-ai/adea#258)', () => {
  const RUN_WORKSPACE = 'wrk_vps_check'
  const PRINCIPAL = 'usr_owner'
  const deviceSeed = Buffer.alloc(32, 21)
  const identity = derivePiDeviceIdentity(deviceSeed)

  async function keyringFor(
    options: Readonly<{
      signer?: 'primary' | 'stranger'
      revoked?: boolean
      listed?: boolean
      workspace?: string
    }> = {}
  ) {
    const primary = await relaySigningKeyPairFromSeed(
      'device',
      Buffer.alloc(32, 7).toString('base64url')
    )
    const stranger = await relaySigningKeyPairFromSeed(
      'device',
      Buffer.alloc(32, 8).toString('base64url')
    )
    const device = await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
    const encryption = await relayEncryptionKeyPairFromPrivateKey(
      identity.relaySecrets.encryptionPrivateKey
    )
    const at = '2026-11-01T00:00:00.000Z'
    const signer = options.signer === 'stranger' ? stranger : primary
    const keyring = await signAuthorizedSenderKeyring(
      {
        keyringVersion: 1,
        workspaceId: options.workspace ?? RUN_WORKSPACE,
        revision: 3,
        issuedAt: at,
        primaryDeviceId: 'dev_main',
        primarySigningKeyId: signer.keyId,
        entries: [
          {
            senderKeyId: signer.keyId,
            kind: 'device',
            principalId: PRINCIPAL,
            deviceId: 'dev_main',
            signingPublicKey: signer.publicKey,
            approvedAt: at,
          },
          ...(options.listed === false
            ? []
            : [
                {
                  senderKeyId: device.keyId,
                  kind: 'device' as const,
                  principalId: PRINCIPAL,
                  deviceId: 'dev_vps',
                  signingPublicKey: device.publicKey,
                  encryptionKeyId: encryption.keyId,
                  encryptionPublicKey: encryption.publicKey,
                  approvedAt: at,
                  ...(options.revoked ? { revokedAt: at } : {}),
                },
              ]),
        ],
      },
      signer
    )
    return { keyring, primary }
  }

  function machine(
    keyring?: unknown,
    pin?: Readonly<{ publicKey: string }>,
    workspace: string = RUN_WORKSPACE
  ) {
    const dataDir = scratch()
    const store = createInMemoryVaultKeyStore()
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, deviceSeed)
    if (pin)
      store.set(
        PI_DEVICE_SEED_SERVICE,
        `relay-primary:${workspace}`,
        Buffer.from(JSON.stringify(['dev_main', pin.publicKey]))
      )
    if (keyring !== undefined) {
      const relay = join(dataDir, 'components', 'pi-host', workspace, 'relay')
      mkdirSync(relay, { recursive: true })
      writeFileSync(join(relay, 'keyring.json'), JSON.stringify(keyring))
    }
    return { dataDir, store }
  }

  test('takes a model only as a selection the person made', () => {
    expect(parseRunModel(`msel_${'a'.repeat(32)}:2`)).toEqual({
      selectionRef: `msel_${'a'.repeat(32)}`,
      selectionRevision: 2,
    })
    for (const value of ['gpt-5', `msel_${'a'.repeat(32)}`, `msel_${'a'.repeat(32)}:0`])
      expect(() => parseRunModel(value)).toThrow('RUN_MODEL_INVALID')
  })

  test('signs as this machine only when the keyring the pinned main machine signed lists it', async () => {
    const { keyring, primary } = await keyringFor()
    const read = await readRunKeyring({
      ...machine(keyring, primary),
      identity,
      workspaceId: RUN_WORKSPACE,
    })
    expect(read.entry).toMatchObject({
      kind: 'device',
      deviceId: 'dev_vps',
      principalId: PRINCIPAL,
    })
    expect(read.primary.publicKey).toBe(primary.publicKey)

    const refusal = async (state: ReturnType<typeof machine>) =>
      readRunKeyring({ ...state, identity, workspaceId: RUN_WORKSPACE }).then(
        () => 'accepted',
        (error: RunError) => error.code
      )
    // No keyring yet, or one that does not list this machine.
    expect(await refusal(machine())).toBe('RUN_HOST_KEYRING_MISSING')
    const unlisted = await keyringFor({ listed: false })
    expect(await refusal(machine(unlisted.keyring, primary))).toBe('RUN_DEVICE_NOT_APPROVED')
    // Never paired, so no main machine is pinned to check the signature against.
    expect(await refusal(machine(keyring))).toBe('RUN_PRIMARY_NOT_PINNED')
    // Signed by a key other than the pinned main machine's.
    const forged = await keyringFor({ signer: 'stranger' })
    expect(await refusal(machine(forged.keyring, primary))).toBe('RUN_HOST_KEYRING_INVALID')
    // Listed, but revoked.
    const revoked = await keyringFor({ revoked: true })
    expect(await refusal(machine(revoked.keyring, primary))).toMatch(
      /RUN_DEVICE_NOT_APPROVED|RUN_HOST_KEYRING_INVALID/
    )
  })

  test('accepts the primary pin actually stored during pairing and rejects a different primary', async () => {
    const { keyring, primary } = await keyringFor()
    const state = machine(keyring)
    pinRelayPrimary(state.store, {
      controlPlaneWorkspaceId: RUN_WORKSPACE,
      relay: { primaryDeviceId: 'dev_main', primarySigningPublicKey: primary.publicKey },
    } as PiDevicePairing)
    expect(state.store.get(PI_DEVICE_SEED_SERVICE, `relay-primary:${RUN_WORKSPACE}`)?.length).toBe(
      32
    )
    const read = await readRunKeyring({ ...state, identity, workspaceId: RUN_WORKSPACE })
    expect(read.entry.deviceId).toBe('dev_vps')
    expect(read.primary.publicKey).toBe(primary.publicKey)

    const forged = await keyringFor({ signer: 'stranger' })
    const relay = join(state.dataDir, 'components', 'pi-host', RUN_WORKSPACE, 'relay')
    writeFileSync(join(relay, 'keyring.json'), JSON.stringify(forged.keyring))
    await expect(
      readRunKeyring({ ...state, identity, workspaceId: RUN_WORKSPACE })
    ).rejects.toMatchObject({
      code: 'RUN_HOST_KEYRING_INVALID',
    })
  })

  test('reads only the keyring of the workspace serve runs now, not an earlier one left on disk', async () => {
    const earlier = 'wrk_vps_earlier'
    const { keyring: old, primary } = await keyringFor({ workspace: earlier })
    // Workspace A was served before: its store and keyring stay on disk.
    const state = machine(old, primary, earlier)
    const read = (workspaceId: string) =>
      readRunKeyring({ ...state, identity, workspaceId }).then(
        (result) => result.keyring.workspaceId,
        (error: RunError) => error.code
      )
    // B runs now and has no keyring yet: A's is never taken for it.
    expect(await read(RUN_WORKSPACE)).toBe('RUN_HOST_KEYRING_MISSING')
    // Once B's host holds its keyring, that one is read; A's stays A's.
    const current = await keyringFor()
    state.store.set(
      PI_DEVICE_SEED_SERVICE,
      `relay-primary:${RUN_WORKSPACE}`,
      Buffer.from(JSON.stringify(['dev_main', current.primary.publicKey]))
    )
    const relay = join(state.dataDir, 'components', 'pi-host', RUN_WORKSPACE, 'relay')
    mkdirSync(relay, { recursive: true })
    writeFileSync(join(relay, 'keyring.json'), JSON.stringify(current.keyring))
    expect(await read(RUN_WORKSPACE)).toBe(RUN_WORKSPACE)
    expect(await read(earlier)).toBe(earlier)
  })

  /** A Pi host that opens the prompt the way the real one does and answers each lead call. */
  function host(
    options: Readonly<{
      refusePrepare?: string
      states?: string[]
      /** The content key the host opens and seals with; this machine's own root by default. */
      key?: (ckv: number) => Promise<ContentKey>
    }> = {}
  ) {
    const key =
      options.key ??
      ((ckv: number) =>
        deriveContentKey(Buffer.from(identity.contentKeySeed, 'base64url'), RUN_WORKSPACE, ckv))
    const calls: string[] = []
    let intent:
      | {
          intentId: string
          messageRef: string
          sealedPrompt: { ckv: number; nonce: string; ciphertext: string }
        }
      | undefined
    let prompt: string | undefined
    const states = [...(options.states ?? ['running', 'completed'])]
    const answer = (operation: string, status: number, body: unknown) => ({
      data: (body as { data?: Record<string, unknown> }).data ?? {},
      answer: {
        operation,
        plaintext: Buffer.from(JSON.stringify({ status, body })).toString('base64url'),
        result: { targetDeviceId: 'dev_vps' },
      },
    })
    const messageId = () => intent!.messageRef.slice('message:'.length)
    const lead = {
      deliverIntent: async (delivered: typeof intent) => {
        calls.push('intent')
        intent = delivered
        prompt = await openContent(
          await key(delivered!.sealedPrompt.ckv),
          { workspaceId: RUN_WORKSPACE, messageId: messageId(), field: 'prompt' },
          delivered!.sealedPrompt
        )
      },
      collectPrepare: async () => null,
      preparing: async () => false,
      prepare: async () => {
        calls.push('prepare')
        if (options.refusePrepare) {
          const refused = answer('pi-durable.lead.prepare', 409, {
            error: { code: options.refusePrepare },
          })
          throw new RelayLeadError(options.refusePrepare, 409, refused.answer)
        }
        return answer('pi-durable.lead.prepare', 200, {
          data: {
            executionId: 'exe_1',
            attemptId: 'att_1',
            selectionRef: `msel_${'c'.repeat(32)}`,
            selectionRevision: 1,
            preparationRef: 'prep_1',
          },
        })
      },
      funding: async () => {
        calls.push('funding')
        return answer('model-selection.funding.get', 200, { data: { funded: true } })
      },
      dispatch: async () => {
        calls.push('dispatch')
        return answer('pi-durable.lead.dispatch', 200, { data: { dispatchId: 'dsp_1' } })
      },
      status: async () => {
        calls.push('status')
        const state = states.shift() ?? 'completed'
        const output =
          state === 'completed'
            ? {
                output: {
                  sealed: await sealContent(
                    await key(intent!.sealedPrompt.ckv),
                    { workspaceId: RUN_WORKSPACE, messageId: messageId(), field: 'answer' },
                    'pong'
                  ),
                },
              }
            : undefined
        return answer('pi-durable.lead.status', 200, {
          data: { status: { state, ...(output ? { result: output } : {}) } },
        })
      },
      leadPublication: async () => answer('pi-durable.lead.publication.current', 200, { data: {} }),
    }
    return { lead, calls, prompt: () => prompt, intent: () => intent }
  }

  test('runs one turn on the host and prints its reply', async () => {
    const fake = host()
    const outcome = await runLeadTurnOnce({
      session: {
        workspaceId: RUN_WORKSPACE,
        principalId: PRINCIPAL,
        content: localRunContent(identity, RUN_WORKSPACE),
        lead: fake.lead as never,
      },
      prompt: 'reply with the word pong',
      sleep: async () => undefined,
    })
    expect(outcome).toMatchObject({ state: 'completed', reply: 'pong' })
    // The host opened the prompt sealed for it; the turn is this machine's own principal's.
    expect(fake.prompt()).toBe('reply with the word pong')
    expect(fake.intent()).toMatchObject({
      workspaceId: RUN_WORKSPACE,
      canonicalActorPrincipalId: PRINCIPAL,
      decisionMode: 'auto',
    })
    expect(fake.calls).toEqual(['intent', 'prepare', 'funding', 'dispatch', 'status', 'status'])
  })

  test('stops with the code the host refused the turn with', async () => {
    const fake = host({ refusePrepare: 'PI_LEAD_MODEL_NOT_READY' })
    const outcome = await runLeadTurnOnce({
      session: {
        workspaceId: RUN_WORKSPACE,
        principalId: PRINCIPAL,
        content: localRunContent(identity, RUN_WORKSPACE),
        lead: fake.lead as never,
      },
      prompt: 'reply with the word pong',
      sleep: async () => undefined,
    })
    expect(outcome).toMatchObject({ state: 'refused', code: 'PI_LEAD_MODEL_NOT_READY' })
    expect(fake.calls).toEqual(['intent', 'prepare'])
    const failed = await runLeadTurnOnce({
      session: {
        workspaceId: RUN_WORKSPACE,
        principalId: PRINCIPAL,
        content: localRunContent(identity, RUN_WORKSPACE),
        lead: host({ states: ['failed'] }).lead as never,
      },
      prompt: 'reply with the word pong',
      sleep: async () => undefined,
    })
    expect(failed).toMatchObject({ state: 'refused', code: 'TURN_FAILED' })
  })

  test('seals under the workspace content key when the host opens it from wraps, and never for a device-local workspace', () => {
    // Every paired machine, the genesis device too, seals under the key it opens from its wraps.
    expect(runContentMode({ features: { contentKeyWraps: true }, local: false })).toBe('workspace')
    // A device-local workspace's root is its own; a host without the feature cannot open wraps.
    expect(runContentMode({ features: { contentKeyWraps: true }, local: true })).toBe('local')
    expect(
      runContentMode({ features: { leadIntentConversationProject: true }, local: false })
    ).toBe('local')
    expect(runContentMode({ features: undefined, local: false })).toBe('local')
  })

  test('the workspace key comes only from the pinned primary’s wraps for this machine', async () => {
    const { keyring, primary } = await keyringFor()
    const device = await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
    const workspaceKey = { ckv: 4, raw: new Uint8Array(32).fill(9) }
    const dataDir = scratch()
    const wrapsPath = join(dataDir, 'wraps.json')
    const content = workspaceRunContent({
      wrapsPath,
      pinned: {
        primaryDeviceId: 'dev_main',
        keyId: primary.keyId,
        publicKey: primary.publicKey,
      },
      workspaceId: RUN_WORKSPACE,
      recipientKeyId: device.keyId,
      encryptionPrivateKey: identity.relaySecrets.encryptionPrivateKey,
    })
    // No wraps kept yet: nothing to seal with.
    expect(
      await content.sealField('m', 'prompt', 'hi').catch((error: RunError) => error.code)
    ).toBe('RUN_CONTENT_KEY_UNAVAILABLE')
    const wrap = await wrapContentKey({
      contentKey: workspaceKey,
      keyring,
      recipientKeyId: device.keyId,
      primary,
      now: new Date('2026-11-01T00:00:00.000Z'),
    })
    writeFileSync(wrapsPath, JSON.stringify({ wraps: [{ not: 'a wrap' }, wrap] }))
    const sealed = await content.sealField('m', 'prompt', 'reply with the word pong')
    expect(sealed.ckv).toBe(4)
    const opened = await importContentKey(4, workspaceKey.raw)
    expect(
      await openContent(
        opened,
        { workspaceId: RUN_WORKSPACE, messageId: 'm', field: 'prompt' },
        sealed
      )
    ).toBe('reply with the word pong')

    // A full turn: the host opens the prompt with the workspace key and seals its reply with it.
    const fake = host({ key: async () => opened })
    const outcome = await runLeadTurnOnce({
      session: {
        workspaceId: RUN_WORKSPACE,
        principalId: PRINCIPAL,
        content,
        lead: fake.lead as never,
      },
      prompt: 'reply with the word pong',
      sleep: async () => undefined,
    })
    expect(outcome).toMatchObject({ state: 'completed', reply: 'pong' })
    expect(fake.prompt()).toBe('reply with the word pong')
  })

  test('the command says it is a local check, needs a prompt, and needs serve running', async () => {
    const dataDir = scratch()
    const stdout: string[] = []
    const stderr: string[] = []
    const terminal: CliIo = {
      out: (line) => stdout.push(line),
      err: (line) => stderr.push(line),
      readLine: async () => null,
      readSecret: async () => null,
      environment: { ADEA_DATA_DIR: dataDir, ADEA_CLOUD_ORIGIN: 'http://localhost:3000' },
      entryDir: scratch(),
      openStore: () => createInMemoryVaultKeyStore(),
    }
    expect(await runCli(['help'], terminal)).toBe(0)
    expect(stdout.join('\n')).toContain('adea run "<prompt>"')
    expect(stdout.join('\n')).toContain('local check')
    expect(await runCli(['run'], terminal)).toBe(2)
    expect(await runCli(['run', 'hi', '--model', 'gpt-5'], terminal)).toBe(2)
    stderr.length = 0
    expect(await runCli(['run', 'reply with the word pong'], terminal)).toBe(1)
    expect(stderr).toEqual(['adea serve is not running: start it, then run the check again'])
    // A serve that records no host workspace yet (still starting, or older) is not guessed at.
    writeServeStatus(dataDir, {
      pid: process.pid,
      status: 'running',
      workspaceId: null,
      hostPort: 3210,
      startedAt: '2026-11-12T00:00:00.000Z',
      updatedAt: '2026-11-12T00:00:00.000Z',
    })
    stderr.length = 0
    expect(await runCli(['run', 'reply with the word pong'], terminal)).toBe(1)
    expect(stderr[0]).toContain('has not started a Pi host yet')
  })
})
