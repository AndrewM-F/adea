// Release-gate failure paths for Sandbox sessions (adea#336) that the #329 suites leave open, run
// against the scripted `sbx`:
// - the Docker sign-in is revoked between the readiness check and the create;
// - Docker Sandboxes stops answering in the middle of a create;
// - Docker Sandboxes stays gone for the cleanup too: the record is kept until removal is proven;
// - the Docker sign-in is revoked while a session is open, then restored;
// - a pane's host launch on Windows (no `env -u` wrapper) and on Linux carries no host value.
// None of them may fall back to another mode, start a sandbox on its own, or leave a half-made
// sandbox ADEA cannot name.
import { afterAll, describe, expect, test } from 'bun:test'

import { deviceFolderHostId } from '../../../packages/types/src/machine-host'
import {
  createSandboxExecutionProvider,
  sandboxName,
} from '../shell/src/dev-runtime/execution/sandbox/provider'
import type { SbxResult, SbxRun } from '../shell/src/dev-runtime/execution/sandbox/sbx'
import { createSandboxSessions } from '../shell/src/dev-runtime/execution/sandbox/sessions'
import { memorySandboxStore } from '../shell/src/dev-runtime/execution/sandbox/store'
import { withTelemetryOptOut } from '../shell/src/telemetry-opt-out'
import { cleanSbxScratch, fakeSbx, hostGit, projectId, repo, worktrees } from './sbx-fake'
import { scope } from './worktree-fixtures'

afterAll(cleanSbxScratch)

const hostId = deviceFolderHostId(scope.runtimeNodeId)
const WORKTREE = 'worktree-primary'
const SIGNED_OUT: SbxResult = {
  exitCode: 1,
  stdout: '',
  stderr: 'ERROR: not signed in. Run sbx login to sign in to Docker.',
}

/** The scripted `sbx` behind a switch a test flips: answer, refuse as signed out, or be gone. */
function gatedSbx() {
  const { base } = repo()
  const sbx = fakeSbx({ guestTop: base })
  const gate: { mode: 'up' | 'signed_out' | 'gone'; failOn?: string | readonly string[] } = {
    mode: 'up',
  }
  const run: SbxRun = async (args, options) => {
    const hit =
      gate.failOn === undefined ||
      (typeof gate.failOn === 'string' ? gate.failOn === args[0] : gate.failOn.includes(args[0]!))
    if (hit && gate.mode === 'signed_out') {
      sbx.calls.push([...args])
      return SIGNED_OUT
    }
    if (hit && gate.mode === 'gone') {
      sbx.calls.push([...args])
      throw new Error('connect: no such file or directory (Docker Sandboxes daemon)')
    }
    return sbx.run(args, options)
  }
  return { sbx, run, gate, base }
}

function setup(platform: NodeJS.Platform = 'linux') {
  const gated = gatedSbx()
  const store = memorySandboxStore()
  const provider = createSandboxExecutionProvider({
    // A warm sandbox is made in the background after each start; its own tests turn it on.
    warm: false,
    scope,
    worktrees: worktrees(gated.base),
    sbx: gated.run,
    docker: async () => ({ state: 'ready', version: '0.55.0' }),
    store,
    handoffDir: `${gated.base}/../handoff`,
    git: hostGit().run,
    freePort: async () => 43_000,
  })
  const session = { id: 'session-1', projectId, worktreeId: WORKTREE, executionMode: 'sandbox' }
  const sessions = createSandboxSessions({
    provider,
    hostId,
    session: (id) => (id === session.id ? session : undefined),
    basePath: (worktreeId) => (worktreeId === WORKTREE ? gated.base : undefined),
    sbxExecutable: () => (platform === 'win32' ? 'C:\\sbx\\sbx.exe' : '/opt/sbx/bin/sbx'),
    platform,
  })
  return { ...gated, store, provider, sessions, session }
}

