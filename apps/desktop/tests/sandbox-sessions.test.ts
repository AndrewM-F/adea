// Sandbox sessions in the Dev view (adea#329, adea#338) against the scripted `sbx`: the create gate
// and its background sandbox, the terminal launch (a host PTY running the provider's pane launch,
// the SSH agent dropped), reattach after a restart, a Docker Sandboxes restart reported as stopped
// with its restart action, `dev.sandbox.*`, and the guest bridge's Files, search and Source
// control reads answered from the guest as valid replies of the reads they stand for.
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, realpathSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, connect as dial, type AddressInfo, type Server } from 'node:net'
import { join } from 'node:path'

import {
  decodeDevReply,
  type DevCommand,
  type DevOperation,
} from '../../../packages/types/src/dev-runtime'
import { deviceFolderHostId } from '../../../packages/types/src/machine-host'
import { decodeSandboxSessionReport } from '../../../packages/types/src/sandbox-session'
import {
  answerGuestRead,
  guestRelativePath,
  parseFindEntries,
  secondsToNs,
} from '../shell/src/dev-runtime/execution/sandbox/guest-bridge'
import { changeGuestGitIndex } from '../shell/src/dev-runtime/execution/sandbox/guest-git-index'
import {
  createSandboxExecutionProvider,
  sandboxName,
  type DockerSandboxesStatus,
} from '../shell/src/dev-runtime/execution/sandbox/provider'
import { registerSandboxRuntime } from '../shell/src/dev-runtime/execution/sandbox/register'
import {
  createLocalForwards,
  type GuestServer,
} from '../shell/src/dev-runtime/execution/sandbox/local-forwards'
import {
  guestPreviewListArgs,
  parseGuestPreviewListeners,
} from '../shell/src/dev-runtime/execution/sandbox/guest-preview'
import { createSandboxSessions } from '../shell/src/dev-runtime/execution/sandbox/sessions'
import { memorySandboxStore } from '../shell/src/dev-runtime/execution/sandbox/store'
import type { SbxResult, SbxRun } from '../shell/src/dev-runtime/execution/sandbox/sbx'
import {
  cleanSbxScratch,
  fakeSbx,
  hostGit,
  projectId,
  repo,
  worktrees,
  type FakeOptions,
} from './sbx-fake'
import { until } from '../../../packages/dev-view/tests/until'
import { git, scope } from './worktree-fixtures'

afterAll(cleanSbxScratch)

const hostId = deviceFolderHostId(scope.runtimeNodeId)
const WORKTREE = 'worktree-primary'
const SEP = '\u001eADEA\u001e'

const ok = (stdout: string): SbxResult => ({ exitCode: 0, stdout, stderr: '' })

/** The guest's answers to the bridge's reads, as git and find print them there. */
function guestReads(script: string): SbxResult | undefined {
  if (script.includes('/proc/self/fd/3'))
    return ok('2049\t1234\t16\t1700000000.25\nYQpi\n2049\t1234\t16\t1700000000.25\n')
  if (script.includes('find . -mindepth 1'))
    return ok('d\t4096\t1700000000.5\tsrc\0f\t12\t1700000000.25\tREADME\0f\t3\t1\t.env\0')
  if (script.includes('-maxdepth 0')) return ok('f\t12\t1700000000.25\tREADME\0')
  if (script.includes('git -c core.quotepath=off grep'))
    return ok('README\x001\x003\x00a base line\n')
  if (script.includes('ls-files -z -co')) return ok('README\0src/app.ts\0src/readme-notes.md\0')
  if (script.includes('--porcelain=v1'))
    return ok(
      `## adea/x...origin/main\0 M README\0?? new.txt\0${SEP}${'c'.repeat(40)}\n${SEP}${'d'.repeat(64)}  -\n`
    )
  if (script.includes('-c core.quotepath=off diff'))
    return ok(
      'diff --git a/README b/README\n--- a/README\n+++ b/README\n@@ -1 +1,2 @@\n base\n+guest line\n'
    )
  if (script.includes('git log'))
    return ok(
      `${'c'.repeat(40)}\x00${'a'.repeat(40)}\x00Agent\x002026-12-07T03:00:00Z\x00guest commit\x00\u001e`
    )
  return undefined
}

function setup(
  options: FakeOptions & {
    status?: DockerSandboxesStatus
    session?: 'local'
    kits?: readonly string[]
    writeGuest?: SbxRun
  } = {}
) {
  const { base } = repo()
  const sbx = fakeSbx({ guestTop: base, guest: guestReads, ...options })
  const provider = createSandboxExecutionProvider({
    // A warm sandbox is made in the background after each start; its own tests turn it on.
    warm: false,
    scope,
    worktrees: worktrees(base),
    sbx: (args, opts) =>
      options.writeGuest && args[0] === 'exec' && args.includes('-i')
        ? options.writeGuest(args, opts)
        : sbx.run(args, opts),
    docker: async () => options.status ?? { state: 'ready', version: '0.55.0' },
    store: memorySandboxStore(),
    handoffDir: `${base}/../handoff`,
    git: hostGit().run,
    freePort: async () => 43_000,
  })
  const session: Parameters<ReturnType<typeof createSandboxSessions>['start']>[0] & {
    archived?: boolean
  } = {
    id: 'session-1',
    projectId,
    worktreeId: WORKTREE,
    executionMode: options.session ?? 'sandbox',
  }
  const sessions = createSandboxSessions({
    provider,
    hostId,
    session: (id) => (id === session.id ? session : undefined),
    basePath: (worktreeId) => (worktreeId === WORKTREE ? base : undefined),
    sbxExecutable: () => '/opt/sbx/bin/sbx',
    platform: 'linux',
    ...(options.kits ? { kits: () => options.kits! } : {}),
  })
  return { sbx, provider, sessions, session, base }
}

async function started(options: Parameters<typeof setup>[0] = {}) {
  const made = setup(options)
  made.sessions.start(made.session)
  expect((await made.sessions.status('session-1')).state).toBe('preparing')
  await made.sessions.settled('session-1')
  return made
}

