import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { DesktopUpdater, DesktopUpdateStatus } from '@adea-ai/app-framework/desktop-updater'

import { readPiHostBundlePin } from '../shell/src/pi-device/index'
import {
  comparePiRuntime,
  parsePiRuntime,
  piHostBundleLeadProfile,
  piHostBundleRuntime,
} from '../shell/src/pi-device/pi-runtime'
import {
  piStoreRuntimePath,
  readPiStoreRuntime,
  recordPiStoreRuntime,
} from '../shell/src/pi-device/pi-store-runtime'
import {
  guardPiRuntimeUpdates,
  PI_HOST_PIN_RELEASE_ASSET,
  piRuntimeHold,
  releaseFeedPiRuntime,
} from '../shell/src/update-pi-runtime-guard'

const status = (
  phase: DesktopUpdateStatus['phase'],
  available = '0.170.0'
): DesktopUpdateStatus => ({
  phase,
  current_version: '0.160.0',
  available_version: available,
  changelog: '',
  release_notes: null,
  release_date: null,
  downloaded_bytes: 0,
  total_bytes: null,
  error: null,
  github_url: 'https://example.invalid/releases',
  restart_required: false,
})

/** An updater that records installs and otherwise offers 0.170.0. */
function fakeUpdater() {
  const installs: string[] = []
  let current = status('available')
  const updater = {
    status: async () => current,
    check: async () => current,
    changelog: async () => '',
    channel: async () => 'stable' as const,
    saveChannel: async (channel: 'stable') => channel,
    install: async (request: { expectedVersion: string }) => {
      installs.push(request.expectedVersion)
      current = status('installed')
      return current
    },
    cancel: async () => current,
    pendingHealthAcknowledgement: async () => null,
    acknowledgeHealthy: async () => {},
  } as unknown as DesktopUpdater
  return { updater, installs }
}

