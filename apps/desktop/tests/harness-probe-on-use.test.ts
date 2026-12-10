// Probe on use: a scan executes a harness CLI only for the family the caller asked about. Detection
// (the file is there, auth and ACP availability) never runs the CLI, so the OS approval prompt is
// not triggered for an install nobody is using.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createLocalExecutableDiscoverySource,
  defaultPathProbe,
} from '../shell/src/dev-runtime/discovery/source'
import { createRuntimeConnectionInventory } from '../shell/src/dev-runtime/discovery/inventory'
import { harnessFamilySpecs } from '../shell/src/dev-runtime/discovery/families'
import type { DevScope } from '../shell/src/dev-runtime/authority'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
} as unknown as DevScope

const CODEX = harnessFamilySpecs.filter((spec) => spec.family === 'codex')
const CLAUDE = harnessFamilySpecs.filter((spec) => spec.family === 'claude-code')

function fakeBinary(home: string, name: string, body = '#!/bin/sh\nexit 0\n'): string {
  mkdirSync(join(home, 'bin'), { recursive: true })
  const path = join(home, 'bin', name)
  writeFileSync(path, body, { mode: 0o755 })
  return realpathSync(path)
}

/** Counts every execution: version probes and model listings are the only way a scan runs a CLI. */
function spies() {
  const versionCalls: string[] = []
  const listingCalls: string[] = []
  return {
    versionCalls,
    listingCalls,
    versionProbe: async (executable: string) => {
      versionCalls.push(executable)
      return { ok: true as const, version: '9.9.9' }
    },
    modelListing: async (executable: string) => {
      listingCalls.push(executable)
      return null
    },
  }
}

function sourceFor(home: string, specs: typeof CODEX, spy: ReturnType<typeof spies>) {
  const native = defaultPathProbe()
  return createLocalExecutableDiscoverySource({
    specs,
    env: { HOME: home, PATH: join(home, 'bin') },
    probe: {
      isRegularFile: (path) => path.startsWith(`${home}/`) && native.isRegularFile(path),
      realPath: (path) => (path.startsWith(`${home}/`) ? native.realPath(path) : null),
      listDirectory: () => [],
    },
    keychainHas: async () => false,
    platform: 'linux',
    versionProbe: spy.versionProbe,
    modelListing: spy.modelListing,
    ready: async () => undefined,
  })
}

/** Whether an entry is held back only because nothing has executed it yet. */
function notChecked(
  entry: { eligibility: { blockers: readonly { message: string }[] } } | undefined
) {
  return (
    entry?.eligibility.blockers.some((blocker) => blocker.message.includes('not been checked')) ??
    false
  )
}

function inventoryFor(
  dataDir: string,
  source: ReturnType<typeof sourceFor>,
  t = 1_758_240_000_000
) {
  let now = t
  return {
    inventory: createRuntimeConnectionInventory({
      dataDir,
      sources: [source],
      clock: () => new Date(now),
    }),
    advance(ms: number) {
      now += ms
    },
  }
}

describe('probe on use', () => {
  test('a detection-only scan finds the install without executing it', async () => {
    const home = mkdtempSync(join(tmpdir(), 'adea-probe-on-use-'))
    fakeBinary(home, 'codex')
    const spy = spies()
    const report = await sourceFor(home, CODEX, spy).discover({
      now: new Date().toISOString(),
      probe: () => false,
    })
    expect(spy.versionCalls).toEqual([])
    expect(spy.listingCalls).toEqual([])
    expect(report.connections).toHaveLength(1)
    const [candidate] = report.connections
    expect(candidate).toMatchObject({ family: 'codex', unprobed: true, health: 'degraded' })
    expect(candidate?.version).toBeUndefined()
    expect(candidate?.models).toEqual([])
  })

  test('a scan that asks to probe a family executes it and records the version', async () => {
    const home = mkdtempSync(join(tmpdir(), 'adea-probe-on-use-'))
    fakeBinary(home, 'codex')
    const spy = spies()
    const report = await sourceFor(home, CODEX, spy).discover({
      now: new Date().toISOString(),
      probe: (family) => family === 'codex',
    })
    expect(spy.versionCalls).toHaveLength(1)
    expect(report.connections[0]).toMatchObject({
      family: 'codex',
      version: '9.9.9',
      health: 'healthy',
    })
    expect(report.connections[0]?.unprobed).toBeUndefined()
  })

  test('a family nobody asked about is not executed even when it is installed', async () => {
    const home = mkdtempSync(join(tmpdir(), 'adea-probe-on-use-'))
    fakeBinary(home, 'codex')
    fakeBinary(home, 'claude')
    const spy = spies()
    const source = sourceFor(home, [...CODEX, ...CLAUDE], spy)
    await source.discover({ now: new Date().toISOString(), probe: (family) => family === 'codex' })
    expect(spy.versionCalls).toHaveLength(1)
    expect(spy.versionCalls[0]).toContain('codex')
  })

  test('a detection-only pass keeps the last observed version and renews the observation', async () => {
    const home = mkdtempSync(join(tmpdir(), 'adea-probe-on-use-'))
    fakeBinary(home, 'codex')
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-probe-on-use-data-'))
    const spy = spies()
    const clock = inventoryFor(dataDir, sourceFor(home, CODEX, spy))
    const first = await clock.inventory.discover(scope, (family) => family === 'codex')
    expect(first.connections[0]?.version).toBe('9.9.9')
    expect(spy.versionCalls).toHaveLength(1)

    clock.advance(10 * 60_000) // past the staleness window
    const later = await clock.inventory.discover(scope, () => false)
    expect(spy.versionCalls).toHaveLength(1) // nothing executed
    const entry = later.connections[0]
    expect(entry?.version).toBe('9.9.9')
    expect(entry?.freshness).toBe('fresh')
    expect(entry?.generation).toBe(2)
  })

  test('a binary that appeared since the last probe is listed unprobed, not guessed', async () => {
    const home = mkdtempSync(join(tmpdir(), 'adea-probe-on-use-'))
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-probe-on-use-data-'))
    const spy = spies()
    const clock = inventoryFor(dataDir, sourceFor(home, CODEX, spy))
    // Nothing installed yet: a detection-only pass reports nothing and runs nothing.
    const none = await clock.inventory.discover(scope, () => false)
    expect(none.connections).toHaveLength(0)

    fakeBinary(home, 'codex')
    const found = await clock.inventory.discover(scope, () => false)
    expect(spy.versionCalls).toEqual([])
    expect(found.connections).toHaveLength(1)
    expect(found.connections[0]?.version).toBeUndefined()
    expect(found.connections[0]?.health).toBe('degraded')
    // Not launch-eligible, so opening a chat cannot pick it and run it.
    expect(notChecked(found.connections[0])).toBe(true)

    // A launch of that family probes it, and then it is eligible.
    const probed = await clock.inventory.discover(scope, (family) => family === 'codex')
    expect(spy.versionCalls).toHaveLength(1)
    expect(probed.connections[0]?.version).toBe('9.9.9')
    expect(notChecked(probed.connections[0])).toBe(false)
  })
})