test('port discovery reads only the session guest and refuses another checkout', async () => {
  const { sessions, sbx } = await started()
  const before = sbx.calls.length
  await expect(sessions.listeningPorts('session-1', 'another-checkout')).rejects.toMatchObject({
    code: 'identity_mismatch',
  })
  expect(sbx.calls).toHaveLength(before)
  const inventory = await sessions.listeningPorts('session-1', WORKTREE)
  expect(inventory).toMatchObject({
    sandboxId: sandboxName('session-1'),
    ports: [3000, 3001],
  })
  expect(inventory.generation).toBe((await sessions.status('session-1')).generation)
  const scan = sbx.calls.find((args) => args.some((arg) => arg.includes('ss -ltnH')))
  expect(scan?.slice(0, 2)).toEqual(['exec', sandboxName('session-1')])
  expect(sbx.calls.some((args) => args[0] === 'port')).toBe(false)
})

describe('warm sandbox ahead of a Sandbox-default project', () => {
  test('made only for the project whose default is Sandbox, with the saved source and kits', async () => {
    const { provider } = setup()
    const asked: unknown[] = []
    const spy = {
      ...provider,
      prewarmProject: async (request: unknown) => void asked.push(request),
    }
    const kits = ['docker.io/sbx/claude-mixin:latest']
    const sessions = createSandboxSessions({
      provider: spy,
      hostId,
      session: () => undefined,
      basePath: () => undefined,
      sbxExecutable: () => '/opt/sbx/bin/sbx',
      source: () => 'folder',
      kits: () => kits,
      sandboxDefaultProject: (id) =>
        id === undefined || id === 'sandboxed' ? 'sandboxed' : undefined,
    })
    sessions.prewarm()
    sessions.prewarm('local-default')
    sessions.prewarm('sandboxed')
    await Promise.resolve()
    expect(asked).toEqual([
      { projectId: 'sandboxed', source: 'folder', kits },
      { projectId: 'sandboxed', source: 'folder', kits },
    ])
  })
})

describe('create and start', () => {
  test('not ready refuses with the capability state; ready starts the sandbox in the background', async () => {
    const signedOut = setup({ status: { state: 'action_required', reason: 'sign_in' } })
    await expect(signedOut.sessions.assertReady()).rejects.toMatchObject({
      code: 'capability_unavailable',
      message: 'Sign in to Docker with sbx login.',
    })
    const unsupported = setup({ status: { state: 'unsupported', reason: 'architecture' } })
    await expect(unsupported.sessions.assertReady()).rejects.toMatchObject({
      code: 'unsupported_capability',
    })

    const { sessions, sbx, base } = await started()
    const report = decodeSandboxSessionReport(await sessions.status('session-1'))
    expect(report).toMatchObject({
      state: 'ready',
      sandboxId: sandboxName('session-1'),
      guestPath: base,
      guestShell: 'bash',
    })
    expect(sbx.calls[0]).toEqual([
      'create',
      '--clone',
      '--name',
      sandboxName('session-1'),
      '--static-mcp',
      'none',
      'shell',
      base,
    ])
  })

  test("a failed sandbox reads as failed with the provider's code, never as another mode", async () => {
    const { sessions } = await started({ shellProbe: 'fails' })
    expect(await sessions.status('session-1')).toMatchObject({
      state: 'failed',
      failure: { code: 'sbx_failed' },
    })
    await expect(sessions.terminalLaunch('session-1', 't-1', [])).rejects.toMatchObject({
      code: 'invalid_state',
    })
  })

  test('a sandbox removed outside ADEA says where its last uncommitted files are', async () => {
    const { sessions, provider, sbx } = await started()
    sbx.sandboxes.clear()
    expect((await sessions.status('session-1')).failure).toBeUndefined()
    provider.savedEdits = () => 'refs/adea/sandboxes/adea-x/unsaved'
    expect(decodeSandboxSessionReport(await sessions.status('session-1'))).toMatchObject({
      state: 'failed',
      failure: {
        code: 'sandbox_missing',
        message: expect.stringContaining('git show refs/adea/sandboxes/adea-x/unsaved'),
      },
    })
  })

  test('a session that is not a Sandbox session is not served', async () => {
    const { sessions } = setup({ session: 'local' })
    await expect(sessions.status('session-1')).rejects.toMatchObject({ code: 'not_found' })
    expect(sessions.isSandboxSession('session-1')).toBe(false)
  })
})

// #336 Q15: "Waiting for Docker Sandboxes" showed a few seconds in with nothing restarting. A
// report still preparing names Docker Sandboxes as the wait only past 15 s, and only while `sbx`
// does not answer.
// Dec 12 feedback: a new Sandbox session launches its default harness at the guest's first prompt,
// only when the sandbox was made with it; a question asked while it is made waits for its kits.
test("a sandbox's harnesses are its kits, known once it is made", async () => {
  const made = setup({ kits: ['docker.io/sbx/claude-mixin:latest'] })
  made.sessions.start(made.session)
  const asked = made.sessions.hasHarness('session-1', 'claude-code')
  expect(await asked).toBe(true)
  expect(await made.sessions.hasHarness('session-1', 'codex')).toBe(false)
  expect(await made.sessions.hasHarness('session-1', 'pi')).toBe(true)
  const local = setup({ session: 'local' })
  expect(await local.sessions.hasHarness('session-1', 'claude-code')).toBeUndefined()
})

