// Settings › Machines › Harnesses updates several harnesses at once. Updates through different
// package managers run side by side; two through the same manager (two `npm install -g` on one
// prefix, a second Homebrew) wait their turn instead of racing, and a failure never blocks the next.
import { describe, expect, test } from 'bun:test'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  devOperationDefinitions,
  type DevCommand,
  type DevOperation,
  type HarnessUpdatePlan,
  type Scope,
} from '../../../packages/types/src/dev-runtime'
import { createOwnerApprovalVerifier } from '../shell/src/dev-runtime/authority'
import type { ChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import { registerConnectionsRuntime } from '../shell/src/dev-runtime/connections/register'
import { createHarnessInstaller } from '../shell/src/dev-runtime/harness/install'
import {
  createInstallerLanes,
  installLane,
  updateLane,
} from '../shell/src/dev-runtime/harness/installer-lanes'
import { createCredentialVault, createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-00000000000a',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

function deferred() {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const tick = async () => {
  for (let index = 0; index < 5; index += 1) await Promise.resolve()
}

describe('installer lanes', () => {
  test('one lane runs its jobs in turn; other lanes run alongside', async () => {
    const lanes = createInstallerLanes()
    const started: string[] = []
    const first = deferred()
    const a = lanes.run('npm', async () => {
      started.push('npm:a')
      await first.promise
    })
    const b = lanes.run('npm', async () => {
      started.push('npm:b')
    })
    const c = lanes.run('brew', async () => {
      started.push('brew:c')
    })
    await tick()
    expect(started).toEqual(['npm:a', 'brew:c'])
    first.resolve()
    await Promise.all([a, b, c])
    expect(started).toEqual(['npm:a', 'brew:c', 'npm:b'])
  })

  test('a failed job settles as it did and never blocks the next', async () => {
    const lanes = createInstallerLanes()
    const failed = lanes.run('npm', () => Promise.reject(new Error('EACCES')))
    await expect(failed).rejects.toThrow('EACCES')
    expect(await lanes.run('npm', async () => 'next')).toBe('next')
  })

  test('npm installs share npm’s lane; a vendor installer or updater has its own', () => {
    const plan = (manager: HarnessUpdatePlan['manager']): HarnessUpdatePlan => ({
      manager,
      command: manager,
    })
    expect(updateLane(plan('npm'), 'gemini')).toBe(
      installLane({ kind: 'npm', package: 'x' }, 'qwen')
    )
    expect(updateLane(plan('brew'), 'codex')).toBe('brew')
    expect(updateLane(plan('self'), 'claude-code')).not.toBe(updateLane(plan('self'), 'cursor'))
    expect(
      installLane({ kind: 'script', url: 'https://example.test/i', shell: 'sh' }, 'cursor')
    ).not.toBe(installLane({ kind: 'script', url: 'https://example.test/j', shell: 'sh' }, 'kiro'))
  })
})

function commandFor(operation: DevOperation, body: Record<string, unknown>): DevCommand {
  return {
    schemaVersion: 1,
    operation,
    requestId: randomUUID(),
    nonce: randomBytes(24).toString('base64url'),
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
    scope: SCOPE,
    capabilities: [...devOperationDefinitions[operation].capabilities],
    body,
  } as DevCommand
}

describe('dev.harness.update', () => {
  test('harnesses update at once, and two through the same manager take turns', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-harness-lanes-'))
    try {
      const handlers = new Map<string, (command: DevCommand) => Promise<unknown>>()
      const authority = {
        registerCommandProvider(operation: string, handler: never) {
          handlers.set(operation, handler)
        },
      } as unknown as ChannelAuthority
      const vault = createCredentialVault({
        dataDir,
        approvalVerifier: createOwnerApprovalVerifier({ dataDir }),
        credentialStore: createInMemoryVaultKeyStore(),
      })
      const managers: Record<string, HarnessUpdatePlan['manager']> = {
        gemini: 'npm',
        qwen: 'npm',
        codex: 'brew',
      }
      const installed = Object.keys(managers).map((harnessId) => ({
        harnessId,
        displayName: harnessId,
        auth: 'ready' as const,
        version: '1.0.0',
        executable: `/usr/local/bin/${harnessId}`,
      }))
      const running = new Map<string, ReturnType<typeof deferred>>()
      const started: string[] = []
      registerConnectionsRuntime({
        authority,
        dataDir,
        scope: SCOPE,
        vault,
        lanes: createInstallerLanes(),
        discoveredHarnesses: () => installed,
        updater: {
          resolve: (entry) => ({
            plan: { manager: managers[entry.harnessId]!, command: `update ${entry.harnessId}` },
            argv: ['update', entry.harnessId],
            pathDirs: [],
          }),
          latest: () => '2.0.0',
          refreshLatest: async () => {},
          run: async (update) => {
            const harnessId = update.argv[1]!
            started.push(harnessId)
            const job = deferred()
            running.set(harnessId, job)
            await job.promise
            installed.find((entry) => entry.harnessId === harnessId)!.version = '2.0.0'
          },
        },
      })
      const update = (harnessId: string) =>
        handlers.get('dev.harness.update')!(commandFor('dev.harness.update', { harnessId }))
      const gemini = update('gemini')
      const qwen = update('qwen')
      const codex = update('codex')
      await tick()
      // Codex (Homebrew) runs beside Gemini (npm); Qwen waits for npm.
      expect(started).toEqual(['gemini', 'codex'])
      running.get('codex')!.resolve()
      await codex
      running.get('gemini')!.resolve()
      await gemini
      await tick()
      expect(started).toEqual(['gemini', 'codex', 'qwen'])
      // Settings, closed and opened again, offers Qwen's update while it runs: asking again joins
      // it, and does not run it a second time and fail for finding nothing newer.
      const again = update('qwen')
      await tick()
      running.get('qwen')!.resolve()
      await qwen
      await again
      expect(started).toEqual(['gemini', 'codex', 'qwen'])
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})

describe('harness installs', () => {
  test('two npm installs take turns; a script installer runs alongside', async () => {
    const lanes = createInstallerLanes()
    const started: string[] = []
    const jobs = new Map<string, ReturnType<typeof deferred>>()
    const installer = createHarnessInstaller({
      scope: SCOPE,
      platform: 'darwin',
      lanes,
      run: async (id) => {
        started.push(id)
        const job = deferred()
        jobs.set(id, job)
        await job.promise
      },
      rescan: async () => undefined,
      installed: () => undefined,
    })
    installer.install('gemini')
    installer.install('qwen')
    installer.install('cursor')
    await tick()
    expect(started).toEqual(['gemini', 'cursor'])
    jobs.get('gemini')!.resolve()
    await tick()
    expect(started).toEqual(['gemini', 'cursor', 'qwen'])
    jobs.get('qwen')!.resolve()
    jobs.get('cursor')!.resolve()
    await installer.settled()
  })
})
