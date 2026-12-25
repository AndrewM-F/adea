// Harness launch orchestration acceptance (#400).
//
// Boots the real composition graph and drives the preference/launch surface
// through the M10 gate with signed frames (fake drivers only — no real Pi
// download, no real ACP harness):
// - the clean-desktop root default: the person's own Pi, once installed (from
//   the dev view's one-click install or by hand), is the effective enabled
//   global default before any user preference exists, and
//   `dev.session.launchDefault` launches it; ADEA bundles no harness;
// - discovered user-installed harnesses enter the ordering only through user
//   action (`dev.harness.preferenceUpdate`), and an explicit default is
//   authoritative — an unlaunchable one refuses with its typed reason instead
//   of silently launching something else;
// - observed run-status transitions (`dev.harness.runStatus`) follow the
//   canonical machine: legal edges apply, illegal edges and terminal states
//   refuse, everything is scope/resource/generation fenced;
// - reset-to-discovered restores Pi-first.
import { describe, expect, test } from 'bun:test'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  devCommandProofMessage,
  type DevCommand,
  type DevReply,
  type Scope,
} from '../../../packages/types/src/dev-runtime'
import { createOwnerApprovalVerifier } from '../shell/src/dev-runtime/authority'
import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import {
  createDesktopIdentityAuthority,
  type DesktopIdentityVerifier,
} from '../shell/src/dev-runtime/channel/identity'
import { createChannelGateway } from '../shell/src/dev-runtime/channel/server'
import { createDevRuntimeHost, type DevRuntimeHost } from '../shell/src/dev-runtime'
import {
  createHarnessRunNotificationPublisher,
  requestNativeChatNotification,
  type NativeNotificationRequest,
} from '../shell/src/notifications/harness-run-notifications'
import { inventoryPiRunner, waitForPiReady } from './fixtures/pi-install'
import type { HarnessDiscoverySource } from '../shell/src/dev-runtime/discovery/types'
import type { AcpLaneDriver } from '../shell/src/dev-runtime/harness/acp-lane'
import type { WorktreeService } from '../shell/src/dev-runtime/worktrees/service'
import { commandFor, okValue } from './fixtures/dev-runtime-commands'

const SHELL_HOST = '127.0.0.1'
const SHELL_PORT = 4793
const SHELL_ORIGIN = `http://${SHELL_HOST}:${SHELL_PORT}`

const SCOPE_A: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const OTHER_SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000099',
  workspaceId: '00000000-0000-4000-8000-000000000098',
  runtimeNodeId: '00000000-0000-4000-8000-000000000097',
}

const SESSION = {
  credential: 'c'.repeat(43),
  sessionId: 'sess-harness-0000-0000-0002',
  expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
}

function fakeCloudVerifier(): DesktopIdentityVerifier {
  return {
    async verifySession() {
      return [SCOPE_A.workspaceId]
    },
    async verifyNodeEligibility() {
      return
    },
  }
}

const fakeWorktreeService = {
  getWorktree: (scope: Scope, worktreeId: string) => ({
    id: worktreeId,
    scope,
    projectId: '00000000-0000-4000-8000-0000000000aa',
    repoId: '00000000-0000-4000-8000-0000000000ab',
    canonicalRoot: tmpdir(),
  }),
} as unknown as WorktreeService

function seedInventoryConnection(
  dataDir: string,
  scope: Scope,
  connection: {
    id: string
    auth?: 'ready' | 'required' | 'expired' | 'unknown'
    health?: 'healthy' | 'degraded' | 'unhealthy' | 'unknown'
    acpAvailability?: 'available' | 'adapter_required' | 'unavailable'
    family?: string
  }
): void {
  const entry = {
    id: connection.id,
    scope,
    family: connection.family ?? 'claude',
    displayName: 'Claude Code (ACP)',
    driverId: 'local-executable',
    driverVersion: '1',
    provenance: 'user_managed',
    executableIdentity: '/opt/homebrew/bin/claude',
    executableLabel: 'claude',
    protocol: 'acp',
    acpAvailability: connection.acpAvailability ?? 'available',
    acpVersion: '1',
    version: '1.0.0',
    auth: connection.auth ?? 'ready',
    health: connection.health ?? 'healthy',
    compatibility: 'compatible',
    capabilities: ['native', 'acp', 'models', 'resume'],
    sessionOperations: ['session.new', 'session.resume'],
    entitlementHints: ['user_managed', 'native_auth'],
    limitations: [],
    transport: 'direct_local',
    models: [],
    observedAt: new Date().toISOString(),
    generation: 1,
  }
  const dir = join(dataDir, 'dev-runtime', 'discovery')
  const file = join(dir, 'inventory.json')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // Merge with any already-seeded connections (id-addr replace).
  let records: unknown[] = []
  try {
    records = (JSON.parse(readFileSync(file, 'utf8')) as { records?: unknown[] }).records ?? []
  } catch {
    records = []
  }
  const merged = [
    ...records.filter(
      (record) => (record as { entry?: { id?: string } }).entry?.id !== connection.id
    ),
    { kind: 'connection', entry },
  ]
  writeFileSync(
    file,
    JSON.stringify({ schemaVersion: 1, savedAt: new Date().toISOString(), records: merged })
  )
}

const noopAcpDriver: AcpLaneDriver = {
  driverId: 'scripted-acp',
  driverVersion: '1',
  async spawn() {
    return {
      ok: true,
      handshake: {
        protocolVersion: '1',
        capabilities: ['session'],
        sessionOperations: ['session.new'],
        history: 'unavailable' as const,
        processIdentity: 'scripted',
      },
    }
  },
  async close() {},
}

/** The id the stubbed installer records Pi under, so a test can name it before installing. */
const PI_INSTALLATION_ID = '00000000-0000-4000-8000-0000000000f1'

/** Installs Pi the way the dev view does, and waits until discovery reports it ready. */
async function installPi(channel: {
  execute(command: DevCommand): Promise<DevReply>
}): Promise<void> {
  const started = await channel.execute(
    commandFor('dev.harness.install', SCOPE_A, { harnessId: 'pi' })
  )
  if (!started.ok) throw new Error(`install refused: ${started.error.message}`)
  await waitForPiReady(() =>
    channel.execute(commandFor('dev.harness.installStatus', SCOPE_A, { harnessId: 'pi' }))
  )
}

type Boot = {
  authority: ReturnType<typeof createChannelAuthority>
  host(): DevRuntimeHost
  dataDir: string
  piStatus: () => ReturnType<NonNullable<DevRuntimeHost['harness']>['installer']['status']>
  openChannel(): Promise<{
    channelId: string
    clientCredentialId: string
    execute(command: DevCommand): Promise<DevReply>
  }>
}

