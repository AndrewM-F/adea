// Harness-in-PTY spawn path and observed-exit discipline (#400 residue).
//
// Pins the second deferred #400 residue: a launch with the `attachTerminal`
// intent spawns the host-resolved harness executable as the PTY child of a
// NEW terminal bound to the runtime session (argv spawn pre-`starting`, the
// terminal register's own spawn patterns), binds the run to the terminal
// id/generation, and derives later status ONLY from Core-OBSERVED
// terminations:
// - a spawn failure refuses the launch typed before any run record exists;
// - an attachTerminal launch on a host without a terminal runtime refuses
//   `capability_unavailable`;
// - the observed exit code maps through the canonical machine (0 → completed,
//   non-zero → failed, null/signalled → disconnected — a signal is never an
//   exit status), never overwrites a terminal state, and demotes an illegal
//   edge to `disconnected` while preserving the observed code in the detail;
// - a notice naming another terminal or generation never moves the run.
// Full-stack tests run a real Herdr Core and a real (stub) harness executable
// that exits when told to; the register-level tests inject the exit
// subscription and the clock. No real vendor harness is ever spawned.
import { describe, expect, test } from 'bun:test'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  devCommandProofMessage,
  type DevCommand,
  type DevOperation,
  type DevReply,
  type RuntimeSession,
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
import { registerHarnessRuntime } from '../shell/src/dev-runtime/harness/register'
import type {
  ManagedPiDriver,
  ManagedPiStatus,
} from '../shell/src/dev-runtime/harness/managed-pi-driver'
import { createManagedPiDriver } from '../shell/src/dev-runtime/harness/managed-pi-driver'
import { startTestCore, type TestCore } from './fixtures/real-core'
import type { WorktreeService } from '../shell/src/dev-runtime/worktrees/service'
import { commandFor, errorOf, okValue } from './fixtures/dev-runtime-commands'

const SHELL_HOST = '127.0.0.1'
const SHELL_PORT = 4803
const SHELL_ORIGIN = `http://${SHELL_HOST}:${SHELL_PORT}`

const SCOPE_A: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const SESSION = {
  credential: 'c'.repeat(43),
  sessionId: 'sess-ptyspawn-0000-0001',
  expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
}

const PINNED_ARCHIVE = new TextEncoder().encode('adea-managed-pi-placeholder-archive-v1')
const DEFAULT_ARCHIVE = () => Promise.resolve(PINNED_ARCHIVE)

const WORKTREE_ID = '00000000-0000-4000-8000-0000000000bb'
const PROJECT_ID = '00000000-0000-4000-8000-0000000000aa'
const REPO_ID = '00000000-0000-4000-8000-0000000000ab'
const WORKTREE_ROOT = join(tmpdir(), 'adea-pty-spawn-worktree')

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

/** Worktree stand-in whose canonical roots satisfy terminal creation. */
const fakeWorktreeService = {
  getWorktree: (scope: Scope, worktreeId: string) => ({
    id: worktreeId,
    scope,
    projectId: PROJECT_ID,
    repoId: REPO_ID,
    canonicalRoot: WORKTREE_ROOT,
    rootIdentity: { device: '1', inode: '2', mtimeNs: '3', size: '4' },
    generation: 1,
    lifecycle: 'ready',
  }),
} as unknown as WorktreeService

