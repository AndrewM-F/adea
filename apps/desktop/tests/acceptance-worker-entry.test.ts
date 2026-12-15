import { describe, expect, test } from 'bun:test'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acceptanceEntryFrom, writeAcceptanceEntry } from '../shell/scripts/acceptance-entry.ts'
import { createAcceptancePorts } from '../shell/src/acceptance/ports'
import {
  acceptanceDevCommandAllowed,
  createAcceptanceInvoke,
} from '../shell/src/acceptance/command-surface'
import {
  assertNativeImage,
  resolveAcceptanceNativeLibrary,
  waitForNativeState,
} from '../shell/src/acceptance/native-guard'

const shell = join(import.meta.dir, '../shell')
const source = readFileSync(join(shell, 'src/bun/index.ts'), 'utf8')
const identity = {
  root: '/owned/adea-acceptance-synthetic-profile',
  profile: 'synthetic-profile',
  view: 42,
}
type Snapshot = {
  ready: number
  root: string | null
  wk: number
  profile: string | null
  view: number
}
function sequence(values: (Snapshot | null)[]) {
  let now = 0
  let closed = 0
  let count = 0
  return {
    port: {
      read() {
        return values[Math.min(count++, values.length - 1)]!
      },
      close() {
        closed++
      },
    },
    clock: {
      now: () => now,
      async wait() {
        now += 5_000
      },
    },
    closed: () => closed,
  }
}
const pending: Snapshot = { ready: 0, root: null, wk: 0, profile: null, view: 0 }
const nativeReady: Snapshot = { ready: 1, root: identity.root, wk: 0, profile: null, view: 0 }
const wkReady: Snapshot = { ...nativeReady, wk: 1, profile: identity.profile, view: identity.view }

