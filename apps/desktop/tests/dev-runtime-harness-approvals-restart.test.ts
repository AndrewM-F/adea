// A permission request the app was holding when it quit. Requests are held in memory only, so after
// a restart nothing can answer one: the host records it expired, or the chat would keep offering
// Approve and Deny for a harness that is gone. The harness here is an in-process driver.
import { describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { HarnessRun, Scope } from '../../../packages/types/src/dev-runtime'
import { createDevRuntimeHost } from '../shell/src/dev-runtime'
import { createOwnerApprovalVerifier } from '../shell/src/dev-runtime/authority'
import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import { createDesktopIdentityAuthority } from '../shell/src/dev-runtime/channel/identity'
import { createChannelGateway } from '../shell/src/dev-runtime/channel/server'
import type { AcpLaneDriver } from '../shell/src/dev-runtime/harness/acp-lane'
import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import type { WorktreeService } from '../shell/src/dev-runtime/worktrees/service'
import { channelExecutor, commandFor, errorOf, okValue } from './fixtures/dev-runtime-commands'

const SHELL_ORIGIN = 'http://127.0.0.1:4833'
const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const SESSION = {
  credential: 'c'.repeat(43),
  sessionId: 'sess-approval-0000-0002',
  expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
}
const WORKTREE_ID = '00000000-0000-4000-8000-0000000000bb'
const PROJECT_ID = '00000000-0000-4000-8000-0000000000aa'
const REPO_ID = '00000000-0000-4000-8000-0000000000ab'
const INSTALLATION_ID = '00000000-0000-4000-8000-0000000000c1'

/** A harness that asks for each of `asks` as soon as the host observes it, and notes its answers. */
function askingDriver(asks: readonly string[], told: string[] = []): AcpLaneDriver {
  return {
    driverId: 'acp-stdio',
    driverVersion: '1',
    spawn: async () => ({
      ok: true,
      handshake: {
        protocolVersion: '1',
        capabilities: ['session'],
        sessionOperations: ['session.new', 'session.prompt'],
        history: 'unavailable',
        processIdentity: 'pid:stand-in',
      },
    }),
    close: async () => {},
    deliverPrompt: async (input) => ({
      ok: true,
      bytes: input.prompt.length,
      processIdentity: 'pid:stand-in',
    }),
    answerPermission(input) {
      told.push(`${input.requestId}:${input.decision}`)
      return { ok: true, outcome: input.decision === 'allow' ? 'allow_once' : 'reject_once' }
    },
    subscribeUpdates({ onUpdate }) {
      for (const requestId of asks)
        onUpdate({
          sessionUpdate: 'permission_request',
          requestId,
          toolCall: { toolCallId: requestId, kind: 'execute', rawInput: { command: requestId } },
        })
      return { close() {} }
    },
  }
}

function seed(dataDir: string): void {
  const observedAt = new Date().toISOString()
  const write = (folder: string, file: string, value: string | Buffer) => {
    mkdirSync(join(dataDir, folder), { recursive: true, mode: 0o700 })
    writeFileSync(join(dataDir, folder, file), value, { mode: 0o600 })
  }
  write('desktop-state', 'device.key', randomBytes(32))
  mkdirSync(join(dataDir, 'dev-runtime', 'runtime'), { recursive: true })
  mkdirSync(join(dataDir, 'worktree'))
  const entry = {
    id: INSTALLATION_ID,
    scope: SCOPE,
    family: 'opencode',
    displayName: 'OpenCode (ACP)',
    driverId: 'local-executable',
    driverVersion: '1',
    provenance: 'user_managed',
    executableIdentity: process.execPath,
    executableLabel: 'opencode',
    protocol: 'acp',
    acpAvailability: 'available',
    acpVersion: '1',
    version: '2.4.1',
    auth: 'ready',
    health: 'healthy',
    compatibility: 'compatible',
    capabilities: ['native', 'acp', 'models'],
    sessionOperations: ['session.new'],
    entitlementHints: ['user_managed'],
    limitations: [],
    transport: 'direct_local',
    models: [],
    observedAt,
    generation: 1,
  }
  write(
    join('dev-runtime', 'discovery'),
    'inventory.json',
    JSON.stringify({
      schemaVersion: 1,
      savedAt: observedAt,
      records: [{ kind: 'connection', entry }],
    })
  )
}

/** One app process on `dataDir`. */
async function boot(dataDir: string, acpDriver: AcpLaneDriver) {
  const identity = createDesktopIdentityAuthority({
    dataDir,
    verifier: {
      verifySession: async () => [SCOPE.workspaceId],
      verifyNodeEligibility: async () => {},
    },
    readSession: () => SESSION,
  })
  const authority = createChannelAuthority({
    shellHost: '127.0.0.1',
    shellOrigin: SHELL_ORIGIN,
    authorizeCommand: async (command) => {
      identity.assertCommandScope(command.scope)
      await identity.ensureNodeEligible()
    },
  })
  await identity.bind({ session: SESSION, claimed: SCOPE })
  const host = createDevRuntimeHost({
    credentialStore: createInMemoryVaultKeyStore(),
    authority,
    gateway: createChannelGateway({
      authority,
      invoke: async () => ({ ok: true, value: null }),
      shellOrigin: SHELL_ORIGIN,
    }),
    dataDir,
    scope: identity.currentScope(),
    identity,
    approvalVerifier: createOwnerApprovalVerifier({ dataDir }),
    runtimeRoot: join(dataDir, 'dev-runtime', 'runtime'),
    runLsof: () => Promise.resolve(''),
    resolveDns: () => Promise.resolve([]),
    worktreeService: {
      getWorktree: (scope: Scope, worktreeId: string) => ({
        id: worktreeId,
        scope,
        projectId: PROJECT_ID,
        repoId: REPO_ID,
        canonicalRoot: join(dataDir, 'worktree'),
        rootIdentity: { device: '1', inode: '2', mtimeNs: '3', size: '4' },
        generation: 1,
        lifecycle: 'ready',
      }),
    } as unknown as WorktreeService,
    acpDriver,
  })
  const execute = channelExecutor(authority)
  const current = async (id: string) => {
    const page = okValue(await execute(commandFor('dev.session.list', SCOPE, {}))) as unknown as {
      items: Array<{ id: string; generation: number }>
    }
    const { generation } = page.items.find((entry) => entry.id === id)!
    return { id, generation }
  }
  /** Runs a session command fenced on the session as it stands now. */
  const onSession = async (
    operation: Parameters<typeof commandFor>[0],
    id: string,
    body: Record<string, unknown>
  ) => {
    const { generation } = await current(id)
    return execute(
      commandFor(
        operation,
        SCOPE,
        { runtimeSessionId: id, expectedGeneration: generation, ...body },
        { resource: { kind: 'runtime_session', id, generation } }
      )
    )
  }
  const run = async (id: string) => {
    const page = okValue(
      await execute(commandFor('dev.harness.runs', SCOPE, { runtimeSessionId: id }))
    ) as unknown as { items: HarnessRun[] }
    return page.items[0]!
  }
  return { host, execute, onSession, run }
}

/** A session whose harness asked, with the run that shows what it asked. */
async function launched({ host, execute, onSession, run }: Awaited<ReturnType<typeof boot>>) {
  host.projectSession?.upsertProject({
    id: PROJECT_ID,
    scope: SCOPE,
    repoIds: [REPO_ID],
    lifecycle: 'ready',
    version: 1,
  })
  const { id } = okValue(
    await execute(
      commandFor('dev.session.create', SCOPE, {
        projectId: PROJECT_ID,
        repoId: REPO_ID,
        worktreeId: WORKTREE_ID,
      })
    )
  ) as unknown as { id: string }
  const harness = { harnessInstallationId: INSTALLATION_ID }
  okValue(await onSession('dev.harness.acpConnect', id, harness))
  okValue(
    await onSession('dev.session.launchHarness', id, {
      ...harness,
      agentProfileId: 'profile-1',
      agentProfileVersion: 1,
    })
  )
  return { id, asked: await run(id) }
}

const answerBody = (run: HarnessRun, at: number, decision: 'approved' | 'denied') => ({
  harnessRunId: run.id,
  approvalRequestId: run.pendingApprovals![at]!.requestId,
  effectDigest: run.pendingApprovals![at]!.effectDigest,
  decision,
})

describe('a permission request held when the app quit', () => {
  test('is recorded expired by the next start, once, and an answered one is left as it was', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-approval-restart-'))
    const hosts: Array<{ dispose(): void }> = []
    try {
      seed(dataDir)
      const told: string[] = []
      const first = await boot(dataDir, askingDriver(['one', 'two'], told))
      hosts.push(first.host)
      const { id, asked } = await launched(first)
      expect(asked.pendingApprovals?.map((entry) => entry.prompt)).toEqual(['Run one', 'Run two'])
      okValue(
        await first.onSession(
          'dev.session.answerHarnessApproval',
          id,
          answerBody(asked, 0, 'approved')
        )
      )
      expect(told).toEqual(['one:allow'])

      // The app quits with the second request still waiting, and starts again.
      hosts.pop()!.dispose()
      const second = await boot(dataDir, askingDriver([], told))
      hosts.push(second.host)
      expect((await second.run(id)).state).toBe('disconnected')
      const outcomes = () =>
        second.host
          .harness!.events.read(id)
          .filter(
            (event) => event.kind === 'approval.resolved' || event.kind === 'approval.expired'
          )
          .map((event) => event.payload)
      const [answered, waiting] = asked.pendingApprovals!
      expect(outcomes()).toEqual([
        expect.objectContaining({ requestId: answered!.requestId, decision: 'approved' }),
        expect.objectContaining({
          requestId: waiting!.requestId,
          requestEventId: waiting!.requestEventId,
          decision: 'expired',
        }),
      ])

      // A window that still shows the old card approves nothing.
      const late = await second.onSession(
        'dev.session.answerHarnessApproval',
        id,
        answerBody(asked, 1, 'approved')
      )
      expect(errorOf(late).code).toBe('not_found')
      expect(told).toEqual(['one:allow'])

      hosts.pop()!.dispose()
      const third = await boot(dataDir, askingDriver([], told))
      hosts.push(third.host)
      expect(third.host.harness!.events.read(id)).toEqual(second.host.harness!.events.read(id))
    } finally {
      for (const host of hosts) host.dispose()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
