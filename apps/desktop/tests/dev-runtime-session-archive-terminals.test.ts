// Closing a session tab archives the session (`dev.session.archive`) when it had any activity.
// Archiving used to leave its shells and agents running in Herdr Core with no pane, tab or list
// entry to reach them (Andrew's Dev profile, Dec 3: dozens of processes under Herdr Core). Archiving
// now ends every terminal of that session: restart off, Core's kill, the terminal removed, and its
// harness run `cancelled` for "session archived". Another session's terminals stay up. A session
// archived while Core was unreachable has its terminals ended at the next launch, once Core is up.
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
import { createDevRuntimeHost } from '../shell/src/dev-runtime'
import { channelExecutor, commandFor, okValue } from './fixtures/dev-runtime-commands'
import type { CoreHost } from '../shell/src/herdr-core'
import { startTestCore, testShellDetection, type TestCore } from './fixtures/real-core'

const SHELL_HOST = '127.0.0.1'
const SHELL_ORIGIN = `http://${SHELL_HOST}:4792`

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const SESSION = {
  credential: 'c'.repeat(43),
  sessionId: 'sess-archive-terminals-0000-1',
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
async function boot() {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'adea-archive-terminals-')))
  const stateDir = join(dataDir, 'desktop-state')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  writeFileSync(join(stateDir, 'device.key'), randomBytes(32), { mode: 0o600 })
  const programs = join(dataDir, 'programs')
  mkdirSync(programs)
  const shell = recordingProgram(programs, 'login-shell')
  const harness = recordingProgram(programs, 'harness')
  seedHarness(dataDir, harness.path)
  // Its own Core, so every terminal in it is one this test started.
  const core: TestCore = await startTestCore()
  mkdirSync(join(dataDir, 'dev-runtime', 'runtime'), { recursive: true })

  let current: CoreHost = core.host
  /** One app run: a host over the data folder, on its own connection to the same Core. */
  async function launch(coreHost: CoreHost) {
    current = coreHost
    const identity = createDesktopIdentityAuthority({
      dataDir,
      verifier,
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
    await identity.bind({ session: SESSION, claimed: SCOPE })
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
      core: coreHost,
      shellDetection: testShellDetection(shell.path),
    })
    const execute = channelExecutor(authority)
    return { host, execute, run: async (command: DevCommand) => okValue(await execute(command)) }
  }

  const first = await launch(core.host)
  return {
    dataDir,
    core,
    shell,
    ...first,
    launch,
    /** Core's record of a terminal, by the Adea terminal id (its Core name). */
    coreRecord: (terminalId: string) =>
      [...current.terminals().values()].find(
        (entry) => entry.name === terminalId.replaceAll('-', '')
      ),
    async dispose() {
      first.host.dispose()
      await core.stop()
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

type App = Awaited<ReturnType<typeof boot>>
type Run = (command: DevCommand) => Promise<Record<string, unknown>>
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
async function addProject(app: App, name: string) {
  const folder = gitFolder(app.dataDir, name)
  const bookmark = app.host.roots.authorize({ scope: SCOPE, absolutePath: folder })
  const projectId = randomUUID()
  await app.run(commandFor('dev.project.import', SCOPE, { projectId, rootBookmarkId: bookmark.id }))
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const items = (await app.run(commandFor('dev.worktree.list', SCOPE, { projectId })))
      .items as Listed[]
    if (items[0]) return { folder, projectId, primary: items[0] }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('the imported project never got its primary checkout')
}

async function newSession(app: App, projectId: string, primary: Listed) {
  return (await app.run(
    commandFor('dev.session.create', SCOPE, {
      projectId,
      repoId: primary.repoId,
      worktreeId: primary.id,
    })
  )) as unknown as { id: string; generation: number }
}

/** Close a session tab that had activity: archive it at its current generation. */
async function archiveSession(app: App, run: Run, id: string) {
  const session = app.host.projectSession!.getSession(id)!
  await run(
    commandFor(
      'dev.session.archive',
      SCOPE,
      { runtimeSessionId: session.id, expectedGeneration: session.generation },
      { resource: { kind: 'runtime_session', id: session.id, generation: session.generation } }
    )
  )
}

function launchHarness(app: App, session: { id: string; generation: number }): Promise<DevReply> {
  return app.execute(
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

function livePid(app: App, terminalId: string): Promise<number> {
  return waitFor(() => {
    const record = app.coreRecord(terminalId)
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

/** Longer than Core's grace delay before it gives a lost kept terminal a fresh shell. */
const OUTLAST_RESTART_MS = 3_000

async function openShell(app: App, session: { id: string }, primary: Listed) {
  const created = okValue(
    await app.execute(
      commandFor('dev.terminal.create', SCOPE, {
        runtimeSessionId: session.id,
        worktreeId: primary.id,
        cols: 80,
        rows: 24,
      })
    )
  ) as { id: string }
  return { terminalId: created.id, pid: await livePid(app, created.id) }
}

describe('Archiving a session ends its terminals', () => {
  test("the archived session's shell and harness end and stay gone; another session's shell runs on", async () => {
    const app = await boot()
    try {
      const project = await addProject(app, 'app')
      const session = await newSession(app, project.projectId, project.primary)
      const launched = okValue(await launchHarness(app, session)) as { id: string }
      const run = await waitFor(
        () => app.host.harness!.history.list().find((entry) => entry.id === launched.id),
        'the harness run'
      )
      const harness = { terminalId: run.terminalId!, pid: await livePid(app, run.terminalId!) }
      const login = await openShell(app, session, project.primary)
      expect(app.coreRecord(login.terminalId)?.keep).toBe(true)
      const otherSession = await newSession(app, project.projectId, project.primary)
      const otherShell = await openShell(app, otherSession, project.primary)

      await archiveSession(app, app.run, session.id)

      for (const ended of [harness, login]) expect(processAlive(ended.pid)).toBe(false)
      for (const ended of [harness, login])
        await waitFor(
          () => (app.coreRecord(ended.terminalId) === undefined ? true : undefined),
          `terminal ${ended.terminalId} to be removed from Core`
        )
      await new Promise((resolve) => setTimeout(resolve, OUTLAST_RESTART_MS))
      for (const ended of [harness, login]) {
        expect(processAlive(ended.pid)).toBe(false)
        expect(app.coreRecord(ended.terminalId)).toBeUndefined()
      }
      expect(app.host.harness!.history.get(run.id)?.state).toBe('cancelled')
      expect(app.host.harness!.history.transitions(run.id).at(-1)).toMatchObject({
        to: 'cancelled',
        detail: 'session archived',
      })
      expect(processAlive(otherShell.pid)).toBe(true)
      expect(app.coreRecord(otherShell.terminalId)).toMatchObject({
        state: 'live',
        pid: otherShell.pid,
      })
    } finally {
      await app.dispose()
    }
  }, 60_000)

  test('a session archived while Core was unreachable has its terminals ended at the next launch', async () => {
    const app = await boot()
    let second: Awaited<ReturnType<App['launch']>> | undefined
    try {
      const project = await addProject(app, 'app')
      const session = await newSession(app, project.projectId, project.primary)
      const archived = await openShell(app, session, project.primary)
      const liveSession = await newSession(app, project.projectId, project.primary)
      const kept = await openShell(app, liveSession, project.primary)

      // The app's Core connection is gone: the archive is saved, but nothing can be ended.
      app.core.host.close()
      await archiveSession(app, app.run, session.id)
      expect(processAlive(archived.pid)).toBe(true)
      app.host.dispose()

      // The next launch, on a fresh connection to the same Core, ends what the archive left.
      second = await app.launch(app.core.openAnotherHost())
      await waitFor(
        () => (processAlive(archived.pid) ? undefined : true),
        "the archived session's shell to end"
      )
      await waitFor(
        () => (app.coreRecord(archived.terminalId) === undefined ? true : undefined),
        "the archived session's terminal to be removed from Core"
      )
      expect(processAlive(kept.pid)).toBe(true)
      expect(app.coreRecord(kept.terminalId)).toMatchObject({ state: 'live', pid: kept.pid })
    } finally {
      second?.host.dispose()
      await app.dispose()
    }
  }, 60_000)
})