describe('a create that loses its target', () => {
  test('a Docker sign-in revoked after the check fails the session as signed out, with nothing left behind', async () => {
    const { sbx, gate, store, sessions, session } = setup()
    // The readiness check passed (sign-in was there); the create itself is refused.
    gate.mode = 'signed_out'
    gate.failOn = 'create'
    sessions.start(session)
    await sessions.settled('session-1')
    expect(await sessions.status('session-1')).toMatchObject({
      state: 'failed',
      failure: { code: 'signed_out', message: 'Sign in to Docker with sbx login.' },
    })
    // The half-made sandbox is removed and its record dropped; no other mode was tried.
    expect(sbx.calls.at(-1)).toEqual(['rm', '--force', sandboxName('session-1')])
    expect(sbx.sandboxes.size).toBe(0)
    expect(store.get('session-1')).toBeUndefined()
    await expect(sessions.terminalLaunch('session-1', 't-1', [])).rejects.toMatchObject({
      code: 'invalid_state',
    })
  })

  test('Docker Sandboxes going away mid-create fails as unavailable and removes the sandbox once it answers', async () => {
    const { sbx, gate, store, sessions, session } = setup()
    // `create` succeeded; the daemon is gone when the guest is first asked.
    gate.mode = 'gone'
    gate.failOn = 'exec'
    sessions.start(session)
    await sessions.settled('session-1')
    expect(await sessions.status('session-1')).toMatchObject({
      state: 'failed',
      failure: { code: 'sbx_unavailable' },
    })
    expect(sbx.calls.map((call) => call[0])).toEqual(['create', 'exec', 'rm'])
    expect(sbx.sandboxes.size).toBe(0)
    expect(store.get('session-1')).toBeUndefined()
    // Nothing is retried on its own: no second create once the daemon is back.
    gate.mode = 'up'
    expect((await sessions.status('session-1')).state).toBe('failed')
    expect(sbx.calls.filter((call) => call[0] === 'create')).toHaveLength(1)
  })
})

describe('a create whose cleanup fails too', () => {
  test('the half-made sandbox keeps its record until reconcile proves it removed', async () => {
    const { sbx, gate, store, provider, sessions, session } = setup()
    const name = sandboxName('session-1')
    // `create` made the sandbox; the daemon is gone for the detach, the cleanup and the listing.
    gate.mode = 'gone'
    gate.failOn = ['exec', 'rm', 'ls']
    sessions.start(session)
    await sessions.settled('session-1')
    expect(await sessions.status('session-1')).toMatchObject({
      state: 'failed',
      failure: { code: 'sbx_unavailable' },
    })
    expect(sbx.sandboxes.has(name)).toBe(true)
    // ADEA still names the sandbox it made, marked as a create to clean up.
    expect(store.get('session-1')).toMatchObject({ name, state: 'creating' })

    // While Docker Sandboxes does not answer, reconcile removes nothing and keeps the record.
    expect(await provider.reconcile()).toEqual([])
    expect(store.get('session-1')).toMatchObject({ name, state: 'creating' })

    // `rm` still fails, but the listing answers and names the sandbox: still kept.
    gate.failOn = ['rm']
    expect(await provider.reconcile()).toEqual([])
    expect(store.get('session-1')?.state).toBe('creating')

    // Once it answers, reconcile removes the sandbox and only then drops the record.
    gate.mode = 'up'
    expect(await provider.reconcile()).toEqual([name])
    expect(sbx.sandboxes.has(name)).toBe(false)
    expect(store.get('session-1')).toBeUndefined()
    expect(sbx.calls.filter((call) => call[0] === 'create')).toHaveLength(1)
  })

  test('a record whose sandbox is already gone is dropped without another rm', async () => {
    const { sbx, gate, store, provider, sessions, session } = setup()
    const name = sandboxName('session-1')
    gate.mode = 'gone'
    gate.failOn = ['exec', 'rm', 'ls']
    sessions.start(session)
    await sessions.settled('session-1')
    expect(store.get('session-1')?.state).toBe('creating')
    // Removed outside ADEA meanwhile; `sbx ls --json` no longer lists it.
    sbx.sandboxes.delete(name)
    gate.mode = 'up'
    const before = sbx.calls.length
    expect(await provider.reconcile()).toEqual([name])
    expect(sbx.calls.slice(before)).toEqual([['ls', '--json']])
    expect(store.get('session-1')).toBeUndefined()
  })

  test('the next create of the session refuses while the earlier sandbox cannot be removed', async () => {
    const { sbx, gate, store, sessions, session } = setup()
    const name = sandboxName('session-1')
    gate.mode = 'gone'
    gate.failOn = ['exec', 'rm', 'ls']
    sessions.start(session)
    await sessions.settled('session-1')
    // The daemon answers listings again, but `rm` still fails: no second create over it.
    gate.failOn = ['rm']
    sessions.start(session)
    await sessions.settled('session-1')
    expect((await sessions.status('session-1')).state).toBe('failed')
    expect(sbx.calls.filter((call) => call[0] === 'create')).toHaveLength(1)
    expect(store.get('session-1')).toMatchObject({ name, state: 'creating' })
    // Once removal works, the session starts over from a clean sandbox.
    gate.mode = 'up'
    sessions.start(session)
    await sessions.settled('session-1')
    expect((await sessions.status('session-1')).state).toBe('ready')
    expect(sbx.calls.filter((call) => call[0] === 'create')).toHaveLength(2)
    expect(store.get('session-1')?.state).toBe('running')
  })
})

