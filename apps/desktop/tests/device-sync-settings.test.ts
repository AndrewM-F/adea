// Settings › Device sync, shell side (adea-ai/adea#1867): the choice is off by default and
// persisted; turning it on or off and picking a folder reconcile the Pi device manager; status
// reads the running engine's state, conflict count and storage (cached); the renderer never names
// a path. Runs without the sync engine, which only loads once a folder is configured.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, parse } from 'node:path'

import { whileUnreadable } from './fs-faults'
import { createCommandSurface } from '../shell/src/commands'
import {
  createDeviceSyncSettings,
  displaySyncFolder,
  readDeviceSyncSetting,
  revealFolderInFileManager,
} from '../shell/src/device-sync-settings'
import type { PiDeviceSyncHandle, PiSyncStatus } from '../shell/src/pi-device/sync/surface'

const HOME = '/Users/me'
// The shell creates the folder before revealing it, so the harness home must be writable.
const HOME_DIR = mkdtempSync(join(tmpdir(), 'adea-device-sync-home-'))

function harness(overrides: Partial<Parameters<typeof createDeviceSyncSettings>[0]> = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'adea-device-sync-'))
  const calls: string[] = []
  let engine: PiSyncStatus = { state: 'synced', conflicts: 0, lastSyncedAt: '2026-10-31T12:00:00Z' }
  let usageReads = 0
  let clock = 0
  let running: Readonly<{ root: string; handle: PiDeviceSyncHandle }> | undefined
  const settings = createDeviceSyncSettings({
    stateDir,
    home: HOME_DIR,
    now: () => clock,
    // The manager: a reconcile starts or stops the engine to match the saved choice.
    reconcile: async () => {
      calls.push('reconcile')
      const target = settings.target()
      running = target
        ? {
            root: target.root,
            handle: {
              stop: () => calls.push('stop'),
              status: () => engine,
              usage: async () => {
                usageReads += 1
                return { usedBytes: 2_400_000_000, quotaBytes: 10_000_000_000 }
              },
              syncNow: async () => {
                calls.push('syncNow')
                return engine
              },
            },
          }
        : undefined
    },
    running: () => running,
    pickFolder: async (request) => {
      calls.push(`pick:${request.startingFolder}`)
      return [`${HOME_DIR}/Documents/Shared`]
    },
    reveal: async (path) => {
      calls.push(`reveal:${path}`)
    },
    ...overrides,
  })
  const invoke = createCommandSurface(join(stateDir, 'data'), { deviceSync: settings })
  return {
    stateDir,
    settings,
    invoke,
    calls,
    setEngine: (next: PiSyncStatus) => {
      engine = next
    },
    usageReads: () => usageReads,
    advance: (ms: number) => {
      clock += ms
    },
    cleanup: () => rmSync(stateDir, { force: true, recursive: true }),
  }
}

