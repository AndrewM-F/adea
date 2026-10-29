// Adea's wiring onto the framework update system: which descriptor each channel
// reads, the trust root, the install tree the swap replaces, and how manager
// states reach the `desktop_update_*` snapshots. The update machinery itself is
// tested by the framework.
import { expect, test } from 'bun:test'
import releaseConfig from '../release-config.json'
import {
  createUpdater,
  discoveryNames,
  installTarget,
  updatePlatform,
  updateTrust,
} from '../shell/src/desktop-updates'

test('maps the hosts Adea ships to release platforms', () => {
  expect(updatePlatform('darwin', 'arm64')).toBe('macos-arm64')
  expect(updatePlatform('win32', 'x64')).toBe('windows-x64')
  expect(updatePlatform('linux', 'x64')).toBe('linux-x64')
  expect(updatePlatform('darwin', 'x64')).toBeNull()
  expect(updatePlatform('linux', 'arm64')).toBeNull()
})

test('replaces the .app bundle on macOS and the app directory elsewhere', () => {
  expect(installTarget('/Applications/Adea.app/Contents/Resources/app/bun', 'macos-arm64')).toBe(
    '/Applications/Adea.app'
  )
  expect(
    installTarget('/home/u/.local/share/dev.adea.desktop/stable/app/Resources/app/bun', 'linux-x64')
  ).toBe('/home/u/.local/share/dev.adea.desktop/stable/app')
})

test('every channel reads a configured, separately signed descriptor for its platform', () => {
  const release = { stable: 'stable', 'pre-release': 'daily', dev: 'dev' } as const
  for (const platform of ['macos-arm64', 'windows-x64', 'linux-x64'] as const) {
    const trust = updateTrust(platform)
    for (const [channel, name] of Object.entries(discoveryNames(platform))) {
      const descriptor = releaseConfig.descriptors[name as keyof typeof releaseConfig.descriptors]
      expect(descriptor).toMatchObject({
        channel: release[channel as keyof typeof release],
        platform: trust.platform,
        arch: trust.arch,
      })
      expect(releaseConfig.releaseAssets).toContain(name)
    }
  }
})

test('trusts only Adea releases signed by the configured key', () => {
  const trust = updateTrust('macos-arm64')
  expect(trust).toMatchObject({ appId: 'dev.adea.desktop', repository: 'adea-ai/adea' })
  expect([...trust.keys]).toEqual([
    ['adea-desktop-2026', 'oNz1xzur8JmPA/fv4m2FI/HWEhju372i/e21aiq0cDs='],
  ])
})

function fakeManager(initial: { phase: string; availableVersion?: string | null }) {
  let state = {
    phase: initial.phase,
    currentVersion: '2026.10.28',
    availableVersion: initial.availableVersion ?? null,
    error: null as string | null,
  }
  const calls: string[] = []
  return {
    calls,
    set(next: Partial<typeof state>) {
      state = { ...state, ...next }
    },
    manager: {
      status: () => state,
      readChannel: async () => 'dev' as const,
      saveChannel: async (channel: 'stable' | 'pre-release' | 'dev') => channel,
      check: async () => {
        calls.push('check')
        state = { ...state, phase: 'available', availableVersion: '2026.10.29' }
        return state
      },
      install: async (input: { approved: boolean; expectedVersion: string }) => {
        calls.push(`install:${input.expectedVersion}`)
        state = { ...state, phase: 'staged' }
        return state
      },
    },
  }
}

test('a status read while idle runs the one check; snapshots map manager phases', async () => {
  const fake = fakeManager({ phase: 'idle' })
  const updater = createUpdater({
    currentVersion: '2026.10.28',
    manager: fake.manager as never,
    restart: async () => {},
  })
  const [first, second] = await Promise.all([updater.status(), updater.status()])
  expect(fake.calls).toEqual(['check'])
  expect(first).toEqual(second)
  expect(first).toMatchObject({
    phase: 'available',
    current_version: '2026.10.28',
    available_version: '2026.10.29',
    github_url: 'https://github.com/adea-ai/adea/releases/tag/v2026.10.29',
    restart_required: false,
  })
  fake.set({ phase: 'staging' })
  expect(await updater.status()).toMatchObject({ phase: 'installing' })
})

test('an install needs approval and hands off to the helper only when asked to restart', async () => {
  const fake = fakeManager({ phase: 'available', availableVersion: '2026.10.29' })
  const restarted: string[] = []
  const updater = createUpdater({
    currentVersion: '2026.10.28',
    manager: fake.manager as never,
    restart: async (version) => {
      restarted.push(version)
    },
  })
  await expect(updater.install({ expectedVersion: '2026.10.29' })).rejects.toThrow('not approved')
  const staged = await updater.install({
    expectedVersion: '2026.10.29',
    approved: true,
    restart: false,
  })
  expect(staged).toMatchObject({ phase: 'installed', restart_required: true })
  expect(restarted).toEqual([])
  fake.set({ phase: 'available' })
  await updater.install({ expectedVersion: '2026.10.29', approved: true, restart: true })
  expect(restarted).toEqual(['2026.10.29'])
  expect(fake.calls).toEqual(['install:2026.10.29', 'install:2026.10.29'])
})

test('a build without a supported platform reports updates as unavailable', async () => {
  const updater = createUpdater({
    currentVersion: '0.109.0',
    manager: null,
    restart: async () => {},
  })
  expect(await updater.status()).toMatchObject({ phase: 'unavailable', current_version: '0.109.0' })
  expect(await updater.channel()).toBe('stable')
  expect(() => updater.saveChannel('dev')).toThrow('not available')
  expect(() => updater.saveChannel('beta')).toThrow('unknown update channel')
})
