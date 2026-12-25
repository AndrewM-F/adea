// A Pi that a test installs the way a person does from the dev view: `dev.harness.install` runs
// the (stubbed) official installer, and discovery then finds the executable it wrote. Tests that
// need a ready Pi to launch install it this way, so they go through the same path as the product.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { HarnessDiscoverySource } from '../../shell/src/dev-runtime/discovery/types'
import type { HarnessInstallRunner } from '../../shell/src/dev-runtime/harness/install'

export type TestPiInstall = Readonly<{
  /** Finds the stub once it is installed; nothing before. */
  source: HarnessDiscoverySource
  /** The stubbed official installer: writes the executable, or fails when told to. */
  run: HarnessInstallRunner
  executable: string
}>

export function createTestPiInstall(input: {
  root: string
  /** Runs before the stub is written; throw to fail the install. */
  onInstall?: () => Promise<void>
  version?: string
}): TestPiInstall {
  const executable = join(input.root, 'bin', 'pi')
  return {
    executable,
    source: {
      driverId: 'test-pi',
      driverVersion: '1',
      transport: 'direct_local',
      async discover() {
        return {
          connections: existsSync(executable)
            ? [
                {
                  family: 'pi',
                  displayName: 'Pi',
                  provenance: 'user_managed' as const,
                  executableIdentity: executable,
                  executableLabel: 'pi',
                  protocol: 'native' as const,
                  acpAvailability: 'unavailable' as const,
                  version: input.version ?? '1.5.2',
                  auth: 'ready' as const,
                  health: 'healthy' as const,
                  compatibility: 'compatible' as const,
                  capabilities: ['native', 'models', 'resume'],
                  sessionOperations: ['session.new', 'session.resume'],
                  entitlementHints: ['user_managed'],
                  limitations: ['history_is_native_not_adea'],
                  models: [],
                },
              ]
            : [],
          diagnostics: [],
        }
      },
    },
    async run(harnessId) {
      if (harnessId !== 'pi') throw new Error(`the test installs only Pi, not ${harnessId}`)
      await input.onInstall?.()
      mkdirSync(join(input.root, 'bin'), { recursive: true })
      writeFileSync(executable, '#!/bin/sh\nexit 0\n')
      chmodSync(executable, 0o700)
    },
  }
}

/** Host options that let `dev.harness.install` install the stub Pi and discovery find it. */
export function testPiHostOptions(root: string): Readonly<{
  discoverySources: readonly HarnessDiscoverySource[]
  harnessInstallRunner: HarnessInstallRunner
}> {
  const pi = createTestPiInstall({ root })
  return { discoverySources: [pi.source], harnessInstallRunner: pi.run }
}

/**
 * Reads `dev.harness.installStatus` until the install settles, and answers the ready status.
 * `read` executes one status command; a failed install or a refused read throws.
 */
export async function waitForPiReady(
  read: () => Promise<unknown>
): Promise<Readonly<{ state: string; installationId: string; version?: string }>> {
  const deadline = Date.now() + 10_000
  for (;;) {
    const reply = (await read()) as {
      ok: boolean
      value?: { state: string; installationId?: string; lastError?: string }
    }
    if (!reply.ok || !reply.value) throw new Error('the install status read was refused')
    const status = reply.value
    if (status.state === 'ready' && status.installationId)
      return status as { state: string; installationId: string }
    if (status.state !== 'installing')
      throw new Error(`Pi did not install: ${status.state} ${status.lastError ?? ''}`)
    if (Date.now() > deadline) throw new Error('Pi never finished installing')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/**
 * Records a Pi install straight into the stored inventory, merging with whatever a test seeded
 * there (a rescan would replace it). For tests that need a ready Pi without running an install.
 */
export function seedPiInventory(input: {
  dataDir: string
  scope: Readonly<{ accountId: string; workspaceId: string; runtimeNodeId: string }>
  installationId: string
  executable: string
  /** Another family to record the same stub under. */
  family?: string
}): void {
  const entry = {
    id: input.installationId,
    scope: input.scope,
    family: input.family ?? 'pi',
    displayName: 'Pi',
    driverId: 'local-executable',
    driverVersion: '1',
    provenance: 'user_managed',
    executableIdentity: input.executable,
    executableLabel: 'pi',
    protocol: 'native',
    acpAvailability: 'unavailable',
    version: '1.5.2',
    auth: 'ready',
    health: 'healthy',
    compatibility: 'compatible',
    capabilities: ['native', 'models', 'resume'],
    sessionOperations: ['session.new', 'session.resume'],
    entitlementHints: ['user_managed'],
    limitations: ['history_is_native_not_adea'],
    transport: 'direct_local',
    models: [],
    observedAt: new Date().toISOString(),
    generation: 1,
  }
  const dir = join(input.dataDir, 'dev-runtime', 'discovery')
  const file = join(dir, 'inventory.json')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  let records: unknown[] = []
  try {
    records = (JSON.parse(readFileSync(file, 'utf8')) as { records?: unknown[] }).records ?? []
  } catch {
    records = []
  }
  writeFileSync(
    file,
    JSON.stringify({
      schemaVersion: 1,
      savedAt: new Date().toISOString(),
      records: [
        ...records.filter(
          (record) => (record as { entry?: { id?: string } }).entry?.id !== input.installationId
        ),
        { kind: 'connection', entry },
      ],
    })
  )
}

/**
 * A stubbed installer for a host with no discovery sources: it writes the stub and records the
 * install in the stored inventory. `installationId` is fixed so a test can name it before
 * installing.
 */
export function inventoryPiRunner(input: {
  dataDir: string
  scope: Readonly<{ accountId: string; workspaceId: string; runtimeNodeId: string }>
  installationId: string
  onInstall?: () => Promise<void>
}): Readonly<{ run: HarnessInstallRunner; executable: string }> {
  const root = join(input.dataDir, 'pi-install')
  const executable = join(root, 'bin', 'pi')
  return {
    executable,
    async run(harnessId) {
      if (harnessId !== 'pi') throw new Error(`the test installs only Pi, not ${harnessId}`)
      await input.onInstall?.()
      mkdirSync(join(root, 'bin'), { recursive: true })
      writeFileSync(executable, '#!/bin/sh\nexit 0\n')
      chmodSync(executable, 0o700)
      seedPiInventory({ ...input, executable })
    },
  }
}