describe('device sync settings in the shell', () => {
  test('is off by default with the default folder, and starts nothing', async () => {
    const h = harness()
    try {
      expect(readDeviceSyncSetting(h.stateDir)).toEqual({ enabled: false })
      expect(h.settings.target()).toBeUndefined()
      expect(await h.invoke('device_sync_status')).toEqual({
        ok: true,
        value: { enabled: false, folder: '~/Adea/Synced', state: 'off', conflicts: 0 },
      })
      expect(h.calls).toEqual([])
    } finally {
      h.cleanup()
    }
  })

  test('a choice that cannot be read is not replaced, and a damaged one is kept aside', async () => {
    const h = harness()
    try {
      const path = join(h.stateDir, 'device-sync.json')
      const chosen = JSON.stringify({ enabled: true, root: '/Users/me/Shared' })
      writeFileSync(path, chosen)
      expect(
        await whileUnreadable(path, () => h.invoke('device_sync_set_enabled', { enabled: true }))
      ).toMatchObject({ ok: false })
      expect(readFileSync(path, 'utf8')).toBe(chosen)
      expect(readDeviceSyncSetting(h.stateDir)).toEqual({ enabled: true, root: '/Users/me/Shared' })

      writeFileSync(path, chosen.slice(0, -4))
      expect(await h.invoke('device_sync_set_enabled', { enabled: false })).toMatchObject({
        ok: true,
      })
      const aside = readdirSync(h.stateDir).find((name) => name.includes('.corrupt-'))
      expect(readFileSync(join(h.stateDir, aside!), 'utf8')).toBe(chosen.slice(0, -4))
    } finally {
      h.cleanup()
    }
  })

  test('what a newer version keeps beside the choice stays', async () => {
    const h = harness()
    try {
      const path = join(h.stateDir, 'device-sync.json')
      writeFileSync(path, JSON.stringify({ enabled: false, later: ['x'] }))
      await h.invoke('device_sync_set_enabled', { enabled: true })
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ enabled: true, later: ['x'] })
    } finally {
      h.cleanup()
    }
  })

  test('turning sync on persists, reconciles and reports the engine with storage', async () => {
    const h = harness()
    try {
      const on = await h.invoke('device_sync_set_enabled', { enabled: true })
      expect(on).toEqual({
        ok: true,
        value: {
          enabled: true,
          folder: '~/Adea/Synced',
          state: 'synced',
          conflicts: 0,
          lastSyncedAt: '2026-10-31T12:00:00Z',
          usage: { usedBytes: 2_400_000_000, quotaBytes: 10_000_000_000 },
        },
      })
      expect(h.calls).toEqual(['reconcile'])
      expect(JSON.parse(readFileSync(join(h.stateDir, 'device-sync.json'), 'utf8'))).toEqual({
        enabled: true,
      })
      expect(h.settings.target()).toEqual({ root: `${HOME_DIR}/Adea/Synced` })

      // Storage is a network call: re-read at most once a minute.
      h.setEngine({ state: 'synced', conflicts: 2 })
      expect(await h.invoke('device_sync_status')).toMatchObject({
        value: { state: 'synced', conflicts: 2 },
      })
      expect(h.usageReads()).toBe(1)
      h.advance(61_000)
      await h.invoke('device_sync_status')
      expect(h.usageReads()).toBe(2)

      const off = await h.invoke('device_sync_set_enabled', { enabled: false })
      expect(off).toEqual({
        ok: true,
        value: { enabled: false, folder: '~/Adea/Synced', state: 'off', conflicts: 0 },
      })
      expect(h.settings.target()).toBeUndefined()
      expect(await h.invoke('device_sync_set_enabled', { enabled: 'yes' })).toEqual({
        ok: false,
        error: 'invalid device sync setting',
      })
    } finally {
      h.cleanup()
    }
  })

  test('on but not running (signed out, no workspace here) reads as unavailable', async () => {
    const h = harness({ reconcile: async () => undefined })
    try {
      expect(await h.invoke('device_sync_set_enabled', { enabled: true })).toMatchObject({
        value: { enabled: true, state: 'unavailable' },
      })
    } finally {
      h.cleanup()
    }
  })

  test('the shell picks, keeps and reveals the folder; the renderer never names one', async () => {
    const h = harness()
    try {
      await h.invoke('device_sync_set_enabled', { enabled: true })
      const picked = await h.invoke('device_sync_choose_folder', {
        root: '/etc',
      })
      expect(picked).toMatchObject({ ok: true, value: { folder: '~/Documents/Shared' } })
      expect(h.calls).toEqual(['reconcile', `pick:${HOME_DIR}/Adea/Synced`, 'reconcile'])
      expect(h.settings.target()).toEqual({ root: `${HOME_DIR}/Documents/Shared` })
      expect(await h.invoke('device_sync_reveal', { path: '/etc' })).toEqual({
        ok: true,
        value: null,
      })
      expect(h.calls.at(-1)).toBe(`reveal:${HOME_DIR}/Documents/Shared`)
      expect(await h.invoke('device_sync_now')).toMatchObject({ ok: true })
      expect(h.calls.at(-1)).toBe('syncNow')
    } finally {
      h.cleanup()
    }
  })

  test('the folder it already syncs, chosen again, is filled again if it is missing', async () => {
    let again = 0
    const root = `${HOME_DIR}/Adea/Synced`
    const h = harness({
      pickFolder: async () => [root],
      running: () => ({
        root,
        handle: {
          stop: () => undefined,
          status: () => ({ state: 'folder_missing', conflicts: 0 }),
          chooseAgain: () => void (again += 1),
        },
      }),
    })
    try {
      await h.invoke('device_sync_set_enabled', { enabled: true })
      expect(await h.invoke('device_sync_choose_folder')).toMatchObject({
        ok: true,
        value: { state: 'folder_missing' },
      })
      expect(again).toBe(1)
    } finally {
      h.cleanup()
    }
  })

  test('a cancelled pick changes nothing', async () => {
    const h = harness({ pickFolder: async () => [] })
    try {
      expect(await h.invoke('device_sync_choose_folder')).toMatchObject({
        ok: true,
        value: { folder: '~/Adea/Synced' },
      })
      expect(h.calls).toEqual([])
    } finally {
      h.cleanup()
    }
  })

  test('the home folder, a folder above it and the folder ADEA keeps its state in are refused', async () => {
    const data = mkdtempSync(join(tmpdir(), 'adea-device-sync-data-'))
    const stateDir = join(data, 'desktop-state')
    try {
      for (const picked of [HOME_DIR, dirname(HOME_DIR), parse(HOME_DIR).root, data, stateDir]) {
        const h = harness({ stateDir, pickFolder: async () => [picked] })
        try {
          expect(await h.invoke('device_sync_choose_folder')).toEqual({
            ok: false,
            error: 'device_sync_folder_refused',
          })
          // The folder it had stays, and nothing starts over.
          expect(readDeviceSyncSetting(stateDir)).toEqual({ enabled: false })
          expect(h.calls).toEqual([])
        } finally {
          h.cleanup()
        }
      }
    } finally {
      rmSync(data, { force: true, recursive: true })
    }
  })

  test('a malformed saved file reads as off; a relative folder is ignored', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-device-sync-'))
    try {
      writeFileSync(join(dir, 'device-sync.json'), '{"enabled":"true","root":"relative/path"}')
      expect(readDeviceSyncSetting(dir)).toEqual({ enabled: false })
    } finally {
      rmSync(dir, { force: true, recursive: true })
    }
  })

  test('Synced items are read by the shell, and the renderer only names an item by id', async () => {
    const opened: string[] = []
    const snapshot = {
      items: [
        {
          id: 'sen_1',
          kind: 'files',
          name: 'plan.md',
          size: 3,
          modifiedAt: '2026-11-01T09:00:00.000Z',
          authorKeyId: 'dpk_a',
          conflict: false,
        },
      ],
      waitingForKey: false,
      rejected: 0,
      lastWrite: {},
      authors: {},
    }
    const library = {
      refresh: async () => snapshot,
      open: async (item: { id: string }) => {
        opened.push(item.id)
        return item.id === 'img'
          ? { kind: 'image', contentType: 'image/png', bytes: new Uint8Array([1, 2]) }
          : { kind: 'text', text: 'hello', truncated: false }
      },
      download: async (item: { id: string }) => {
        opened.push(`download:${item.id}`)
        return new Uint8Array([3, 4, 5])
      },
    }
    const h = harness({
      reconcile: async () => undefined,
      running: () => ({
        root: `${HOME_DIR}/Adea/Synced`,
        handle: { stop: () => undefined, synced: () => library as never },
      }),
    })
    try {
      // Sync off: nothing is read, and the renderer is told why.
      expect(await h.invoke('device_sync_synced_refresh')).toEqual({
        ok: true,
        value: { available: false, reason: 'off' },
      })
      expect(await h.invoke('device_sync_synced_open', { id: 'sen_1' })).toEqual({
        ok: false,
        error: 'device_sync_off',
      })
      await h.invoke('device_sync_set_enabled', { enabled: true })
      expect(await h.invoke('device_sync_synced_refresh')).toEqual({
        ok: true,
        value: { available: true, snapshot },
      })
      expect(await h.invoke('device_sync_synced_open', { id: 'sen_1' })).toEqual({
        ok: true,
        value: { kind: 'text', text: 'hello', truncated: false },
      })
      expect(await h.invoke('device_sync_synced_open', { id: 'img' })).toEqual({
        ok: true,
        value: { kind: 'image', contentType: 'image/png', bytes: 'AQI=' },
      })
      expect(await h.invoke('device_sync_synced_download', { id: 'sen_1' })).toEqual({
        ok: true,
        value: { bytes: 'AwQF' },
      })
      expect(opened).toEqual(['sen_1', 'img', 'download:sen_1'])
      // Only a plain id is accepted: no path, no object, no empty value.
      for (const bad of [undefined, {}, { id: '' }, { id: 7 }, { id: 'x'.repeat(201) }])
        expect(await h.invoke('device_sync_synced_open', bad as never)).toEqual({
          ok: false,
          error: 'invalid synced item',
        })
    } finally {
      h.cleanup()
    }
  })

  test('a machine whose sync engine has not started yet says so', async () => {
    const h = harness({ reconcile: async () => undefined, running: () => undefined })
    try {
      await h.invoke('device_sync_set_enabled', { enabled: true })
      expect(await h.invoke('device_sync_synced_refresh')).toEqual({
        ok: true,
        value: { available: false, reason: 'starting' },
      })
      expect(await h.invoke('device_sync_synced_download', { id: 'sen_1' })).toEqual({
        ok: false,
        error: 'device_sync_starting',
      })
    } finally {
      h.cleanup()
    }
  })

  test('opens the folder with the opener of each platform, and only a real failure is one', async () => {
    const opened: Array<{ command: string[]; env: Record<string, string | undefined> }> = []
    const reveal = (platform: NodeJS.Platform, exited: Promise<number>) =>
      revealFolderInFileManager('/data/My Files', {
        platform,
        env: { PATH: '/usr/bin', DISPLAY: ':0', SECRET: 'x' },
        waitMs: 1,
        spawn: (command, env) => {
          opened.push({ command, env })
          return { exited }
        },
      })
    // The file manager needs the display of the session it opens in.
    await reveal('linux', Promise.resolve(0))
    expect(opened.at(-1)).toMatchObject({
      command: ['xdg-open', '/data/My Files'],
      env: { DISPLAY: ':0' },
    })
    // Some desktops run the file manager as xdg-open itself, for as long as its window is open.
    await reveal('linux', new Promise(() => undefined))
    // Explorer exits with 1 after opening the folder.
    await reveal('win32', Promise.resolve(1))
    expect(opened.at(-1)?.command).toEqual(['explorer', '/data/My Files'])
    await reveal('darwin', Promise.resolve(0))
    expect(opened.at(-1)?.command).toEqual(['open', '/data/My Files'])
    expect(opened.at(-1)?.env).not.toHaveProperty('SECRET')
    await expect(reveal('linux', Promise.resolve(3))).rejects.toThrow('device_sync_reveal_failed')
  })

  test('a signed-out machine says to sign in: its sync engine cannot start', async () => {
    let signedIn = false
    const h = harness({
      reconcile: async () => undefined,
      running: () => undefined,
      signedIn: () => signedIn,
    })
    try {
      await h.invoke('device_sync_set_enabled', { enabled: true })
      expect(await h.invoke('device_sync_synced_refresh')).toEqual({
        ok: true,
        value: { available: false, reason: 'signed_out' },
      })
      signedIn = true
      expect(await h.invoke('device_sync_synced_refresh')).toEqual({
        ok: true,
        value: { available: false, reason: 'starting' },
      })
    } finally {
      h.cleanup()
    }
  })

  test('shows folders under home with ~', () => {
    expect(displaySyncFolder('/Users/me/Adea/Synced', HOME)).toBe('~/Adea/Synced')
    expect(displaySyncFolder('/Users/me', HOME)).toBe('~')
    expect(displaySyncFolder('/Volumes/Data/Sync', HOME)).toBe('/Volumes/Data/Sync')
    expect(displaySyncFolder('/Users/meg/Sync', HOME)).toBe('/Users/meg/Sync')
  })

  test('a shell without device sync refuses every device_sync command', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-device-sync-'))
    try {
      const bare = createCommandSurface(dataDir)
      for (const command of [
        'device_sync_status',
        'device_sync_set_enabled',
        'device_sync_choose_folder',
        'device_sync_reveal',
        'device_sync_now',
        'device_sync_synced_refresh',
        'device_sync_synced_open',
        'device_sync_synced_download',
      ])
        expect(await bare(command)).toEqual({ ok: false, error: 'device_sync_unavailable' })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })
})