/** Boots the full composition on a real Herdr Core. */
async function boot(
  options: {
    withCore?: boolean
    /** Boots a second shell on an earlier boot's data and Core, as a restarted app would be. */
    restartOf?: { dataDir: string; core: TestCore | undefined }
  } = {}
): Promise<{
  core: TestCore | undefined
  authority: ReturnType<typeof createChannelAuthority>
  host(): DevRuntimeHost
  dataDir: string
  /** The Core terminals of this boot, newest state. */
  coreTerminals(): Array<{ address: string; argv: string[]; cwd: string; state: string }>
  /** Replaces the installed managed Pi with a stub that exits with the code written to `exit`. */
  installStubHarness(executable: string): void
  /** Tells the stub harness to exit with this code. */
  exitHarnessWith(code: number): void
  /** Makes the stub harness report this state over OSC 7501. */
  reportHarnessState(state: string): void
  stop(): Promise<void>
  openChannel(): Promise<{
    execute(command: DevCommand): Promise<DevReply>
  }>
}> {
  const dataDir =
    options.restartOf?.dataDir ?? mkdtempSync(join(tmpdir(), 'adea-harness-ptyspawn-'))
  const stateDir = join(dataDir, 'desktop-state')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  if (!options.restartOf) {
    writeFileSync(join(stateDir, 'device.key'), randomBytes(32), { mode: 0o600 })
  }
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

  mkdirSync(WORKTREE_ROOT, { recursive: true })
  const core: TestCore | undefined = options.restartOf
    ? options.restartOf.core
    : options.withCore === false
      ? undefined
      : await startTestCore()
  const exitFile = join(dataDir, 'harness-exit')
  const reportFile = join(dataDir, 'harness-report')

  const host = createDevRuntimeHost({
    credentialStore: createInMemoryVaultKeyStore(),
    authority,
    gateway,
    dataDir,
    scope: identity.currentScope(),
    identity,
    approvalVerifier: createOwnerApprovalVerifier({ dataDir }),
    runtimeRoot: join(dataDir, 'dev-runtime', 'runtime'),
    ...(core ? { core: core.host } : {}),
    runLsof: () => Promise.resolve(''),
    resolveDns: () => Promise.resolve([]),
    worktreeService: fakeWorktreeService,
    managedPi: createManagedPiDriver({
      scope: SCOPE_A,
      dataDir,
      installRoot: join(dataDir, 'managed-pi-install'),
      resolvePinnedArchive: DEFAULT_ARCHIVE,
    }),
  })
  mkdirSync(join(dataDir, 'dev-runtime', 'runtime'), { recursive: true })
  return {
    core,
    authority,
    host: () => host,
    dataDir,
    coreTerminals: () =>
      core
        ? [...core.host.terminals().values()].map((entry) => ({
            address: entry.address,
            argv: entry.argv,
            cwd: entry.cwd,
            state: entry.state,
          }))
        : [],
    installStubHarness(executable) {
      writeFileSync(
        executable,
        `#!/bin/sh\nwhile [ ! -e '${reportFile}' ] && [ ! -e '${exitFile}' ]; do sleep 0.05; done\n[ -e '${reportFile}' ] && printf '\\033]7501;state=%s\\007' "$(cat '${reportFile}')"\nwhile [ ! -e '${exitFile}' ]; do sleep 0.05; done\nexit "$(cat '${exitFile}')"\n`,
        { mode: 0o755 }
      )
      chmodSync(executable, 0o755)
    },
    exitHarnessWith: (code) => writeFileSync(exitFile, String(code)),
    reportHarnessState: (state) => writeFileSync(reportFile, state),
    stop: async () => {
      await core?.stop()
    },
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

function sessionResource(session: { id: string; generation: number }) {
  return { kind: 'runtime_session', id: session.id, generation: session.generation }
}

async function sessionReady(
  shell: Awaited<ReturnType<typeof boot>>,
  channel: Awaited<ReturnType<ReturnType<typeof boot>['openChannel']>>
): Promise<{ id: string; generation: number }> {
  shell.host().projectSession?.upsertProject({
    id: PROJECT_ID,
    scope: SCOPE_A,
    repoIds: [REPO_ID],
    lifecycle: 'ready',
    version: 1,
  })
  return okValue(
    await channel.execute(
      commandFor('dev.session.create', SCOPE_A, {
        projectId: PROJECT_ID,
        repoId: REPO_ID,
        worktreeId: WORKTREE_ID,
      })
    )
  ) as unknown as { id: string; generation: number }
}

async function installManagedPi(
  channel: Awaited<ReturnType<ReturnType<typeof boot>['openChannel']>>,
  shell?: Awaited<ReturnType<typeof boot>>
): Promise<void> {
  okValue(await channel.execute(commandFor('dev.harness.managedPiInstall', SCOPE_A, {})))
  // The pinned archive is a placeholder: swap in a real executable that the
  // test can end with a chosen exit code.
  if (shell) shell.installStubHarness(shell.host().harness!.managedPi.status().executableIdentity!)
}

/** Re-fetches the canonical session (the launch bumps its generation).
 * `dev.session.list` carries no resource binding, so it observes the current
 * record without a generation guess. */
async function currentSession(
  channel: Awaited<ReturnType<ReturnType<typeof boot>['openChannel']>>,
  id: string
): Promise<{ id: string; generation: number }> {
  const page = okValue(
    await channel.execute(commandFor('dev.session.list', SCOPE_A, {}))
  ) as unknown as { items: Array<{ id: string; generation: number }> }
  const found = page.items.find((entry) => entry.id === id)
  if (!found) throw new Error(`session ${id} disappeared from the projection`)
  return found
}

function launchCommand(
  session: { id: string; generation: number },
  installationId: string,
  options: {
    initialPrompt?: string
    attachTerminal?: boolean
    modelId?: string
    effort?: string
  } = {}
): DevCommand {
  return commandFor(
    'dev.session.launchHarness',
    SCOPE_A,
    {
      runtimeSessionId: session.id,
      expectedGeneration: session.generation,
      harnessInstallationId: installationId,
      agentProfileId: 'profile-1',
      agentProfileVersion: 1,
      ...(options.initialPrompt !== undefined ? { initialPrompt: options.initialPrompt } : {}),
      ...(options.attachTerminal !== undefined ? { attachTerminal: options.attachTerminal } : {}),
      ...(options.modelId !== undefined ? { modelId: options.modelId } : {}),
      ...(options.effort !== undefined ? { effort: options.effort } : {}),
    },
    { resource: sessionResource(session) }
  )
}

function runEventsOf(shell: Awaited<ReturnType<typeof boot>>, sessionId: string) {
  return shell
    .host()
    .harness!.events.read(sessionId)
    .filter((event) => event.sourceEventId.startsWith('host:run-'))
}

/** Bounded wait for a predicate; the exit path crosses several async hops. */
async function waitFor(predicate: () => boolean, timeoutMs = 5_000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, stepMs))
  }
}

