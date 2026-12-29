// Closing a pane or a tab ends what runs in it; quitting or restarting Adea does not. Andrew's Dev
// profile (Dec 4) showed 21 terminal processes for 6 panes: closing a pane killed its shell but
// left the terminal in Core, and shells of the signed-out workspace kept running with nothing
// saying so. Now `dev.terminal.terminate` (a pane's close) removes the terminal from Core with
// restart off, and a launch drops ended terminals no session knows and removes wrapper keys of
// terminals Core no longer holds. Another workspace's shells keep running across a launch (a
// workspace switch never ends sessions) and are counted for Resources.
// Real host, real Herdr Core, real git folders.
import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { DevCommand, Scope } from '../../../packages/types/src/dev-runtime'
import { createOwnerApprovalVerifier } from '../shell/src/dev-runtime/authority'
import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import {
  createDesktopIdentityAuthority,
  type DesktopIdentityVerifier,
} from '../shell/src/dev-runtime/channel/identity'
import { createChannelGateway } from '../shell/src/dev-runtime/channel/server'
import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { createDevRuntimeHost } from '../shell/src/dev-runtime'
import { controlGrantsPath, createControlGrantStore } from '../shell/src/pi-device/control-grants'
import { channelExecutor, commandFor, okValue } from './fixtures/dev-runtime-commands'
import type { CoreHost } from '../shell/src/herdr-core'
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
  sessionId: 'sess-close-leaks-000000000-1',
  expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
}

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

/** The host as bun/index.ts composes it, on a real Core, with a recording login shell. */
async function boot(options: { serve?: boolean } = {}) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'adea-close-leaks-')))
  const stateDir = join(dataDir, 'desktop-state')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  writeFileSync(join(stateDir, 'device.key'), randomBytes(32), { mode: 0o600 })
  const programs = join(dataDir, 'programs')
  mkdirSync(programs)
  const shell = recordingProgram(programs, 'login-shell')
  const serveDataDir = join(dataDir, 'serve')
  if (options.serve) mkdirSync(serveDataDir)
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
      ...(options.serve ? { serveDataDir, peerDevBridge: false } : {}),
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

/** A terminal started straight in Core with Adea's labels, as another scope or an older Adea would. */
async function coreTerminal(
  app: App,
  options: { scope: Scope; runtimeSessionId: string; argv: string[]; keep: boolean }
): Promise<string> {
  const terminalId = randomUUID()
  await app.core.host.connection().request('terminal.run', {
    argv: options.argv,
    name: terminalId.replaceAll('-', ''),
    cwd: app.dataDir,
    keep: options.keep,
    labels: {
      'adea.account': options.scope.accountId,
      'adea.workspace': options.scope.workspaceId,
      'adea.node': options.scope.runtimeNodeId,
      'adea.session': options.runtimeSessionId,
      'adea.worktree': randomUUID(),
      'adea.process': randomUUID(),
      'adea.generation': '1',
    },
  })
  return terminalId
}

function terminate(app: App, terminalId: string, generation: number) {
  return app.execute(
    commandFor(
      'dev.terminal.terminate',
      SCOPE,
      { terminalId, expectedGeneration: generation, confirmationId: `close-${terminalId}-1` },
      { resource: { kind: 'terminal', id: terminalId, generation } }
    )
  )
}

const keysDir = (app: App) =>
  join(app.dataDir, 'dev-runtime', 'runtime', 'shell-integration', 'keys')