describe('a slow sandbox start names Docker Sandboxes only when it does not answer', () => {
  test('past 15 s, waitingOn is set while sbx ls fails and absent while it answers', async () => {
    const { base } = repo()
    const sbx = fakeSbx({ guestTop: base, guest: guestReads })
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let daemonDown = false
    const run: typeof sbx.run = async (args, options) => {
      if (args[0] === 'ls' && daemonDown)
        return { exitCode: 1, stdout: '', stderr: 'failed to connect to the daemon' }
      if (args[0] === 'create') await held
      return sbx.run(args, options)
    }
    const provider = createSandboxExecutionProvider({
      // A warm sandbox is made in the background after each start; its own tests turn it on.
      warm: false,
      scope,
      worktrees: worktrees(base),
      sbx: run,
      docker: async () => ({ state: 'ready', version: '0.55.0' }),
      store: memorySandboxStore(),
      handoffDir: `${base}/../handoff`,
      git: hostGit().run,
      freePort: async () => 43_000,
    })
    let clock = 1_000_000
    const session = { id: 'session-1', projectId, worktreeId: WORKTREE, executionMode: 'sandbox' }
    const sessions = createSandboxSessions({
      provider,
      hostId,
      session: (id) => (id === session.id ? session : undefined),
      basePath: () => base,
      sbxExecutable: () => '/opt/sbx/bin/sbx',
      platform: 'linux',
      now: () => clock,
    })
    sessions.start(session)
    daemonDown = true
    clock += 5_000
    const early = await sessions.status('session-1')
    expect(early.state).toBe('preparing')
    expect(early.waitingOn).toBeUndefined()
    clock += 11_000
    expect(decodeSandboxSessionReport(await sessions.status('session-1')).waitingOn).toBe(
      'docker_sandboxes'
    )
    daemonDown = false
    clock += 5_000
    const answering = await sessions.status('session-1')
    expect(answering.state).toBe('preparing')
    expect(answering.waitingOn).toBeUndefined()
    release()
    await sessions.settled('session-1')
  })

  test('a start that fails at once does not stay preparing', async () => {
    const { provider, session } = setup()
    const missing = createSandboxSessions({
      provider,
      hostId,
      session: (id) => (id === session.id ? session : undefined),
      basePath: () => undefined,
      sbxExecutable: () => '/opt/sbx/bin/sbx',
      platform: 'linux',
    })
    missing.start(session)
    await missing.settled('session-1')
    expect((await missing.status('session-1')).state).toBe('failed')
  })
})

test('a session deleted while its start still waits leaves no sandbox behind', async () => {
  const { base } = repo()
  const sbx = fakeSbx({ guestTop: base })
  let answer: (status: DockerSandboxesStatus) => void = () => undefined
  const docker = new Promise<DockerSandboxesStatus>((resolve) => {
    answer = resolve
  })
  const provider = createSandboxExecutionProvider({
    warm: false,
    scope,
    worktrees: worktrees(base),
    sbx: sbx.run,
    docker: () => docker,
    store: memorySandboxStore(),
    handoffDir: `${base}/../handoff`,
    git: hostGit().run,
  })
  const session = { id: 'session-1', projectId, worktreeId: WORKTREE, executionMode: 'sandbox' }
  let listed = true
  const sessions = createSandboxSessions({
    provider,
    hostId,
    session: () => (listed ? session : undefined),
    basePath: () => base,
    sbxExecutable: () => '/opt/sbx/bin/sbx',
  })
  sessions.start(session)
  // Nothing is recorded yet, so the delete found no sandbox to remove.
  expect(provider.storedContext('session-1')).toBeUndefined()
  listed = false
  answer({ state: 'ready', version: '0.55.0' })
  await sessions.settled('session-1')
  expect(sbx.calls.some((call) => call[0] === 'create')).toBe(true)
  expect(sbx.sandboxes.size).toBe(0)
  expect(provider.storedContext('session-1')).toBeUndefined()
})

test('a save in progress leaves the session ready, and its reads and other saves working', async () => {
  const held: (() => void)[] = []
  const { sessions } = await started({
    writeGuest: () =>
      new Promise((resolve) => {
        held.push(() => resolve(ok('2049\t5678\t7\t1700000002.000000000\n')))
      }),
  })
  const { generation } = await sessions.status('session-1')
  const save = () =>
    sessions.saveFile('session-1', {
      expectedGeneration: generation,
      path: 'README',
      worktreeId: WORKTREE,
      expectedIdentity: {
        device: '2049',
        inode: '1234',
        size: '16',
        mtimeNs: '1700000000250000000',
        contentSha256: 'a'.repeat(64),
      },
      contentBase64: Buffer.from('edited!').toString('base64'),
      eolPolicy: 'preserve',
    })
  const first = save()
  await until(() => held.length === 1, 'save 1 to reach the guest')
  expect((await sessions.status('session-1')).state).toBe('ready')
  expect(
    await sessions.guest('session-1', { operation: 'dev.git.status', worktreeId: WORKTREE })
  ).toMatchObject({ operation: 'dev.git.status' })
  expect((await sessions.listeningPorts('session-1', WORKTREE)).ports).toEqual([3000, 3001])
  const second = save()
  await until(() => held.length === 2, 'save 2 to reach the guest')
  // A step that stops the guest still waits for both.
  await expect(sessions.restart('session-1', generation)).rejects.toMatchObject({
    code: 'invalid_state',
    retryable: true,
  })
  for (const release of held) release()
  expect((await first).atomic).toBe(true)
  expect((await second).atomic).toBe(true)
})