async function boot(
  options: {
    onInstall?: () => Promise<void>
    seedAcpInstallation?: Parameters<typeof seedInventoryConnection>[2]
    publish?: (event: string, payload: unknown) => void
    discoverySources?: readonly HarnessDiscoverySource[]
  } = {}
): Promise<Boot> {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-harness-launch-'))
  const stateDir = join(dataDir, 'desktop-state')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const deviceKey = randomBytes(32)
  writeFileSync(join(stateDir, 'device.key'), deviceKey, { mode: 0o600 })
  const identity = createDesktopIdentityAuthority({
    dataDir,
    verifier: fakeCloudVerifier(),
    readSession: () => SESSION,
  })
  const authority = createChannelAuthority({
    shellHost: SHELL_HOST,
    shellOrigin: SHELL_ORIGIN,
    authorizeCommand: async (command) => {
      identity.assertCommandScope(command.scope)
      await identity.ensureNodeEligible()
    },
  })
  const gateway = createChannelGateway({
    authority,
    invoke: async () => ({ ok: true, value: null }),
    shellOrigin: SHELL_ORIGIN,
  })
  await identity.bind({ session: SESSION, claimed: SCOPE_A })
  if (options.seedAcpInstallation) {
    seedInventoryConnection(dataDir, SCOPE_A, options.seedAcpInstallation)
  }
  const host = createDevRuntimeHost({
    credentialStore: createInMemoryVaultKeyStore(),
    authority,
    gateway,
    dataDir,
    scope: identity.currentScope(),
    identity,
    approvalVerifier: createOwnerApprovalVerifier({ dataDir }),
    runtimeRoot: join(dataDir, 'dev-runtime', 'runtime'),
    runLsof: () => Promise.resolve(''),
    resolveDns: () => Promise.resolve([]),
    worktreeService: fakeWorktreeService,
    harnessInstallRunner: inventoryPiRunner({
      dataDir,
      scope: SCOPE_A,
      installationId: PI_INSTALLATION_ID,
      ...(options.onInstall ? { onInstall: options.onInstall } : {}),
    }).run,
    acpDriver: noopAcpDriver,
    ...(options.publish ? { publish: options.publish } : {}),
    ...(options.discoverySources ? { discoverySources: options.discoverySources } : {}),
  })
  mkdirSync(join(dataDir, 'dev-runtime', 'runtime'), { recursive: true })
  return {
    authority,
    host: () => host,
    dataDir,
    piStatus: () => host.harness!.installer.status('pi'),
    async openChannel() {
      const handshakeReply = authority.handshake(
        {
          schemaVersion: 1,
          method: 'dev.runtime.handshake.v1',
          requestId: randomUUID(),
          bootstrap: authority.issueLaunchBootstrap(),
          supportedProtocolVersions: ['1'],
          nonce: randomBytes(24).toString('base64url'),
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
        },
        { trusted: true }
      )
      if (!handshakeReply.ok) throw new Error('handshake failed')
      const secret = Buffer.from(handshakeReply.clientSecret, 'base64url')
      const channelId = handshakeReply.channelId
      const clientCredentialId = handshakeReply.clientCredentialId
      return {
        channelId,
        clientCredentialId,
        async execute(command: DevCommand) {
          return authority.execute(
            {
              channelId,
              clientCredentialId,
              command,
              proof: createHmac('sha256', secret)
                .update(devCommandProofMessage({ channelId, clientCredentialId, command }))
                .digest('base64url'),
            },
            { trusted: true }
          )
        },
      }
    },
  }
}

async function createSession(
  host: DevRuntimeHost,
  channel: Awaited<ReturnType<Boot['openChannel']>>
) {
  host.projectSession?.upsertProject({
    id: '00000000-0000-4000-8000-0000000000aa',
    scope: SCOPE_A,
    repoIds: ['00000000-0000-4000-8000-0000000000ab'],
    lifecycle: 'ready',
    version: 1,
  })
  const reply = await channel.execute(
    commandFor('dev.session.create', SCOPE_A, {
      projectId: '00000000-0000-4000-8000-0000000000aa',
      repoId: '00000000-0000-4000-8000-0000000000ab',
      worktreeId: randomUUID(),
    })
  )
  if (!reply.ok) throw new Error(`session create failed: ${JSON.stringify(reply.error)}`)
  return reply.value as { id: string; generation: number; version: number; projectId: string }
}

/** A further session in the project `createSession` already registered. */
async function createAnotherSession(channel: Awaited<ReturnType<Boot['openChannel']>>) {
  const reply = await channel.execute(
    commandFor('dev.session.create', SCOPE_A, {
      projectId: '00000000-0000-4000-8000-0000000000aa',
      repoId: '00000000-0000-4000-8000-0000000000ab',
      worktreeId: randomUUID(),
    })
  )
  if (!reply.ok) throw new Error(`session create failed: ${JSON.stringify(reply.error)}`)
  return reply.value as { id: string; generation: number; version: number; projectId: string }
}

function sessionResource(session: { id: string; generation: number }) {
  return { kind: 'runtime_session', id: session.id, generation: session.generation }
}

function errorCode(reply: DevReply): string {
  if (reply.ok) throw new Error('expected error reply')
  return reply.error.code
}

