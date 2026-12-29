// One Dev Runtime host on a real Herdr Core with real git folders, and the steps a test takes in
// it: add a project, open a session, launch its harness in a terminal.
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { DevCommand, DevReply, Scope } from '../../../../packages/types/src/dev-runtime'
import { createOwnerApprovalVerifier } from '../../shell/src/dev-runtime/authority'
import type { CarriedSessions } from '../../shell/src/dev-runtime/carry-over'
import { createChannelAuthority } from '../../shell/src/dev-runtime/channel/authority'
import {
  createDesktopIdentityAuthority,
  type DesktopIdentityVerifier,
} from '../../shell/src/dev-runtime/channel/identity'
import { createChannelGateway } from '../../shell/src/dev-runtime/channel/server'
import { createInMemoryVaultKeyStore } from '../../shell/src/dev-runtime/vault'
import { createDevRuntimeHost } from '../../shell/src/dev-runtime'
import { channelExecutor, commandFor, okValue } from './dev-runtime-commands'
import type { CoreHost } from '../../shell/src/herdr-core'
import { startTestCore, testShellDetection, type TestCore } from './real-core'

const SHELL_HOST = '127.0.0.1'
const SHELL_ORIGIN = `http://${SHELL_HOST}:4792`

export const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

/** A second workspace of the same person on the same computer. */
export const OTHER_WORKSPACE = '00000000-0000-4000-8000-000000000022'

const SESSION = {
  credential: 'c'.repeat(43),
  sessionId: 'sess-archive-terminals-0000-1',
  expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
}

const INSTALLATION_ID = '00000000-0000-4000-8000-0000000000c2'

const verifier: DesktopIdentityVerifier = {
  async verifySession() {
    return [SCOPE.workspaceId, OTHER_WORKSPACE]
  },
  async verifyNodeEligibility() {
    return
  },
}

/** A stand-in program that records the folder it started in, then stays up like a shell. */
export function recordingProgram(
  directory: string,
  name: string
): { path: string; started: string } {
  const path = join(directory, `${name}.sh`)
  const started = join(directory, `${name}.started`)
  writeFileSync(path, `#!/bin/sh\npwd >> '${started}'\nexec sleep 600\n`, { mode: 0o755 })
  chmodSync(path, 0o755)
  return { path, started }
}

/** One ready harness in the discovery inventory whose executable is the recording program. */
function seedHarness(dataDir: string, executable: string, terminalOnly: boolean): void {
  const dir = join(dataDir, 'dev-runtime', 'discovery')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const entry = {
    id: INSTALLATION_ID,
    scope: SCOPE,
    family: terminalOnly ? 'claude-code' : 'claude',
    displayName: 'Claude Code',
    driverId: 'local-executable',
    driverVersion: '1',
    provenance: 'user_managed',
    executableIdentity: executable,
    executableLabel: 'claude',
    protocol: 'acp',
    acpAvailability: terminalOnly ? 'unavailable' : 'available',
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

/**
 * The host as bun/index.ts composes it, on a real Core, with a recording login shell. With
 * `agent`, the harness is that script, started in a real bash as Adea starts one for a person.
 */
export async function boot(options: Readonly<{ agent?: string }> = {}) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'adea-session-terminals-')))
  const stateDir = join(dataDir, 'desktop-state')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  writeFileSync(join(stateDir, 'device.key'), randomBytes(32), { mode: 0o600 })
  const programs = join(dataDir, 'programs')
  mkdirSync(programs)
  const shell =
    options.agent === undefined
      ? recordingProgram(programs, 'login-shell')
      : { path: '/bin/bash', started: '' }
  const harness = recordingProgram(programs, 'harness')
  if (options.agent !== undefined) writeFileSync(harness.path, options.agent)
  seedHarness(dataDir, harness.path, options.agent !== undefined)
  // Its own Core, so every terminal in it is one this test started.
  const core: TestCore = await startTestCore()
  mkdirSync(join(dataDir, 'dev-runtime', 'runtime'), { recursive: true })

  let current: CoreHost = core.host
  /** One app run: a host over the data folder, on its own connection to the same Core. */
  async function launch(
    coreHost: CoreHost,
    as: Readonly<{ scope?: Scope; carried?: readonly CarriedSessions[] }> = {}
  ) {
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
    await identity.bind({ session: SESSION, claimed: as.scope ?? SCOPE })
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
      ...(as.carried ? { carried: as.carried } : {}),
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

export type App = Awaited<ReturnType<typeof boot>>
export type Run = (command: DevCommand) => Promise<Record<string, unknown>>
export type Listed = { id: string; projectId: string; repoId: string }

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

export async function waitFor<T>(read: () => T | undefined, what: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/** Add project: authorize the folder, import it, and wait for its auto-adopted primary checkout. */
export async function addProject(app: App, name: string) {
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

export async function newSession(app: App, projectId: string, primary: Listed) {
  return (await app.run(
    commandFor('dev.session.create', SCOPE, {
      projectId,
      repoId: primary.repoId,
      worktreeId: primary.id,
    })
  )) as unknown as { id: string; generation: number }
}

/** Close a session tab that had activity: archive it at its current generation. */
export async function archiveSession(app: App, run: Run, id: string) {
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

export function launchHarness(
  app: App,
  session: { id: string; generation: number }
): Promise<DevReply> {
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

export function livePid(app: App, terminalId: string): Promise<number> {
  return waitFor(() => {
    const record = app.coreRecord(terminalId)
    return record?.state === 'live' && record.pid != null ? record.pid : undefined
  }, `terminal ${terminalId} to run`)
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
