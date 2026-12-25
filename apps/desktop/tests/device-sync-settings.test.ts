// Settings › Cloud sync, shell side (adea-ai/adea#1867): every switch is off by default and
// persisted; a switch reconciles the Pi device manager; status reads the running engine's state and
// storage (cached). Runs without the sync engine, which only loads once something is on.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { whileUnreadable } from './fs-faults'
import { createCommandSurface } from '../shell/src/commands'
import { createDeviceSyncSettings, readDeviceSyncKinds } from '../shell/src/device-sync-settings'
import type {
  PiDeviceSyncHandle,
  PiSyncKinds,
  PiSyncStatus,
} from '../shell/src/pi-device/sync/surface'

const OFF: PiSyncKinds = { chats: false, agents: false, artifacts: false }
const set = (kind: string, enabled: unknown) => ({ kind, enabled })

function harness(overrides: Partial<Parameters<typeof createDeviceSyncSettings>[0]> = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'adea-device-sync-'))
  const calls: string[] = []
  const engine: PiSyncStatus = { state: 'synced', lastSyncedAt: '2026-10-31T12:00:00Z' }
  let clock = 0
  let running: Readonly<{ handle: PiDeviceSyncHandle }> | undefined
  const settings = createDeviceSyncSettings({
    stateDir,
    now: () => clock,
    // The manager: a reconcile starts or stops the engine to match the saved choice.
    reconcile: async () => {
      calls.push('reconcile')
      const target = settings.target()
      running = target
        ? {
            handle: {
              stop: () => calls.push('stop'),
              status: () => engine,
              usage: async () => {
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
    ...overrides,
  })
  const invoke = createCommandSurface(join(stateDir, 'data'), { deviceSync: settings })
  return {
    stateDir,
    settings,
    invoke,
    calls,
    advance: (ms: number) => {
      clock += ms
    },
    cleanup: () => rmSync(stateDir, { force: true, recursive: true }),
  }
}

describe('cloud sync settings in the shell', () => {
  test('everything is off by default, and nothing starts', async () => {
    const h = harness()
    try {
      expect(readDeviceSyncKinds(h.stateDir)).toEqual(OFF)
      expect(h.settings.target()).toBeUndefined()
      expect(await h.invoke('device_sync_status')).toEqual({
        ok: true,
        value: { kinds: OFF, enabled: false, state: 'off' },
      })
      expect(h.calls).toEqual([])
    } finally {
      h.cleanup()
    }
  })

  test('sync turned on in an earlier version is off until it is turned on again', async () => {
    const h = harness()
    try {
      const path = join(h.stateDir, 'device-sync.json')
      writeFileSync(path, JSON.stringify({ enabled: true, root: '/Users/me/Shared' }))
      expect(h.settings.target()).toBeUndefined()
      expect(await h.invoke('device_sync_status')).toMatchObject({ value: { state: 'off' } })
      await h.invoke('device_sync_set_kind', set('chats', true))
      expect(h.settings.target()).toEqual({ ...OFF, chats: true })
      // The earlier version, opened here again, does not go on sending the folder.
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
        enabled: false,
        root: '/Users/me/Shared',
        kinds: { ...OFF, chats: true },
      })
    } finally {
      h.cleanup()
    }
  })

  test('a choice that cannot be read is not replaced, and a damaged one is kept aside', async () => {
    const h = harness()
    try {
      const path = join(h.stateDir, 'device-sync.json')
      const chosen = JSON.stringify({ kinds: { artifacts: true } })
      writeFileSync(path, chosen)
      expect(
        await whileUnreadable(path, () => h.invoke('device_sync_set_kind', set('chats', true)))
      ).toMatchObject({ ok: false })
      expect(readFileSync(path, 'utf8')).toBe(chosen)
      expect(readDeviceSyncKinds(h.stateDir)).toEqual({ ...OFF, artifacts: true })

      writeFileSync(path, chosen.slice(0, -4))
      expect(await h.invoke('device_sync_set_kind', set('chats', false))).toMatchObject({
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
      writeFileSync(path, JSON.stringify({ later: ['x'] }))
      await h.invoke('device_sync_set_kind', set('agents', true))
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
        enabled: false,
        kinds: { ...OFF, agents: true },
        later: ['x'],
      })
    } finally {
      h.cleanup()
    }
  })

  test('each switch is its own; the first starts sync and the last stops it', async () => {
    const h = harness()
    try {
      const on = await h.invoke('device_sync_set_kind', set('chats', true))
      expect(on).toEqual({
        ok: true,
        value: {
          kinds: { ...OFF, chats: true },
          enabled: true,
          state: 'synced',
          lastSyncedAt: '2026-10-31T12:00:00Z',
          usage: { usedBytes: 2_400_000_000, quotaBytes: 10_000_000_000 },
        },
      })
      expect(h.calls).toEqual(['reconcile'])
      await h.invoke('device_sync_set_kind', set('artifacts', true))
      expect(h.settings.target()).toEqual({ chats: true, agents: false, artifacts: true })
      await h.invoke('device_sync_set_kind', set('chats', false))
      expect(h.settings.target()).toEqual({ ...OFF, artifacts: true })
      expect(await h.invoke('device_sync_now')).toMatchObject({ ok: true })
      expect(h.calls.at(-1)).toBe('syncNow')

      const off = await h.invoke('device_sync_set_kind', set('artifacts', false))
      expect(off).toEqual({ ok: true, value: { kinds: OFF, enabled: false, state: 'off' } })
      expect(h.settings.target()).toBeUndefined()
      for (const bad of [set('chats', 'yes'), set('files', true), {}, undefined])
        expect(await h.invoke('device_sync_set_kind', bad as never)).toEqual({
          ok: false,
          error: 'invalid device sync setting',
        })
    } finally {
      h.cleanup()
    }
  })

  test('deleting the copy turns everything off first, and it stays off when that fails', async () => {
    let answer: 'deleted' | 'not_manager' | Error = 'deleted'
    const h = harness({
      erase: async () => {
        h.calls.push('erase')
        if (answer instanceof Error) throw answer
        return answer
      },
    })
    try {
      await h.invoke('device_sync_set_kind', set('chats', true))
      expect(await h.invoke('device_sync_delete_copy')).toEqual({
        ok: true,
        value: { kinds: OFF, enabled: false, state: 'off' },
      })
      expect(h.calls).toEqual(['reconcile', 'reconcile', 'erase'])
      // Off already: only the copy is deleted.
      expect(await h.invoke('device_sync_delete_copy')).toMatchObject({ ok: true })
      expect(h.calls.slice(3)).toEqual(['erase'])
      for (const [failure, error] of [
        ['not_manager', 'device_sync_not_manager'],
        [new Error('SYNC_UNAVAILABLE'), 'SYNC_UNAVAILABLE'],
      ] as const) {
        answer = failure
        await h.invoke('device_sync_set_kind', set('agents', true))
        expect(await h.invoke('device_sync_delete_copy')).toEqual({ ok: false, error })
        expect(h.settings.target()).toBeUndefined()
      }
    } finally {
      h.cleanup()
    }
  })

  test('a copy deleted on another computer turns sync off here and says so until it is on again', async () => {
    const h = harness()
    try {
      await h.invoke('device_sync_set_kind', set('chats', true))
      expect(await h.settings.copyDeleted({ first: false })).toBe('off')
      expect(h.settings.target()).toBeUndefined()
      expect(await h.invoke('device_sync_status')).toMatchObject({
        value: { state: 'off', copyDeleted: true },
      })
      // Turned on after that, the first round finds the old deletion: a new copy starts.
      await h.invoke('device_sync_set_kind', set('chats', true))
      expect(await h.settings.copyDeleted({ first: true })).toBe('restart')
      expect(h.settings.target()).toEqual({ ...OFF, chats: true })
      // Long after the choice, a deletion is news again.
      h.advance(60 * 60_000)
      expect(await h.settings.copyDeleted({ first: true })).toBe('off')
      await h.invoke('device_sync_set_kind', set('chats', true))
      await h.invoke('device_sync_set_kind', set('chats', false))
      expect((await h.invoke('device_sync_status')) as object).toEqual({
        ok: true,
        value: { kinds: OFF, enabled: false, state: 'off' },
      })
    } finally {
      h.cleanup()
    }
  })

  test('storage is a network call: read again at most once a minute', async () => {
    const h = harness({
      reconcile: async () => undefined,
      running: () => ({ handle }),
    })
    let reads = 0
    const handle: PiDeviceSyncHandle = {
      stop: () => undefined,
      status: () => ({ state: 'synced' }),
      usage: async () => {
        reads += 1
        return { usedBytes: 1, quotaBytes: 2 }
      },
    }
    try {
      await h.invoke('device_sync_set_kind', set('chats', true))
      await h.invoke('device_sync_status')
      expect(reads).toBe(1)
      h.advance(61_000)
      await h.invoke('device_sync_status')
      expect(reads).toBe(2)
    } finally {
      h.cleanup()
    }
  })

  test('on but not running (signed out, no workspace here) reads as unavailable', async () => {
    const h = harness({ reconcile: async () => undefined })
    try {
      expect(await h.invoke('device_sync_set_kind', set('chats', true))).toMatchObject({
        value: { enabled: true, state: 'unavailable' },
      })
    } finally {
      h.cleanup()
    }
  })

  test('a malformed saved file reads as off', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-device-sync-'))
    try {
      for (const bad of [
        '{"kinds":{"chats":"true"}}',
        '{"kinds":["chats"]}',
        '{"kinds":7}',
        '[]',
      ]) {
        writeFileSync(join(dir, 'device-sync.json'), bad)
        expect(readDeviceSyncKinds(dir)).toEqual(OFF)
      }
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
      await h.invoke('device_sync_set_kind', set('chats', true))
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
      await h.invoke('device_sync_set_kind', set('chats', true))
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

  test('a signed-out machine says to sign in: its sync engine cannot start', async () => {
    let signedIn = false
    const h = harness({
      reconcile: async () => undefined,
      running: () => undefined,
      signedIn: () => signedIn,
    })
    try {
      await h.invoke('device_sync_set_kind', set('chats', true))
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

  test('a shell without device sync refuses every device_sync command', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-device-sync-'))
    try {
      const bare = createCommandSurface(dataDir)
      for (const command of [
        'device_sync_status',
        'device_sync_set_kind',
        'device_sync_now',
        'device_sync_delete_copy',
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
