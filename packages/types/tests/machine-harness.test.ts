import { describe, expect, test } from 'bun:test'

import type { RuntimeConnectionInventoryEntry } from '../src/dev-runtime'
import {
  buildHostHarnessInventory,
  guestHarnessInventoryUnavailable,
  harnessInstallChecked,
  isHarnessReadyOn,
  isNewerHarnessVersion,
} from '../src/machine-harness'

const scope = { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'node-1' }

const entry = (
  family: string,
  extra: Partial<RuntimeConnectionInventoryEntry> = {}
): RuntimeConnectionInventoryEntry =>
  ({
    id: `install-${family}`,
    scope,
    family,
    displayName: family === 'codex' ? 'Codex' : family === 'pi' ? 'Pi' : family,
    auth: 'ready',
    health: 'healthy',
    eligibility: { eligible: true, blockers: [] },
    observedAt: '2026-12-06T00:00:00Z',
    generation: 1,
    ...extra,
  }) as RuntimeConnectionInventoryEntry

describe('a machine’s host harness inventory', () => {
  test('installed, auth-required and available harnesses, keyed by the machine id', () => {
    const inventory = buildHostHarnessInventory({
      machineId: 'direct:box',
      runtimeNodeId: 'node-1',
      snapshot: {
        items: [entry('pi', { version: '1.2.0' }), entry('codex', { auth: 'expired' })],
        freshness: ['fresh', 'stale'],
        observedAt: '2026-12-06T00:00:00Z',
      },
    })
    expect(inventory).toMatchObject({ side: 'host', machineId: 'direct:box', scanned: true })
    const [first, second, ...rest] = inventory.entries
    // Installed rows come in catalog order: Codex before Pi.
    expect(first).toMatchObject({ harnessId: 'codex', state: 'auth_required', stale: true })
    expect(second).toMatchObject({ harnessId: 'pi', state: 'installed', version: '1.2.0' })
    expect(rest.every((row) => row.state === 'available')).toBe(true)
    expect(rest.find((row) => row.harnessId === 'claude-code')).toMatchObject({
      install: 'one_click',
      uninstall: 'unsupported',
    })
    expect(isHarnessReadyOn(inventory, 'pi')).toBe(true)
    expect(isHarnessReadyOn(inventory, 'codex')).toBe(false)
  })

  test('an unscanned machine lists only what it could install; none installed is allowed', () => {
    const inventory = buildHostHarnessInventory({ machineId: 'local', runtimeNodeId: 'node-1' })
    expect(inventory.scanned).toBe(false)
    expect(inventory.entries.every((row) => row.state === 'available')).toBe(true)
  })

  test('an update is offered only when that machine reads a newer version', () => {
    const plan = { manager: 'npm', command: 'npm i -g pi' } as const
    const build = (latestVersion: string) =>
      buildHostHarnessInventory({
        machineId: 'local',
        runtimeNodeId: 'node-1',
        snapshot: {
          items: [entry('pi', { version: '1.2.0' })],
          freshness: ['fresh'],
          observedAt: 'now',
        },
        updates: [
          {
            harnessId: 'pi',
            displayName: 'Pi',
            accountHosts: [],
            auth: 'ready',
            latestVersion,
            update: plan,
          },
        ],
      }).entries[0]
    expect(build('1.3.0')).toMatchObject({ latestVersion: '1.3.0', update: plan })
    expect(build('1.2.0')?.update).toBeUndefined()
    expect(isNewerHarnessVersion('0.10.0', '0.9.3')).toBe(true)
  })

  test('an install found on disk but never run reads not checked, never unhealthy', () => {
    // Startup discovery does not execute CLIs: such an install has the placeholder health
    // `degraded` and no version until a Rescan (omarchy device run, Dec 18: "Unhealthy" until
    // Rescan while the runtime said "installation has not been checked yet").
    const inventory = buildHostHarnessInventory({
      machineId: 'local',
      runtimeNodeId: 'node-1',
      snapshot: {
        items: [
          entry('codex', { health: 'degraded' }),
          entry('pi', { version: '1.2.0', health: 'degraded' }),
          entry('claude-code', { health: 'unhealthy' }),
        ],
        freshness: ['fresh', 'fresh', 'fresh'],
        observedAt: 'now',
      },
    })
    const byId = new Map(inventory.entries.map((row) => [row.harnessId, row]))
    expect(byId.get('codex')).toMatchObject({ state: 'installed', unchecked: true })
    expect(byId.get('codex')?.health).toBeUndefined()
    // Checked installs keep what the check found.
    expect(byId.get('pi')).toMatchObject({ health: 'degraded' })
    expect(byId.get('pi')?.unchecked).toBeUndefined()
    expect(byId.get('claude-code')).toMatchObject({ health: 'unhealthy' })
    expect(harnessInstallChecked({ health: 'degraded' })).toBe(false)
    expect(harnessInstallChecked({ health: 'unknown' })).toBe(false)
    expect(harnessInstallChecked({ health: 'degraded', version: '1.0.0' })).toBe(true)
  })

  test('sandbox guests are typed apart and not available yet', () => {
    expect(guestHarnessInventoryUnavailable('local')).toEqual({
      side: 'guest',
      machineId: 'local',
      status: 'not_available',
      reason: 'no_sandbox_provider',
    })
  })
})
