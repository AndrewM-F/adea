// Remove project ends the project's terminals (Mac live evidence, main 80a1a639, Nov 28): with
// a shell and a harness open in a project, Remove project (`dev.project.unbind`) revoked the
// folder and the panes vanished, but the zsh and harness processes kept running in the folder
// inside Herdr Core until the app quit, out of reach of the UI. Remove now ends every Core
// terminal whose session (or, without a session record, whose worktree) belongs to the removed
// project: restart off, Core's kill (hangup, then terminate, then kill), and the terminal removed,
// so a kept shell never comes back. Archiving the project's sessions, Remove project's first step,
// already ends their terminals (dev-runtime-session-archive-terminals.test.ts), so the run ends
// `cancelled` for "session archived"; terminals with no session record end with the project.
// Another project's terminals, a shared repository's other project's included, stay up.
// Real host, real Herdr Core, real git folders.
import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { DevCommand, DevReply, Scope } from '../../../packages/types/src/dev-runtime'
import { createOwnerApprovalVerifier } from '../shell/src/dev-runtime/authority'
import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import {
  createDesktopIdentityAuthority,
  type DesktopIdentityVerifier,
} from '../shell/src/dev-runtime/channel/identity'
import { createChannelGateway } from '../shell/src/dev-runtime/channel/server'
import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { createAppPackagesHost } from '../shell/src/app-packages/host'
import { createDevRuntimeHost } from '../shell/src/dev-runtime'
import { channelExecutor, commandFor, okValue } from './fixtures/dev-runtime-commands'
import {
  outlastShellRecovery,
  startTestCore,
  testShellDetection,
  type TestCore,
} from './fixtures/real-core'

const SHELL_HOST = '127.0.0.1'
const SHELL_ORIGIN = `http://${SHELL_HOST}:4792`

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const SESSION = {
  credential: 'c'.repeat(43),
  sessionId: 'sess-remove-terminals-0000-1',
  expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
}

const INSTALLATION_ID = '00000000-0000-4000-8000-0000000000c2'

const verifier: DesktopIdentityVerifier = {
  async verifySession() {
    return [SCOPE.workspaceId]
  },
  async verifyNodeEligibility() {
    return
  },
}

/** A stand-in program that records the folder it started in, then stays up like a shell. */
function recordingProgram(directory: string, name: string): { path: string; started: string } {
  const path = join(directory, `${name}.sh`)
  const started = join(directory, `${name}.started`)
  writeFileSync(path, `#!/bin/sh\npwd >> '${started}'\nexec sleep 600\n`, { mode: 0o755 })
  chmodSync(path, 0o755)
  return { path, started }
}

