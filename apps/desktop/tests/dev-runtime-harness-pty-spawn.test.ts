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
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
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
import { createHarnessRunNotificationPublisher } from '../shell/src/notifications/harness-run-notifications'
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
import { nodeShellDetectionDeps } from '../shell/src/dev-runtime/terminal/shells'
import { inventoryPiRunner, seedPiInventory, waitForPiReady } from './fixtures/pi-install'
import { startTestCore, type TestCore } from './fixtures/real-core'
import type { WorktreeService } from '../shell/src/dev-runtime/worktrees/service'
import { commandFor, errorOf, okValue } from './fixtures/dev-runtime-commands'

const SHELL_HOST = '127.0.0.1'
const SHELL_PORT = 4803
const SHELL_ORIGIN = `http://${SHELL_HOST}:${SHELL_PORT}`

/** The id the stubbed installer records Pi under. */
const PI_INSTALLATION_ID = '00000000-0000-4000-8000-0000000000f1'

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

/** Shell detection that names bash, found on PATH, as the account's login shell. */
function bashLoginShell() {
  const bash = Bun.which('bash')
  if (!bash) throw new Error('these tests need bash on PATH')
  const deps = nodeShellDetectionDeps({})
  return { ...deps, accountShell: () => bash }
}

/** Boots the full composition on a real Herdr Core. */
async function boot(
  options: {
    withCore?: boolean
    /** Boots a second shell on an earlier boot's data and Core, as a restarted app would be. */
    restartOf?: { dataDir: string; core: TestCore | undefined }
    /**
     * Runs the harness inside the login shell, as production does. Off by default here: most
     * tests pin the harness-as-program path (a host with no wrapped login shell).
     */
    harnessInShell?: boolean
  } = {}
): Promise<{
  core: TestCore | undefined
  authority: ReturnType<typeof createChannelAuthority>
  host(): DevRuntimeHost
  dataDir: string
  /** The Core terminals of this boot, newest state. */
  coreTerminals(): Array<{ address: string; argv: string[]; cwd: string; state: string }>
  /** Where the stubbed installer puts Pi. */
  piExecutable: string
  /** Replaces the installed Pi with a stub that exits with the code written to `exit`. */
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

  const pi = inventoryPiRunner({ dataDir, scope: SCOPE_A, installationId: PI_INSTALLATION_ID })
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
    harnessInstallRunner: pi.run,
    harnessInShell: options.harnessInShell ?? false,
    // The login shell is this machine's bash, whatever the account record or $SHELL name: a CI
    // container's account shell can be /bin/sh, which the wrapper does not take, and the harness
    // would then run as the terminal's program.
    ...(options.harnessInShell ? { shellDetection: bashLoginShell() } : {}),
  })
  mkdirSync(join(dataDir, 'dev-runtime', 'runtime'), { recursive: true })
  return {
    core,
    authority,
    host: () => host,
    dataDir,
    piExecutable: pi.executable,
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

/** Installs Pi the way the dev view does and answers its installation id once ready. */
async function installPi(
  channel: Awaited<ReturnType<ReturnType<typeof boot>['openChannel']>>,
  shell?: Awaited<ReturnType<typeof boot>>
): Promise<string> {
  okValue(await channel.execute(commandFor('dev.harness.install', SCOPE_A, { harnessId: 'pi' })))
  const ready = await waitForPiReady(() =>
    channel.execute(commandFor('dev.harness.installStatus', SCOPE_A, { harnessId: 'pi' }))
  )
  // The stubbed installer writes a placeholder: swap in an executable that the test can end
  // with a chosen exit code.
  if (shell) shell.installStubHarness(shell.piExecutable)
  return ready.installationId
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
      const installationId = await installPi(channel, shell)

      const launched = okValue(
        await channel.execute(launchCommand(session, installationId, { attachTerminal: true }))
      ) as unknown as {
        id: string
        terminalId: string
        terminalGeneration: number
        state: string
        nativeConversationId: string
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
      // Pi takes the id of its new conversation (`--session-id`), so the run records it.
      expect(launched.nativeConversationId).toMatch(/^[0-9a-f-]{36}$/)
      expect(spawned.argv).toEqual([
        shell.piExecutable,
        '--session-id',
        launched.nativeConversationId,
      ])
      expect(realpathSync(spawned.cwd)).toBe(realpathSync(WORKTREE_ROOT))
      // The run list says the conversation reopens in a terminal: the rule session sleep checks,
      // so the client offers Sleep only where the host would take it.
      const listedRuns = okValue(
        await channel.execute(
          commandFor('dev.harness.runs', SCOPE_A, { runtimeSessionId: session.id, limit: 20 })
        )
      ) as unknown as { items: Array<{ id: string; reopensInTerminal?: true }> }
      expect(listedRuns.items.find((run) => run.id === launched.id)?.reopensInTerminal).toBe(true)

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

  test('a run whose terminal ended while the app was closed reads ended after the restart', async () => {
    // Live cert 2026-11-28 (main e1468baed): a Dev session whose claude ended when the app quit
    // still read "Running" after relaunch, and its project kept "1 running".
    const shell = await boot()
    try {
      const channel = await shell.openChannel()
      const session = await sessionReady(shell, channel)
      const installationId = await installPi(channel, shell)
      const launched = okValue(
        await channel.execute(launchCommand(session, installationId, { attachTerminal: true }))
      ) as unknown as { id: string; terminalId: string }

      // The app quits: the old shell stops listening to Core, and the harness exits while nothing
      // listens. The next start finds the run active and its terminal finished.
      shell.host().terminal!.dispose()
      shell.exitHarnessWith(0)
      await waitFor(() => shell.coreTerminals().every((terminal) => terminal.state === 'finished'))
      rmSync(join(shell.dataDir, 'harness-exit'))
      const restarted = await boot({ restartOf: { dataDir: shell.dataDir, core: shell.core } })
      await restarted.host().harness!.reconciled
      const restartedChannel = await restarted.openChannel()

      const old = restarted.host().harness!.history.get(launched.id)!
      expect(old.state).toBe('disconnected')
      expect(old.finishedAt).toBeDefined()
      const sourceIds = restarted
        .host()
        .harness!.events.read(session.id)
        .map((event) => event.sourceEventId)
      expect(sourceIds).toContain(`host:run-exit:${launched.id}:unobserved`)
      expect(sourceIds).toContain(`host:session-exit:${launched.id}:unobserved`)
      // Nothing of the session counts as running any more.
      const listed = okValue(
        await restartedChannel.execute(
          commandFor('dev.harness.runs', SCOPE_A, { runtimeSessionId: session.id, limit: 20 })
        )
      ) as unknown as { items: Array<{ id: string; state: string }> }
      expect(listed.items.find((run) => run.id === launched.id)?.state).toBe('disconnected')

      // Launching again starts a fresh run on a fresh terminal.
      const live = await currentSession(restartedChannel, session.id)
      const relaunched = okValue(
        await restartedChannel.execute(
          launchCommand(live, installationId, { attachTerminal: true })
        )
      ) as unknown as { id: string; terminalId: string; state: string }
      expect(relaunched.id).not.toBe(launched.id)
      expect(relaunched.terminalId).not.toBe(launched.terminalId)
      expect(
        shell.coreTerminals().filter((terminal) => terminal.state !== 'finished')
      ).toHaveLength(1)
      shell.exitHarnessWith(0)
    } finally {
      await shell.stop()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('a run whose terminal outlived the app stays live after the restart and its exit is observed', async () => {
    const shell = await boot()
    try {
      const channel = await shell.openChannel()
      const session = await sessionReady(shell, channel)
      const installationId = await installPi(channel, shell)
      const launched = okValue(
        await channel.execute(launchCommand(session, installationId, { attachTerminal: true }))
      ) as unknown as { id: string; terminalId: string; terminalGeneration: number }

      // The app restarts while the harness keeps running in Core: the run is not ended for it.
      shell.host().terminal!.dispose()
      const restarted = await boot({ restartOf: { dataDir: shell.dataDir, core: shell.core } })
      await restarted.host().harness!.reconciled
      expect(restarted.host().harness!.history.get(launched.id)?.state).toBe('starting')

      // The new shell observes the surviving terminal, so its later exit ends the run.
      shell.exitHarnessWith(0)
      await waitFor(
        () => restarted.host().harness!.history.get(launched.id)?.state === 'disconnected'
      )
      const sourceIds = restarted
        .host()
        .harness!.events.read(session.id)
        .map((event) => event.sourceEventId)
      expect(sourceIds).toContain(`host:run-exit:${launched.id}:${launched.terminalGeneration}`)
      expect(sourceIds).not.toContain(`host:run-exit:${launched.id}:unobserved`)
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
      const installationId = await installPi(channel, shell)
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
      const installationId = await installPi(channel, shell)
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

  // Dec 2 feedback: Ctrl+D quits the harness, never the terminal. The harness runs inside the
  // login shell (typed at its first prompt), so quitting it leaves that shell, scrollback and all,
  // and the run still ends with the status the shell wrapper verified.
  test('a harness in the login shell ends its run when it quits and leaves the shell running', async () => {
    const shell = await boot({ harnessInShell: true })
    try {
      const channel = await shell.openChannel()
      const session = await sessionReady(shell, channel)
      const installationId = await installPi(channel, shell)
      const launched = okValue(
        await channel.execute(launchCommand(session, installationId, { attachTerminal: true }))
      ) as unknown as { id: string; terminalId: string; terminalGeneration: number }
      expect(launched.terminalGeneration).toBe(1)
      // The terminal's program is the person's shell, not the harness.
      const spawned = shell.coreTerminals()[0]!
      expect(spawned.argv[0]).not.toBe(shell.piExecutable)
      expect(spawned.argv[0]).toMatch(/(bash|zsh|fish)$/)

      // The harness was typed at the prompt and runs: its exit status ends the run.
      shell.exitHarnessWith(7)
      await waitFor(
        () => shell.host().harness!.history.get(launched.id)?.state === 'failed',
        15_000
      )
      const ended = runEventsOf(shell, session.id).find(
        (event) => event.sourceEventId === `host:run-exit:${launched.id}:1`
      )
      expect(ended!.payload).toMatchObject({ terminalId: launched.terminalId, exitCode: 7 })

      // The terminal is still there, running its shell at a prompt.
      const terminals = okValue(
        await channel.execute(
          commandFor('dev.terminal.list', SCOPE_A, { runtimeSessionId: session.id })
        )
      ) as unknown as { items: Array<{ id: string; state: string }> }
      expect(terminals.items.find((item) => item.id === launched.terminalId)?.state).toBe('running')
      expect(shell.coreTerminals()[0]!.state).toBe('live')

      // A harness that is not there is refused before anything starts, as a program would be.
      const live = await currentSession(channel, session.id)
      rmSync(shell.piExecutable)
      const failed = errorOf(
        await channel.execute(launchCommand(live, installationId, { attachTerminal: true }))
      )
      expect(failed.code).toBe('spawn_failed')
      expect(shell.coreTerminals()).toHaveLength(1)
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
      const installationId = await installPi(channel, shell)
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
      rmSync(shell.piExecutable)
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
      const installationId = await installPi(channel, shell)
      const executable = shell.piExecutable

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
      ) as unknown as { modelId?: string; effort?: string; nativeConversationId?: string }
      expect(launched).toMatchObject({ modelId: 'openai/gpt-5', effort: 'high' })
      expect(shell.coreTerminals()[0]!.argv).toEqual([
        executable,
        '--model',
        'openai/gpt-5',
        '--thinking',
        'high',
        '--session-id',
        launched.nativeConversationId!,
      ])
      // The run's creation fact records what it was launched with.
      const created = runEventsOf(shell, session.id).find((event) => event.kind === 'run.created')
      expect(created!.payload).toMatchObject({ modelId: 'openai/gpt-5', effort: 'high' })
    } finally {
      await shell.stop()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('a terminal launch hands its first prompt to the harness on its command line, never typed', async () => {
    // adea#399 device run (Dec 18): a switch or fork into Pi or Codex started the TUI with an empty
    // prompt. The prompt had been typed into the terminal before the harness was running.
    const shell = await boot()
    try {
      const channel = await shell.openChannel()
      const session = await sessionReady(shell, channel)
      const installationId = await installPi(channel, shell)
      const handoff = '[ADEA context handoff]\nFrom: Claude Code\n\n## New request\nGo on.'
      const launched = okValue(
        await channel.execute(
          launchCommand(session, installationId, { attachTerminal: true, initialPrompt: handoff })
        )
      ) as unknown as { id: string; terminalId: string; nativeConversationId: string }
      // The prompt is the last argument, after every flag.
      expect(shell.coreTerminals()[0]!.argv).toEqual([
        shell.piExecutable,
        '--session-id',
        launched.nativeConversationId,
        handoff,
      ])
      // Recorded once, as the run's first message, with the transport that carried it.
      const prompts = shell
        .host()
        .harness!.events.read(session.id)
        .filter((event) => event.sourceEventId === `host:prompt:${launched.id}`)
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toMatchObject({ kind: 'turn.user_input' })
      expect(prompts[0]!.payload).toMatchObject({
        harnessRunId: launched.id,
        transport: 'launch_argv',
        terminalId: launched.terminalId,
        bytes: new TextEncoder().encode(handoff).byteLength,
      })

      // A prompt a CLI would read as a flag is not put on its command line.
      const second = okValue(
        await channel.execute(
          commandFor('dev.session.create', SCOPE_A, {
            projectId: PROJECT_ID,
            repoId: REPO_ID,
            worktreeId: WORKTREE_ID,
          })
        )
      ) as unknown as { id: string; generation: number }
      okValue(
        await channel.execute(
          launchCommand(second, installationId, {
            attachTerminal: true,
            initialPrompt: '--help me',
          })
        )
      )
      expect(shell.coreTerminals()).toHaveLength(2)
      for (const terminal of shell.coreTerminals()) expect(terminal.argv).not.toContain('--help me')
      expect(shell.coreTerminals().map((terminal) => terminal.argv.at(-1))).toContain(' --help me')
    } finally {
      await shell.stop()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('a launch adds the launch defaults set in Settings, and a flag a shell would misread is refused', async () => {
    const shell = await boot()
    try {
      const channel = await shell.openChannel()
      const session = await sessionReady(shell, channel)
      const installationId = await installPi(channel, shell)
      const executable = shell.piExecutable

      const initial = okValue(
        await channel.execute(commandFor('dev.harness.launchDefaults', SCOPE_A, {}))
      ) as unknown as { skipPermissions: boolean; fullscreen: boolean; version: number }
      expect(initial).toMatchObject({ skipPermissions: false, fullscreen: true, version: 0 })

      const refused = errorOf(
        await channel.execute(
          commandFor('dev.harness.launchDefaultsUpdate', SCOPE_A, {
            family: 'pi',
            extraFlags: '--x; rm -rf ~',
            expectedVersion: 0,
          })
        )
      )
      expect(refused.code).toBe('invalid_state')

      const updated = okValue(
        await channel.execute(
          commandFor('dev.harness.launchDefaultsUpdate', SCOPE_A, {
            skipPermissions: true,
            family: 'pi',
            extraFlags: `--provider 'open router'`,
            expectedVersion: 0,
          })
        )
      ) as unknown as {
        skipPermissions: boolean
        version: number
        families: { family: string; args: string[] }[]
      }
      expect(updated.skipPermissions).toBe(true)
      expect(updated.version).toBe(1)
      expect(updated.families.find((entry) => entry.family === 'pi')?.args).toEqual([
        '--provider',
        'open router',
      ])
      expect(updated.families.find((entry) => entry.family === 'claude-code')?.args).toEqual([
        '--dangerously-skip-permissions',
      ])

      const stale = errorOf(
        await channel.execute(
          commandFor('dev.harness.launchDefaultsUpdate', SCOPE_A, {
            fullscreen: false,
            expectedVersion: 0,
          })
        )
      )
      expect(stale.code).toBe('stale_version')

      const launched = okValue(
        await channel.execute(launchCommand(session, installationId, { attachTerminal: true }))
      ) as unknown as { nativeConversationId?: string }
      // Pi asks for no permission, so only its extra flags are added.
      expect(shell.coreTerminals()[0]!.argv).toEqual([
        executable,
        '--provider',
        'open router',
        '--session-id',
        launched.nativeConversationId!,
      ])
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
      const installationId = await installPi(channel)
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
    /** Whether the bound terminal still runs, as the terminal runtime answers it. */
    terminalAlive?: () => boolean | undefined
    /** Ends a run's terminal on Stop, answering whether its processes are gone. */
    stopTerminal?: (terminalId: string) => Promise<boolean>
    /** The live terminals at start; absent, no start-up reconcile runs. */
    terminalCensus?: () => Promise<readonly { terminalId: string; generation: number }[]>
    /** An earlier rig's data, as a restarted app finds it. */
    dataDir?: string
    /** The session's harness runs in a sandbox. */
    sandbox?: boolean
    /** The harness's family; Pi, whose CLI takes a first prompt, unless given. */
    family?: string
    /** Whether the harness has its terminal, as the terminal runtime answers it. */
    inFront?: () => boolean
    /** Whether the terminal takes a typed message. */
    typedOk?: boolean
    firstPromptWaitMs?: number
    publish?: (event: string, payload: unknown) => void
  } = {}
) {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'adea-ptyspawn-rig-'))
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
  const spawnSeamInputs: Array<{
    runtimeSessionId: string
    worktreeId: string
    shell: string
    args?: readonly string[]
  }> = []
  /** Every prompt handed to the terminal's input. */
  const typedPrompts: string[] = []
  /** Every message typed into a harness that runs. */
  const messages: { terminalId: string; terminalGeneration: number; text: string }[] = []
  const exitObservers = new Set<(notice: ExitNotice) => void>()
  const statusObservers = new Set<(notice: StatusNotice) => void>()
  const piInstallationId = '00000000-0000-4000-8000-0000000000e1'
  seedPiInventory({
    dataDir,
    scope: SCOPE_A,
    installationId: piInstallationId,
    executable: '/opt/adea/pi',
    ...(options.family ? { family: options.family } : {}),
  })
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
    now: clock,
    ...(options.publish ? { publish: options.publish } : {}),
    spawnHarnessTerminal: (request) => {
      spawnSeamInputs.push(request)
      if (options.spawnOk === false) {
        return { ok: false as const, code: 'spawn_failed', message: 'scripted spawn failure' }
      }
      // Each spawn is its own terminal: term-rig-1, term-rig-2, …
      return {
        ok: true as const,
        terminalId: `term-rig-${spawnSeamInputs.length}`,
        terminalGeneration: 1,
      }
    },
    observeTerminalExit: (cb) => {
      exitObservers.add(cb)
      return () => {
        exitObservers.delete(cb)
      }
    },
    readTerminalStatus: () => options.alreadyReported,
    harnessInFront: options.inFront ?? (() => true),
    deliverTyped: async ({ terminalId, terminalGeneration, text }) => {
      messages.push({ terminalId, terminalGeneration, text })
      return options.typedOk === false
        ? { ok: false, code: 'invalid_state', message: 'refused' }
        : { ok: true, bytes: text.length }
    },
    ...(options.firstPromptWaitMs !== undefined
      ? { firstPromptWaitMs: options.firstPromptWaitMs }
      : {}),
    ...(options.sandbox ? { sandboxHarnessView: () => null } : {}),
    deliverPrompt: async (request) => {
      typedPrompts.push(request.prompt)
      return { ok: true, terminalId: 'term-rig-1', terminalGeneration: 1, chunks: 1, bytes: 1 }
    },
    ...(options.terminalAlive ? { terminalAlive: options.terminalAlive } : {}),
    ...(options.stopTerminal ? { stopHarnessTerminal: options.stopTerminal } : {}),
    ...(options.terminalCensus ? { terminalCensus: options.terminalCensus } : {}),
    observeTerminalStatus: (cb) => {
      statusObservers.add(cb)
      return () => {
        statusObservers.delete(cb)
      }
    },
  })
  async function launch(
    attachTerminal: boolean,
    initialPrompt?: string
  ): Promise<Record<string, unknown>> {
    return providers['dev.session.launchHarness']!(
      commandFor(
        'dev.session.launchHarness',
        SCOPE_A,
        {
          runtimeSessionId: session.id,
          expectedGeneration: session.generation,
          harnessInstallationId: piInstallationId,
          agentProfileId: 'profile-1',
          agentProfileVersion: 1,
          ...(attachTerminal ? { attachTerminal: true } : {}),
          ...(initialPrompt !== undefined ? { initialPrompt } : {}),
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
    dataDir,
    /** The CURRENT persisted session (launch bumps the generation). */
    currentSession: () => {
      const found = sessions.get(session.id)
      if (!found) throw new Error('rig session vanished')
      return found
    },
    spawnSeamInputs,
    typedPrompts,
    messages,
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

describe('a first prompt is never typed into a terminal the launch just made', () => {
  const promptFact = (rig: ReturnType<typeof registerRig>, runId: string) =>
    rig.registration.events
      .read(rig.session.id)
      .filter((event) => event.sourceEventId === `host:prompt:${runId}`)

  test.each([
    ['starting with a dash', '- first item\n- second item', ' - first item\n- second item'],
    ['holding a NUL', 'first\0 line\nsecond line', 'first line\nsecond line'],
  ])('a prompt %s goes on the command line', async (_name, prompt, argument) => {
    const rig = registerRig()
    try {
      const run = (await rig.launch(true, prompt)) as { id: string }
      expect(rig.typedPrompts).toEqual([])
      expect(rig.spawnSeamInputs[0]!.args?.at(-1)).toBe(argument)
      const facts = promptFact(rig, run.id)
      expect(facts).toHaveLength(1)
      expect(facts[0]).toMatchObject({
        kind: 'turn.user_input',
        payload: { transport: 'launch_argv' },
      })
    } finally {
      rig.cleanup()
    }
  })

  test('a Sandbox session gets it on the command line too', async () => {
    const rig = registerRig({ sandbox: true })
    try {
      const run = (await rig.launch(true, 'first line\nsecond line')) as { id: string }
      expect(rig.typedPrompts).toEqual([])
      expect(rig.spawnSeamInputs[0]!.args?.at(-1)).toBe('first line\nsecond line')
      expect(promptFact(rig, run.id)).toMatchObject([
        { kind: 'turn.user_input', payload: { transport: 'launch_argv' } },
      ])
    } finally {
      rig.cleanup()
    }
  })

  describe('a harness whose CLI takes none', () => {
    const terminal = { terminalId: 'term-rig-1', generation: 1 }
    const settled = () => new Promise((resolve) => setTimeout(resolve, 0))

    test('gets it once, when it first reports that it waits', async () => {
      let inFront = false
      const rig = registerRig({ family: 'kiro', inFront: () => inFront })
      try {
        const run = (await rig.launch(true, 'first message')) as { id: string }
        // The shell's own report, another terminal's, an older generation's, and a busy harness.
        rig.emitStatus({ ...terminal, status: { state: 'idle' } })
        inFront = true
        rig.emitStatus({ ...terminal, terminalId: 'other', status: { state: 'idle' } })
        rig.emitStatus({ ...terminal, generation: 0, status: { state: 'idle' } })
        rig.emitStatus({ ...terminal, status: { state: 'working' } })
        await settled()
        expect(rig.messages).toEqual([])
        expect(promptFact(rig, run.id)).toEqual([])

        rig.emitStatus({ ...terminal, status: { state: 'idle' } })
        rig.emitStatus({ ...terminal, status: { state: 'done' } })
        await settled()
        expect(rig.messages).toEqual([
          { terminalId: 'term-rig-1', terminalGeneration: 1, text: 'first message' },
        ])
        expect(rig.typedPrompts).toEqual([])
        rig.emitExit({ ...terminal, exitCode: 0 })
        expect(promptFact(rig, run.id)).toMatchObject([
          { kind: 'turn.user_input', payload: { transport: 'pty_input', text: 'first message' } },
        ])
      } finally {
        rig.cleanup()
      }
    })

    test.each([
      ['its terminal ends first', {}, true],
      ['it never says it waits', { firstPromptWaitMs: 1 }, false],
      ['the terminal refuses it', { typedOk: false }, false],
    ])('is told it was not sent, with its text, when %s', async (_name, options, exits) => {
      const rig = registerRig({ family: 'kiro', ...options })
      try {
        const run = (await rig.launch(true, 'first message')) as { id: string }
        if (exits) rig.emitExit({ ...terminal, exitCode: 0 })
        if ('typedOk' in options) rig.emitStatus({ ...terminal, status: { state: 'idle' } })
        await new Promise((resolve) => setTimeout(resolve, 20))
        const attempts = rig.messages.length
        rig.emitStatus({ ...terminal, status: { state: 'idle' } })
        await settled()
        expect(rig.messages).toHaveLength(attempts)
        const facts = promptFact(rig, run.id)
        expect(facts).toHaveLength(1)
        expect(facts[0]!.kind).toBe('capability.degraded')
        const { reason, text } = facts[0]!.payload as { reason: string; text: string }
        expect(reason).toContain('was not sent')
        expect(text).toContain('first message')
      } finally {
        rig.cleanup()
      }
    })

    test('in a real terminal, it reaches the harness and never the shell', async () => {
      const shell = await boot({ harnessInShell: true })
      try {
        const channel = await shell.openChannel()
        const session = await sessionReady(shell, channel)
        const got = join(shell.dataDir, 'got')
        const executable = join(shell.dataDir, 'waits-first')
        writeFileSync(
          executable,
          `#!/bin/sh\nsleep 0.3\nprintf '\\033]7501;state=idle\\007'\nread -r line\nprintf '%s' "$line" > '${got}'\nsleep 30\n`,
          { mode: 0o755 }
        )
        const installationId = '00000000-0000-4000-8000-0000000000f2'
        seedPiInventory({
          dataDir: shell.dataDir,
          scope: SCOPE_A,
          installationId,
          executable,
          family: 'kiro',
        })
        const run = okValue(
          await channel.execute(
            launchCommand(session, installationId, {
              attachTerminal: true,
              initialPrompt: 'first message',
            })
          )
        ) as unknown as { id: string }
        const facts = () =>
          shell
            .host()
            .harness!.events.read(session.id)
            .filter((event) => event.sourceEventId === `host:prompt:${run.id}`)
        await waitFor(() => existsSync(got) && facts().length > 0, 15_000)
        expect(readFileSync(got, 'utf8')).toBe('first message')
        expect(facts()).toMatchObject([
          { kind: 'turn.user_input', payload: { transport: 'pty_input' } },
        ])
      } finally {
        await shell.stop()
        rmSync(shell.dataDir, { recursive: true, force: true })
      }
    }, 60_000)
  })

  test("a session terminal at its shell's prompt refuses the message", async () => {
    const shell = await boot({ harnessInShell: true })
    try {
      const channel = await shell.openChannel()
      const session = await sessionReady(shell, channel)
      const installationId = await installPi(channel, shell)
      okValue(
        await channel.execute(
          commandFor('dev.terminal.create', SCOPE_A, {
            runtimeSessionId: session.id,
            worktreeId: WORKTREE_ID,
            cols: 80,
            rows: 24,
          })
        )
      )
      const run = okValue(
        await channel.execute(
          launchCommand(session, installationId, { initialPrompt: 'first line' })
        )
      ) as unknown as { id: string }
      const facts = shell
        .host()
        .harness!.events.read(session.id)
        .filter((event) => event.sourceEventId === `host:prompt:${run.id}`)
      expect(facts.map((event) => event.kind)).toEqual(['capability.degraded'])
      expect((facts[0]!.payload as { reason: string }).reason).toContain('no agent is running')
    } finally {
      await shell.stop()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  }, 60_000)
})

describe('observed-exit mapping discipline (#400 residue)', () => {
  test('a signalled process maps to disconnected and never to an exit status', async () => {
    const rig = registerRig()
    try {
      const run = (await rig.launch(true)) as { id: string; terminalId: string }
      expect(run.terminalId).toBe('term-rig-1')
      expect(rig.spawnSeamInputs[0]).toMatchObject({
        runtimeSessionId: rig.session.id,
        worktreeId: WORKTREE_ID,
        shell: '/opt/adea/pi',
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

  test('a run that finished its turn is told apart from one that asks something', async () => {
    const rig = registerRig()
    try {
      await rig.launch(true)
      const told = () => {
        const [run] = rig.registration.presentedRuns()
        return [run!.state, run!.turn]
      }
      rig.emitStatus(report('working'))
      rig.emitStatus(report('blocked', 'question'))
      expect(told()).toEqual(['awaiting_input', undefined])
      rig.emitStatus(report('working'))
      rig.emitStatus(report('done'))
      expect(told()).toEqual(['awaiting_input', 'finished'])
    } finally {
      rig.cleanup()
    }
  })

  test('a request reported right after a finished turn, with no work between, is still told', async () => {
    let told: string[] = []
    let rig: ReturnType<typeof registerRig> | undefined
    const notifications = createHarnessRunNotificationPublisher({
      readRuns: () => rig?.registration.presentedRuns() ?? [],
      focusedSessionId: () => undefined,
      windowFocused: () => false,
      request: (intent) => told.push(intent.kind),
    })
    rig = registerRig({ publish: notifications.onPublishedEvent })
    try {
      const run = (await rig.launch(true)) as { id: string }
      const state = () => rig!.registration.history.get(run.id)!.state
      notifications.seed()
      const after = (...notice: Parameters<typeof report>) => {
        told = []
        rig!.emitStatus(report(...notice))
        return [state(), ...told]
      }
      after('working')
      expect(after('done')).toEqual(['awaiting_input', 'completed'])
      expect(after('blocked', 'question')).toEqual(['awaiting_input', 'awaiting_input'])
      // The same question said again is not another one.
      expect(after('blocked', 'question')).toEqual(['awaiting_input'])
      expect(after('idle')).toEqual(['awaiting_input'])
      expect(after('blocked', 'permission')).toEqual(['awaiting_approval', 'awaiting_approval'])
      // Refused in the terminal, the program is at its prompt again: nothing waits for approval.
      expect(after('idle')).toEqual(['awaiting_input', 'completed'])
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

describe('runs whose terminal is gone are not left running', () => {
  test('a launch ends an active run whose terminal no longer runs and starts a fresh one', async () => {
    let alive: boolean | undefined = true
    const rig = registerRig({ terminalAlive: () => alive })
    try {
      const first = (await rig.launch(true)) as { id: string; installationId: string }
      alive = false
      const second = (await rig.call('dev.session.launchHarness', {
        runtimeSessionId: rig.session.id,
        expectedGeneration: rig.currentSession().generation,
        harnessInstallationId: (first as { installationId: string }).installationId,
        agentProfileId: 'profile-1',
        agentProfileVersion: 1,
        attachTerminal: true,
      })) as { id: string }
      expect(second.id).not.toBe(first.id)
      expect(rig.registration.history.get(first.id)!.state).toBe('disconnected')
      expect(
        rig.registration.events
          .read(rig.session.id)
          .map((event) => event.sourceEventId)
          .filter((id) => id.endsWith(`${first.id}:unobserved`))
      ).toEqual([
        `host:run-exit:${first.id}:unobserved`,
        `host:session-exit:${first.id}:unobserved`,
      ])
    } finally {
      rig.cleanup()
    }
  })

  test('on start, a run whose terminal Core no longer runs ends; one that survived is observed again', async () => {
    const before = registerRig()
    const run = (await before.launch(true)) as { id: string }
    before.drive('working')
    try {
      // Core cannot be asked: nothing proves the terminal gone, so the run is left as it is.
      const unreachable = registerRig({
        dataDir: dataDirOf(before),
        terminalCensus: () => Promise.reject(new Error('Herdr Core is not connected')),
      })
      await unreachable.registration.reconciled
      expect(unreachable.registration.history.get(run.id)!.state).toBe('working')

      // The terminal outlived the app: the run stays and its later exit is still observed.
      const survived = registerRig({
        dataDir: dataDirOf(before),
        terminalCensus: async () => [{ terminalId: 'term-rig-1', generation: 1 }],
      })
      await survived.registration.reconciled
      expect(survived.registration.history.get(run.id)!.state).toBe('working')
      survived.emitExit({ terminalId: 'term-rig-1', generation: 1, exitCode: 0 })
      expect(survived.registration.history.get(run.id)!.state).toBe('completed')
    } finally {
      before.cleanup()
    }
  })

  test('on start, a run whose terminal is gone, or holds a newer program, ends disconnected', async () => {
    for (const census of [[], [{ terminalId: 'term-rig-1', generation: 2 }]]) {
      const before = registerRig()
      try {
        const run = (await before.launch(true)) as { id: string }
        before.drive('working')
        const after = registerRig({
          dataDir: dataDirOf(before),
          terminalCensus: async () => census,
        })
        await after.registration.reconciled
        const ended = after.registration.history.get(run.id)!
        expect(ended.state).toBe('disconnected')
        expect(ended.finishedAt).toBeDefined()
        expect(after.registration.history.transitions(run.id).at(-1)?.detail).toContain(
          'not running when the app started'
        )
        const kinds = after.registration.events
          .read(after.session.id)
          .filter((event) => event.sourceEventId.endsWith(`${run.id}:unobserved`))
          .map((event) => event.kind)
        expect(kinds).toEqual(['run.disconnected', 'session.disconnected'])
        // An ended run is never reopened, and a second start changes nothing.
        const again = registerRig({ dataDir: dataDirOf(before), terminalCensus: async () => [] })
        await again.registration.reconciled
        expect(again.registration.history.get(run.id)!.version).toBe(ended.version)
      } finally {
        before.cleanup()
      }
    }
  })
})

describe('a second agent alongside the session’s own run (another pane of the session)', () => {
  function launchAlongside(
    rig: ReturnType<typeof registerRig>,
    body: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>> {
    return rig.call('dev.session.launchHarness', {
      runtimeSessionId: rig.session.id,
      expectedGeneration: rig.currentSession().generation,
      harnessInstallationId: '00000000-0000-4000-8000-0000000000e1',
      agentProfileId: 'profile-1',
      agentProfileVersion: 1,
      attachTerminal: true,
      alongside: true,
      ...body,
    }) as Promise<Record<string, unknown>>
  }

  test('starts its own terminal-bound run and leaves the session with its own run', async () => {
    const rig = registerRig()
    try {
      const first = (await rig.launch(true)) as { id: string }
      const session = rig.currentSession()
      const second = (await launchAlongside(rig)) as {
        id: string
        terminalId: string
        alongside?: true
      }
      expect(second.id).not.toBe(first.id)
      expect(second.terminalId).toBe('term-rig-2')
      expect(second.alongside).toBe(true)
      expect(rig.spawnSeamInputs).toHaveLength(2)
      // The session keeps its generation and its own active run.
      expect(rig.currentSession().generation).toBe(session.generation)
      expect(rig.currentSession().activeHarnessRunId).toBe(first.id)
      const events = rig.registration.events.read(rig.session.id)
      const created = events.find(
        (event) =>
          event.kind === 'run.created' &&
          (event.payload as { harnessRunId?: string }).harnessRunId === second.id
      )
      expect(created?.payload).toMatchObject({ terminalId: 'term-rig-2', alongside: true })
      expect(
        events.filter(
          (event) => event.kind === 'session.starting' && event.harnessRunId === second.id
        )
      ).toHaveLength(0)
      // A plain launch of the same harness still answers with the session's own run.
      const again = (await launchAlongside(rig, { alongside: false })) as { id: string }
      expect(again.id).toBe(first.id)
      // A third pane gets a third run.
      const third = (await launchAlongside(rig)) as { id: string; terminalId: string }
      expect(third.terminalId).toBe('term-rig-3')
    } finally {
      rig.cleanup()
    }
  })

  test('its exit and its stop end only that run and say nothing about the session', async () => {
    const rig = registerRig()
    try {
      const first = (await rig.launch(true)) as { id: string }
      const second = (await launchAlongside(rig)) as { id: string }
      const third = (await launchAlongside(rig)) as { id: string }
      const generation = rig.currentSession().generation
      rig.emitExit({ terminalId: 'term-rig-2', generation: 1, exitCode: null })
      expect(rig.registration.history.get(second.id)!.state).toBe('disconnected')
      expect(rig.registration.history.get(first.id)!.state).toBe('starting')
      await rig.call('dev.session.cancelHarness', {
        runtimeSessionId: rig.session.id,
        expectedGeneration: generation,
        harnessRunId: third.id,
      })
      expect(rig.registration.history.get(third.id)!.state).toBe('disconnected')
      expect(rig.registration.history.get(first.id)!.state).toBe('starting')
      expect(rig.currentSession().generation).toBe(generation)
      expect(rig.currentSession().activeHarnessRunId).toBe(first.id)
      const sessionFacts = rig.registration.events
        .read(rig.session.id)
        .filter(
          (event) =>
            event.kind.startsWith('session.') &&
            (event.harnessRunId === second.id || event.harnessRunId === third.id)
        )
      expect(sessionFacts).toHaveLength(0)
    } finally {
      rig.cleanup()
    }
  })

  test('a stop reads cancelled once the terminal ended, and disconnected when it did not', async () => {
    const stopped: string[] = []
    const rig = registerRig({
      stopTerminal: async (terminalId) => {
        stopped.push(terminalId)
        // The exit is seen while the stop still waits; it must not settle the run itself.
        rig.emitExit({ terminalId, generation: 1, exitCode: 0 })
        return terminalId !== 'term-rig-3'
      },
    })
    try {
      const own = (await rig.launch(true)) as { id: string }
      const second = (await launchAlongside(rig)) as { id: string }
      const third = (await launchAlongside(rig)) as { id: string }
      const stop = async (harnessRunId: string) => {
        await rig.call('dev.session.cancelHarness', {
          runtimeSessionId: rig.session.id,
          expectedGeneration: rig.currentSession().generation,
          harnessRunId,
        })
        return rig.registration.history.get(harnessRunId)!.state
      }
      expect(await stop(second.id)).toBe('cancelled')
      expect(await stop(third.id)).toBe('disconnected')
      expect(await stop(own.id)).toBe('cancelled')
      expect(stopped).toEqual(['term-rig-2', 'term-rig-3', 'term-rig-1'])
    } finally {
      rig.cleanup()
    }
  })

  test('needs a terminal, and with no run of the session it is the session’s own run', async () => {
    const rig = registerRig()
    try {
      await expect(launchAlongside(rig, { attachTerminal: false })).rejects.toMatchObject({
        code: 'invalid_state',
      })
      expect(rig.registration.history.list()).toHaveLength(0)
      const generation = rig.currentSession().generation
      const run = (await launchAlongside(rig)) as { id: string; alongside?: true }
      expect(run.alongside).toBeUndefined()
      expect(rig.currentSession().activeHarnessRunId).toBe(run.id)
      expect(rig.currentSession().generation).toBe(generation + 1)
    } finally {
      rig.cleanup()
    }
  })
})

function dataDirOf(rig: ReturnType<typeof registerRig>): string {
  return rig.dataDir
}
