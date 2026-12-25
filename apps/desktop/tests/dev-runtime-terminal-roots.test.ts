// A shell opens in a project folder only under the folder authority a harness start re-proves
// (Mac live evidence, Nov 28): with the project folder replaced on disk (rm -rf, recreated, git
// init), New session refused the harness with "Project folder was replaced: <path>", then its
// shell fallback ran `dev.terminal.create`, which skipped the root check and started the login
// shell inside the replaced folder. Terminal create and the harness-in-terminal spawn now run the
// same check (project-roots.ts), so a revoked or replaced root refuses with the same reason and
// Core never starts a process there. Real host, real Herdr Core, real git folders.
import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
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
import { channelExecutor, commandFor, errorOf, okValue } from './fixtures/dev-runtime-commands'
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
  sessionId: 'sess-terminal-roots-0000-0001',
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
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'adea-terminal-roots-')))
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
    /** The Core terminals this host started. */
    spawned: () =>
      [...core.host.terminals().values()].map((entry) => ({ argv: entry.argv, cwd: entry.cwd })),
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

/** Add project and New session on its primary checkout, as the Dev view does. */
async function projectSession(shell: Shell) {
  const folder = gitFolder(shell.dataDir, 'app')
  const bookmark = shell.host.roots.authorize({ scope: SCOPE, absolutePath: folder })
  const projectId = randomUUID()
  await shell.run(
    commandFor('dev.project.import', SCOPE, { projectId, rootBookmarkId: bookmark.id })
  )
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if ((await listWorktrees(shell, { projectId })).length > 0) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const [primary] = await listWorktrees(shell, { projectId })
  if (!primary) throw new Error('the imported project never got its primary checkout')
  const session = (await shell.run(
    commandFor('dev.session.create', SCOPE, {
      projectId,
      repoId: primary.repoId,
      worktreeId: primary.id,
    })
  )) as unknown as { id: string; generation: number }
  return { folder, bookmark, primary, session }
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

/** Gives a wrongly started process time to record its folder before asserting it never ran. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 300))

describe('a shell in a project folder re-proves the folder authority', () => {
  test('a replaced folder refuses the harness and the shell fallback, and nothing spawns', async () => {
    const shell = await boot()
    try {
      const { folder, primary, session } = await projectSession(shell)
      // Replaced at the same path with a fresh git init, then the old folder deleted. The new
      // folder is made before the old one is gone, so it has a new inode on every file system
      // (ext4 hands a freed inode straight back to the next mkdir; APFS does not).
      renameSync(folder, `${folder}-old`)
      gitFolder(shell.dataDir, 'app')
      rmSync(`${folder}-old`, { recursive: true, force: true })
      const refusal = {
        code: 'unauthorized_root',
        message: `Project folder was replaced: ${folder}`,
      }

      expect(errorOf(await launchHarness(shell, session))).toMatchObject(refusal)
      expect(errorOf(await createTerminal(shell, session, primary))).toMatchObject(refusal)

      await settle()
      expect(shell.spawned()).toEqual([])
      expect(existsSync(shell.shell.started)).toBe(false)
      expect(existsSync(shell.harness.started)).toBe(false)
      expect(
        (await shell.run(commandFor('dev.terminal.list', SCOPE, { runtimeSessionId: session.id })))
          .items
      ).toEqual([])
    } finally {
      await shell.dispose()
    }
  })

  test('a folder deleted first, then recreated at the same path, refuses and nothing spawns', async () => {
    const shell = await boot()
    try {
      const { folder, bookmark, primary, session } = await projectSession(shell)
      // `rm -rf app && git init app`: on ext4 the new folder usually gets the old inode back, so
      // device + inode match the bookmark; its creation time does not.
      rmSync(folder, { recursive: true, force: true })
      gitFolder(shell.dataDir, 'app')
      if (statSync(folder, { bigint: true }).ino === BigInt(bookmark.rootIdentity.inode!)) {
        expect(String(statSync(folder, { bigint: true }).dev)).toBe(bookmark.rootIdentity.device!)
      }
      const refusal = {
        code: 'unauthorized_root',
        message: `Project folder was replaced: ${folder}`,
      }

      expect(errorOf(await launchHarness(shell, session))).toMatchObject(refusal)
      expect(errorOf(await createTerminal(shell, session, primary))).toMatchObject(refusal)

      await settle()
      expect(shell.spawned()).toEqual([])
      expect(existsSync(shell.shell.started)).toBe(false)
      expect(existsSync(shell.harness.started)).toBe(false)
    } finally {
      await shell.dispose()
    }
  })

  test('New session in a moved folder says so and leaves no dead session behind', async () => {
    const shell = await boot()
    try {
      const { folder, primary, session } = await projectSession(shell)
      renameSync(folder, `${folder}-moved`)
      expect(
        errorOf(
          await shell.execute(
            commandFor('dev.session.create', SCOPE, {
              projectId: primary.projectId,
              repoId: primary.repoId,
              worktreeId: primary.id,
            })
          )
        )
      ).toMatchObject({ code: 'not_found', message: `Project folder is missing: ${folder}` })
      const listed = await shell.run(commandFor('dev.session.list', SCOPE, {}))
      expect((listed.items as { id: string }[]).map((entry) => entry.id)).toEqual([session.id])
    } finally {
      await shell.dispose()
    }
  })

  test('a revoked root refuses the harness and the shell fallback, and nothing spawns', async () => {
    const shell = await boot()
    try {
      const { folder, bookmark, primary, session } = await projectSession(shell)
      const current = shell.host.roots
        .list({ scope: SCOPE })
        .items.find((entry) => entry.id === bookmark.id)!
      shell.host.roots.revoke({
        scope: SCOPE,
        bookmarkId: bookmark.id,
        expectedVersion: current.version,
      })
      const refusal = {
        code: 'unauthorized_root',
        message: `Folder access was removed: ${folder}`,
      }

      expect(errorOf(await launchHarness(shell, session))).toMatchObject(refusal)
      expect(errorOf(await createTerminal(shell, session, primary))).toMatchObject(refusal)

      await settle()
      expect(shell.spawned()).toEqual([])
      expect(existsSync(shell.shell.started)).toBe(false)
      expect(existsSync(shell.harness.started)).toBe(false)
    } finally {
      await shell.dispose()
    }
  })

  test('a valid root still opens the shell in the project folder', async () => {
    const shell = await boot()
    try {
      const { folder, primary, session } = await projectSession(shell)
      const terminal = okValue(await createTerminal(shell, session, primary)) as {
        id: string
        worktreeId: string
      }
      expect(terminal.worktreeId).toBe(primary.id)
      const spawned = shell.spawned()
      expect(spawned).toHaveLength(1)
      expect(spawned[0]!.argv[0]).toBe(shell.shell.path)
      expect(realpathSync(spawned[0]!.cwd)).toBe(realpathSync(folder))
      const deadline = Date.now() + 5_000
      while (!existsSync(shell.shell.started) && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 25))
      expect(realpathSync(readFileSync(shell.shell.started, 'utf8').trim())).toBe(
        realpathSync(folder)
      )
    } finally {
      await shell.dispose()
    }
  })
})