describe('harness-in-PTY spawn through Herdr Core (#400 residue)', () => {
  test('an attachTerminal launch spawns the harness executable and binds the run to the terminal', async () => {
    const shell = await boot()
    try {
      const channel = await shell.openChannel()
      const session = await sessionReady(shell, channel)
      await installManagedPi(channel, shell)
      const installationId = shell.host().harness!.managedPi.status().installationId!

      const launched = okValue(
        await channel.execute(launchCommand(session, installationId, { attachTerminal: true }))
      ) as unknown as {
        id: string
        terminalId: string
        terminalGeneration: number
        state: string
      }
      // The run was born bound to the terminal: the harness process IS the
      // process of a real Core terminal.
      expect(launched.state).toBe('starting')
      expect(launched.terminalId).toBeString()
      expect(launched.terminalGeneration).toBe(1)

      // The spawned argv is the host-resolved executable identity in the
      // authorized worktree root — never renderer input, never a shell.
      expect(shell.coreTerminals()).toHaveLength(1)
      const spawned = shell.coreTerminals()[0]!
      expect(spawned.argv).toEqual([shell.host().harness!.managedPi.status().executableIdentity!])
      expect(realpathSync(spawned.cwd)).toBe(realpathSync(WORKTREE_ROOT))

      // The run's terminal is a first-class terminal on the session.
      const terminals = okValue(
        await channel.execute(
          commandFor('dev.terminal.list', SCOPE_A, { runtimeSessionId: session.id })
        )
      ) as unknown as { items: Array<{ id: string; runtimeSessionId: string; state: string }> }
      expect(terminals.items).toHaveLength(1)
      expect(terminals.items[0]!.id).toBe(launched.terminalId)
      expect(terminals.items[0]!.state).toBe('running')

      // run.created/run.starting carry the spawn provenance (pre-starting
      // spawn, post-record events), and the stream shows the binding.
      const starting = runEventsOf(shell, session.id).find((event) => event.kind === 'run.starting')
      expect(starting).toBeDefined()
      expect(starting!.payload).toMatchObject({
        harnessRunId: launched.id,
        transport: 'pty_process',
        terminalId: launched.terminalId,
        terminalGeneration: 1,
      })

      // A repeat attachTerminal launch on the live identical run is
      // idempotent: the same run returns and no second process spawns.
      const relaunched = okValue(
        await channel.execute(
          launchCommand({ ...session, generation: session.generation + 1 }, installationId, {
            attachTerminal: true,
          })
        )
      ) as unknown as { id: string }
      expect(relaunched.id).toBe(launched.id)
      expect(shell.coreTerminals()).toHaveLength(1)
    } finally {
      await shell.stop()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('a launch never hands back a run whose terminal exited unobserved', async () => {
    const shell = await boot()
    try {
      const channel = await shell.openChannel()
      const session = await sessionReady(shell, channel)
      await installManagedPi(channel, shell)
      const installationId = shell.host().harness!.managedPi.status().installationId!
      const launched = okValue(
        await channel.execute(launchCommand(session, installationId, { attachTerminal: true }))
      ) as unknown as { id: string; terminalId: string }

      // The app restarts: the old shell stops listening to Core, and a new shell on the same data
      // and the same Core never bound an exit observer to the run. The harness then exits.
      shell.host().terminal!.dispose()
      const restarted = await boot({ restartOf: { dataDir: shell.dataDir, core: shell.core } })
      const restartedChannel = await restarted.openChannel()
      expect(restarted.host().harness!.history.get(launched.id)?.state).toBe('starting')
      shell.exitHarnessWith(0)
      await waitFor(() => shell.coreTerminals().every((terminal) => terminal.state === 'finished'))
      rmSync(join(shell.dataDir, 'harness-exit'))

      // Launching again starts a fresh run on a fresh terminal, and the old run is ended.
      const live = await currentSession(restartedChannel, session.id)
      const relaunched = okValue(
        await restartedChannel.execute(
          launchCommand(live, installationId, { attachTerminal: true })
        )
      ) as unknown as { id: string; terminalId: string; state: string }
      expect(relaunched.id).not.toBe(launched.id)
      expect(relaunched.terminalId).not.toBe(launched.terminalId)
      const old = restarted.host().harness!.history.get(launched.id)!
      expect(old.state).toBe('disconnected')
      expect(
        restarted
          .host()
          .harness!.events.read(session.id)
          .some((event) => event.sourceEventId === `host:run-exit:${launched.id}:unobserved`)
      ).toBe(true)
      expect(
        shell.coreTerminals().filter((terminal) => terminal.state !== 'finished')
      ).toHaveLength(1)
      shell.exitHarnessWith(0)
    } finally {
      await shell.stop()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('a Core-observed zero exit completes the working run', async () => {
    const shell = await boot()
    try {
      const channel = await shell.openChannel()
      const session = await sessionReady(shell, channel)
      await installManagedPi(channel, shell)
      const installationId = shell.host().harness!.managedPi.status().installationId!
      const launched = okValue(
        await channel.execute(launchCommand(session, installationId, { attachTerminal: true }))
      ) as unknown as { id: string; terminalId: string }

      // Drive the canonical machine to working through the observed-status
      // gate, so the later exit edge is legal (completed from working).
      const live = await currentSession(channel, session.id)
      okValue(
        await channel.execute(
          commandFor(
            'dev.harness.runStatus',
            SCOPE_A,
            {
              runtimeSessionId: session.id,
              expectedGeneration: live.generation,
              harnessRunId: launched.id,
              state: 'working',
              source: 'host',
              detail: 'test observation',
            },
            { resource: sessionResource(live) }
          )
        )
      )

      // Core OBSERVES the harness process exiting zero.
      shell.exitHarnessWith(0)
      await waitFor(() => {
        const run = shell.host().harness!.history.get(launched.id)
        return run?.state === 'completed'
      })
      const run = shell.host().harness!.history.get(launched.id)!
      expect(run.state).toBe('completed')
      expect(run.finishedAt).toBeString()

      // The observed exit surfaced as canonical run/session events.
      const allEvents = shell.host().harness!.events.read(session.id)
      const kinds = allEvents.map((event) => event.kind)
      expect(kinds).toContain('run.completed')
      expect(kinds).toContain('session.completed')
      const exitEvent = allEvents.find((event) =>
        event.sourceEventId.startsWith(`host:run-exit:${launched.id}`)
      )
      expect(exitEvent!.payload).toMatchObject({
        terminalId: launched.terminalId,
        exitCode: 0,
      })
      const sessionExit = allEvents.find((event) =>
        event.sourceEventId.startsWith(`host:session-exit:${launched.id}`)
      )
      expect(sessionExit).toMatchObject({ kind: 'session.completed' })
    } finally {
      await shell.stop()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('a state the harness reports over OSC 7501 moves the run; nothing else does', async () => {
    const shell = await boot()
    try {
      const channel = await shell.openChannel()
      const session = await sessionReady(shell, channel)
      await installManagedPi(channel, shell)
      const installationId = shell.host().harness!.managedPi.status().installationId!
      const launched = okValue(
        await channel.execute(launchCommand(session, installationId, { attachTerminal: true }))
      ) as unknown as { id: string }
      const stateOf = () => shell.host().harness!.history.get(launched.id)?.state
      // The harness runs, says nothing, and the run stays where the launch put it.
      await Bun.sleep(400)
      expect(stateOf()).toBe('starting')
      // The program itself reports working; Core parses it and Adea follows.
      shell.reportHarnessState('working')
      await waitFor(() => stateOf() === 'working')
      const event = shell
        .host()
        .harness!.events.read(session.id)
        .find((entry) => entry.sourceEventId.startsWith(`host:run-status:${launched.id}`))
      expect(event!.payload).toMatchObject({ source: 'terminal_fallback', reported: 'working' })
    } finally {
      await shell.stop()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('a Core-observed non-zero exit fails the run; a spawn failure refuses the launch', async () => {
    const shell = await boot()
    try {
      const channel = await shell.openChannel()
      const session = await sessionReady(shell, channel)
      await installManagedPi(channel, shell)
      const installationId = shell.host().harness!.managedPi.status().installationId!
      const launched = okValue(
        await channel.execute(launchCommand(session, installationId, { attachTerminal: true }))
      ) as unknown as { id: string }

      // Non-zero observed exit while still starting: failed is a legal edge.
      shell.exitHarnessWith(1)
      await waitFor(() => {
        const run = shell.host().harness!.history.get(launched.id)
        return run?.state === 'failed'
      })

      // A spawn failure refuses the launch typed and fabricates NO run
      // record: nothing observable ever existed. Core cannot start an
      // executable that is gone.
      const live = await currentSession(channel, session.id)
      const before = shell.host().harness!.history.list().length
      rmSync(shell.host().harness!.managedPi.status().executableIdentity!)
      const failed = errorOf(
        await channel.execute(launchCommand(live, installationId, { attachTerminal: true }))
      )
      expect(failed.code).toBe('spawn_failed')
      expect(shell.host().harness!.history.list().length).toBe(before)
    } finally {
      await shell.stop()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('a launch with a model and a reasoning level starts the harness with its own flags, and a level it does not take refuses before anything starts', async () => {
    const shell = await boot()
    try {
      const channel = await shell.openChannel()
      const session = await sessionReady(shell, channel)
      await installManagedPi(channel, shell)
      const installationId = shell.host().harness!.managedPi.status().installationId!
      const executable = shell.host().harness!.managedPi.status().executableIdentity!

      // Pi takes `--model` and `--thinking`; the host builds both from validated values.
      const refused = errorOf(
        await channel.execute(
          launchCommand(session, installationId, {
            attachTerminal: true,
            modelId: 'openai/gpt-5',
            effort: 'max',
          })
        )
      )
      expect(refused.code).toBe('invalid_state')
      expect(refused.message).toContain('low, medium, high, xhigh')
      // Nothing started and no run was recorded.
      expect(shell.coreTerminals()).toHaveLength(0)
      expect(shell.host().harness!.history.list()).toHaveLength(0)
      // A model name that could be read as a flag is refused too.
      const flagLike = errorOf(
        await channel.execute(
          launchCommand(session, installationId, { attachTerminal: true, modelId: '--yolo' })
        )
      )
      expect(flagLike.code).toBe('invalid_state')
      expect(shell.coreTerminals()).toHaveLength(0)

      const launched = okValue(
        await channel.execute(
          launchCommand(session, installationId, {
            attachTerminal: true,
            modelId: 'openai/gpt-5',
            effort: 'high',
          })
        )
      ) as unknown as { modelId?: string; effort?: string }
      expect(launched).toMatchObject({ modelId: 'openai/gpt-5', effort: 'high' })
      expect(shell.coreTerminals()[0]!.argv).toEqual([
        executable,
        '--model',
        'openai/gpt-5',
        '--thinking',
        'high',
      ])
      // The run's creation fact records what it was launched with.
      const created = runEventsOf(shell, session.id).find((event) => event.kind === 'run.created')
      expect(created!.payload).toMatchObject({ modelId: 'openai/gpt-5', effort: 'high' })
    } finally {
      await shell.stop()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('an attachTerminal launch without a terminal runtime refuses capability_unavailable', async () => {
    const shell = await boot({ withCore: false })
    try {
      const channel = await shell.openChannel()
      const session = await sessionReady(shell, channel)
      await installManagedPi(channel)
      const installationId = shell.host().harness!.managedPi.status().installationId!
      expect(shell.host().terminal).toBeUndefined()
      const refused = errorOf(
        await channel.execute(launchCommand(session, installationId, { attachTerminal: true }))
      )
      expect(refused.code).toBe('capability_unavailable')
      // No run record, no PTY: the refusal preceded any fabrication.
      expect(shell.host().harness!.history.list()).toHaveLength(0)
      expect(shell.coreTerminals()).toHaveLength(0)

      // The same launch without the intent still succeeds (PTY-backed flow).
      const launched = okValue(
        await channel.execute(
          launchCommand({ ...session, generation: session.generation }, installationId)
        )
      )
      expect(launched).toMatchObject({ state: 'starting' })
      expect((launched as { terminalId?: string }).terminalId).toBeUndefined()
    } finally {
      await shell.stop()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)
})

// ── register-level exit-observation discipline (injected clock + scripted
//    seams): the mapping rules that cannot be produced by the fake PTY ──────

type ExitNotice = { terminalId: string; generation: number; exitCode: number | null }
type StatusNotice = {
  terminalId: string
  generation: number
  status: {
    state: 'idle' | 'working' | 'done' | 'blocked' | 'error'
    kind?: 'permission' | 'question' | 'auth'
  }
}

function registerRig(
  options: {
    spawnOk?: boolean
    /** What Core already holds as the program's last report when the run binds. */
    alreadyReported?: StatusNotice
  } = {}
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-ptyspawn-rig-'))
  let nowMs = 1_000_000
  const clock = () => nowMs
  const sessions = new Map<string, RuntimeSession>()
  const session: RuntimeSession = {
    id: '00000000-0000-4000-8000-0000000000d1',
    scope: SCOPE_A,
    projectId: PROJECT_ID,
    repoId: REPO_ID,
    worktreeId: WORKTREE_ID,
    lifecycle: 'ready',
    archived: false,
    projection: 'structured',
    generation: 1,
    version: 1,
  }
  sessions.set(session.id, session)
  const spawnSeamInputs: Array<{ runtimeSessionId: string; worktreeId: string; shell: string }> = []
  const exitObservers = new Set<(notice: ExitNotice) => void>()
  const statusObservers = new Set<(notice: StatusNotice) => void>()
  const managedPi: ManagedPiDriver = (() => {
    const status: ManagedPiStatus = {
      scope: SCOPE_A,
      driverId: 'managed-pi-test',
      driverVersion: '1',
      pinnedVersion: '1.0.0',
      state: 'ready',
      installationId: '00000000-0000-4000-8000-0000000000e1',
      resolvedVersion: '1.0.0',
      executableIdentity: '/opt/adea/managed-pi',
      executableLabel: 'managed-pi',
      observedAt: new Date(nowMs).toISOString(),
      generation: 1,
    }
    return {
      driverId: 'managed-pi-test',
      driverVersion: '1',
      pinnedVersion: '1.0.0',
      status: () => status,
      ensureInstalled: () => Promise.resolve(status),
    }
  })()
  const providers: Partial<Record<DevOperation, (command: DevCommand) => unknown>> = {}
  const authority = {
    registerCommandProvider: (
      operation: DevOperation,
      provider: (command: DevCommand) => unknown
    ) => {
      providers[operation] = provider
    },
    registerStreamProvider: () => {},
  }
  const registration = registerHarnessRuntime({
    authority: authority as never,
    scope: SCOPE_A,
    dataDir,
    resolveSession: (id) => sessions.get(id),
    persistSession: (next) => sessions.set(next.id, next),
    managedPi,
    now: clock,
    spawnHarnessTerminal: (request) => {
      spawnSeamInputs.push(request)
      if (options.spawnOk === false) {
        return { ok: false as const, code: 'spawn_failed', message: 'scripted spawn failure' }
      }
      return { ok: true as const, terminalId: 'term-rig-1', terminalGeneration: 1 }
    },
    observeTerminalExit: (cb) => {
      exitObservers.add(cb)
      return () => {
        exitObservers.delete(cb)
      }
    },
    readTerminalStatus: () => options.alreadyReported,
    observeTerminalStatus: (cb) => {
      statusObservers.add(cb)
      return () => {
        statusObservers.delete(cb)
      }
    },
  })
  async function launch(attachTerminal: boolean): Promise<Record<string, unknown>> {
    return providers['dev.session.launchHarness']!(
      commandFor(
        'dev.session.launchHarness',
        SCOPE_A,
        {
          runtimeSessionId: session.id,
          expectedGeneration: session.generation,
          harnessInstallationId: managedPi.status().installationId!,
          agentProfileId: 'profile-1',
          agentProfileVersion: 1,
          ...(attachTerminal ? { attachTerminal: true } : {}),
        },
        { resource: sessionResource(session) }
      )
    ) as Promise<Record<string, unknown>>
  }
  function drive(to: 'working'): void {
    const current = sessions.get(session.id) ?? session
    providers['dev.harness.runStatus']!(
      commandFor(
        'dev.harness.runStatus',
        SCOPE_A,
        {
          runtimeSessionId: session.id,
          expectedGeneration: current.generation,
          harnessRunId: (registration.history.list()[0] as { id: string }).id,
          state: to,
          source: 'host',
        },
        { resource: sessionResource(current) }
      )
    )
  }
  const cleanup = () => rmSync(dataDir, { recursive: true, force: true })
  return {
    registration,
    session,
    /** The CURRENT persisted session (launch bumps the generation). */
    currentSession: () => {
      const found = sessions.get(session.id)
      if (!found) throw new Error('rig session vanished')
      return found
    },
    spawnSeamInputs,
    emitExit: (notice: ExitNotice) => {
      for (const observer of exitObservers) observer(notice)
    },
    emitStatus: (notice: StatusNotice) => {
      for (const observer of statusObservers) observer(notice)
    },
    statusObserverCount: () => statusObservers.size,
    call: (operation: DevOperation, body: Record<string, unknown>): unknown =>
      providers[operation]!(
        commandFor(operation, SCOPE_A, body, {
          resource: sessionResource(
            (() => {
              const found = sessions.get(session.id)
              if (!found) throw new Error('rig session vanished')
              return found
            })()
          ),
        })
      ),
    launch,
    drive,
    advanceTime: (ms: number) => {
      nowMs += ms
    },
    cleanup,
  }
}

describe('observed-exit mapping discipline (#400 residue)', () => {
  test('a signalled process maps to disconnected and never to an exit status', async () => {
    const rig = registerRig()
    try {
      const run = (await rig.launch(true)) as { id: string; terminalId: string }
      expect(run.terminalId).toBe('term-rig-1')
      expect(rig.spawnSeamInputs[0]).toMatchObject({
        runtimeSessionId: rig.session.id,
        worktreeId: WORKTREE_ID,
        shell: '/opt/adea/managed-pi',
      })
      rig.advanceTime(5_000)
      rig.drive('working')
      // exitCode null = Core observed the process end by signal.
      rig.emitExit({ terminalId: 'term-rig-1', generation: 1, exitCode: null })
      const observed = rig.registration.history.get(run.id)!
      expect(observed.state).toBe('disconnected')
      expect(observed.finishedAt).toBe(new Date(1_005_000).toISOString())
      const exitEvent = rig.registration.events
        .read(rig.session.id)
        .find((event) => event.kind === 'run.disconnected')
      expect(exitEvent).toBeDefined()
      expect(exitEvent!.payload).toMatchObject({ exitCode: null })
    } finally {
      rig.cleanup()
    }
  })

  test('a zero exit from an illegal edge demotes to disconnected and preserves the code', async () => {
    const rig = registerRig()
    try {
      const run = (await rig.launch(true)) as { id: string }
      // The run is still `starting`: completed is an illegal edge from there.
      rig.emitExit({ terminalId: 'term-rig-1', generation: 1, exitCode: 0 })
      const observed = rig.registration.history.get(run.id)!
      expect(observed.state).toBe('disconnected')
      const exitEvent = rig.registration.events
        .read(rig.session.id)
        .find((event) => event.kind === 'run.disconnected')
      expect((exitEvent!.payload as { detail: string }).detail).toContain('demoted')
      expect((exitEvent!.payload as { exitCode: number }).exitCode).toBe(0)
    } finally {
      rig.cleanup()
    }
  })

  test('a notice naming another terminal never moves the run or consumes the subscription', async () => {
    const rig = registerRig()
    try {
      const run = (await rig.launch(true)) as { id: string }
      rig.drive('working')
      rig.emitExit({ terminalId: 'term-other', generation: 1, exitCode: 0 })
      expect(rig.registration.history.get(run.id)!.state).toBe('working')
      // The matching notice is the one that lands, exactly once.
      rig.emitExit({ terminalId: 'term-rig-1', generation: 1, exitCode: 0 })
      expect(rig.registration.history.get(run.id)!.state).toBe('completed')
      const exitEvents = rig.registration.events
        .read(rig.session.id)
        .filter((event) => event.sourceEventId.startsWith('host:run-exit:'))
      expect(exitEvents).toHaveLength(1)
    } finally {
      rig.cleanup()
    }
  })

  test('a bound-terminal notice at a foreign generation is consumed without applying', async () => {
    const rig = registerRig()
    try {
      const run = (await rig.launch(true)) as { id: string }
      rig.drive('working')
      // The bound terminal exits once; a notice that does not carry the
      // bound generation is not this run's process observation.
      rig.emitExit({ terminalId: 'term-rig-1', generation: 9, exitCode: 0 })
      expect(rig.registration.history.get(run.id)!.state).toBe('working')
      const exitEvents = rig.registration.events
        .read(rig.session.id)
        .filter((event) => event.sourceEventId.startsWith('host:run-exit:'))
      expect(exitEvents).toHaveLength(0)
    } finally {
      rig.cleanup()
    }
  })

  test('a stopped terminal run keeps its stop when the exit arrives and a failed spawn fabricates nothing', async () => {
    const rig = registerRig()
    try {
      const run = (await rig.launch(true)) as { id: string }
      const current = rig.currentSession()
      await rig.call('dev.session.cancelHarness', {
        runtimeSessionId: rig.session.id,
        expectedGeneration: current.generation,
        harnessRunId: run.id,
      })
      // A terminal run has no lane to confirm the stop, so Adea lets go of it as disconnected.
      expect(rig.registration.history.get(run.id)!.state).toBe('disconnected')
      rig.emitExit({ terminalId: 'term-rig-1', generation: 1, exitCode: 0 })
      expect(rig.registration.history.get(run.id)!.state).toBe('disconnected')
      const exitEvents = rig.registration.events
        .read(rig.session.id)
        .filter((event) => event.sourceEventId.startsWith('host:run-exit:'))
      expect(exitEvents).toHaveLength(0)

      // Spawn failure: the launch refuses typed and NO run record exists.
      const failing = registerRig({ spawnOk: false })
      try {
        await expect(failing.launch(true)).rejects.toMatchObject({ code: 'spawn_failed' })
        expect(failing.registration.history.list()).toHaveLength(0)
        expect(failing.spawnSeamInputs).toHaveLength(1)
      } finally {
        failing.cleanup()
      }
    } finally {
      rig.cleanup()
    }
  })
})

describe('program-reported status (OSC 7501) drives the bound run', () => {
  const report = (
    state: StatusNotice['status']['state'],
    kind?: 'permission' | 'question' | 'auth',
    generation = 1,
    terminalId = 'term-rig-1'
  ): StatusNotice => ({ terminalId, generation, status: { state, ...(kind ? { kind } : {}) } })

  test('reported states move the run through the canonical machine, labelled as terminal-derived', async () => {
    const rig = registerRig()
    try {
      const run = (await rig.launch(true)) as { id: string }
      const state = () => rig.registration.history.get(run.id)!.state
      expect(state()).toBe('starting')
      rig.emitStatus(report('working'))
      expect(state()).toBe('working')
      rig.emitStatus(report('blocked', 'permission'))
      expect(state()).toBe('awaiting_approval')
      rig.emitStatus(report('working'))
      expect(state()).toBe('working')
      rig.emitStatus(report('blocked', 'question'))
      expect(state()).toBe('awaiting_input')
      rig.emitStatus(report('working'))
      rig.emitStatus(report('idle'))
      expect(state()).toBe('awaiting_input')
      rig.emitStatus(report('done'))
      expect(state()).toBe('awaiting_input')
      const events = rig.registration.events
        .read(rig.session.id)
        .filter((event) => event.sourceEventId.startsWith('host:run-status:'))
      expect(events.length).toBeGreaterThanOrEqual(6)
      expect(events[0]!.payload).toMatchObject({ source: 'terminal_fallback', reported: 'working' })
    } finally {
      rig.cleanup()
    }
  })

  test('a report made before the run bound to the terminal is still applied', async () => {
    const rig = registerRig({ alreadyReported: report('blocked', 'permission') })
    try {
      const run = (await rig.launch(true)) as { id: string }
      expect(rig.registration.history.get(run.id)!.state).toBe('awaiting_approval')
    } finally {
      rig.cleanup()
    }
  })

  test('an error report, another terminal, or another generation moves nothing', async () => {
    const rig = registerRig()
    try {
      const run = (await rig.launch(true)) as { id: string }
      rig.emitStatus(report('working'))
      rig.emitStatus(report('error'))
      rig.emitStatus(report('blocked', 'permission', 1, 'term-other'))
      rig.emitStatus(report('blocked', 'permission', 9))
      expect(rig.registration.history.get(run.id)!.state).toBe('working')
    } finally {
      rig.cleanup()
    }
  })

  test('a report never reopens an ended run, and the subscription ends with the terminal', async () => {
    const rig = registerRig()
    try {
      const run = (await rig.launch(true)) as { id: string }
      rig.emitStatus(report('working'))
      expect(rig.statusObserverCount()).toBe(1)
      rig.emitExit({ terminalId: 'term-rig-1', generation: 1, exitCode: 0 })
      expect(rig.registration.history.get(run.id)!.state).toBe('completed')
      expect(rig.statusObserverCount()).toBe(0)
      rig.emitStatus(report('working'))
      expect(rig.registration.history.get(run.id)!.state).toBe('completed')
    } finally {
      rig.cleanup()
    }
  })
})
