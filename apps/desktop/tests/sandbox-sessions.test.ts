// Sandbox sessions in the Dev view (adea#329, adea#338) against the scripted `sbx`: the create gate
// and its background sandbox, the terminal launch (a host PTY running the provider's pane launch,
// the SSH agent dropped), reattach after a restart, a Docker Sandboxes restart reported as stopped
// with its restart action, `dev.sandbox.*`, and the guest bridge's Files, search and Source
// control reads answered from the guest as valid replies of the reads they stand for.
import { afterAll, describe, expect, test } from 'bun:test'
import { realpathSync, symlinkSync } from 'node:fs'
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
import {
  createSandboxExecutionProvider,
  sandboxName,
  type DockerSandboxesStatus,
} from '../shell/src/dev-runtime/execution/sandbox/provider'
import { registerSandboxRuntime } from '../shell/src/dev-runtime/execution/sandbox/register'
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
import { scope } from './worktree-fixtures'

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
      `## adea/x...origin/main\0 M README\0?? new.txt\0${SEP}${'c'.repeat(40)}\n${SEP}100644 ${'d'.repeat(40)} 0\tREADME\0`
    )
  if (script.includes('git -c core.quotepath=off diff'))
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
  const session = {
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