describe('acceptance-only worker entry', () => {
  test('composes the actual pinned worker with explicit non-OS ports', () => {
    const generated = acceptanceEntryFrom(source)
    expect(generated).toContain('authKeychain: acceptancePorts.authKeychain')
    expect(generated).toContain('store: acceptancePorts.vault')
    expect(generated).not.toContain('await resolveBootCredentialStore({')
    expect(generated).not.toContain('messagingSecrets:')
    expect(generated).not.toContain('createSystemKeychainPort')
    expect(generated).toContain('await requireNativeAcceptanceWKStore(view.id)')
    expect(generated).toContain('const invoke = createAcceptanceInvoke(invokeProduction)')
    expect(generated).toContain(
      'acceptanceCloudProxyRequest(forwarded, CLOUD_ORIGIN, SHELL_ORIGIN)'
    )
    expect(generated).not.toMatch(/[^.\w]proxyCloudRequest\(/)
    expect(generated.match(/!acceptanceDevCommandAllowed\(command\)/g)).toHaveLength(2)
  })

  test('refuses source drift and does not alter the ordinary worker or release configuration', () => {
    expect(() => acceptanceEntryFrom(source + '\n')).toThrow('source digest mismatch')
    expect(source).toContain(
      'await resolveBootCredentialStore({\n  runtimeVersion: Bun.version,\n})'
    )
    expect(source).not.toContain('acceptancePorts.authKeychain')
    expect(source).not.toContain('createAcceptanceInvoke')
    expect(source).not.toContain('acceptanceDevCommandAllowed')
    expect(readFileSync(join(shell, 'electrobun.config.ts'), 'utf8')).not.toContain(
      'acceptance.generated.ts'
    )
    expect(readFileSync(join(shell, 'acceptance-electrobun.config.ts'), 'utf8')).toContain(
      'src/bun/acceptance.generated.ts'
    )
  })

  test('writes only exclusive entries and gates the dynamic shell import on native readiness', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-acceptance-entry-'))
    try {
      mkdirSync(join(root, 'src/bun'), { recursive: true })
      writeFileSync(join(root, 'src/bun/index.ts'), source)
      const { bootstrap, worker } = writeAcceptanceEntry(root)
      expect(readFileSync(worker, 'utf8')).toBe(acceptanceEntryFrom(source))
      const entry = readFileSync(bootstrap, 'utf8')
      expect(entry.indexOf('await requireNativeAcceptanceCapability()')).toBeLessThan(
        entry.indexOf("await import('./acceptance-worker.generated')")
      )
      expect(() => writeAcceptanceEntry(root)).toThrow()
      expect(readFileSync(join(root, 'src/bun/index.ts'), 'utf8')).toBe(source)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('refuses update status on mount and privileged commands without invoking production', async () => {
    const calls: string[] = []
    const invoke = createAcceptanceInvoke(async (command) => {
      calls.push(command)
      return { ok: true, value: 'synthetic version' }
    })
    for (const command of [
      'desktop_update_status',
      'desktop_update_check',
      'desktop_update_install',
      'desktop_update_channel',
      'desktop_update_channel_save',
      'desktop_auth_start',
      'desktop_auth_attempt_load',
      'desktop_auth_take_callback',
      'desktop_user_session_load',
      'desktop_user_session_save',
      'desktop_user_session_clear',
      'desktop_identity_bind',
      'relay_device_pending_enrollment',
      'relay_device_retry_enrollment',
      'desktop_temporary_workspace_save',
      'shell_open_external',
      'cortana_add_on_review',
      'cortana_add_on_install',
      'cortana_add_on_update',
      'desktop_file_stream_open',
      'desktop_folder_pick',
      'dev.files.openExternal',
      'unknown_future_command',
    ]) {
      expect(await invoke(command)).toEqual({
        ok: false,
        error: 'command unavailable in installed acceptance',
      })
    }
    expect(calls).toEqual([])
    expect(await invoke('adea_app_version')).toEqual({ ok: true, value: 'synthetic version' })
    expect(calls).toEqual(['adea_app_version'])
    expect(acceptanceDevCommandAllowed({ operation: 'dev.project.clone' })).toBe(false)
    expect(acceptanceDevCommandAllowed({ operation: 'dev.browser.navigate' })).toBe(false)
  })

  test('fresh auth ports are isolated and the vault fails closed', () => {
    const first = createAcceptancePorts()
    const second = createAcceptancePorts()
    first.authKeychain.set('canary', 'synthetic')
    expect(second.authKeychain.get('canary')).toBeUndefined()
    expect(() => first.vault.get('service', 'account')).toThrow(
      'the OS credential store is unavailable'
    )
  })
})

describe('native acknowledgement barrier', () => {
  test('accepts the launcher working directory only when it names the expected native image', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'adea-native-resolution-')))
    try {
      const executableDir = join(root, 'macos')
      const otherDir = join(root, 'other')
      mkdirSync(executableDir)
      mkdirSync(otherDir)
      const library = join(executableDir, 'libNativeWrapper.dylib')
      const candidate = join(otherDir, 'libNativeWrapper.dylib')
      const executable = join(executableDir, 'bun')
      writeFileSync(library, 'owned')
      expect(resolveAcceptanceNativeLibrary(executableDir, executable)).toBe(library)
      expect(resolveAcceptanceNativeLibrary(otherDir, executable)).toBe(library)

      writeFileSync(candidate, 'foreign')
      expect(() => resolveAcceptanceNativeLibrary(otherDir, executable)).toThrow('ambiguous')
      expect(() =>
        resolveAcceptanceNativeLibrary(executableDir, executable, join(otherDir, 'bun'))
      ).toThrow('ambiguous')
      unlinkSync(candidate)
      symlinkSync(library, candidate)
      expect(() => resolveAcceptanceNativeLibrary(otherDir, executable)).toThrow('ambiguous')
      unlinkSync(candidate)
      linkSync(library, candidate)
      expect(() => resolveAcceptanceNativeLibrary(otherDir, executable)).toThrow('ambiguous')
      unlinkSync(candidate)
      expect(() =>
        resolveAcceptanceNativeLibrary(otherDir, executable, join(otherDir, 'bun'))
      ).toThrow('not an SDK candidate')
      unlinkSync(library)
      symlinkSync(join(root, 'missing'), library)
      expect(() => resolveAcceptanceNativeLibrary(executableDir, executable)).toThrow('invalid')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('rejects wrong ABI, process and image identities', () => {
    const expected = { pid: 42, path: '/owned/libNativeWrapper.dylib' }
    // ABI 2 is the native-only layout; an ABI 1 (CEF root) library is refused.
    expect(() => assertNativeImage({ ...expected, abi: 2 }, expected)).not.toThrow()
    expect(() => assertNativeImage({ ...expected, abi: 1 }, expected)).toThrow('identity mismatch')
    expect(() => assertNativeImage({ ...expected, pid: 43, abi: 2 }, expected)).toThrow(
      'identity mismatch'
    )
    expect(() =>
      assertNativeImage({ ...expected, path: '/other/libNativeWrapper.dylib', abi: 2 }, expected)
    ).toThrow('identity mismatch')
    expect(() => assertNativeImage({ ...expected, path: null, abi: 2 }, expected)).toThrow(
      'identity mismatch'
    )
  })

  test('waits for the native ready and WK phases and closes each handle', async () => {
    const ready = sequence([null, pending, nativeReady])
    await expect(
      waitForNativeState(ready.port, identity, 'ready', ready.clock)
    ).resolves.toBeUndefined()
    expect(ready.closed()).toBe(1)
    const wk = sequence([pending, nativeReady, wkReady])
    await expect(waitForNativeState(wk.port, identity, 'wk', wk.clock)).resolves.toBeUndefined()
    expect(wk.closed()).toBe(1)
  })

  test('rejects wrong roots, wrong stores, impossible states and absent acknowledgements', async () => {
    for (const snapshot of [
      { ...nativeReady, root: '/foreign/adea-acceptance-synthetic-profile' },
      // The retired CEF layout's root is refused too.
      { ...nativeReady, root: `${identity.root}/cef` },
      { ...wkReady, profile: 'foreign' },
      { ...pending, wk: 1 },
      { ...pending, root: identity.root },
      { ...nativeReady, profile: identity.profile, view: identity.view },
      { ...pending, ready: -1 },
    ]) {
      const fixture = sequence([snapshot])
      await expect(
        waitForNativeState(fixture.port, identity, 'wk', fixture.clock)
      ).rejects.toThrow()
      expect(fixture.closed()).toBe(1)
    }
    const missing = sequence([pending])
    await expect(
      waitForNativeState(missing.port, identity, 'ready', missing.clock)
    ).rejects.toThrow('timed out')
    expect(missing.closed()).toBe(1)
  })
})