describe('Pi runtime versions', () => {
  test('parse, compare, and read a bundle', () => {
    expect(parsePiRuntime('1.6.0')).toBe('1.6.0')
    for (const bad of ['1.6', 'v1.6.0', '1.6.0-rc.1', 1.6, null])
      expect(parsePiRuntime(bad)).toBe(undefined)
    expect(comparePiRuntime('1.5.2', '1.6.0')).toBeLessThan(0)
    expect(comparePiRuntime('1.10.0', '1.9.9')).toBeGreaterThan(0)
    expect(comparePiRuntime('1.6.0', '1.6.0')).toBe(0)
    expect(piHostBundleRuntime('var PI_DURABLE_RUNTIME_VERSION = "1.5.2";\n')).toBe('1.5.2')
    expect(
      piHostBundleRuntime(
        'PI_DURABLE_RUNTIME_VERSION = "1.5.2"; PI_DURABLE_RUNTIME_VERSION = "1.6.0"'
      )
    ).toBe(undefined)
    expect(piHostBundleRuntime('nothing here')).toBe(undefined)
    // The version the host serves, beside the earlier ones it lists and an example of another.
    const octy = (version: string) =>
      `profileId: "prf_01K8Z0CTYEAD0000000000000A",\n  profileVersionId: "${version}",\n`
    const [older, served] = ['D', 'E'].map((letter) => `pfv_01K8Z0CTYEAD0000000000000${letter}`)
    const example =
      'profileId: "prf_01JABCDEF0123456789ABCDEFG", profileVersionId: "pfv_01JABCDEF0123456789ABCDEFG"'
    expect(piHostBundleLeadProfile(`${example}\n${octy(served!)}[\n  "${older}"\n]`)).toBe(served)
    expect(piHostBundleLeadProfile(octy(served!) + octy(older!))).toBe(undefined)
    expect(piHostBundleLeadProfile('nothing here')).toBe(undefined)
  })

  test('the store record only moves forward', () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-store-runtime-'))
    try {
      expect(readPiStoreRuntime(root)).toBe(undefined)
      recordPiStoreRuntime(root, undefined)
      expect(readPiStoreRuntime(root)).toBe(undefined)
      recordPiStoreRuntime(root, '1.5.2')
      recordPiStoreRuntime(root, '1.6.0')
      recordPiStoreRuntime(root, '1.5.2')
      expect(readPiStoreRuntime(root)).toBe('1.6.0')
      writeFileSync(piStoreRuntimePath(root), '{not json')
      expect(readPiStoreRuntime(root)).toBe(undefined)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('the committed pin names the runtime of its bundle', () => {
    const committed = JSON.parse(
      readFileSync(join(import.meta.dir, '../shell/src/pi-device/pi-host-pin.json'), 'utf8')
    )
    expect(readPiHostBundlePin(committed)?.piRuntime).toBe('1.10.0')
    expect(readPiHostBundlePin({ ...committed, piRuntime: '1.6' })).toBeNull()
  })
})

describe('an update whose Pi host cannot reopen the data is held', () => {
  test('the reason names both runtimes, or that the target says none', () => {
    expect(piRuntimeHold('0.170.0', '1.6.0', '1.6.0')).toBe(undefined)
    expect(piRuntimeHold('0.170.0', '1.6.0', '1.7.0')).toBe(undefined)
    expect(piRuntimeHold('0.170.0', '1.6.0', '1.5.2')).toBe(
      "ADEA 0.170.0 can't open your agent data (it runs Pi 1.5.2; your data needs Pi 1.6.0), so it was not installed. Nothing changed; keep this version until a newer one is out."
    )
    // A release that publishes no pin runs Pi 1.6.0, like every release published before them.
    expect(piRuntimeHold('0.170.0', '1.6.0', undefined)).toBe(undefined)
    expect(piRuntimeHold('0.170.0', '1.7.0', undefined)).toContain(
      "doesn't say whether it can open your agent data (it needs Pi 1.7.0)"
    )
  })

  test('a compatible target installs', async () => {
    const { updater, installs } = fakeUpdater()
    const guarded = guardPiRuntimeUpdates(updater, {
      storeRuntime: () => '1.6.0',
      targetRuntime: async () => '1.6.0',
    })
    expect((await guarded.install({ expectedVersion: '0.170.0', approved: true })).phase).toBe(
      'installed'
    )
    expect(installs).toEqual(['0.170.0'])
  })

  test('an older runtime is held before download, and stays held while it is offered', async () => {
    const { updater, installs } = fakeUpdater()
    const logged: string[] = []
    const guarded = guardPiRuntimeUpdates(updater, {
      storeRuntime: () => '1.6.0',
      targetRuntime: async () => '1.5.2',
      log: (line) => logged.push(line),
    })
    const held = await guarded.install({ expectedVersion: '0.170.0', approved: true })
    expect(installs).toEqual([])
    expect(held).toMatchObject({ phase: 'failed', held: true })
    expect(held.error).toContain("can't open your agent data")
    expect((await guarded.status()).phase).toBe('failed')
    expect((await guarded.check()).error).toBe(held.error)
    expect(logged).toEqual(['update 0.170.0 held: Pi 1.5.2 cannot reopen data from Pi 1.6.0'])
  })

  test('no recorded store, or a target that cannot be read while the store is current, installs', async () => {
    for (const [store, target] of [
      [undefined, '1.5.2'],
      ['1.6.0', undefined],
    ] as const) {
      const { updater, installs } = fakeUpdater()
      const guarded = guardPiRuntimeUpdates(updater, {
        storeRuntime: () => store,
        targetRuntime: async () => {
          if (!target) throw new Error('offline')
          return target
        },
      })
      await guarded.install({ expectedVersion: '0.170.0', approved: true })
      expect(installs).toEqual(['0.170.0'])
    }
  })

  test('a feed that cannot be read is a retryable failure, not a held version', async () => {
    const { updater, installs } = fakeUpdater()
    let online = false
    const guarded = guardPiRuntimeUpdates(updater, {
      storeRuntime: () => '1.7.0',
      targetRuntime: async () => {
        if (!online) throw new Error('offline')
        return '1.7.0'
      },
    })
    const request = { expectedVersion: '0.170.0', approved: true }
    const failed = await guarded.install(request)
    expect(failed.phase).toBe('failed')
    expect(failed.available_version).toBe('0.170.0')
    // The person can try again, so it is not marked as held.
    expect(failed).not.toHaveProperty('held')
    expect(failed.error).toBe(
      "ADEA couldn't check whether 0.170.0 can open your agent data, so it was not installed. Check your connection and try again."
    )
    expect(installs).toEqual([])
    expect((await guarded.check()).phase).toBe('available')
    online = true
    expect((await guarded.install(request)).phase).toBe('installed')
  })

  test('an install reports itself in flight while the runtime check still runs', async () => {
    // The dialog polls only while the phase is in flight: an `available` answer in this gap would
    // stop it, and the download that follows would show no progress.
    const { updater } = fakeUpdater()
    const pin = Promise.withResolvers<string>()
    const guarded = guardPiRuntimeUpdates(updater, {
      storeRuntime: () => '1.6.0',
      targetRuntime: () => pin.promise,
    })
    const installing = guarded.install({ expectedVersion: '0.170.0', approved: true })
    expect((await guarded.status()).phase).toBe('downloading')
    pin.resolve('1.5.2')
    expect((await installing).phase).toBe('failed')
    expect((await guarded.status()).phase).toBe('failed')
  })
})

describe('a release publishes its Pi runtime in the feed', () => {
  const feed = 'https://releases.example.invalid/adea/'
  const pin = Buffer.from(JSON.stringify({ release: 'workspace-v10.1.15', piRuntime: '1.5.2' }))
  const listed = (bytes: Buffer, sha256 = createHash('sha256').update(bytes).digest('hex')) => ({
    tag: 'v0.170.0',
    assets: [{ name: PI_HOST_PIN_RELEASE_ASSET, size: bytes.byteLength, sha256 }],
  })
  const serve = (files: Record<string, unknown>): typeof fetch =>
    (async (url: string) => {
      const body = files[String(url)]
      if (body === undefined) return new Response(null, { status: 404 })
      return new Response(Buffer.isBuffer(body) ? body : JSON.stringify(body))
    }) as typeof fetch

  test('the pin listed with its digest gives the runtime', async () => {
    const read = releaseFeedPiRuntime(
      feed,
      serve({
        [`${feed}v0.170.0/release.json`]: listed(pin),
        [`${feed}v0.170.0/${PI_HOST_PIN_RELEASE_ASSET}`]: pin,
      })
    )
    expect(await read('0.170.0')).toBe('1.5.2')
    expect(await read('../0.170.0')).toBe(undefined)
  })

  test('a feed that answers with an error is not a release without a pin', async () => {
    const broken = (async () => new Response(null, { status: 503 })) as unknown as typeof fetch
    await expect(releaseFeedPiRuntime(feed, broken)('0.170.0')).rejects.toThrow('503')
    expect(await releaseFeedPiRuntime(feed, serve({}))('0.170.0')).toBe(undefined)
  })

  test('an unlisted or altered pin gives nothing', async () => {
    expect(
      await releaseFeedPiRuntime(
        feed,
        serve({ [`${feed}v0.170.0/release.json`]: { assets: [] } })
      )('0.170.0')
    ).toBe(undefined)
    expect(
      await releaseFeedPiRuntime(
        feed,
        serve({
          [`${feed}v0.170.0/release.json`]: listed(pin, '0'.repeat(64)),
          [`${feed}v0.170.0/${PI_HOST_PIN_RELEASE_ASSET}`]: pin,
        })
      )('0.170.0')
    ).toBe(undefined)
  })
})
