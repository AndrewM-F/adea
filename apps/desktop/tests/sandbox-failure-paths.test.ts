// Release-gate failure paths for Sandbox sessions (adea#336) that the #329 suites leave open, run
// against the scripted `sbx`:
// - the Docker sign-in is revoked between the readiness check and the create;
// - Docker Sandboxes stops answering in the middle of a create;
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
  const gate: { mode: 'up' | 'signed_out' | 'gone'; failOn?: string } = { mode: 'up' }
  const run: SbxRun = async (args, options) => {
    const hit = gate.failOn === undefined || gate.failOn === args[0]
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
    // `create` succeeded; the daemon is gone when the sandbox is detached.
    gate.mode = 'gone'
    gate.failOn = 'run'
    sessions.start(session)
    await sessions.settled('session-1')
    expect(await sessions.status('session-1')).toMatchObject({
      state: 'failed',
      failure: { code: 'sbx_unavailable' },
    })
    expect(sbx.calls.map((call) => call[0])).toEqual(['create', 'run', 'rm'])
    expect(sbx.sandboxes.size).toBe(0)
    expect(store.get('session-1')).toBeUndefined()
    // Nothing is retried on its own: no second create once the daemon is back.
    gate.mode = 'up'
    expect((await sessions.status('session-1')).state).toBe('failed')
    expect(sbx.calls.filter((call) => call[0] === 'create')).toHaveLength(1)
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
      expect(launch.argv.slice(exe + 1, exe + 4)).toEqual(['exec', '-it', sandboxName('session-1')])
      // The launch adds the telemetry opt-outs and nothing else: no token, key or agent socket.
      expect(launch.env).toEqual(withTelemetryOptOut({}))
      expect(launch.env.SBX_NO_TELEMETRY).toBe('1')
      for (const name of Object.keys(launch.env))
        expect(name).not.toMatch(/TOKEN|SECRET|PASSWORD|_PAT$|API_KEY|SSH_AUTH_SOCK/)
    }
  })
})
