// The Linux vault key store against a REAL Secret Service: gnome-keyring on a private session bus
// with its own data directory, so nothing touches a person's keyring. The key must be created in
// the keyring, found again by a later process, and never replaced: with no keyring to answer, the
// boot degrades and fails closed instead of generating a key it could lose. The injected-port unit
// tests in boot-credential-store.test.ts cover the decision; this covers the real backend.
// Skipped where dbus-run-session or gnome-keyring-daemon is not installed (it is, on the cloud
// runner: `apt-get install gnome-keyring dbus`).
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createSecretToolStore, openCliSecretStore } from '../shell/src/cli/secret-store'
import { createPlatformKeychainPort } from '../shell/src/desktop-auth-store'
import { createSecretServiceVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { loadPiDeviceSeed } from '../shell/src/pi-device/identity'

const haveKeyring =
  process.platform === 'linux' &&
  Bun.which('dbus-run-session') !== null &&
  Bun.which('gnome-keyring-daemon') !== null

const boot = new URL('../shell/src/bun/boot-credential-store.ts', import.meta.url).pathname
const probe = `
import { createHash } from 'node:crypto'
import { resolveBootCredentialStore } from ${JSON.stringify(boot)}
const resolved = await resolveBootCredentialStore({ runtimeVersion: Bun.version })
let digest = null, seed = null, thrown = null
const fingerprint = (key) => (key ? createHash('sha256').update(key).digest('hex').slice(0, 16) : 'absent')
try {
  digest = fingerprint(resolved.store.get('com.adea.desktop.dev-runtime', 'master-key-v1'))
  seed = fingerprint(resolved.store.get('com.adea.desktop.pi-device', 'node-seed-v1'))
} catch (error) { thrown = error.code }
console.log(JSON.stringify({ degraded: resolved.degraded, reason: resolved.reason, problem: resolved.problem, digest, seed, thrown }))
`

const relayPin = new URL('../shell/src/pi-device/relay-pin.ts', import.meta.url).pathname
// One app start that pairs with a hosted workspace: pins the presented primary, or says why not.
const pinProbe = `
import { resolveBootCredentialStore } from ${JSON.stringify(boot)}
import { pinRelayPrimary } from ${JSON.stringify(relayPin)}
const resolved = await resolveBootCredentialStore({ runtimeVersion: Bun.version })
const key = process.argv[2]
const pairing = {
  runtimeNodeId: 'rn_this', runtimeNodeRefId: 'rnr_this', assertionIssuer: 'issuer', keyId: 'kid',
  controlPlaneWorkspaceId: '00000000-0000-4000-8000-000000000001',
  relay: { principalId: 'prn_1', primaryDeviceId: 'rnr_primary', primarySigningPublicKey: key },
}
let pinned = null
try { pinRelayPrimary(resolved.store, pairing); pinned = 'ok' } catch (error) { pinned = error.message }
console.log(JSON.stringify({ degraded: resolved.degraded, pinned }))
`

function filesUnder(directory: string): string[] {
  if (!existsSync(directory)) return []
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name)
    return statSync(path).isDirectory() ? filesUnder(path) : [path]
  })
}

// A session bus with no service files: a desktop session where no keyring program is installed.
const EMPTY_BUS = `<busconfig><type>session</type><listen>unix:tmpdir=/tmp</listen><auth>EXTERNAL</auth><policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>`

function inSession(script: string, home: string, unlocked: boolean, bus: boolean | 'empty' = true) {
  const setup = unlocked
    ? 'eval "$(printf test-password | gnome-keyring-daemon --unlock --components=secrets 2>/dev/null)"'
    : 'true'
  const busConfig = join(home, 'empty-bus.conf')
  if (bus === 'empty') writeFileSync(busConfig, EMPTY_BUS)
  const run =
    bus === 'empty'
      ? `dbus-run-session --config-file=${busConfig} -- bash -c '${script}'`
      : bus
        ? `dbus-run-session -- bash -c '${setup}; ${script}'`
        : `bash -c '${script}'`
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    XDG_DATA_HOME: join(home, 'data'),
    XDG_RUNTIME_DIR: join(home, 'run'),
  }
  const result = spawnSync('bash', ['-c', run], { env, encoding: 'utf8', timeout: 60_000 })
  return result.stdout
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