describe('harness preferences and the root default (#400)', () => {
  test('a desktop that installed Pi resolves it as the enabled global default', async () => {
    const shell = await boot()
    try {
      const channel = await shell.openChannel()
      await installPi(channel)
      const piId = shell.piStatus().installationId!
      const prefs = okValue(
        await channel.execute(commandFor('dev.harness.preferences', SCOPE_A, {}))
      )
      const items = prefs.items as Array<Record<string, unknown>>
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({
        harnessInstallationId: piId,
        enabled: true,
        default: true,
        // Marked so the UI never presents the fallback as a user choice.
        rootDefault: true,
      })
      expect(items[0]!.projectId).toBeUndefined()
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('installing a Pi that is already here installs nothing and answers ready', async () => {
    const ownPi = randomUUID()
    let installs = 0
    const shell = await boot({
      seedAcpInstallation: { id: ownPi, family: 'pi' },
      onInstall: async () => {
        installs += 1
      },
    })
    try {
      const channel = await shell.openChannel()
      const reply = okValue(
        await channel.execute(commandFor('dev.harness.install', SCOPE_A, { harnessId: 'pi' }))
      )
      expect(reply).toMatchObject({ harnessId: 'pi', state: 'ready', installationId: ownPi })
      expect(installs).toBe(0)
      const prefs = okValue(
        await channel.execute(commandFor('dev.harness.preferences', SCOPE_A, {}))
      )
      const items = prefs.items as Array<Record<string, unknown>>
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({ harnessInstallationId: ownPi, rootDefault: true })
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('a clean desktop installs nothing by itself and has no root default', async () => {
    const shell = await boot()
    try {
      const channel = await shell.openChannel()
      expect(
        okValue(
          await channel.execute(
            commandFor('dev.harness.installStatus', SCOPE_A, { harnessId: 'pi' })
          )
        )
      ).toMatchObject({ harnessId: 'pi', state: 'absent' })
      const prefs = okValue(
        await channel.execute(commandFor('dev.harness.preferences', SCOPE_A, {}))
      )
      expect(prefs.items).toEqual([])
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('a failed install reads failed with its typed reason, and Install again retries', async () => {
    let attempts = 0
    const shell = await boot({
      onInstall: async () => {
        attempts += 1
        if (attempts === 1)
          throw { code: 'unavailable', retryable: true, message: 'the Pi installer exited with 1' }
      },
    })
    try {
      const channel = await shell.openChannel()
      okValue(
        await channel.execute(commandFor('dev.harness.install', SCOPE_A, { harnessId: 'pi' }))
      )
      await shell.host().harness!.installer.settled()
      expect(shell.piStatus()).toMatchObject({
        state: 'failed',
        lastErrorCode: 'unavailable',
        lastError: 'the Pi installer exited with 1',
      })
      await installPi(channel)
      expect(shell.piStatus()).toMatchObject({ state: 'ready', installationId: PI_INSTALLATION_ID })
      expect(attempts).toBe(2)
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('a harness ADEA has no installer for is refused, never run', async () => {
    const shell = await boot()
    try {
      const channel = await shell.openChannel()
      const refused = await channel.execute(
        commandFor('dev.harness.install', SCOPE_A, { harnessId: 'not-a-harness' })
      )
      expect(errorCode(refused)).toBe('capability_unavailable')
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('launchDefault launches the Pi root default and is idempotent', async () => {
    const shell = await boot()
    try {
      const channel = await shell.openChannel()
      await installPi(channel)
      const session = await createSession(shell.host(), channel)
      const launched = okValue(
        await channel.execute(
          commandFor(
            'dev.session.launchDefault',
            SCOPE_A,
            {
              runtimeSessionId: session.id,
              expectedGeneration: session.generation,
              agentProfileId: 'profile-1',
              agentProfileVersion: 2,
            },
            { resource: sessionResource(session) }
          )
        )
      )
      expect(launched).toMatchObject({
        runtimeSessionId: session.id,
        installationId: shell.piStatus().installationId,
        state: 'starting',
        // Home and Resources name the run after its harness, never its profile id.
        agentProfile: { id: 'profile-1', displayName: 'Pi' },
      })
      // Idempotent: the same default on a live run returns that run.
      const again = okValue(
        await channel.execute(
          commandFor(
            'dev.session.launchDefault',
            SCOPE_A,
            {
              runtimeSessionId: session.id,
              expectedGeneration: session.generation + 1,
              agentProfileId: 'profile-1',
              agentProfileVersion: 2,
            },
            { resource: { ...sessionResource(session), generation: session.generation + 1 } }
          )
        )
      )
      expect(again.id).toBe(launched.id)
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('with no Pi and no user preference the typed gap names the install remediation', async () => {
    const shell = await boot()
    try {
      const channel = await shell.openChannel()
      const session = await createSession(shell.host(), channel)
      const refused = await channel.execute(
        commandFor(
          'dev.session.launchDefault',
          SCOPE_A,
          {
            runtimeSessionId: session.id,
            expectedGeneration: session.generation,
            agentProfileId: 'profile-1',
            agentProfileVersion: 1,
          },
          { resource: sessionResource(session) }
        )
      )
      expect(errorCode(refused)).toBe('capability_unavailable')
      if (!refused.ok) {
        expect(refused.error.remediation).toEqual({
          action: 'dev.harness.install',
          parameters: { harnessId: 'pi' },
        })
      }
      // No run record was fabricated.
      const runs = okValue(await channel.execute(commandFor('dev.harness.runs', SCOPE_A, {})))
      expect((runs.items as unknown[]).length).toBe(0)
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('a user preference becomes the authoritative default; reset restores Pi-first', async () => {
    const installationId = randomUUID()
    const shell = await boot({
      seedAcpInstallation: { id: installationId },
    })
    try {
      const channel = await shell.openChannel()
      await installPi(channel)
      const session = await createSession(shell.host(), channel)

      // Unknown installation refuses.
      const unknown = await channel.execute(
        commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
          installationId: randomUUID(),
          expectedVersion: 0,
          patch: { enabled: true },
        })
      )
      expect(errorCode(unknown)).toBe('not_found')

      // Create is addressed as version 0; setting the default clears the
      // synthesized Pi default's role on the next resolution.
      const created = okValue(
        await channel.execute(
          commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
            installationId,
            expectedVersion: 0,
            patch: { enabled: true, default: true, modelId: 'claude-sonnet-4-6' },
          })
        )
      )
      expect(created).toMatchObject({
        harnessInstallationId: installationId,
        enabled: true,
        default: true,
        modelId: 'claude-sonnet-4-6',
        version: 1,
      })

      // Version fence: a stale expectedVersion refuses with the current one.
      const stale = await channel.execute(
        commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
          installationId,
          expectedVersion: 0,
          patch: { enabled: false },
        })
      )
      expect(errorCode(stale)).toBe('stale_version')

      // launchDefault launches the USER default with the preference's model.
      const launched = okValue(
        await channel.execute(
          commandFor(
            'dev.session.launchDefault',
            SCOPE_A,
            {
              runtimeSessionId: session.id,
              expectedGeneration: session.generation,
              agentProfileId: 'profile-2',
              agentProfileVersion: 1,
            },
            { resource: sessionResource(session) }
          )
        )
      )
      expect(launched).toMatchObject({
        installationId,
        modelId: 'claude-sonnet-4-6',
      })

      // Reset-to-discovered clears the stored overlay: the effective page
      // returns to Pi-first and later launches use it.
      const reset = okValue(
        await channel.execute(commandFor('dev.harness.preferenceReset', SCOPE_A, {}))
      )
      const resetItems = reset.items as Array<Record<string, unknown>>
      expect(resetItems).toHaveLength(1)
      expect(resetItems[0]).toMatchObject({
        harnessInstallationId: shell.piStatus().installationId,
        default: true,
      })
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('a stored workspace default outlives its installation and can still be cleared', async () => {
    const installationId = randomUUID()
    const shell = await boot({ seedAcpInstallation: { id: installationId } })
    try {
      const channel = await shell.openChannel()
      okValue(
        await channel.execute(
          commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
            installationId,
            expectedVersion: 0,
            patch: { enabled: true, default: true },
          })
        )
      )
      // The installation disappears (uninstalled, or lost in a rescan).
      writeFileSync(
        join(shell.dataDir, 'dev-runtime', 'discovery', 'inventory.json'),
        JSON.stringify({ schemaVersion: 1, savedAt: new Date().toISOString(), records: [] })
      )
      // It cannot be made the default again, and an unknown id still refuses.
      expect(
        errorCode(
          await channel.execute(
            commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
              installationId,
              expectedVersion: 1,
              patch: { default: true },
            })
          )
        )
      ).toBe('not_found')
      expect(
        errorCode(
          await channel.execute(
            commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
              installationId: randomUUID(),
              expectedVersion: 0,
              patch: { default: false },
            })
          )
        )
      ).toBe('not_found')
      // The stored default is still listed, and clearing it is accepted.
      const listed = okValue(
        await channel.execute(commandFor('dev.harness.preferences', SCOPE_A, {}))
      )
      expect(
        (listed.items as Array<Record<string, unknown>>).some(
          (item) => item.harnessInstallationId === installationId && item.default === true
        )
      ).toBe(true)
      const cleared = okValue(
        await channel.execute(
          commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
            installationId,
            expectedVersion: 1,
            patch: { default: false },
          })
        )
      )
      expect(cleared).toMatchObject({
        harnessInstallationId: installationId,
        default: false,
        version: 2,
      })
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('a workspace-chosen non-Pi default launches with Pi absent and never installs it', async () => {
    const installationId = randomUUID()
    let bootstrapCalls = 0
    const shell = await boot({
      onInstall: async () => {
        bootstrapCalls += 1
      },
      seedAcpInstallation: { id: installationId },
    })
    try {
      const channel = await shell.openChannel()
      // Pi is not installed on this host and is never installed here.
      expect(shell.piStatus().installationId).toBeUndefined()
      const session = await createSession(shell.host(), channel)
      const preference = okValue(
        await channel.execute(
          commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
            installationId,
            expectedVersion: 0,
            patch: { enabled: true, default: true },
          })
        )
      )
      expect(preference).toMatchObject({
        harnessInstallationId: installationId,
        enabled: true,
        default: true,
      })

      // The workspace-chosen non-Pi default launches on its own authority:
      // no Pi install path is consulted.
      const launched = okValue(
        await channel.execute(
          commandFor(
            'dev.session.launchDefault',
            SCOPE_A,
            {
              runtimeSessionId: session.id,
              expectedGeneration: session.generation,
              agentProfileId: 'profile-1',
              agentProfileVersion: 1,
            },
            { resource: sessionResource(session) }
          )
        )
      )
      expect(launched).toMatchObject({
        runtimeSessionId: session.id,
        installationId,
        state: 'starting',
      })
      expect(bootstrapCalls).toBe(0)
      expect(shell.piStatus().installationId).toBeUndefined()
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('a disabled default is never auto-launched; resolution falls back to the root default', async () => {
    const installationId = randomUUID()
    const shell = await boot({
      seedAcpInstallation: { id: installationId },
    })
    try {
      const channel = await shell.openChannel()
      await installPi(channel)
      const session = await createSession(shell.host(), channel)
      okValue(
        await channel.execute(
          commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
            installationId,
            expectedVersion: 0,
            patch: { enabled: false, default: true },
          })
        )
      )
      // The disabled default is skipped, not launched.
      const launched = okValue(
        await channel.execute(
          commandFor(
            'dev.session.launchDefault',
            SCOPE_A,
            {
              runtimeSessionId: session.id,
              expectedGeneration: session.generation,
              agentProfileId: 'profile-1',
              agentProfileVersion: 1,
            },
            { resource: sessionResource(session) }
          )
        )
      )
      expect(launched.installationId).toBe(shell.piStatus().installationId)
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('an explicit default that is not launchable refuses with its typed reason', async () => {
    const authRequired = randomUUID()
    const unhealthy = randomUUID()
    const shell = await boot({
      seedAcpInstallation: { id: authRequired, auth: 'required' },
    })
    try {
      const channel = await shell.openChannel()
      const session = await createSession(shell.host(), channel)
      // Install a second connection with bad health for the second refusal.
      seedInventoryConnection(shell.dataDir, SCOPE_A, { id: unhealthy, health: 'unhealthy' })
      okValue(
        await channel.execute(
          commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
            installationId: authRequired,
            expectedVersion: 0,
            patch: { enabled: true, default: true },
          })
        )
      )
      const authRefused = await channel.execute(
        commandFor(
          'dev.session.launchDefault',
          SCOPE_A,
          {
            runtimeSessionId: session.id,
            expectedGeneration: session.generation,
            agentProfileId: 'profile-1',
            agentProfileVersion: 1,
          },
          { resource: sessionResource(session) }
        )
      )
      expect(errorCode(authRefused)).toBe('auth_required')

      // Swap the default to the unhealthy installation: same refusal shape.
      okValue(
        await channel.execute(
          commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
            installationId: authRequired,
            expectedVersion: 1,
            patch: { default: false },
          })
        )
      )
      okValue(
        await channel.execute(
          commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
            installationId: unhealthy,
            expectedVersion: 0,
            patch: { enabled: true, default: true },
          })
        )
      )
      const healthRefused = await channel.execute(
        commandFor(
          'dev.session.launchDefault',
          SCOPE_A,
          {
            runtimeSessionId: session.id,
            expectedGeneration: session.generation,
            agentProfileId: 'profile-1',
            agentProfileVersion: 1,
          },
          { resource: sessionResource(session) }
        )
      )
      expect(errorCode(healthRefused)).toBe('unavailable')
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)
})

describe('preference reset-to-defaults contract (#400 residue)', () => {
  const PROJECT_B = '00000000-0000-4000-8000-0000000000ac'

  async function expressPreferences(
    channel: Awaited<ReturnType<Boot['openChannel']>>,
    installationId: string
  ) {
    // A global default with a preferred model plus a project-scoped default:
    // the full stored overlay.
    okValue(
      await channel.execute(
        commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
          installationId,
          expectedVersion: 0,
          patch: { enabled: true, default: true, modelId: 'test-model' },
        })
      )
    )
    okValue(
      await channel.execute(
        commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
          installationId,
          expectedVersion: 0,
          projectId: PROJECT_B,
          patch: { enabled: true, default: true },
        })
      )
    )
  }

  test('scope-wide reset clears the whole stored overlay; nothing but Pi-first remains', async () => {
    const installationId = randomUUID()
    const shell = await boot({
      seedAcpInstallation: { id: installationId },
    })
    try {
      const channel = await shell.openChannel()
      await installPi(channel)
      await expressPreferences(channel, installationId)
      expect(
        (
          okValue(await channel.execute(commandFor('dev.harness.preferences', SCOPE_A, {})))
            .items as unknown[]
        ).length
      ).toBe(2)

      // Reset the WHOLE overlay.
      const reset = okValue(
        await channel.execute(commandFor('dev.harness.preferenceReset', SCOPE_A, {}))
      )
      const items = reset.items as Array<Record<string, unknown>>
      // Exactly the synthesized Pi root default remains: no user record
      // (enabled flag, ordering, global/project defaults, preferred model)
      // survived — those live only in the cleared overlay.
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({
        harnessInstallationId: shell.piStatus().installationId,
        enabled: true,
        default: true,
      })
      expect(items[0]!.projectId).toBeUndefined()

      // Reset returns to version-0 addressing: the installation is
      // re-addressable fresh, with no stale-version memory.
      const recreated = okValue(
        await channel.execute(
          commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
            installationId,
            expectedVersion: 0,
            patch: { enabled: true },
          })
        )
      )
      expect(recreated).toMatchObject({ version: 1, enabled: true })

      // What persists: the Pi installation stays ready (discovery and
      // runs are never touched by a preference reset).
      expect(shell.piStatus()).toMatchObject({ state: 'ready' })
      okValue(await channel.execute(commandFor('dev.harness.runs', SCOPE_A, {})))
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('per-project reset clears only that project slice; global defaults persist', async () => {
    const installationId = randomUUID()
    const shell = await boot({
      seedAcpInstallation: { id: installationId },
    })
    try {
      const channel = await shell.openChannel()
      await installPi(channel)
      await expressPreferences(channel, installationId)

      const reset = okValue(
        await channel.execute(
          commandFor('dev.harness.preferenceReset', SCOPE_A, { projectId: PROJECT_B })
        )
      )
      const items = reset.items as Array<Record<string, unknown>>
      // The global default record survives; the project slice is gone.
      expect(items.some((item) => item.projectId === undefined && item.default === true)).toBe(true)
      expect(items.some((item) => item.projectId === PROJECT_B)).toBe(false)

      // The surviving global default still resolves for a project launch.
      const session = await createSession(shell.host(), channel)
      const launched = okValue(
        await channel.execute(
          commandFor(
            'dev.session.launchDefault',
            SCOPE_A,
            {
              runtimeSessionId: session.id,
              expectedGeneration: session.generation,
              agentProfileId: 'profile-1',
              agentProfileVersion: 1,
            },
            { resource: sessionResource(session) }
          )
        )
      )
      expect(launched.installationId).toBe(installationId)
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('reset without any stored preference is an idempotent no-op', async () => {
    const shell = await boot()
    try {
      const channel = await shell.openChannel()
      await installPi(channel)
      const reset = okValue(
        await channel.execute(commandFor('dev.harness.preferenceReset', SCOPE_A, {}))
      )
      const items = reset.items as Array<Record<string, unknown>>
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({
        harnessInstallationId: shell.piStatus().installationId,
        default: true,
      })
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)
})

describe('observed run status through the gate (#400)', () => {
  async function launchFirst(shell: Boot, channel: Awaited<ReturnType<Boot['openChannel']>>) {
    await installPi(channel)
    const session = await createSession(shell.host(), channel)
    const run = okValue(
      await channel.execute(
        commandFor(
          'dev.session.launchDefault',
          SCOPE_A,
          {
            runtimeSessionId: session.id,
            expectedGeneration: session.generation,
            agentProfileId: 'profile-1',
            agentProfileVersion: 1,
          },
          { resource: sessionResource(session) }
        )
      )
    )
    // The launch activates the session: the live generation is bumped.
    const live = { ...session, generation: session.generation + 1 }
    return { session: live, run: run as Record<string, unknown> }
  }

  function statusCommand(
    session: { id: string; generation: number },
    runId: string,
    state: string,
    overrides: Partial<DevCommand> = {}
  ): DevCommand {
    return commandFor(
      'dev.harness.runStatus',
      SCOPE_A,
      {
        runtimeSessionId: session.id,
        expectedGeneration: session.generation,
        harnessRunId: runId,
        state,
        source: 'acp',
      },
      { resource: sessionResource(session), ...overrides }
    )
  }

  test('requests only a fixed native notification for an unfocused durable run transition', async () => {
    let shell: Boot | undefined
    let windowFocused = false
    let focusedSessionId: string | undefined
    const published: Array<{ event: string; payload: unknown }> = []
    const requests: NativeNotificationRequest[] = []
    const publisher = createHarnessRunNotificationPublisher({
      readRuns: () => shell?.host().harness?.history.list() ?? [],
      focusedSessionId: () => focusedSessionId,
      windowFocused: () => windowFocused,
      request: (intent) => {
        requestNativeChatNotification(
          { showNotification: (request) => requests.push(request) },
          intent
        )
      },
    })

    shell = await boot({
      publish: (event, payload) => {
        published.push({ event, payload })
        publisher.onPublishedEvent(event, payload)
      },
    })
    publisher.seed()
    try {
      const channel = await shell.openChannel()
      const { session, run } = await launchFirst(shell, channel)
      const runId = String(run.id)

      // The selected session is suppressed while its native window is focused.
      focusedSessionId = session.id
      windowFocused = true
      okValue(await channel.execute(statusCommand(session, runId, 'working')))
      okValue(await channel.execute(statusCommand(session, runId, 'awaiting_input')))
      expect(requests).toEqual([])

      focusedSessionId = undefined
      windowFocused = false
      okValue(await channel.execute(statusCommand(session, runId, 'working')))
      okValue(await channel.execute(statusCommand(session, runId, 'awaiting_input')))
      expect(
        published.some(
          ({ event, payload }) =>
            event === 'dev.harness.updated' &&
            typeof payload === 'object' &&
            payload !== null &&
            'kind' in payload &&
            payload.kind === 'run.status'
        )
      ).toBe(true)
      expect(
        shell
          .host()
          .harness?.history.list()
          .map((item) => item.state)
      ).toEqual(['awaiting_input'])
      expect(requests).toEqual([{ title: 'ADEA', body: 'A conversation needs your input.' }])
    } finally {
      publisher.dispose()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('legal transitions apply, stamp completion, and feed the canonical event stream', async () => {
    const shell = await boot()
    try {
      const channel = await shell.openChannel()
      const { session, run } = await launchFirst(shell, channel)
      const runId = String(run.id)
      // starting → working (an observed structured-transport fact).
      const working = okValue(await channel.execute(statusCommand(session, runId, 'working')))
      expect(working).toMatchObject({ id: runId, state: 'working' })
      // working → awaiting_input → working → completed.
      expect(
        okValue(await channel.execute(statusCommand(session, runId, 'awaiting_input')))
      ).toMatchObject({ state: 'awaiting_input' })
      expect(
        okValue(await channel.execute(statusCommand(session, runId, 'working')))
      ).toMatchObject({ state: 'working' })
      const completed = okValue(
        await channel.execute(
          commandFor(
            'dev.harness.runStatus',
            SCOPE_A,
            {
              runtimeSessionId: session.id,
              expectedGeneration: session.generation,
              harnessRunId: runId,
              state: 'completed',
              source: 'native',
            },
            { resource: sessionResource(session) }
          )
        )
      )
      expect(completed).toMatchObject({ state: 'completed' })
      expect(typeof completed.finishedAt).toBe('string')

      // The transitions surfaced as canonical events on the session stream.
      const events = shell.host().harness!.events.read(session.id)
      const kinds = events.map((event) => event.kind)
      expect(kinds).toContain('run.created')
      expect(kinds).toContain('run.starting')
      expect(kinds).toContain('run.ready')
      expect(kinds).toContain('run.completed')
      expect(kinds).toContain('session.completed')

      // Idempotent same-state observation returns the run unchanged.
      const replay = await channel.execute(
        commandFor(
          'dev.harness.runStatus',
          SCOPE_A,
          {
            runtimeSessionId: session.id,
            expectedGeneration: session.generation,
            harnessRunId: runId,
            state: 'completed',
            source: 'native',
          },
          { resource: sessionResource(session) }
        )
      )
      expect(errorCode(replay)).toBe('already_completed')

      // The run history lists the terminal state with pagination bounds.
      const runs = okValue(
        await channel.execute(
          commandFor('dev.harness.runs', SCOPE_A, { runtimeSessionId: session.id })
        )
      )
      expect((runs.items as Array<Record<string, unknown>>)[0]).toMatchObject({
        state: 'completed',
      })
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('illegal transitions, terminal reruns, and gate negatives fail closed', async () => {
    const shell = await boot()
    try {
      const channel = await shell.openChannel()
      const { session, run } = await launchFirst(shell, channel)
      const runId = String(run.id)

      // starting → completed is not a canonical edge (it never ran).
      const illegal = await channel.execute(statusCommand(session, runId, 'completed'))
      expect(errorCode(illegal)).toBe('invalid_state')

      // Advance to working, then attempt a rewind: working → starting is a
      // rewind, not a fact.
      okValue(await channel.execute(statusCommand(session, runId, 'working')))
      const rewind = await channel.execute(statusCommand(session, runId, 'starting'))
      expect(errorCode(rewind)).toBe('invalid_state')

      // Stale generation refuses before the machine runs.
      const stale = await channel.execute(
        statusCommand({ ...session, generation: session.generation + 9 }, runId, 'working')
      )
      expect(errorCode(stale)).toBe('stale_generation')

      // Foreign scope refuses at the gate.
      const foreign = await channel.execute(
        commandFor(
          'dev.harness.runStatus',
          OTHER_SCOPE,
          {
            runtimeSessionId: session.id,
            expectedGeneration: session.generation,
            harnessRunId: runId,
            state: 'working',
            source: 'acp',
          },
          { resource: sessionResource(session) }
        )
      )
      expect(errorCode(foreign)).toBe('channel_unauthorized')

      // A foreign run id is not_found, never a cross-session mutation.
      const foreignRun = await channel.execute(statusCommand(session, randomUUID(), 'working'))
      expect(errorCode(foreignRun)).toBe('not_found')

      // Terminal: cancel then observe → already_completed.
      const cancelled = okValue(
        await channel.execute(
          commandFor(
            'dev.session.cancelHarness',
            SCOPE_A,
            {
              runtimeSessionId: session.id,
              expectedGeneration: session.generation,
              harnessRunId: runId,
            },
            { resource: sessionResource(session) }
          )
        )
      )
      // No lane confirmed the stop, so the run ends disconnected, never claimed cancelled.
      expect(cancelled).toMatchObject({ state: 'disconnected' })
      // Cancel bumped the live generation (to +1): a stale binding refuses
      // first, and under the live generation the terminal run refuses
      // re-observation.
      const fenced = await channel.execute(
        statusCommand({ ...session, generation: session.generation + 5 }, runId, 'working')
      )
      expect(errorCode(fenced)).toBe('stale_generation')
      const rerun = await channel.execute(
        statusCommand({ ...session, generation: session.generation + 1 }, runId, 'working')
      )
      expect(errorCode(rerun)).toBe('already_completed')
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)
})

// Harness default and session override independence (#1211). The stored
// default (installation + its explicit model), an explicit session override
// (`launchHarness`) and a model-only launch are separate inputs: none may
// rewrite another's stored record, and no model may cross to a different
// installation. Every launch uses a fresh session so generation and live-run
// state cannot couple the cases.
describe('harness default and session override independence (#1211)', () => {
  async function sessionOnly(channel: Awaited<ReturnType<Boot['openChannel']>>) {
    const reply = await channel.execute(
      commandFor('dev.session.create', SCOPE_A, {
        projectId: '00000000-0000-4000-8000-0000000000aa',
        repoId: '00000000-0000-4000-8000-0000000000ab',
        worktreeId: randomUUID(),
      })
    )
    if (!reply.ok) throw new Error(`session create failed: ${JSON.stringify(reply.error)}`)
    return reply.value as { id: string; generation: number; version: number; projectId: string }
  }

  async function preferenceRecords(channel: Awaited<ReturnType<Boot['openChannel']>>) {
    return okValue(await channel.execute(commandFor('dev.harness.preferences', SCOPE_A, {})))
      .items as Array<Record<string, unknown>>
  }

  test('a traditional-session default launches its own installation and model without Pi', async () => {
    const traditional = randomUUID()
    let bootstrapCalls = 0
    const shell = await boot({
      onInstall: async () => {
        bootstrapCalls += 1
      },
      seedAcpInstallation: { id: traditional },
    })
    try {
      const channel = await shell.openChannel()
      okValue(
        await channel.execute(
          commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
            installationId: traditional,
            expectedVersion: 0,
            patch: { enabled: true, default: true, modelId: 'traditional-model-a' },
          })
        )
      )
      const session = await createSession(shell.host(), channel)
      const launched = okValue(
        await channel.execute(
          commandFor(
            'dev.session.launchDefault',
            SCOPE_A,
            {
              runtimeSessionId: session.id,
              expectedGeneration: session.generation,
              agentProfileId: 'profile-1',
              agentProfileVersion: 1,
            },
            { resource: sessionResource(session) }
          )
        )
      )
      expect(launched).toMatchObject({
        installationId: traditional,
        modelId: 'traditional-model-a',
      })
      // Pi was never installed and never became the launch target.
      expect(shell.piStatus().installationId).toBeUndefined()
      expect(bootstrapCalls).toBe(0)
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('an explicit session override and a model-only launch never rewrite the stored default or its model', async () => {
    const traditional = randomUUID()
    const shell = await boot({
      seedAcpInstallation: { id: traditional },
    })
    try {
      const channel = await shell.openChannel()
      await installPi(channel)
      const pi = shell.piStatus().installationId as string
      okValue(
        await channel.execute(
          commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
            installationId: traditional,
            expectedVersion: 0,
            patch: { enabled: true, default: true, modelId: 'traditional-model-a' },
          })
        )
      )
      const before = await preferenceRecords(channel)

      // Explicit session override: a different installation with its own model.
      const overrideSession = await createSession(shell.host(), channel)
      const override = okValue(
        await channel.execute(
          commandFor(
            'dev.session.launchHarness',
            SCOPE_A,
            {
              runtimeSessionId: overrideSession.id,
              expectedGeneration: overrideSession.generation,
              harnessInstallationId: pi,
              agentProfileId: 'profile-1',
              agentProfileVersion: 1,
              modelId: 'pi-override-model',
            },
            { resource: sessionResource(overrideSession) }
          )
        )
      )
      expect(override).toMatchObject({ installationId: pi, modelId: 'pi-override-model' })
      expect(await preferenceRecords(channel)).toEqual(before)

      // Model-only launch: the default harness with an explicit model. The
      // default's installation is kept; the explicit model wins for this run only.
      const modelOnlySession = await sessionOnly(channel)
      const modelOnly = okValue(
        await channel.execute(
          commandFor(
            'dev.session.launchDefault',
            SCOPE_A,
            {
              runtimeSessionId: modelOnlySession.id,
              expectedGeneration: modelOnlySession.generation,
              agentProfileId: 'profile-1',
              agentProfileVersion: 1,
              modelId: 'explicit-model-b',
            },
            { resource: sessionResource(modelOnlySession) }
          )
        )
      )
      expect(modelOnly).toMatchObject({ installationId: traditional, modelId: 'explicit-model-b' })
      expect(await preferenceRecords(channel)).toEqual(before)

      // The stored default still launches its own stored model afterwards.
      const storedSession = await sessionOnly(channel)
      const stored = okValue(
        await channel.execute(
          commandFor(
            'dev.session.launchDefault',
            SCOPE_A,
            {
              runtimeSessionId: storedSession.id,
              expectedGeneration: storedSession.generation,
              agentProfileId: 'profile-1',
              agentProfileVersion: 1,
            },
            { resource: sessionResource(storedSession) }
          )
        )
      )
      expect(stored).toMatchObject({ installationId: traditional, modelId: 'traditional-model-a' })
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('switching the default keeps each harness model; a disabled default never lends its model or launches', async () => {
    const traditional = randomUUID()
    const shell = await boot({
      seedAcpInstallation: { id: traditional },
    })
    try {
      const channel = await shell.openChannel()
      await installPi(channel)
      const pi = shell.piStatus().installationId as string
      okValue(
        await channel.execute(
          commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
            installationId: traditional,
            expectedVersion: 0,
            patch: { enabled: true, default: true, modelId: 'traditional-model-a' },
          })
        )
      )
      // Pi gets its own explicit model without becoming the default.
      okValue(
        await channel.execute(
          commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
            installationId: pi,
            expectedVersion: 0,
            patch: { enabled: true, modelId: 'pi-model-m' },
          })
        )
      )
      // Making Pi the default clears the other default flag only.
      okValue(
        await channel.execute(
          commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
            installationId: pi,
            expectedVersion: 1,
            patch: { default: true },
          })
        )
      )
      const afterSwitch = await preferenceRecords(channel)
      const byInstallation = (id: string) =>
        afterSwitch.find((record) => record.harnessInstallationId === id)
      expect(byInstallation(traditional)).toMatchObject({
        default: false,
        modelId: 'traditional-model-a',
      })
      expect(byInstallation(pi)).toMatchObject({ default: true, modelId: 'pi-model-m' })

      // The new default launches with its own model, never the old one.
      const newDefault = await createSession(shell.host(), channel)
      const launchedNew = okValue(
        await channel.execute(
          commandFor(
            'dev.session.launchDefault',
            SCOPE_A,
            {
              runtimeSessionId: newDefault.id,
              expectedGeneration: newDefault.generation,
              agentProfileId: 'profile-1',
              agentProfileVersion: 1,
            },
            { resource: sessionResource(newDefault) }
          )
        )
      )
      expect(launchedNew).toMatchObject({ installationId: pi, modelId: 'pi-model-m' })

      // Disabling the explicit default leaves no default: a disabled Pi is never the root default
      // either, so the launch refuses typed and no stored model crosses over to anything.
      okValue(
        await channel.execute(
          commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
            installationId: pi,
            expectedVersion: 2,
            patch: { enabled: false },
          })
        )
      )
      const fallbackSession = await sessionOnly(channel)
      const refused = await channel.execute(
        commandFor(
          'dev.session.launchDefault',
          SCOPE_A,
          {
            runtimeSessionId: fallbackSession.id,
            expectedGeneration: fallbackSession.generation,
            agentProfileId: 'profile-1',
            agentProfileVersion: 1,
          },
          { resource: sessionResource(fallbackSession) }
        )
      )
      expect(errorCode(refused)).toBe('capability_unavailable')
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)
})

describe('device-wide default harness', () => {
  async function launchDefault(
    channel: Awaited<ReturnType<Boot['openChannel']>>,
    session: Awaited<ReturnType<typeof createSession>>
  ) {
    return channel.execute(
      commandFor(
        'dev.session.launchDefault',
        SCOPE_A,
        {
          runtimeSessionId: session.id,
          expectedGeneration: session.generation,
          agentProfileId: 'profile-1',
          agentProfileVersion: 1,
        },
        { resource: sessionResource(session) }
      )
    )
  }

  test('reads, sets and clears behind a version fence and rejects unknown families', async () => {
    const shell = await boot()
    try {
      const channel = await shell.openChannel()
      const empty = okValue(
        await channel.execute(commandFor('dev.harness.deviceDefault', SCOPE_A, {}))
      )
      expect(empty).toMatchObject({ version: 0 })
      expect(empty.family).toBeUndefined()

      const unknown = await channel.execute(
        commandFor('dev.harness.deviceDefaultUpdate', SCOPE_A, {
          family: 'not-a-harness',
          expectedVersion: 0,
        })
      )
      expect(errorCode(unknown)).toBe('invalid_state')

      const set = okValue(
        await channel.execute(
          commandFor('dev.harness.deviceDefaultUpdate', SCOPE_A, {
            family: 'codex',
            expectedVersion: 0,
          })
        )
      )
      expect(set).toMatchObject({ family: 'codex', version: 1 })

      const stale = await channel.execute(
        commandFor('dev.harness.deviceDefaultUpdate', SCOPE_A, {
          family: 'pi',
          expectedVersion: 0,
        })
      )
      expect(errorCode(stale)).toBe('stale_version')

      const cleared = okValue(
        await channel.execute(
          commandFor('dev.harness.deviceDefaultUpdate', SCOPE_A, { expectedVersion: 1 })
        )
      )
      expect(cleared).toMatchObject({ version: 2 })
      expect(cleared.family).toBeUndefined()
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('launchDefault follows the device default, a workspace default overrides it, clearing restores it', async () => {
    const claude = randomUUID()
    const codex = randomUUID()
    const shell = await boot({
      seedAcpInstallation: { id: claude, family: 'claude-code' },
    })
    try {
      seedInventoryConnection(shell.dataDir, SCOPE_A, { id: codex, family: 'codex' })
      const channel = await shell.openChannel()
      await installPi(channel)
      const session = await createSession(shell.host(), channel)

      okValue(
        await channel.execute(
          commandFor('dev.harness.deviceDefaultUpdate', SCOPE_A, {
            family: 'claude-code',
            expectedVersion: 0,
          })
        )
      )
      // The Pi root default yields: the effective list is empty.
      const effective = okValue(
        await channel.execute(commandFor('dev.harness.preferences', SCOPE_A, {}))
      )
      expect(effective.items).toEqual([])
      const viaDevice = okValue(await launchDefault(channel, session))
      expect(viaDevice).toMatchObject({ installationId: claude })

      // A workspace default overrides the device default.
      okValue(
        await channel.execute(
          commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
            installationId: codex,
            expectedVersion: 0,
            patch: { enabled: true, default: true },
          })
        )
      )
      const fresh = await createAnotherSession(channel)
      expect(okValue(await launchDefault(channel, fresh))).toMatchObject({ installationId: codex })

      // Clearing the workspace default falls back to the device default.
      okValue(
        await channel.execute(
          commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
            installationId: codex,
            expectedVersion: 1,
            patch: { default: false },
          })
        )
      )
      const again = await createAnotherSession(channel)
      expect(okValue(await launchDefault(channel, again))).toMatchObject({ installationId: claude })
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('a device default that is not installed here refuses typed instead of launching another harness', async () => {
    const shell = await boot()
    try {
      const channel = await shell.openChannel()
      await installPi(channel)
      const session = await createSession(shell.host(), channel)
      okValue(
        await channel.execute(
          commandFor('dev.harness.deviceDefaultUpdate', SCOPE_A, {
            family: 'codex',
            expectedVersion: 0,
          })
        )
      )
      const refused = await launchDefault(channel, session)
      expect(errorCode(refused)).toBe('capability_unavailable')
      if (!refused.ok) {
        expect(refused.error.remediation?.action).toBe('dev.harness.inventoryRefresh')
      }
      const runs = okValue(await channel.execute(commandFor('dev.harness.runs', SCOPE_A, {})))
      expect((runs.items as unknown[]).length).toBe(0)
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)
})

describe('device default launch against a moving world', () => {
  const codexReport = {
    connections: [
      {
        family: 'codex',
        displayName: 'Codex',
        provenance: 'user_managed' as const,
        executableIdentity: '/opt/test/bin/codex',
        executableLabel: 'codex (path)',
        protocol: 'native' as const,
        acpAvailability: 'unavailable' as const,
        version: '1.2.3',
        auth: 'ready' as const,
        health: 'healthy' as const,
        capabilities: ['native', 'models', 'resume'],
        sessionOperations: ['session.new', 'session.resume'],
        entitlementHints: ['user_managed', 'native_auth'],
        limitations: ['history_is_native_not_adea'],
        models: [],
      },
    ],
    diagnostics: [],
  }

  /** A discovery source that reports Codex only once the test lets it, so a launch can be held mid-scan. */
  function gatedSource() {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const state = { probing: false, release }
    const source: HarnessDiscoverySource = {
      driverId: 'test-local',
      driverVersion: '1',
      transport: 'direct_local',
      discover: async () => {
        state.probing = true
        await gate
        return codexReport
      },
    }
    return { source, state }
  }

  async function waitForProbe(state: { probing: boolean }) {
    for (let waited = 0; !state.probing && waited < 5_000; waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(state.probing).toBe(true)
  }

  async function setDeviceDefault(
    channel: Awaited<ReturnType<Boot['openChannel']>>,
    family: string | undefined,
    expectedVersion = 0
  ) {
    okValue(
      await channel.execute(
        commandFor('dev.harness.deviceDefaultUpdate', SCOPE_A, {
          ...(family !== undefined ? { family } : {}),
          expectedVersion,
        })
      )
    )
  }

  function launchWith(
    channel: Awaited<ReturnType<Boot['openChannel']>>,
    session: Awaited<ReturnType<typeof createSession>>
  ) {
    return channel.execute(
      commandFor(
        'dev.session.launchDefault',
        SCOPE_A,
        {
          runtimeSessionId: session.id,
          expectedGeneration: session.generation,
          agentProfileId: 'profile-1',
          agentProfileVersion: 1,
        },
        { resource: sessionResource(session) }
      )
    )
  }

  async function runCount(channel: Awaited<ReturnType<Boot['openChannel']>>) {
    const runs = okValue(await channel.execute(commandFor('dev.harness.runs', SCOPE_A, {})))
    return (runs.items as unknown[]).length
  }

  test('a session archived while discovery runs launches nothing', async () => {
    const { source, state } = gatedSource()
    const shell = await boot({ discoverySources: [source] })
    try {
      const channel = await shell.openChannel()
      const session = await createSession(shell.host(), channel)
      await setDeviceDefault(channel, 'codex')
      const launching = launchWith(channel, session)
      await waitForProbe(state)
      okValue(
        await channel.execute(
          commandFor(
            'dev.session.archive',
            SCOPE_A,
            { runtimeSessionId: session.id, expectedGeneration: session.generation },
            { resource: sessionResource(session) }
          )
        )
      )
      state.release()
      const refused = await launching
      expect(['stale_generation', 'invalid_state']).toContain(errorCode(refused))
      expect(await runCount(channel)).toBe(0)
    } finally {
      state.release()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('a default that changes while discovery runs asks for a fresh launch', async () => {
    const { source, state } = gatedSource()
    const shell = await boot({ discoverySources: [source] })
    try {
      const channel = await shell.openChannel()
      const session = await createSession(shell.host(), channel)
      await setDeviceDefault(channel, 'codex')
      const launching = launchWith(channel, session)
      await waitForProbe(state)
      await setDeviceDefault(channel, undefined, 1)
      state.release()
      const refused = await launching
      expect(errorCode(refused)).toBe('invalid_state')
      expect(await runCount(channel)).toBe(0)
    } finally {
      state.release()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('an installation the user disabled is not launched as the device default', async () => {
    const codex = randomUUID()
    const shell = await boot({
      seedAcpInstallation: { id: codex, family: 'codex' },
    })
    try {
      const channel = await shell.openChannel()
      const session = await createSession(shell.host(), channel)
      await setDeviceDefault(channel, 'codex')
      okValue(
        await channel.execute(
          commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
            installationId: codex,
            expectedVersion: 0,
            patch: { enabled: false },
          })
        )
      )
      const refused = await launchWith(channel, session)
      expect(errorCode(refused)).toBe('capability_unavailable')
      expect(await runCount(channel)).toBe(0)

      okValue(
        await channel.execute(
          commandFor('dev.harness.preferenceUpdate', SCOPE_A, {
            installationId: codex,
            expectedVersion: 1,
            patch: { enabled: true },
          })
        )
      )
      expect(okValue(await launchWith(channel, session))).toMatchObject({ installationId: codex })
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)
})

describe('a launch probes the install it names (probe on use)', () => {
  test('an install found on disk but never run is probed and launched, not refused', async () => {
    const probes: string[] = []
    const source: HarnessDiscoverySource = {
      driverId: 'test-local',
      driverVersion: '1',
      transport: 'direct_local',
      discover: async ({ probe }) => {
        const run = probe === undefined || probe('codex')
        if (run) probes.push('codex')
        const connection = codexFound(run)
        return { connections: [connection], diagnostics: [] }
      },
    }
    const shell = await boot({ discoverySources: [source] })
    try {
      const channel = await shell.openChannel()
      const session = await createSession(shell.host(), channel)
      // An automatic scan finds Codex without running it: listed, but not checked yet.
      const found = okValue(
        await channel.execute(
          commandFor('dev.harness.inventoryRefresh', SCOPE_A, { probe: 'none' })
        )
      ) as { items: { id: string; family: string; eligibility: { eligible: boolean } }[] }
      const codex = found.items.find((item) => item.family === 'codex')!
      expect(codex.eligibility.eligible).toBe(false)
      expect(probes).toEqual([])

      const launched = await channel.execute(
        commandFor(
          'dev.session.launchHarness',
          SCOPE_A,
          {
            runtimeSessionId: session.id,
            expectedGeneration: session.generation,
            harnessInstallationId: codex.id,
            agentProfileId: 'profile-1',
            agentProfileVersion: 1,
          },
          { resource: sessionResource(session) }
        )
      )
      expect(okValue(launched)).toMatchObject({ installationId: codex.id })
      expect(probes).toEqual(['codex'])
    } finally {
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)
})

/** Codex as discovery reports it: probed (version, healthy) or only found on disk. */
function codexFound(probed: boolean) {
  return {
    family: 'codex',
    displayName: 'Codex',
    provenance: 'user_managed' as const,
    executableIdentity: '/opt/test/bin/codex',
    executableLabel: 'codex (path)',
    protocol: 'native' as const,
    acpAvailability: 'unavailable' as const,
    ...(probed ? { version: '1.2.3' } : { unprobed: true }),
    auth: 'ready' as const,
    health: probed ? ('healthy' as const) : ('degraded' as const),
    capabilities: ['native', 'models', 'resume'],
    sessionOperations: ['session.new', 'session.resume'],
    entitlementHints: ['user_managed', 'native_auth'],
    limitations: ['history_is_native_not_adea'],
    models: [],
  }
}
