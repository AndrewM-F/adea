// A quick relaunch on Windows waits for the previous WebView2 to release its profile
// (shell/src/webview2-profile-lock.ts), so the new window does not stay blank.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  bundleVersionInfo,
  isLockHeld,
  waitForWebView2Profile,
  waitForWebView2WindowReady,
  webView2ProfileLocks,
} from '../shell/src/webview2-profile-lock'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A bundle (bin/bun.exe + Resources/version.json) and a LOCALAPPDATA with one partition. */
function fixture(version: unknown = { identifier: 'dev.adea.desktop', channel: 'dev' }) {
  const root = mkdtempSync(join(tmpdir(), 'adea-wv2-'))
  roots.push(root)
  mkdirSync(join(root, 'app', 'bin'), { recursive: true })
  mkdirSync(join(root, 'app', 'Resources'), { recursive: true })
  writeFileSync(join(root, 'app', 'Resources', 'version.json'), JSON.stringify(version))
  const localAppData = join(root, 'localappdata')
  const profile = join(
    localAppData,
    'dev.adea.desktop',
    'dev',
    'WebView2',
    'Partitions',
    'default',
    'EBWebView'
  )
  mkdirSync(profile, { recursive: true })
  return {
    execPath: join(root, 'app', 'bin', 'bun.exe'),
    localAppData,
    lock: join(profile, 'lockfile'),
  }
}

describe('WebView2 profile wait', () => {
  test('reads the identifier and channel from the bundle, refusing path-like values', () => {
    expect(bundleVersionInfo(fixture().execPath)).toEqual({
      identifier: 'dev.adea.desktop',
      channel: 'dev',
    })
    expect(
      bundleVersionInfo(fixture({ identifier: '..', channel: 'dev' }).execPath)
    ).toBeUndefined()
    expect(
      bundleVersionInfo(fixture({ identifier: 'a\\b', channel: 'dev' }).execPath)
    ).toBeUndefined()
    expect(bundleVersionInfo(fixture({ channel: 'dev' }).execPath)).toBeUndefined()
    expect(bundleVersionInfo('/nowhere/bin/bun.exe')).toBeUndefined()
  })

  test('lists one lock per partition, and none when the app has no profile yet', () => {
    const { localAppData, lock } = fixture()
    expect(webView2ProfileLocks(localAppData, 'dev.adea.desktop', 'dev')).toEqual([lock])
    expect(webView2ProfileLocks(localAppData, 'dev.adea.desktop', 'stable')).toEqual([])
  })

  test('a missing lock or one that opens is free', () => {
    const { lock } = fixture()
    expect(isLockHeld(lock)).toBe(false)
    writeFileSync(lock, '')
    expect(isLockHeld(lock)).toBe(false)
  })

  test('does nothing off Windows or without a bundle identifier', async () => {
    const { execPath, localAppData } = fixture()
    const held = () => true
    expect(
      await waitForWebView2Profile({ platform: 'darwin', execPath, localAppData, held })
    ).toEqual({ outcome: 'skipped', waitedMs: 0 })
    expect(
      await waitForWebView2Profile({
        platform: 'win32',
        execPath: '/nowhere/bin/bun.exe',
        localAppData,
        held,
      })
    ).toEqual({ outcome: 'skipped', waitedMs: 0 })
  })

  test('waits while the previous browser holds the lock, then goes on', async () => {
    const { execPath, localAppData, lock } = fixture()
    let clock = 0
    let checks = 0
    const result = await waitForWebView2Profile({
      platform: 'win32',
      execPath,
      localAppData,
      held: (path) => {
        expect(path).toBe(lock)
        return ++checks <= 3
      },
      sleep: async (ms) => {
        clock += ms
      },
      now: () => clock,
    })
    expect(result).toEqual({ outcome: 'free', waitedMs: 300 })
  })

  test('the bounded profile check reports a timeout while the lock remains held', async () => {
    const { execPath, localAppData } = fixture()
    let clock = 0
    const result = await waitForWebView2Profile({
      platform: 'win32',
      execPath,
      localAppData,
      timeoutMs: 1000,
      held: () => true,
      sleep: async (ms) => {
        clock += ms
      },
      now: () => clock,
    })
    expect(result).toEqual({ outcome: 'timeout', waitedMs: 1000 })
  })
})

describe('WebView2 window startup recovery', () => {
  function recoveryFixture(releaseAt: number) {
    const { execPath, localAppData } = fixture()
    const reports: Awaited<ReturnType<typeof waitForWebView2Profile>>[] = []
    let clock = 0
    let confirmations = 0
    const wait: typeof waitForWebView2Profile = (options) =>
      waitForWebView2Profile({
        ...options,
        platform: 'win32',
        execPath,
        localAppData,
        held: () => clock < releaseAt,
        sleep: async (ms) => {
          clock += ms
        },
        now: () => clock,
      })
    const run = (retry: boolean) =>
      waitForWebView2WindowReady({
        wait,
        report: (result) => reports.push(result),
        confirmRetry: () => {
          confirmations += 1
          return retry
        },
      })
    return { run, reports, clock: () => clock, confirmations: () => confirmations }
  }

  test('waits past the initial bound instead of launching against a held profile', async () => {
    const setup = recoveryFixture(20_000)
    expect(await setup.run(false)).toBe(true)
    expect(setup.reports).toEqual([
      { outcome: 'timeout', waitedMs: 10_000 },
      { outcome: 'free', waitedMs: 10_000 },
    ])
    expect(setup.confirmations()).toBe(0)
  })

  test('cancelling after the additional wait prevents window creation', async () => {
    const setup = recoveryFixture(Infinity)
    expect(await setup.run(false)).toBe(false)
    expect(setup.reports.map((result) => result.outcome)).toEqual(['timeout', 'timeout'])
    expect(setup.clock()).toBe(60_000)
    expect(setup.confirmations()).toBe(1)
  })

  test('Retry repeats the check and permits launch only after the lock is free', async () => {
    const setup = recoveryFixture(60_500)
    expect(await setup.run(true)).toBe(true)
    expect(setup.reports).toEqual([
      { outcome: 'timeout', waitedMs: 10_000 },
      { outcome: 'timeout', waitedMs: 50_000 },
      { outcome: 'free', waitedMs: 500 },
    ])
    expect(setup.confirmations()).toBe(1)
  })
})