describe('Closing a pane or tab ends what runs in it', () => {
  test("closing a pane ends its kept shell and removes the terminal; another pane's shell runs on", async () => {
    const app = await boot()
    try {
      const project = await addProject(app, 'app')
      const session = await newSession(app, project.projectId, project.primary)
      const closed = await openShell(app, session, project.primary)
      const other = await openShell(app, session, project.primary)
      expect(app.coreRecord(closed.terminalId)?.keep).toBe(true)

      const reply = okValue(await terminate(app, closed.terminalId, 1)) as { state: string }

      expect(reply.state).toBe('exited')
      expect(processAlive(closed.pid)).toBe(false)
      await waitFor(
        () => (app.coreRecord(closed.terminalId) === undefined ? true : undefined),
        'the closed terminal to be removed from Core'
      )
      // Restart was off: no fresh shell takes its place.
      await outlastShellRecovery(app.core.host)
      expect(app.coreRecord(closed.terminalId)).toBeUndefined()
      expect(processAlive(other.pid)).toBe(true)
    } finally {
      await app.dispose()
    }
  }, 60_000)

  test('a paired terminal close ends only the selected Dev terminal and a fresh shell can open', async () => {
    const app = await boot({ serve: true })
    try {
      const project = await addProject(app, 'paired')
      const session = await newSession(app, project.projectId, project.primary)
      const closed = await openShell(app, session, project.primary)
      const other = await openShell(app, session, project.primary)
      const external = await coreTerminal(app, {
        scope: SCOPE,
        runtimeSessionId: randomUUID(),
        argv: [app.shell.path],
        keep: true,
      })
      const send = (terminalId: string, generation: number) =>
        app.host.directPeerDev!(
          {
            v: 1,
            operation: 'dev.terminal.terminate',
            body: {
              terminalId,
              expectedGeneration: generation,
              confirmationId: 'paired-close-fixture',
            },
            resource: { kind: 'terminal', id: terminalId, generation },
          },
          { peerId: 'key:paired', peerLabel: 'Paired test', access: 'full' }
        )
      expect(await send(external, 1)).toMatchObject({
        body: { ok: false, error: { code: 'not_found' } },
      })
      expect(await send(closed.terminalId, 0)).toMatchObject({
        body: { ok: false, error: { code: 'stale_generation' } },
      })
      expect(processAlive(closed.pid)).toBe(true)
      expect(await send(closed.terminalId, 1)).toMatchObject({
        body: { ok: true, value: { id: closed.terminalId, state: 'exited' } },
      })
      // The reply confirms exit; Core removal is observed separately.
      await waitFor(
        () => (app.coreRecord(closed.terminalId) === undefined ? true : undefined),
        'the paired terminal to be removed from Core'
      )
      expect(await send(closed.terminalId, 1)).toMatchObject({
        body: { ok: false, error: { code: 'not_found' } },
      })
      expect(processAlive(closed.pid)).toBe(false)
      expect(processAlive(other.pid)).toBe(true)
      expect(app.coreRecord(external)?.state).toBe('live')
      const answer = await app.host.directPeerDev!(
        {
          v: 1,
          operation: 'dev.terminal.create',
          body: {
            runtimeSessionId: session.id,
            worktreeId: project.primary.id,
            cols: 80,
            rows: 24,
          },
        },
        { peerId: 'key:paired', peerLabel: 'Paired test', access: 'full' }
      )
      expect(answer).toMatchObject({ body: { ok: true, value: { runtimeSessionId: session.id } } })
      const fresh = (answer.body as { value: { id: string } }).value.id
      expect(fresh).not.toBe(closed.terminalId)
      expect(processAlive(await livePid(app, fresh))).toBe(true)
    } finally {
      await app.dispose()
    }
  })

  test('a paired machine counts only sessions with something running as activity', async () => {
    const app = await boot({ serve: true })
    try {
      createControlGrantStore({ path: controlGrantsPath(join(app.dataDir, 'serve')) }).grant({
        peerId: 'key:paired',
        peerLabel: 'Paired test',
        workspaceId: SCOPE.workspaceId,
        access: 'full',
        direction: 'it-controls-this',
        via: 'direct',
      })
      const project = await addProject(app, 'placement')
      execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/adea-ai/adea.git'], {
        cwd: project.folder,
      })
      const running = await newSession(app, project.projectId, project.primary)
      await newSession(app, project.projectId, project.primary)
      await newSession(app, project.projectId, project.primary)
      await openShell(app, running, project.primary)
      expect(
        await app.host.directPeerDev!(
          { v: 1, operation: 'peer.placement.inspect', body: { worktreeId: project.primary.id } },
          { peerId: 'key:paired', peerLabel: 'Paired test', access: 'full' }
        )
      ).toMatchObject({ status: 200, body: { activity: { active: 1, preparing: 0 } } })
    } finally {
      await app.dispose()
    }
  })

  test('paired session resources observe only its live Core process and sample its memory', async () => {
    const app = await boot({ serve: true })
    try {
      const project = await addProject(app, 'paired-resources')
      const session = await newSession(app, project.projectId, project.primary)
      const another = await newSession(app, project.projectId, project.primary)
      const own = await openShell(app, session, project.primary)
      const other = await openShell(app, another, project.primary)
      const recordId = app.coreRecord(own.terminalId)?.labels['adea.process']
      expect(typeof recordId).toBe('string')
      const query = (
        operation: 'dev.resources.processes' | 'dev.resources.metrics',
        access: 'full' | 'view' = 'full'
      ) =>
        app.host.directPeerDev!(
          {
            v: 1,
            operation,
            body: { runtimeSessionId: session.id, worktreeId: project.primary.id },
          },
          { peerId: 'key:paired', peerLabel: 'Paired test', access }
        )
      expect(await query('dev.resources.processes', 'view')).toMatchObject({
        body: { ok: false, error: { code: 'permission_denied' } },
      })
      expect(await query('dev.resources.processes')).toMatchObject({
        body: {
          ok: true,
          value: {
            items: [
              {
                id: recordId,
                ownerKind: 'terminal',
                ownerId: own.terminalId,
                pid: own.pid,
                scope: SCOPE,
                runtimeSessionId: session.id,
                worktreeId: project.primary.id,
                generation: 1,
                state: 'running',
                startIdentity: expect.any(String),
                executableIdentity: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
              },
            ],
          },
        },
      })
      expect(await query('dev.resources.metrics')).toMatchObject({
        body: {
          ok: true,
          value: {
            items: [
              {
                ownerId: recordId,
                processRecordId: recordId,
                runtimeSessionId: session.id,
                generation: 1,
                residentBytes: expect.stringMatching(/^[1-9]\d*$/),
              },
            ],
          },
        },
      })
      await app.host.directPeerDev!(
        {
          v: 1,
          operation: 'dev.terminal.terminate',
          resource: { kind: 'terminal', id: own.terminalId, generation: 1 },
          body: {
            terminalId: own.terminalId,
            expectedGeneration: 1,
            confirmationId: 'paired-resources-fixture',
          },
        },
        { peerId: 'key:paired', peerLabel: 'Paired test', access: 'full' }
      )
      expect(await query('dev.resources.processes')).toMatchObject({
        body: { ok: true, value: { items: [] } },
      })
      expect(processAlive(other.pid)).toBe(true)
    } finally {
      await app.dispose()
    }
  })

  test("a launch drops ended terminals no session knows; its own and other workspaces' shells stay", async () => {
    const app = await boot()
    let second: Awaited<ReturnType<App['launch']>> | undefined
    try {
      const project = await addProject(app, 'app')
      const session = await newSession(app, project.projectId, project.primary)
      const own = await openShell(app, session, project.primary)
      // A shell of the workspace this device used before signing in, restart on.
      const signedOut: Scope = { ...SCOPE, workspaceId: '00000000-0000-4000-8000-0000000000f2' }
      const foreign = await coreTerminal(app, {
        scope: signedOut,
        runtimeSessionId: randomUUID(),
        argv: ['/bin/sh', '-c', 'exec sleep 600'],
        keep: true,
      })
      const foreignPid = await waitFor(() => {
        const record = app.coreRecord(foreign)
        return record?.state === 'live' && record.pid != null ? record.pid : undefined
      }, 'the foreign shell to run')
      // An ended terminal of a session that no longer exists, left by an older Adea.
      const stale = await coreTerminal(app, {
        scope: SCOPE,
        runtimeSessionId: randomUUID(),
        argv: ['/bin/sh', '-c', 'exit 0'],
        keep: false,
      })
      await waitFor(
        () => (app.coreRecord(stale)?.state === 'finished' ? true : undefined),
        'the stale terminal to finish'
      )
      // A wrapper key of a terminal long gone, and one written just now.
      mkdirSync(keysDir(app), { recursive: true })
      const oldKey = join(keysDir(app), randomUUID())
      const newKey = join(keysDir(app), randomUUID())
      writeFileSync(oldKey, 'k\n')
      writeFileSync(newKey, 'k\n')
      const hourAgo = new Date(Date.now() - 60 * 60_000)
      utimesSync(oldKey, hourAgo, hourAgo)
      app.host.dispose()

      second = await app.launch(app.core.openAnotherHost())

      await waitFor(
        () => (app.coreRecord(stale) === undefined ? true : undefined),
        'the stale terminal to be removed from Core'
      )
      await waitFor(() => (existsSync(oldKey) ? undefined : true), 'the old key to be pruned')
      expect(existsSync(newKey)).toBe(true)
      // Quitting and relaunching never ends this scope's own live shell, nor another workspace's:
      // that one is counted so Resources can say it is running.
      expect(processAlive(own.pid)).toBe(true)
      expect(app.coreRecord(own.terminalId)).toMatchObject({ state: 'live', pid: own.pid })
      expect(processAlive(foreignPid)).toBe(true)
      expect(app.coreRecord(foreign)).toMatchObject({ state: 'live', keep: true })
      expect(second.host.terminal?.otherScopeTerminals()).toBe(1)
    } finally {
      second?.host.dispose()
      await app.dispose()
    }
  }, 60_000)

  test('signing out ends every other scope’s terminal and leaves this scope’s own shells', async () => {
    const app = await boot()
    try {
      const project = await addProject(app, 'app')
      const session = await newSession(app, project.projectId, project.primary)
      const own = await openShell(app, session, project.primary)
      const foreignScope: Scope = {
        ...SCOPE,
        workspaceId: '00000000-0000-4000-8000-0000000000f2',
      }
      const foreign = await coreTerminal(app, {
        scope: foreignScope,
        runtimeSessionId: randomUUID(),
        argv: ['/bin/sh', '-c', 'exec sleep 600'],
        keep: true,
      })
      const foreignPid = await livePid(app, foreign)
      expect(app.host.terminal?.otherScopeTerminals()).toBe(1)

      expect(await app.host.terminal?.endOtherScopeTerminals('sign-out')).toBe(1)

      await waitFor(
        () => (app.coreRecord(foreign) === undefined ? true : undefined),
        'the signed-out scope terminal to be removed from Core'
      )
      await outlastShellRecovery(app.core.host)
      expect(app.coreRecord(foreign)).toBeUndefined()
      expect(processAlive(foreignPid)).toBe(false)
      expect(processAlive(own.pid)).toBe(true)
      expect(app.host.terminal?.otherScopeTerminals()).toBe(0)
    } finally {
      await app.dispose()
    }
  }, 60_000)
})