/** One ready harness in the discovery inventory whose executable is the recording program. */
function seedHarness(dataDir: string, executable: string): void {
  const dir = join(dataDir, 'dev-runtime', 'discovery')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const entry = {
    id: INSTALLATION_ID,
    scope: SCOPE,
    family: 'claude',
    displayName: 'Claude Code',
    driverId: 'local-executable',
    driverVersion: '1',
    provenance: 'user_managed',
    executableIdentity: executable,
    executableLabel: 'claude',
    protocol: 'acp',
    acpAvailability: 'available',
    acpVersion: '1',
    version: '1.0.0',
    auth: 'ready',
    health: 'healthy',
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
  writeFileSync(
    join(dir, 'inventory.json'),
    JSON.stringify({
      schemaVersion: 1,
      savedAt: new Date().toISOString(),
      records: [{ kind: 'connection', entry }],
    })
  )
}

/** The host as bun/index.ts composes it, on a real Core, with a recording login shell. */
async function boot(
  options: Pick<Parameters<typeof createDevRuntimeHost>[0], 'appProjectsReleased'> = {}
) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'adea-remove-terminals-')))
  const stateDir = join(dataDir, 'desktop-state')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  writeFileSync(join(stateDir, 'device.key'), randomBytes(32), { mode: 0o600 })
  const programs = join(dataDir, 'programs')
  mkdirSync(programs)
  const shell = recordingProgram(programs, 'login-shell')
  const harness = recordingProgram(programs, 'harness')
  seedHarness(dataDir, harness.path)
  const identity = createDesktopIdentityAuthority({ dataDir, verifier, readSession: () => SESSION })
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
  await identity.bind({ session: SESSION, claimed: SCOPE })
  // Its own Core, so every terminal in it is one this host started.
  const core: TestCore = await startTestCore()
  const host = createDevRuntimeHost({
    authority,
    gateway,
    dataDir,
    scope: identity.currentScope(),
    identity,
    approvalVerifier: createOwnerApprovalVerifier({ dataDir }),
    runtimeRoot: join(dataDir, 'dev-runtime', 'runtime'),
    credentialStore: createInMemoryVaultKeyStore(),
    runLsof: () => Promise.resolve(''),
    resolveDns: () => Promise.resolve([]),
    core: core.host,
    shellDetection: testShellDetection(shell.path),
    ...options,
  })
  mkdirSync(join(dataDir, 'dev-runtime', 'runtime'), { recursive: true })
  const execute = channelExecutor(authority)
  const run = async (command: DevCommand) => okValue(await execute(command))
  return {
    dataDir,
    host,
    execute,
    run,
    shell,
    harness,
    core,
    /** Core's record of a terminal, by the Adea terminal id (its Core name). */
    coreRecord: (terminalId: string) =>
      [...core.host.terminals().values()].find(
        (entry) => entry.name === terminalId.replaceAll('-', '')
      ),
    async dispose() {
      host.dispose()
      await core.stop()
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

type Shell = Awaited<ReturnType<typeof boot>>
type Listed = { id: string; projectId: string; repoId: string }

function gitFolder(parent: string, name: string): string {
  const folder = join(parent, name)
  mkdirSync(folder)
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', folder, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args])
  git('init', '-q', '-b', 'main')
  writeFileSync(join(folder, 'README.md'), 'keep me\n')
  git('add', '.')
  git('commit', '-qm', 'initial')
  return folder
}

async function listWorktrees(shell: Shell, body: Record<string, unknown> = {}) {
  return (await shell.run(commandFor('dev.worktree.list', SCOPE, body))).items as Listed[]
}

async function waitFor<T>(read: () => T | undefined, what: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/** Add project: authorize the folder, import it, and wait for its auto-adopted primary checkout. */
async function addProject(shell: Shell, name: string) {
  const folder = gitFolder(shell.dataDir, name)
  const bookmark = shell.host.roots.authorize({ scope: SCOPE, absolutePath: folder })
  const projectId = randomUUID()
  const project = await shell.run(
    commandFor('dev.project.import', SCOPE, { projectId, rootBookmarkId: bookmark.id })
  )
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if ((await listWorktrees(shell, { projectId })).length > 0) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const [primary] = await listWorktrees(shell, { projectId })
  if (!primary) throw new Error('the imported project never got its primary checkout')
  return { folder, bookmarkId: bookmark.id, projectId, version: project.version as number, primary }
}

/** New session on a project's checkout, as the Dev view does. */
async function newSession(shell: Shell, projectId: string, primary: Listed) {
  return (await shell.run(
    commandFor('dev.session.create', SCOPE, {
      projectId,
      repoId: primary.repoId,
      worktreeId: primary.id,
    })
  )) as unknown as { id: string; generation: number }
}

/** Remove project as the Dev view runs it: archive each of its sessions, then unbind. */
async function removeProject(
  shell: Shell,
  project: { projectId: string; version: number },
  sessions: readonly { id: string }[]
) {
  for (const { id } of sessions) {
    // A harness start moves the session to a new generation: archive the current one.
    const session = shell.host.projectSession!.getSession(id)!
    await shell.run(
      commandFor(
        'dev.session.archive',
        SCOPE,
        { runtimeSessionId: session.id, expectedGeneration: session.generation },
        { resource: { kind: 'runtime_session', id: session.id, generation: session.generation } }
      )
    )
  }
  await shell.run(
    commandFor(
      'dev.project.unbind',
      SCOPE,
      { projectId: project.projectId, expectedVersion: project.version },
      { resource: { kind: 'project', id: project.projectId, generation: project.version } }
    )
  )
}

/** New session's default harness, started into a new terminal. */
function launchHarness(
  shell: Shell,
  session: { id: string; generation: number }
): Promise<DevReply> {
  return shell.execute(
    commandFor(
      'dev.session.launchHarness',
      SCOPE,
      {
        runtimeSessionId: session.id,
        expectedGeneration: session.generation,
        harnessInstallationId: INSTALLATION_ID,
        agentProfileId: 'profile-1',
        agentProfileVersion: 1,
        attachTerminal: true,
      },
      { resource: { kind: 'runtime_session', id: session.id, generation: session.generation } }
    )
  )
}

/** The shell the Dev view opens when the harness does not start (and New terminal). */
function createTerminal(shell: Shell, session: { id: string }, primary: Listed): Promise<DevReply> {
  return shell.execute(
    commandFor('dev.terminal.create', SCOPE, {
      runtimeSessionId: session.id,
      worktreeId: primary.id,
      cols: 80,
      rows: 24,
    })
  )
}

/** The live pid of a terminal's program, once Core has started it. */
function livePid(shell: Shell, terminalId: string): Promise<number> {
  return waitFor(() => {
    const record = shell.coreRecord(terminalId)
    return record?.state === 'live' && record.pid != null ? record.pid : undefined
  }, `terminal ${terminalId} to run`)
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function openShell(shell: Shell, session: { id: string }, primary: Listed) {
  const created = okValue(await createTerminal(shell, session, primary)) as { id: string }
  return { terminalId: created.id, pid: await livePid(shell, created.id) }
}

describe('Remove project ends its terminals', () => {
  test("the removed project's shell and harness end and stay gone; another project's shell runs on", async () => {
    const shell = await boot()
    try {
      const removed = await addProject(shell, 'app')
      const session = await newSession(shell, removed.projectId, removed.primary)
      const launched = okValue(await launchHarness(shell, session)) as { id: string }
      const run = await waitFor(
        () => shell.host.harness!.history.list().find((entry) => entry.id === launched.id),
        'the harness run'
      )
      const harness = { terminalId: run.terminalId!, pid: await livePid(shell, run.terminalId!) }
      const login = await openShell(shell, session, removed.primary)
      // A kept shell: Core would give it a fresh shell if it were lost rather than ended.
      expect(shell.coreRecord(login.terminalId)?.keep).toBe(true)

      const other = await addProject(shell, 'other')
      const otherSession = await newSession(shell, other.projectId, other.primary)
      const otherShell = await openShell(shell, otherSession, other.primary)

      await removeProject(shell, removed, [session])

      // Ended by the time the command replied, then removed from Core (the host's mirror of
      // Core's terminals hears of the removal as an event).
      for (const ended of [harness, login]) expect(processAlive(ended.pid)).toBe(false)
      for (const ended of [harness, login])
        await waitFor(
          () => (shell.coreRecord(ended.terminalId) === undefined ? true : undefined),
          `terminal ${ended.terminalId} to be removed from Core`
        )
      await outlastShellRecovery(shell.core.host)
      // Still gone: no restarted shell in the removed folder, and nothing Core runs there.
      for (const ended of [harness, login]) {
        expect(processAlive(ended.pid)).toBe(false)
        expect(shell.coreRecord(ended.terminalId)).toBeUndefined()
      }
      const realRemoved = realpathSync(removed.folder)
      expect(
        [...shell.core.host.terminals().values()].filter(
          (entry) => entry.state === 'live' && realpathSync(entry.cwd).startsWith(realRemoved)
        )
      ).toEqual([])
      expect(
        (await shell.run(commandFor('dev.terminal.list', SCOPE, { runtimeSessionId: session.id })))
          .items
      ).toEqual([])
      // The run ended for the reason it did, not as a lost harness: archiving the session (the
      // first step of Remove project) already ended it.
      expect(shell.host.harness!.history.get(run.id)?.state).toBe('cancelled')
      expect(shell.host.harness!.history.transitions(run.id).at(-1)).toMatchObject({
        to: 'cancelled',
        detail: 'session archived',
      })

      // The other project's shell is untouched.
      expect(processAlive(otherShell.pid)).toBe(true)
      expect(shell.coreRecord(otherShell.terminalId)).toMatchObject({
        state: 'live',
        pid: otherShell.pid,
      })
    } finally {
      await shell.dispose()
    }
  }, 60_000)

  test("a repository shared with another live project keeps that project's terminals", async () => {
    const shell = await boot()
    try {
      const removed = await addProject(shell, 'shared')
      const session = await newSession(shell, removed.projectId, removed.primary)
      const removedShell = await openShell(shell, session, removed.primary)
      // A second project bound to the same repository, with a shell in the same checkout.
      const otherId = randomUUID()
      await shell.run(
        commandFor('dev.project.create', SCOPE, {
          projectId: otherId,
          repoIds: [removed.primary.repoId],
        })
      )
      const otherSession = await newSession(shell, otherId, removed.primary)
      const otherShell = await openShell(shell, otherSession, removed.primary)

      await removeProject(shell, removed, [session])
      await outlastShellRecovery(shell.core.host)

      expect(processAlive(removedShell.pid)).toBe(false)
      expect(shell.coreRecord(removedShell.terminalId)).toBeUndefined()
      expect(processAlive(otherShell.pid)).toBe(true)
      expect(shell.coreRecord(otherShell.terminalId)).toMatchObject({
        state: 'live',
        pid: otherShell.pid,
      })
    } finally {
      await shell.dispose()
    }
  }, 60_000)
})

test("Remove project ends an app's helper for it; another project's helper runs on", async () => {
  const shell = await boot({ appProjectsReleased: (ids) => apps.releaseProjects(ids) })
  const apps = createAppPackagesHost({
    root: join(shell.dataDir, 'apps'),
    releaseBase: 'https://releases.example.dev/',
    vault: createInMemoryVaultKeyStore(),
    adeaVersion: '99.0.0',
    builtInSources: [],
    sidecarSandbox: null,
    policyPath: null,
    resolveProjectRoot: (bookmarkId) =>
      shell.host.roots.validate({ scope: SCOPE, bookmarkId }).canonicalRoot,
  })
  try {
    const app = join(shell.dataDir, 'helper-app')
    mkdirSync(app)
    writeFileSync(join(app, 'main.js'), 'export default {}\n')
    writeFileSync(
      join(app, 'sidecar.js'),
      'console.log(JSON.stringify({ pid: process.pid }))\nawait Bun.stdin.text()\n'
    )
    writeFileSync(
      join(app, 'adea-app.json'),
      JSON.stringify({
        schema: 'adea.app/v1',
        id: 'dev.example.helper',
        version: '1.0.0',
        name: 'Helper',
        publisher: 'Example',
        description: 'A helper',
        kind: 'module',
        sdk: 1,
        module: { entry: 'main.js' },
        sidecar: { command: ['sidecar.js'], runtime: 'bun', scope: 'project' },
        permissions: ['project-files'],
        minAdea: '0.1.0',
      })
    )
    const staged = await apps.stageFolder(app)
    await apps.installStaged(staged.token, ['project-files'])
    const helperOf = async ({ bookmarkId }: { bookmarkId: string }) => {
      const state = await apps.startSidecar('dev.example.helper', bookmarkId)
      return state.status === 'running' ? (state.info.pid as number) : 0
    }
    const removed = await addProject(shell, 'app')
    const other = await addProject(shell, 'other')
    const helper = await helperOf(removed)
    const kept = await helperOf(other)
    expect(processAlive(helper)).toBe(true)

    await removeProject(shell, removed, [])

    await waitFor(() => (processAlive(helper) ? undefined : true), 'the helper to end')
    expect(processAlive(kept)).toBe(true)
  } finally {
    await apps.terminateOnExit()
    await shell.dispose()
  }
}, 60_000)