describe('terminals', () => {
  test("a terminal is a host PTY running sbx exec -it of the guest's shell, without the SSH agent", async () => {
    const { sessions, base } = await started()
    const launch = await sessions.terminalLaunch('session-1', 'terminal-1', [])
    expect(launch.argv).toEqual([
      '/usr/bin/env',
      '-u',
      'SSH_AUTH_SOCK',
      '-u',
      'SSH_AGENT_PID',
      '/opt/sbx/bin/sbx',
      'exec',
      '-it',
      '-e',
      'TERM=xterm-256color',
      '-e',
      'COLORTERM=truecolor',
      '-e',
      'TERM_PROGRAM=Adea',
      '-w',
      base,
      sandboxName('session-1'),
      'sh',
      '-c',
      'exec "${SHELL:-/bin/bash}" -l',
    ])
    expect(launch).toMatchObject({ wrapped: false, cwd: base })
    expect(launch.env.SBX_NO_TELEMETRY).toBe('1')
  })

  test('a pinned restart serializes with archive and refuses replay after the generation changes', async () => {
    const { provider, sessions, sbx } = await started()
    const sessionId = 'session-1'
    const ready = await sessions.status(sessionId)
    await expect(sessions.restart(sessionId, ready.generation)).rejects.toMatchObject({
      code: 'invalid_state',
    })
    sbx.daemonRestart()
    const stopped = await sessions.status(sessionId)
    const context = provider.storedContext(sessionId)!
    await expect(sessions.restart(sessionId, ready.generation)).rejects.toMatchObject({
      code: 'stale_generation',
    })
    const before = sbx.calls.length
    const restarting = sessions.restart(sessionId, stopped.generation)
    const status = sessions.status(sessionId)
    const duplicate = sessions.restart(sessionId, stopped.generation)
    const archiving = provider.archive(context)
    expect(await Promise.allSettled([duplicate, archiving])).toMatchObject([
      { status: 'rejected', reason: { retryable: true } },
      { status: 'rejected', reason: { retryable: true } },
    ])
    expect(await status).toMatchObject({ state: 'preparing' })
    expect(await restarting).toMatchObject({ state: 'ready', generation: stopped.generation + 1 })
    await expect(sessions.restart(sessionId, stopped.generation)).rejects.toMatchObject({
      code: 'stale_generation',
    })
    expect(sbx.calls.slice(before).filter(([verb]) => verb === 'run')).toEqual([
      ['run', '-d', '--name', sandboxName(sessionId)],
    ])
  })

  test('a Docker Sandboxes restart reads as stopped with Restart; restart brings it back', async () => {
    const { sessions, sbx } = await started()
    const pane = await sessions.terminalLaunch('session-1', 'terminal-1', [])
    sbx.daemonRestart()
    const stopped = decodeSandboxSessionReport(await sessions.status('session-1'))
    expect(stopped).toMatchObject({
      state: 'stopped',
      stoppedBy: 'outside',
      action: 'restart',
      lostPanes: [pane.pane],
    })
    await expect(sessions.terminalLaunch('session-1', 'terminal-2', [])).rejects.toMatchObject({
      code: 'invalid_state',
      message: 'Session stopped. Restart it to open a terminal.',
    })
    await expect(
      sessions.guest('session-1', { operation: 'dev.files.list', worktreeId: WORKTREE })
    ).rejects.toMatchObject({ code: 'invalid_state', message: 'Session stopped' })
    expect(sbx.sandboxes.get(sandboxName('session-1'))!.state).toBe('stopped')

    const before = sbx.calls.length
    const restarted = await sessions.restart('session-1')
    expect(restarted.state).toBe('ready')
    expect(sbx.calls.slice(before)[0]).toEqual(['run', '-d', '--name', sandboxName('session-1')])
    const fresh = await sessions.terminalLaunch('session-1', 'terminal-3', [])
    expect(fresh.argv.at(-1)).toBe('exec "${SHELL:-/bin/bash}" -l')
  })
})

describe('the sandbox follows its session onto the archive shelf and back', () => {
  test('a session closed while its sandbox is being made does not leave it running', async () => {
    const { sessions, session, sbx, provider } = setup()
    sessions.start(session)
    session.archived = true
    // The close does not wait for the sandbox to be made.
    await sessions.followArchive(session.id)
    expect(provider.storedArchived(session.id)).not.toBe(true)
    await sessions.settled(session.id)
    expect(sbx.sandboxes.get(sandboxName(session.id))!.state).toBe('stopped')
    expect(provider.storedArchived(session.id)).toBe(true)
  })

  test('a session closed during another step on its sandbox is archived after it', async () => {
    const { sessions, session, sbx, provider } = await started()
    const listing = provider.listeningPorts(
      await provider.resume(provider.storedContext(session.id)!)
    )
    await Promise.resolve()
    session.archived = true
    await sessions.followArchive(session.id)
    expect(await listing).toEqual([3000, 3001])
    expect(sbx.sandboxes.get(sandboxName(session.id))!.state).toBe('stopped')
  })

  test('a session restored while its sandbox is still stopping can be restarted', async () => {
    const { sessions, session } = await started()
    session.archived = true
    const closing = sessions.followArchive(session.id)
    await Promise.resolve()
    session.archived = false
    await Promise.all([closing, sessions.followArchive(session.id)])
    expect((await sessions.status(session.id)).state).toBe('stopped')
    expect((await sessions.restart(session.id)).state).toBe('ready')
  })

  test('a sandbox whose session was closed while it could not be stopped is stopped at the next start', async () => {
    const { sessions, session, sbx, provider } = await started()
    const name = sandboxName(session.id)
    // Docker Sandboxes does not answer while the session is closed.
    const { run } = sbx
    Object.assign(sbx, { run: async () => ({ exitCode: 1, stdout: '', stderr: 'no daemon' }) })
    session.archived = true
    await expect(sessions.followArchive(session.id)).rejects.toThrow()
    Object.assign(sbx, { run })
    expect(sbx.sandboxes.get(name)!.state).toBe('running')
    await sessions.followArchives(['gone-session', session.id])
    expect(sbx.sandboxes.get(name)!.state).toBe('stopped')
    expect(provider.storedArchived(session.id)).toBe(true)
    const calls = sbx.calls.length
    await sessions.followArchives([session.id])
    expect(sbx.calls).toHaveLength(calls)
  })
})

/** A reply of `operation` with `value`, through the strict wire decoder. */
function decodedReply(operation: DevOperation, value: unknown) {
  return decodeDevReply({
    schemaVersion: 1,
    operation,
    requestId: '00000000-0000-4000-8000-000000000001',
    ok: true,
    value,
    observedAt: new Date().toISOString(),
  })
}

