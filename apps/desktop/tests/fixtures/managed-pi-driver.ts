// A lightweight harness fixture. Production archive verification is exercised by the managed Pi
// driver and artifact suites; these tests only need a controlled installation to launch a stub.
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Scope, ManagedPiStatus } from '../../../../packages/types/src/dev-runtime'
import {
  MANAGED_PI_PINNED_VERSION,
  type ManagedPiDriver,
} from '../../shell/src/dev-runtime/harness/managed-pi-driver'

export function createTestManagedPiDriver(input: {
  scope: Scope
  installRoot: string
  onInstall?: () => Promise<void>
}): ManagedPiDriver {
  const statePath = join(input.installRoot, 'fixture-status.json')
  let current: ManagedPiStatus = existsSync(statePath)
    ? JSON.parse(readFileSync(statePath, 'utf8'))
    : {
        scope: input.scope,
        driverId: 'managed-pi',
        driverVersion: '1',
        pinnedVersion: MANAGED_PI_PINNED_VERSION,
        state: 'absent',
        generation: 0,
        observedAt: new Date().toISOString(),
      }
  return {
    driverId: current.driverId,
    driverVersion: current.driverVersion,
    pinnedVersion: current.pinnedVersion,
    status: () => current,
    async ensureInstalled() {
      if (current.state === 'ready') return current
      await input.onInstall?.()
      const directory = join(input.installRoot, MANAGED_PI_PINNED_VERSION)
      mkdirSync(directory, { recursive: true })
      const executableIdentity = join(directory, 'pi')
      writeFileSync(executableIdentity, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
      current = {
        ...current,
        state: 'ready',
        installationId: randomUUID(),
        resolvedVersion: MANAGED_PI_PINNED_VERSION,
        executableIdentity,
        executableLabel: `managed Pi ${MANAGED_PI_PINNED_VERSION}`,
        generation: current.generation + 1,
        observedAt: new Date().toISOString(),
      }
      writeFileSync(statePath, JSON.stringify(current))
      return current
    },
  }
}