// What gnome-keyring does (seen on a real one, below): a read of a locked keyring whose prompt is
// closed answers "absent", and a write asks again.
describe('a locked keyring', () => {
  const VAULT = 'com.adea.desktop.dev-runtime'
  const vaultSlot = [VAULT, 'master-key-v1'] as const
  function keyring() {
    const items = new Map<string, string>()
    const state = { locked: false, acceptsPrompt: true, items }
    const unlock = () => {
      if (state.locked && !state.acceptsPrompt)
        throw new Error('Cannot create an item in a locked collection')
      state.locked = false
    }
    return Object.assign(state, {
      secrets: {
        get: async ({ service, name }: { service: string; name: string }) =>
          state.locked ? null : (items.get(`${service}/${name}`) ?? null),
        set: async (item: { service: string; name: string; value: string }) => {
          unlock()
          items.set(`${item.service}/${item.name}`, item.value)
        },
        delete: async ({ service, name }: { service: string; name: string }) =>
          items.delete(`${service}/${name}`),
      },
    })
  }

  test('closing the first prompt and accepting the second never replaces the vault key', async () => {
    const ring = keyring()
    const { secrets } = ring
    const key = (await createSecretServiceVaultKeyStore({ secrets })).get(...vaultSlot)!
    expect([...ring.items.keys()]).toEqual([vaultSlot.join('/')])
    ring.locked = true
    ring.acceptsPrompt = false
    await expect(createSecretServiceVaultKeyStore({ secrets })).rejects.toMatchObject({
      problem: 'keyring_locked',
    })
    ring.acceptsPrompt = true
    const again = await createSecretServiceVaultKeyStore({ secrets })
    expect(again.get(...vaultSlot)).toEqual(key)
    // Nothing but the key is left in the keyring.
    expect([...ring.items.keys()]).toEqual([vaultSlot.join('/')])
  })

  test.skipIf(process.platform === 'darwin')(
    'a start that found it locked takes nothing it holds for missing',
    async () => {
      const port = await createPlatformKeychainPort({
        service: 'com.adea.test.locked',
        keyringProblem: 'keyring_locked',
      })
      expect(port.problem).toBe('keyring_locked')
      expect(() => port.get('user-session')).toThrow()
      expect(() => port.set('user-session', 'x')).toThrow()
    }
  )

  test('the CLI reads a secret a search still lists as locked, not as absent', () => {
    const listing = '[/1]\nlabel = Adea\nschema = org.freedesktop.Secret.Generic\n'
    const store = createSecretToolStore((args) =>
      args[0] === 'search'
        ? {
            status: 0,
            stdout: listing,
            stderr: 'secret-tool: Cannot get secret of a locked object',
          }
        : { status: args[0] === 'lookup' ? 1 : 0, stdout: '', stderr: '' }
    )
    expect(() => store.get('svc', 'acct')).toThrow(/keyring is locked/)
    expect(() => loadPiDeviceSeed(store)).toThrow(/keyring is locked/)
  })

  test('two commands that both find no seed keep the first one', () => {
    const directory = mkdtempSync(join(tmpdir(), 'adea-first-seed-'))
    try {
      let stored = ''
      let other: Buffer | undefined
      const open = (beforeAnswer: () => void) =>
        openCliSecretStore({
          kind: 'keychain',
          dataDir: directory,
          platform: 'linux',
          secretTool: (args, input) => {
            const seed = args.includes('node-seed-v1')
            if (args[0] === 'store') stored = input!
            if (args[0] !== 'lookup') return { status: 0, stdout: '', stderr: '' }
            if (!seed) return { status: 1, stdout: '', stderr: '' }
            const answer = stored
            beforeAnswer()
            return { status: answer ? 0 : 1, stdout: answer, stderr: '' }
          },
        })
      const seed = loadPiDeviceSeed(
        open(() => {
          other ??= loadPiDeviceSeed(open(() => undefined))
        })
      )
      expect(seed).toEqual(other!)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

const haveSecretTool = Bun.which('secret-tool') !== null && Bun.which('gdbus') !== null

describe.skipIf(!haveKeyring)('the Linux vault key in a real Secret Service', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'adea-keyring-'))
  Bun.spawnSync(['mkdir', '-p', join(scratch, 'run')])
  Bun.spawnSync(['chmod', '700', join(scratch, 'run')])
  const probeFile = join(scratch, 'probe.ts')
  writeFileSync(probeFile, probe)
  const script = `${process.execPath} ${probeFile}`

  test('the key is created in the keyring and the next start finds the same one', () => {
    const [first, second] = inSession(`${script}; ${script}`, scratch, true)
    expect(first).toMatchObject({ degraded: false, reason: null, thrown: null })
    expect(first!.digest).toMatch(/^[0-9a-f]{16}$/)
    // The device seed (the local agent's identity) is kept in the same keyring, and is a different key.
    expect(first!.seed).toMatch(/^[0-9a-f]{16}$/)
    expect(first!.seed).not.toBe(first!.digest)
    expect(second).toEqual(first!)
  })

  test('pairs with a hosted workspace, and the next start trusts only the same primary', () => {
    const pinFile = join(scratch, 'pin-probe.ts')
    writeFileSync(pinFile, pinProbe)
    const pin = (key: string) => `${process.execPath} ${pinFile} ${key}`
    const results = inSession(
      `${pin('A'.repeat(43))}; ${pin('A'.repeat(43))}; ${pin('B'.repeat(43))}`,
      scratch,
      true
    )
    expect(results).toEqual([
      { degraded: false, pinned: 'ok' },
      { degraded: false, pinned: 'ok' },
      { degraded: false, pinned: 'PI_DEVICE_RELAY_PRIMARY_CHANGED' },
    ])
  })

  test.skipIf(!haveSecretTool)('a locked keyring is refused by the app and the CLI alike', () => {
    const cliFile = join(scratch, 'cli-probe.ts')
    writeFileSync(
      cliFile,
      `import { openCliSecretStore } from ${JSON.stringify(join(import.meta.dir, '../shell/src/cli/secret-store.ts'))}
      try {
        const value = openCliSecretStore({ kind: 'keychain', dataDir: process.env.HOME }).get('com.adea.desktop.pi-device', 'node-seed-v1')
        console.log(JSON.stringify({ found: value !== undefined }))
      } catch (error) { console.log(JSON.stringify({ refused: error.message })) }`
    )
    const cli = `${process.execPath} ${cliFile}`
    const lock =
      'gdbus call --session -d org.freedesktop.secrets -o /org/freedesktop/secrets -m org.freedesktop.Secret.Service.Lock "[\\"/org/freedesktop/secrets/collection/login\\"]" >/dev/null'
    const [first, found, app, refused] = inSession(
      `${script}; ${cli}; ${lock}; ${script}; ${cli}`,
      scratch,
      true
    )
    expect(first).toMatchObject({ degraded: false })
    expect(found).toEqual({ found: true })
    expect(app).toMatchObject({ degraded: true, problem: 'keyring_locked', digest: null })
    expect(refused!.refused).toMatch(/keyring is locked/)
  })

  test('with no keyring to answer, the boot degrades and fails closed, writing nothing', () => {
    const empty = mkdtempSync(join(tmpdir(), 'adea-nokeyring-'))
    Bun.spawnSync(['mkdir', '-p', join(empty, 'run')])
    Bun.spawnSync(['chmod', '700', join(empty, 'run')])
    try {
      const [result] = inSession(script, empty, false)
      expect(result).toEqual({
        degraded: true,
        reason: 'the OS credential store is unavailable',
        problem: 'keyring_locked',
        digest: null,
        seed: null,
        thrown: 'auth_required',
      })
      // No plaintext fallback: nothing was written under the data directory, only keyring folders.
      expect(filesUnder(join(empty, 'data'))).toEqual([])
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  })

  test('with no session bus at all, the boot degrades and fails closed', () => {
    const [result] = inSession(script, scratch, false, false)
    expect(result).toMatchObject({
      degraded: true,
      problem: 'no_session_bus',
      digest: null,
      thrown: 'auth_required',
    })
  })

  test('with a session bus but no keyring program, the problem is named', () => {
    const [result] = inSession(script, scratch, false, 'empty')
    expect(result).toMatchObject({
      degraded: true,
      problem: 'no_secret_service',
      thrown: 'auth_required',
    })
  })

  test('cleanup', () => rmSync(scratch, { recursive: true, force: true }))
})