describe('the guest bridge', () => {
  test('Files, search and Source control reads come from the guest as valid replies', async () => {
    const { sessions, sbx, base } = await started()
    const read = async (request: Parameters<typeof sessions.guest>[1]) => {
      const answer = (await sessions.guest('session-1', request)) as {
        operation: DevOperation
        value: unknown
      }
      // The outer reply decodes, and so does the read it stands for.
      decodedReply('dev.sandbox.guest', answer)
      decodedReply(answer.operation, answer.value)
      return answer.value as Record<string, unknown>
    }
    const listing = await read({ operation: 'dev.files.list', worktreeId: WORKTREE, path: '.' })
    expect(
      (listing.items as { path: { relativePath: string }; kind: string }[]).map((entry) => [
        entry.path.relativePath,
        entry.kind,
      ])
    ).toEqual([
      ['.env', 'file'],
      ['README', 'file'],
      ['src', 'directory'],
    ])
    const visible = await read({
      operation: 'dev.files.list',
      worktreeId: WORKTREE,
      path: '.',
      includeHidden: false,
    })
    expect((visible.items as unknown[]).length).toBe(2)
    await read({ operation: 'dev.files.stat', worktreeId: WORKTREE, path: 'README' })
    const search = await read({
      operation: 'dev.files.search',
      worktreeId: WORKTREE,
      query: 'base',
    })
    expect(search.items).toMatchObject([{ line: 1, column: 3, preview: 'a base line' }])
    const found = await read({ operation: 'dev.files.find', worktreeId: WORKTREE, query: 'readme' })
    expect((found.items as { relativePath: string }[]).map((item) => item.relativePath)).toEqual([
      'README',
      'src/readme-notes.md',
    ])
    const status = await read({ operation: 'dev.git.status', worktreeId: WORKTREE })
    expect(status).toMatchObject({
      worktreeId: WORKTREE,
      headRef: 'adea/x',
      headSha: 'c'.repeat(40),
    })
    expect(status.entries).toMatchObject([
      { path: { relativePath: 'README' }, staged: '.', unstaged: 'M', untracked: false },
      { path: { relativePath: 'new.txt' }, untracked: true },
    ])
    const diff = await read({
      operation: 'dev.git.diff',
      worktreeId: WORKTREE,
      mode: 'worktree',
      path: 'README',
    })
    expect(diff.items).toMatchObject([{ newStart: 1, newLines: 2 }])
    const history = await read({ operation: 'dev.git.history', worktreeId: WORKTREE })
    expect(history.items).toMatchObject([{ subject: 'guest commit', authorName: 'Agent' }])

    // Every read ran in the guest folder the session's record holds, as `$1`, with inputs as
    // arguments; none of them names a host path other than that guest folder.
    const reads = sbx.guestScripts.filter((entry) => guestReads(entry.script) !== undefined)
    expect(reads.length).toBeGreaterThanOrEqual(8)
    for (const entry of reads) expect(entry.args[0]).toBe(base)
    const diffRead = reads.find((entry) => entry.script.includes('diff'))!
    expect(diffRead.args).toEqual([base, 'README', ''])
  })

  test('file windows validate their offset, byte budget and guest snapshot', async () => {
    const request = {
      operation: 'dev.files.read' as const,
      worktreeId: WORKTREE,
      path: 'src/README',
      offset: '10',
      length: 3,
    }
    const metadata = '2049\t1234\t16\t1700000000.25'
    const result = await answerGuestRead(async (_script, args) => {
      expect(args).toEqual(['src', 'README', '10', '3'])
      return ok(`${metadata}\nYQpi\n${metadata}\n`)
    }, request)
    expect(result).toMatchObject({
      entry: { path: { worktreeId: WORKTREE, relativePath: 'src/README' }, size: '16' },
      offset: '10',
      bytes: 'YQpi',
      eof: false,
      encoding: 'utf8',
      eol: 'lf',
    })
    const empty = await answerGuestRead(async () => ok(`${metadata}\n\n${metadata}\n`), {
      ...request,
      offset: '16',
    })
    expect(empty).toMatchObject({ bytes: '', eof: true, offset: '16' })
    await expect(
      answerGuestRead(async () => ok(`${metadata}\nYQpi\n2049\t1234\t16\t1700000001.25\n`), request)
    ).rejects.toMatchObject({ code: 'file_changed' })
    await expect(
      answerGuestRead(async () => ok(`${metadata}\nYQ==\n${metadata}\n`), request)
    ).rejects.toMatchObject({ code: 'unavailable' })
    await expect(
      answerGuestRead(async () => ok(`${metadata}\nYQpimA==\n${metadata}\n`), request)
    ).rejects.toThrow()
  })

  /** Runs a read's script for real, over a checkout of this computer as the guest's. */
  const realGuest =
    (checkout: string) =>
    async (script: string, args: readonly string[] = []) => {
      const result = Bun.spawnSync(['/bin/sh', '-c', script, 'guest-read', checkout, ...args])
      return {
        exitCode: result.exitCode,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      }
    }

  test("Source control reads never take the index lock from the guest's agent", async () => {
    const checkout = repo().base
    const index = join(checkout, '.git', 'index')
    // The same file, touched: git wants to refresh its index for it.
    const later = new Date(Date.now() + 5_000)
    utimesSync(join(checkout, 'README'), later, later)
    const before = statSync(index).ino
    for (const operation of ['dev.git.status', 'dev.git.diff'] as const) {
      await answerGuestRead(realGuest(checkout), { operation, worktreeId: WORKTREE })
      expect(statSync(index).ino).toBe(before)
    }
  })

  test('the diff of a file whose name looks like a pattern is that file alone', async () => {
    const checkout = repo().base
    for (const dir of ['[slug]', 's']) {
      mkdirSync(join(checkout, dir))
      writeFileSync(join(checkout, dir, 'page.ts'), 'one\n')
    }
    git(checkout, ['add', '-A'])
    git(checkout, ['commit', '-qm', 'pages'])
    const paths = async (extra: { mode: 'worktree' | 'commit'; ref?: string }) =>
      (
        (await answerGuestRead(realGuest(checkout), {
          operation: 'dev.git.diff',
          worktreeId: WORKTREE,
          path: '[slug]/page.ts',
          ...extra,
        })) as { items: { path: { relativePath: string } }[] }
      ).items.map((hunk) => hunk.path.relativePath)
    const ref = git(checkout, ['rev-parse', 'HEAD']).stdout.trim()
    expect(await paths({ mode: 'commit', ref })).toEqual(['[slug]/page.ts'])
    for (const dir of ['[slug]', 's']) writeFileSync(join(checkout, dir, 'page.ts'), 'two\n')
    expect(await paths({ mode: 'worktree' })).toEqual(['[slug]/page.ts'])
  })

  test('a search hit after letters outside ASCII is marked where it is', async () => {
    const checkout = repo().base
    writeFileSync(join(checkout, 'notes.md'), 'déjà vu 日本 needle\n')
    const found = (await answerGuestRead(realGuest(checkout), {
      operation: 'dev.files.search',
      worktreeId: WORKTREE,
      query: 'needle',
    })) as {
      items: { column: number; preview: string; ranges: { start: number; end: number }[] }[]
    }
    const [hit] = found.items
    expect(hit!.preview.slice(hit!.ranges[0]!.start, hit!.ranges[0]!.end)).toBe('needle')
    expect(hit!.column).toBe(12)
  })

  test('one hit in a minified file does not bring the whole file, nor colours', async () => {
    const checkout = repo().base
    git(checkout, ['config', 'color.ui', 'always'])
    writeFileSync(join(checkout, 'app.min.js'), `needle${'x'.repeat(5_000_000)}needle\n`)
    writeFileSync(join(checkout, 'late.js'), `${'x'.repeat(9_000)}needle\n`)
    let answered = 0
    const run = realGuest(checkout)
    const found = (await answerGuestRead(
      async (script, args) => {
        const result = await run(script, args)
        answered = result.stdout.length
        return result
      },
      { operation: 'dev.files.search', worktreeId: WORKTREE, query: 'needle' }
    )) as { items: { path: { relativePath: string }; column: number }[] }
    expect(found.items.map((hit) => [hit.path.relativePath, hit.column])).toEqual([
      ['app.min.js', 1],
      ['late.js', 9_001],
    ])
    expect(answered).toBeLessThan(20_000)
  })

  test('a search git could not run is an error, not an empty result', async () => {
    const checkout = repo().base
    const search = (query: string) =>
      answerGuestRead(realGuest(checkout), {
        operation: 'dev.files.search',
        worktreeId: WORKTREE,
        query,
      })
    expect(await search('nowhere')).toMatchObject({ items: [] })
    writeFileSync(join(checkout, '.git', 'HEAD'), 'broken')
    await expect(search('base')).rejects.toMatchObject({ code: 'unavailable' })
  })

  test('a file name that is not UTF-8 does not stop Source control from staging', async () => {
    const checkout = realpathSync(repo().base)
    const named = Bun.spawnSync(['sh', '-c', 'printf x > "$(printf \'caf\\351\')" && git add -A'], {
      cwd: checkout,
    })
    expect(named.exitCode).toBe(0)
    writeFileSync(join(checkout, 'README'), 'changed\n')
    const run = realGuest(checkout)
    const status = (await answerGuestRead(run, {
      operation: 'dev.git.status',
      worktreeId: WORKTREE,
    })) as { indexSha: string; headSha: string; headRef: string }
    await changeGuestGitIndex(
      run,
      {
        action: 'stage',
        paths: ['README'],
        expectedIndexSha: status.indexSha,
        expectedHeadSha: status.headSha,
        expectedHeadRef: status.headRef,
      } as Parameters<typeof changeGuestGitIndex>[1],
      ''
    )
    expect(git(checkout, ['diff', '--cached', '--name-only', 'README']).stdout.trim()).toBe(
      'README'
    )
  })

  test('a conflicted file shows its diff, conflict markers included', async () => {
    const checkout = repo().base
    git(checkout, ['checkout', '-q', '-b', 'theirs'])
    writeFileSync(join(checkout, 'README'), 'theirs\n')
    git(checkout, ['commit', '-qam', 'theirs'])
    git(checkout, ['checkout', '-q', 'main'])
    writeFileSync(join(checkout, 'README'), 'ours\n')
    git(checkout, ['commit', '-qam', 'ours'])
    git(checkout, ['merge', '-q', 'theirs'])
    const diff = (await answerGuestRead(realGuest(checkout), {
      operation: 'dev.git.diff',
      worktreeId: WORKTREE,
      path: 'README',
    })) as { items: { lines: { kind: string; text: string }[] }[] }
    expect(diff.items.flatMap((hunk) => hunk.lines)).toContainEqual({
      kind: 'add',
      text: 'theirs',
    })
  })

  test('unstaging a renamed file unstages its old name too', async () => {
    const checkout = realpathSync(repo().base)
    git(checkout, ['mv', 'README', 'GUIDE'])
    const status = (await answerGuestRead(realGuest(checkout), {
      operation: 'dev.git.status',
      worktreeId: WORKTREE,
    })) as {
      indexSha: string
      headSha: string
      headRef: string
      entries: { path: { relativePath: string } }[]
    }
    expect(status.entries.map((entry) => entry.path.relativePath)).toEqual(['GUIDE'])
    await changeGuestGitIndex(
      async (script, args) => realGuest(checkout)(script, args),
      {
        action: 'unstage',
        paths: ['GUIDE'],
        worktreeId: WORKTREE,
        expectedIndexSha: status.indexSha,
        expectedHeadSha: status.headSha,
        expectedHeadRef: status.headRef,
      } as Parameters<typeof changeGuestGitIndex>[1],
      ''
    )
    expect(git(checkout, ['diff', '--cached', '--name-only']).stdout).toBe('')
  })

  test('a commit the guest refuses says what Git or the hook said', async () => {
    const checkout = realpathSync(repo().base)
    // Git asks who commits before it runs the hook, and this machine may not say.
    git(checkout, ['config', 'user.name', 'Guest'])
    git(checkout, ['config', 'user.email', 'guest@example.com'])
    writeFileSync(join(checkout, 'README'), 'changed\n')
    git(checkout, ['add', 'README'])
    writeFileSync(
      join(checkout, '.git', 'hooks', 'pre-commit'),
      '#!/bin/sh\necho "checking" >&2\necho "lint failed: README" >&2\nexit 1\n',
      { mode: 0o755 }
    )
    const run = async (script: string, args: readonly string[], stdin?: string) => {
      const result = Bun.spawnSync(['/bin/sh', '-c', script, 'guest-index', checkout, ...args], {
        stdin: Buffer.from(stdin ?? ''),
      })
      return {
        exitCode: result.exitCode,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      }
    }
    const status = (await answerGuestRead(realGuest(checkout), {
      operation: 'dev.git.status',
      worktreeId: WORKTREE,
    })) as { indexSha: string; headSha: string; headRef: string }
    await expect(
      changeGuestGitIndex(
        run,
        {
          action: 'commit',
          message: 'try',
          worktreeId: WORKTREE,
          expectedIndexSha: status.indexSha,
          expectedHeadSha: status.headSha,
          expectedHeadRef: status.headRef,
        } as Parameters<typeof changeGuestGitIndex>[1],
        ''
      )
    ).rejects.toThrow('Git refused the change in the sandbox: lint failed: README')
  })

  test('a guest branch with no commits yet has an empty history', async () => {
    const checkout = repo().base
    git(checkout, ['checkout', '-q', '--orphan', 'fresh'])
    const history = await answerGuestRead(realGuest(checkout), {
      operation: 'dev.git.history',
      worktreeId: WORKTREE,
    })
    expect(history).toMatchObject({ items: [] })
  })

  test('directory links cannot take a file query outside its guest checkout', async () => {
    const checkout = realpathSync(repo().base)
    const sibling = realpathSync(repo().base)
    symlinkSync(sibling, join(checkout, 'sibling'), 'dir')
    const run = async (script: string, args: readonly string[] = []) => {
      const result = Bun.spawnSync(['/bin/sh', '-c', script, 'guest-read', checkout, ...args])
      return {
        exitCode: result.exitCode,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      }
    }
    await expect(
      answerGuestRead(run, { operation: 'dev.files.list', worktreeId: WORKTREE, path: 'sibling' })
    ).rejects.toMatchObject({ code: 'path_escape' })
    await expect(
      answerGuestRead(run, {
        operation: 'dev.files.stat',
        worktreeId: WORKTREE,
        path: 'sibling/README',
      })
    ).rejects.toMatchObject({ code: 'path_escape' })
    await expect(
      answerGuestRead(run, {
        operation: 'dev.files.read',
        worktreeId: WORKTREE,
        path: 'sibling/README',
      })
    ).rejects.toMatchObject({ code: 'path_escape' })
  })

  test('paths outside the session folder and foreign cursors are refused before the guest runs', async () => {
    expect(() => guestRelativePath('../etc')).toThrow()
    expect(() => guestRelativePath('/etc')).toThrow()
    expect(() => guestRelativePath('a//b')).toThrow()
    expect(guestRelativePath(undefined)).toBe('.')
    const run = async () => ok('')
    await expect(
      answerGuestRead(run, { operation: 'dev.files.list', worktreeId: WORKTREE, path: '../x' })
    ).rejects.toMatchObject({ code: 'path_escape' })
    await expect(
      answerGuestRead(run, { operation: 'dev.files.list', worktreeId: WORKTREE, cursor: 'zzz' })
    ).rejects.toMatchObject({ code: 'invalid_state' })
    expect(secondsToNs('1700000000.25')).toBe('1700000000250000000')
    expect(parseFindEntries('f\t1\t1\ta/b\0', WORKTREE, '.', 'now')).toEqual([])
  })
})