describe('a Docker sign-in revoked while a session is open', () => {
  test('the session reads unknown, refuses terminals and reads, starts nothing, and is back once signed in', async () => {
    const { sbx, gate, sessions, session } = setup()
    sessions.start(session)
    await sessions.settled('session-1')
    expect((await sessions.status('session-1')).state).toBe('ready')

    gate.mode = 'signed_out'
    const before = sbx.calls.length
    // `sbx ls` is refused: the sandbox's state cannot be proven, so it is not ready and not lost.
    expect((await sessions.status('session-1')).state).toBe('unknown')
    await expect(sessions.terminalLaunch('session-1', 't-1', [])).rejects.toMatchObject({
      code: 'invalid_state',
      retryable: true,
    })
    await expect(
      sessions.guest('session-1', { operation: 'dev.files.list', worktreeId: WORKTREE })
    ).rejects.toMatchObject({ code: 'invalid_state', message: 'Session unavailable' })
    // Only listings were tried: nothing was created, started, stopped or removed meanwhile.
    for (const call of sbx.calls.slice(before)) expect(call[0]).toBe('ls')
    expect(sbx.sandboxes.get(sandboxName('session-1'))!.state).toBe('running')

    gate.mode = 'up'
    expect((await sessions.status('session-1')).state).toBe('ready')
    const launch = await sessions.terminalLaunch('session-1', 't-2', [])
    expect(launch.argv).toContain(sandboxName('session-1'))
  })
})

describe("a pane's host launch carries nothing from the host", () => {
  test('Linux drops the SSH agent; Windows runs sbx directly; both get only the opt-outs', async () => {
    for (const platform of ['linux', 'win32'] as const) {
      const { sessions, session } = setup(platform)
      sessions.start(session)
      await sessions.settled('session-1')
      const launch = await sessions.terminalLaunch('session-1', 't-1', [])
      if (platform === 'win32') {
        expect(launch.argv[0]).toBe('C:\\sbx\\sbx.exe')
        expect(launch.argv).not.toContain('/usr/bin/env')
      } else {
        expect(launch.argv.slice(0, 6)).toEqual([
          '/usr/bin/env',
          '-u',
          'SSH_AUTH_SOCK',
          '-u',
          'SSH_AGENT_PID',
          '/opt/sbx/bin/sbx',
        ])
      }
      const exe = launch.argv.findIndex((arg) => arg.endsWith('sbx') || arg.endsWith('sbx.exe'))
      expect(launch.argv.slice(exe + 1, exe + 3)).toEqual(['exec', '-it'])
      expect(launch.argv).toContain(sandboxName('session-1'))
      // Only the terminal's colour settings go in, never anything from the host's environment.
      const passed = launch.argv.filter((_, index) => launch.argv[index - 1] === '-e')
      expect(passed).toEqual(['TERM=xterm-256color', 'COLORTERM=truecolor', 'TERM_PROGRAM=Adea'])
      // The launch adds the telemetry opt-outs and nothing else: no token, key or agent socket.
      expect(launch.env).toEqual(withTelemetryOptOut({}))
      expect(launch.env.SBX_NO_TELEMETRY).toBe('1')
      for (const name of Object.keys(launch.env))
        expect(name).not.toMatch(/TOKEN|SECRET|PASSWORD|_PAT$|API_KEY|SSH_AUTH_SOCK/)
    }
  })
})