describe('dev.sandbox.*', () => {
  test('guest save proves the checkout and generation and sends text only on stdin', async () => {
    const executions: Array<{ args: readonly string[]; stdin?: string }> = []
    const { sessions, sbx } = await started({
      writeGuest: async (args, options) => {
        executions.push({ args, stdin: options?.stdin })
        return ok('2049\t5678\t7\t1700000002.000000000\n')
      },
    })
    const { generation } = await sessions.status('session-1')
    const content = 'edited!'
    const expectedIdentity = {
      device: '2049',
      inode: '1234',
      size: '16',
      mtimeNs: '1700000000250000000',
      contentSha256: 'a'.repeat(64),
    }
    const request = {
      expectedGeneration: generation,
      path: 'src/README',
      worktreeId: WORKTREE,
      expectedIdentity,
      contentBase64: Buffer.from(content).toString('base64'),
      eolPolicy: 'preserve' as const,
    }
    await expect(
      sessions.saveFile('session-1', { ...request, worktreeId: 'other-checkout' })
    ).rejects.toMatchObject({ code: 'identity_mismatch' })
    await expect(
      sessions.saveFile('session-1', { ...request, expectedGeneration: generation + 1 })
    ).rejects.toMatchObject({ code: 'stale_context' })
    expect(executions).toHaveLength(0)
    const result = await sessions.saveFile('session-1', request)
    expect(decodedReply('dev.sandbox.saveFile', result)).toMatchObject({
      ok: true,
      value: {
        entry: {
          size: '7',
          path: { worktreeId: WORKTREE, relativePath: 'src/README' },
          identity: { inode: '5678', contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
        },
        previousIdentity: expectedIdentity,
        atomic: true,
      },
    })
    expect(executions[0]!.stdin).toBe(request.contentBase64)
    expect(executions[0]!.args).not.toContain(request.contentBase64)
    expect(executions[0]!.args).toContain('-i')
    sbx.daemonRestart()
    await expect(sessions.saveFile('session-1', request)).rejects.toMatchObject({
      code: 'context_unavailable',
    })
    expect(executions).toHaveLength(1)
  })

  test('status, restart and guest reads are registered and refusals are runtime errors', async () => {
    const { sessions } = await started()
    const handlers = new Map<string, (command: DevCommand) => Promise<unknown>>()
    const operations = registerSandboxRuntime({
      authority: {
        registerCommandProvider: (operation, handler) =>
          void handlers.set(operation, handler as never),
      } as never,
      sessions,
    })
    expect([...operations].toSorted()).toEqual([
      'dev.sandbox.gitIndex',
      'dev.sandbox.guest',
      'dev.sandbox.restart',
      'dev.sandbox.saveFile',
      'dev.sandbox.status',
    ])
    const call = (operation: string, body: Record<string, unknown>) =>
      handlers.get(operation)!({ body } as DevCommand)
    expect(await call('dev.sandbox.status', { runtimeSessionId: 'session-1' })).toMatchObject({
      state: 'ready',
    })
    await expect(call('dev.sandbox.status', { runtimeSessionId: 'other' })).rejects.toMatchObject({
      code: 'not_found',
    })
    const { generation } = await sessions.status('session-1')
    const request = { runtimeSessionId: 'session-1', read: 'dev.git.status', worktreeId: WORKTREE }
    await expect(
      call('dev.sandbox.guest', { ...request, worktreeId: 'other-checkout' })
    ).rejects.toMatchObject({ code: 'identity_mismatch' })
    await expect(
      call('dev.sandbox.guest', { ...request, expectedGeneration: generation + 1 })
    ).rejects.toMatchObject({ code: 'stale_generation' })
    const guest = (await call('dev.sandbox.guest', {
      ...request,
      expectedGeneration: generation,
    })) as { operation: string }
    expect(guest.operation).toBe('dev.git.status')
    const stage = {
      runtimeSessionId: 'session-1',
      worktreeId: WORKTREE,
      expectedGeneration: generation,
      action: 'stage',
      expectedIndexSha: 'b'.repeat(64),
      expectedHeadSha: 'c'.repeat(40),
      expectedHeadRef: 'adea/x',
      paths: ['README'],
    }
    await expect(
      call('dev.sandbox.gitIndex', { ...stage, worktreeId: 'another' })
    ).rejects.toMatchObject({
      code: 'identity_mismatch',
    })
    await expect(
      call('dev.sandbox.gitIndex', { ...stage, expectedGeneration: generation + 1 })
    ).rejects.toMatchObject({
      code: 'stale_generation',
    })
    await expect(
      call('dev.sandbox.gitIndex', { ...stage, paths: ['../README'] })
    ).rejects.toMatchObject({
      code: 'path_escape',
    })
    const file = await call('dev.sandbox.guest', {
      ...request,
      read: 'dev.files.read',
      path: 'README',
      offset: '10',
      length: 3,
      expectedGeneration: generation,
    })
    expect(decodedReply('dev.sandbox.guest', file)).toMatchObject({
      ok: true,
      value: { operation: 'dev.files.read', value: { offset: '10', bytes: 'YQpi', eof: false } },
    })
    await expect(
      call('dev.sandbox.guest', {
        runtimeSessionId: 'session-1',
        read: 'dev.files.write',
        worktreeId: WORKTREE,
      })
    ).rejects.toBeDefined()
  })
})

describe("a sandbox's servers on this computer (adea#525)", () => {
  const listening = (server: Server, port = 0) =>
    new Promise<number>((resolve) =>
      server.listen(port, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
    )
  /** Stands for a server in the guest, which answers with `text`. */
  async function guestServer(text: string, id = text) {
    const server = createServer((socket) => socket.end(text))
    const port = await listening(server)
    const state = { id, current: true, refused: false }
    return {
      state,
      close: () => server.close(),
      as: (guestPort: number): GuestServer => ({
        id: state.id,
        port: guestPort,
        current: () => state.current,
        connect: async () => {
          if (state.refused) throw new Error('replaced')
          return dial(port, '127.0.0.1')
        },
      }),
    }
  }
  const read = (port: number) =>
    new Promise<string>((resolve) => {
      let text = ''
      const socket = dial(port, '127.0.0.1')
      socket.on('data', (bytes) => (text += String(bytes)))
      socket.once('error', () => resolve('refused'))
      socket.once('close', () => resolve(text))
    })
  /** A port nothing listens on. */
  async function unused() {
    const server = createServer()
    const port = await listening(server)
    await new Promise((resolve) => server.close(resolve))
    return port
  }

  test('open on their own port, and on another where a program here has it', async () => {
    const page = await guestServer('page')
    const api = await guestServer('api')
    const own = createServer((socket) => socket.end('a program here'))
    const [taken, free] = [await listening(own), await unused()]
    const forwards = createLocalForwards({
      servers: async () => [page.as(taken), api.as(free)],
    })
    const opened = await forwards.open('session-1', taken)
    const at = (guestPort: number) =>
      opened.find((entry) => entry.guestPort === guestPort)!.hostPort
    expect(at(taken)).not.toBe(taken)
    // A page asks its other servers at the ports they have in the sandbox.
    expect(at(free)).toBe(free)
    expect([await read(at(taken)), await read(free), await read(taken)]).toEqual([
      'page',
      'api',
      'a program here',
    ])
    forwards.dispose()
    expect(await read(free)).toBe('refused')
    for (const server of [own, page, api]) server.close()
  })

  test('open for no other port, and close when the server is gone', async () => {
    const page = await guestServer('page')
    const port = await unused()
    let servers = [page.as(port)]
    let now = 0
    const clock = Date.now
    Date.now = () => clock() + now
    try {
      const forwards = createLocalForwards({ servers: async () => servers })
      expect(await forwards.open('session-1', port === 9999 ? 9998 : 9999)).toEqual([])
      expect(await read(port)).toBe('refused')
      expect(await forwards.open('session-1', port)).toEqual([{ guestPort: port, hostPort: port }])
      servers = []
      now += 3_000
      expect(await forwards.open('session-1', port)).toEqual([])
      expect(await read(port)).toBe('refused')
      forwards.dispose()
    } finally {
      Date.now = clock
    }
    page.close()
  })

  test('a server that started again answers at the same address', async () => {
    const [first, second] = [await guestServer('first'), await guestServer('second')]
    const port = await unused()
    let shown = first
    const forwards = createLocalForwards({ servers: async () => [shown.as(port)] })
    await forwards.open('session-1', port)
    expect(await read(port)).toBe('first')
    first.state.refused = true
    shown = second
    expect(await read(port)).toBe('second')
    forwards.dispose()
    for (const server of [first, second]) server.close()
  })

  test.skipIf(process.platform !== 'linux' || !Bun.which('python3'))(
    'the guest lists a server on either loopback address',
    async () => {
      const servers: Server[] = []
      const ports: number[] = []
      for (const host of ['127.0.0.1', '::1', undefined]) {
        const server = createServer()
        const port = await new Promise<number>((resolve) => {
          server.once('error', () => resolve(0))
          server.listen(0, host, () => resolve((server.address() as AddressInfo).port))
        })
        // A machine without IPv6 has no `::1`.
        if (port === 0) continue
        servers.push(server)
        ports.push(port)
      }
      const [python, ...args] = guestPreviewListArgs('guest').slice(3)
      const listed = Bun.spawnSync([python!, ...args]).stdout.toString()
      const found = parseGuestPreviewListeners(listed).map(({ port }) => port)
      expect(ports.length).toBeGreaterThan(1)
      expect(found).toEqual(expect.arrayContaining(ports))
      for (const server of servers) server.close()
    }
  )
})
