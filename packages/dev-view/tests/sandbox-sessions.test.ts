// adea#329 in Dev view: a Sandbox session's context comes from its host's report, its terminals go
// to the host (which runs them as panes in the guest), Files, search and Source control reads go
// through the guest bridge, and everything else is labelled Unavailable in Sandbox without
// reaching the host. The New session menu shows Sandbox from the machine's Docker Sandboxes check.
import { describe, expect, test } from 'bun:test'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'
import { deviceFolderHostId } from '@adea-ai/types/machine-host'
import type { MachinePrerequisiteSnapshot } from '@adea-ai/types/machine-prerequisites'
import type { SandboxSessionReport } from '@adea-ai/types/sandbox-session'
import type { SessionRoutingAuthority } from '@adea-ai/types/session-execution-routing'

import { buildDevCommand } from '../src/browser/command'
import {
  contextRereadMs,
  createGuestEditorRuntime,
  createRuntimeGuestBridge,
  createSandboxRestartWatch,
  SANDBOX_SLOW_MS,
  sandboxGuestPending,
  sandboxProgressLine,
  sandboxReportLine,
  sandboxTerminalEndedOnItsOwn,
  waitForSandbox,
} from '../src/execution/sandbox-session'
import {
  createSessionContextResolver,
  createSessionRoutedRuntime,
  readSessionExecutionContext,
  type SessionExecutionRecord,
} from '../src/execution/session-execution-context'
import type { DevRuntimeService } from '../src/platform'
import { modeChoiceDetail, setupModes } from '../src/sidebar/new-session-menu'
import { sandboxCapabilityOf } from '../src/machines/machine-execution'
import { newSessionExecution } from '../src/sidebar/session-execution'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-00000000000a',
}
const hostId = deviceFolderHostId(scope.runtimeNodeId)
const ANCHOR = 'wt-primary'

const readyReport: SandboxSessionReport = {
  runtimeSessionId: 'session-1',
  state: 'ready',
  sandboxId: 'adea-0123456789ab',
  guestPath: '/home/agent/workspace/app',
  generation: 3,
}

/** A host that reports the session's sandbox and answers guest reads; it records what reached it. */
function fakeHost(report: () => SandboxSessionReport) {
  const received: DevCommand[] = []
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    capabilitySnapshot: async () => ({}),
    execute: async (command: DevCommand): Promise<DevReply> => {
      received.push(command)
      const reply = (value: unknown): DevReply => ({
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        value,
        observedAt: '2026-12-07T00:00:00.000Z',
      })
      const body = command.body as Record<string, unknown>
      if (command.operation === 'dev.sandbox.status') return reply(report())
      if (command.operation === 'dev.sandbox.guest')
        return reply({
          operation: body.read,
          value: { items: [{ relativePath: body.path ?? '.' }], observedAt: 'now' },
        })
      return reply({ id: 'term-1' })
    },
  } as unknown as DevRuntimeService
  return { runtime, received }
}

const record: SessionExecutionRecord = {
  id: 'session-1',
  worktreeId: ANCHOR,
  state: 'active',
  generation: 1,
  executionMode: 'sandbox',
}

function routed(host: ReturnType<typeof fakeHost>, withBridge = true) {
  const resolver = createSessionContextResolver()
  resolver.select({
    key: 'k',
    sessionId: record.id,
    resolve: () => readSessionExecutionContext(host.runtime, scope, 'project-1', record),
  })
  const guest = createRuntimeGuestBridge(host.runtime, () => scope)
  const authority = (): SessionRoutingAuthority => ({
    runtimeHostId: hostId,
    ...(withBridge ? { guest } : {}),
  })
  return { resolver, runtime: createSessionRoutedRuntime(host.runtime, { resolver, authority }) }
}

const list = () =>
  buildDevCommand({
    operation: 'dev.files.list',
    scope,
    body: {
      worktreeId: ANCHOR,
      path: { worktreeId: ANCHOR, rootIdentity: { mtimeNs: '1', size: '1' }, relativePath: 'src' },
      limit: 100,
    },
    resource: { kind: 'workspace_root', id: ANCHOR, generation: 2 },
  })
const status = () =>
  buildDevCommand({
    operation: 'dev.git.status',
    scope,
    body: { worktreeId: ANCHOR, limit: 500 },
    resource: { kind: 'worktree', id: ANCHOR, generation: 2 },
  })
const terminal = () =>
  buildDevCommand({
    operation: 'dev.terminal.create',
    scope,
    body: { worktreeId: ANCHOR, runtimeSessionId: 'session-1', cols: 80, rows: 24 },
  })
const launchHarness = (attachTerminal: boolean) =>
  buildDevCommand({
    operation: 'dev.session.launchHarness',
    scope,
    body: {
      runtimeSessionId: 'session-1',
      expectedGeneration: 1,
      harnessInstallationId: 'h1',
      agentProfileId: 'p1',
      agentProfileVersion: 1,
      attachTerminal,
    },
    resource: { kind: 'runtime_session', id: 'session-1', generation: 1 },
  })
const writeFile = () =>
  buildDevCommand({
    operation: 'dev.files.write',
    scope,
    body: { worktreeId: ANCHOR, runtimeSessionId: 'session-1', relativePath: 'a', content: 'x' },
    resource: { kind: 'worktree', id: ANCHOR, generation: 2 },
  })
const readFile = () =>
  buildDevCommand({
    operation: 'dev.files.read',
    scope,
    body: {
      worktreeId: ANCHOR,
      path: { worktreeId: ANCHOR, rootIdentity: { mtimeNs: '1', size: '1' }, relativePath: 'a' },
    },
    resource: { kind: 'workspace_root', id: ANCHOR, generation: 2 },
  })

describe('the context comes from the host report', () => {
  test('ready names the sandbox and the guest folder; stopped and failed are not ready', async () => {
    let report = readyReport
    const host = fakeHost(() => report)
    const read = () => readSessionExecutionContext(host.runtime, scope, 'project-1', record)
    expect(await read()).toMatchObject({
      mode: 'sandbox',
      state: 'ready',
      hostId,
      generation: 3,
      resource: {
        kind: 'sandbox',
        sandboxId: readyReport.sandboxId,
        guestPath: readyReport.guestPath,
      },
    })
    report = { ...readyReport, state: 'stopped', stoppedBy: 'outside', action: 'restart' }
    expect((await read()).state).toBe('stopped')
    report = { ...readyReport, guestPath: '' }
    expect((await read()).state).toBe('unknown')
    // A reply that does not decode is no context, never a ready one.
    report = { ...readyReport, guestPath: 'relative/path' }
    expect((await read()).state).toBe('unknown')
  })

  test('a stopped sandbox reads as stopped by Docker Sandboxes, with its restart line', () => {
    expect(
      sandboxReportLine({
        ...readyReport,
        state: 'stopped',
        stoppedBy: 'outside',
        action: 'restart',
      })
    ).toBe('Docker Sandboxes stopped this sandbox. Restart it to continue.')
    expect(
      sandboxReportLine({
        ...readyReport,
        state: 'failed',
        failure: { code: 'packages_blocked', message: 'tmux is missing in the sandbox.' },
      })
    ).toBe('tmux is missing in the sandbox.')
  })

  test('a new session waits for its sandbox while it is being made', async () => {
    const states: SandboxSessionReport['state'][] = ['preparing', 'preparing', 'ready']
    const host = fakeHost(() => ({ ...readyReport, state: states.shift() ?? 'ready' }))
    const sleeps: number[] = []
    const done = await waitForSandbox(host.runtime, scope, 'session-1', {
      sleep: async (ms) => void sleeps.push(ms),
    })
    expect(done.state).toBe('ready')
    expect(sleeps).toHaveLength(2)
  })

  test('a status read that fails or cannot tell does not end the wait; five in a row do', async () => {
    const states: (SandboxSessionReport['state'] | 'unanswered')[] = [
      'preparing',
      'unanswered',
      'unknown',
      'ready',
    ]
    const host = fakeHost(() => {
      const state = states.shift() ?? 'unanswered'
      if (state === 'unanswered') throw new Error('no answer')
      return { ...readyReport, state }
    })
    const sleeps: number[] = []
    const wait = () =>
      waitForSandbox(host.runtime, scope, 'session-1', {
        sleep: async (ms) => void sleeps.push(ms),
      })
    expect((await wait()).state).toBe('ready')
    sleeps.length = 0
    await expect(wait()).rejects.toThrow('no answer')
    expect(sleeps).toHaveLength(4)
  })
})

// #336 Ubuntu run: after a sandbox stopped and was restarted only one of two panes came back. A
// stopped sandbox ends every pane's terminal: those panes are kept for Restart, and only a
// terminal that ended while its sandbox runs closes or is replaced.
test('a terminal ended with its sandbox keeps its pane; one ended on its own does not', async () => {
  let state: SandboxSessionReport['state'] = 'stopped'
  const host = fakeHost(() => ({ ...readyReport, state }))
  expect(await sandboxTerminalEndedOnItsOwn(host.runtime, scope, 'session-1')).toBe(false)
  state = 'ready'
  expect(await sandboxTerminalEndedOnItsOwn(host.runtime, scope, 'session-1')).toBe(true)
  const unreadable = {
    execute: async () => {
      throw new Error('host gone')
    },
  } as unknown as DevRuntimeService
  expect(await sandboxTerminalEndedOnItsOwn(unreadable, scope, 'session-1')).toBe(false)
})

// #336 Q15: a Docker Sandboxes restart mid-create held "preparing" for about a minute over a blank
// pane. The wait reports each step, and past 15 s, while Docker Sandboxes does not answer, the line
// says what it waits on.
describe('a slow sandbox start says what it waits on', () => {
  test('each report still preparing is heard with the time waited', async () => {
    const states: SandboxSessionReport['state'][] = ['preparing', 'preparing', 'ready']
    const host = fakeHost(() => ({ ...readyReport, state: states.shift() ?? 'ready' }))
    let clock = 0
    const heard: number[] = []
    await waitForSandbox(host.runtime, scope, 'session-1', {
      now: () => clock,
      sleep: async (ms) => void (clock += ms * 10),
      onProgress: (_report, elapsed) => void heard.push(elapsed),
    })
    expect(heard).toEqual([0, 15_000])
    const down = { waitingOn: 'docker_sandboxes' as const }
    expect(sandboxProgressLine(heard[0]!, down)).toBe('Preparing sandbox')
    expect(sandboxProgressLine(heard[1]!, down)).toContain('Docker Sandboxes')
    expect(sandboxProgressLine(SANDBOX_SLOW_MS - 1, down)).toBe('Preparing sandbox')
  })

  // #336 Q15 round 4: the line named Docker Sandboxes with nothing restarting. A slow start whose
  // host reports Docker Sandboxes answering stays "Preparing sandbox".
  test('a slow start says Preparing sandbox while Docker Sandboxes answers', () => {
    expect(sandboxProgressLine(SANDBOX_SLOW_MS * 4)).toBe('Preparing sandbox')
    expect(sandboxProgressLine(SANDBOX_SLOW_MS * 4, {})).toBe('Preparing sandbox')
  })
})

const sandboxContext = (state: 'ready' | 'stopped' | 'unknown') => ({
  sessionId: 's1',
  projectId: 'p',
  hostId,
  mode: 'sandbox' as const,
  resource: { kind: 'sandbox' as const, sandboxId: 'x', name: 'x', guestPath: '/w' },
  state,
  generation: 1,
})

// #336 Q21: a sandbox polled while ready keeps its context on screen while it is read again, so
// a stop is picked up without Files and Source control blinking.
describe('reading the same session again', () => {
  test('a refresh keeps the context on screen until the new one lands; a switch clears it', async () => {
    const seen: (string | undefined)[] = []
    const resolver = createSessionContextResolver((context) => void seen.push(context?.state))
    resolver.select({ key: 'a', sessionId: 's1', resolve: async () => sandboxContext('ready') })
    await resolver.settled()
    resolver.select({
      key: 'b',
      sessionId: 's1',
      refresh: true,
      resolve: async () => sandboxContext('stopped'),
    })
    await resolver.settled()
    resolver.select({
      key: 'c',
      sessionId: 's2',
      refresh: true,
      resolve: async () => ({ ...sandboxContext('ready'), sessionId: 's2' }),
    })
    await resolver.settled()
    expect(seen).toEqual([undefined, 'ready', 'stopped', undefined, 'ready'])
  })

  test('one read that cannot tell keeps the session; two in a row show it, and reads go on', async () => {
    const seen: (string | undefined)[] = []
    const resolver = createSessionContextResolver((context) => void seen.push(context?.state))
    const read = async (key: string, state: 'ready' | 'stopped' | 'unknown') => {
      resolver.select({
        key,
        sessionId: 's1',
        refresh: key !== '0',
        resolve: async () => sandboxContext(state),
      })
      return (await resolver.settled())?.state
    }
    const states = ['ready', 'unknown', 'ready', 'unknown', 'unknown', 'stopped'] as const
    for (const [at, state] of states.entries()) await read(String(at), state)
    expect(seen).toEqual([undefined, 'ready', 'ready', 'ready', 'ready', 'unknown', 'stopped'])
    // Docker Sandboxes restarting cannot tell for a while: it is asked until it can.
    expect(contextRereadMs({ mode: 'sandbox', state: 'unknown' })).toBeGreaterThan(0)
    expect(contextRereadMs({ mode: 'sandbox', state: 'ready' })).toBeGreaterThan(0)
    expect(contextRereadMs({ mode: 'sandbox', state: 'failed' })).toBeUndefined()
  })

  test('a Local or Worktree session that could not be read is read until it is ready', () => {
    expect(contextRereadMs({ mode: 'worktree', state: 'unknown' })).toBeGreaterThan(0)
    expect(contextRereadMs({ mode: 'worktree', state: 'preparing' })).toBeGreaterThan(0)
    // Nothing takes a worktree away under its session as Docker Sandboxes does: no polling.
    expect(contextRereadMs({ mode: 'worktree', state: 'ready' })).toBeUndefined()
    expect(contextRereadMs({ mode: 'worktree', state: 'archived' })).toBeUndefined()
  })
})

// #336 Q21: after a Docker Sandboxes restart and Restart the sandbox came back, but the pane kept
// "Disconnected, reconnecting": its guest tmux session was gone. The ready context that follows a
// stopped one is the cue for every terminal pane to launch its pane again.
const restartContext = (
  sessionId: string,
  state: 'ready' | 'stopped' | 'unknown' | 'preparing'
) => ({
  sessionId,
  projectId: 'p',
  hostId,
  mode: 'sandbox' as const,
  resource: { kind: 'sandbox' as const, sandboxId: 'adea-x', name: 'adea-x', guestPath: '/w' },
  state,
  generation: 1,
})
describe('a sandbox that comes back after it stopped', () => {
  test('answers once, for the ready read after a stopped one of the same session', () => {
    const cameBack = createSandboxRestartWatch()
    expect(cameBack(restartContext('s1', 'ready'))).toBe(false)
    expect(cameBack(restartContext('s1', 'ready'))).toBe(false)
    expect(cameBack(restartContext('s1', 'stopped'))).toBe(false)
    expect(cameBack(restartContext('s1', 'unknown'))).toBe(false)
    expect(cameBack(restartContext('s1', 'ready'))).toBe(true)
    expect(cameBack(restartContext('s1', 'ready'))).toBe(false)
    // Left for another ready one while it restarts: that one keeps its panes, and the restarted
    // one gets new ones once it is shown again.
    expect(cameBack(restartContext('s1', 'stopped'))).toBe(false)
    expect(cameBack(restartContext('s2', 'ready'))).toBe(false)
    expect(cameBack(restartContext('s1', 'ready'))).toBe(true)
    expect(cameBack(restartContext('s1', 'ready'))).toBe(false)
    expect(cameBack(undefined)).toBe(false)
  })
})

describe('routing a Sandbox session', () => {
  test('guest reads go to dev.sandbox.guest and come back as the read they stand for', async () => {
    const host = fakeHost(() => readyReport)
    const { runtime } = routed(host)
    const listed = await runtime.execute(list())
    expect(listed).toMatchObject({
      ok: true,
      operation: 'dev.files.list',
      value: { items: [{ relativePath: 'src' }] },
    })
    const guest = host.received.find((command) => command.operation === 'dev.sandbox.guest')!
    expect(guest.body).toEqual({
      runtimeSessionId: 'session-1',
      expectedGeneration: readyReport.generation,
      read: 'dev.files.list',
      worktreeId: ANCHOR,
      path: 'src',
      limit: 100,
    })
    expect((await runtime.execute(status())).ok).toBe(true)
    // Nothing reached the host's own Files or git operations.
    expect(
      host.received.filter((command) =>
        ['dev.files.list', 'dev.git.status'].includes(command.operation)
      )
    ).toEqual([])
  })

  test('terminals go to the host, which runs them in the guest; writes and file bytes do not', async () => {
    const host = fakeHost(() => readyReport)
    const { runtime } = routed(host)
    expect((await runtime.execute(terminal())).ok).toBe(true)
    expect(
      host.received.filter((command) => command.operation === 'dev.terminal.create')
    ).toHaveLength(1)
    for (const command of [writeFile(), readFile()])
      expect(await runtime.execute(command)).toMatchObject({
        ok: false,
        error: { code: 'capability_unavailable', message: 'Unavailable in Sandbox' },
      })
    expect(
      host.received.filter((command) =>
        ['dev.files.write', 'dev.files.read'].includes(command.operation)
      )
    ).toEqual([])
  })

  test('a CLI agent in its terminal goes to the host, which runs it in the guest; chat does not', async () => {
    const host = fakeHost(() => readyReport)
    const { runtime } = routed(host)
    expect((await runtime.execute(launchHarness(true))).ok).toBe(true)
    expect(await runtime.execute(launchHarness(false))).toMatchObject({
      ok: false,
      error: { code: 'capability_unavailable', message: 'Unavailable in Sandbox' },
    })
    expect(
      host.received.filter((command) => command.operation === 'dev.session.launchHarness')
    ).toHaveLength(1)
  })

  test('without a guest bridge, or while stopped, every tool is refused with its label', async () => {
    const host = fakeHost(() => readyReport)
    const bare = routed(host, false)
    expect(await bare.runtime.execute(list())).toMatchObject({
      ok: false,
      error: { message: 'Unavailable in Sandbox' },
    })
    const stopped = routed(
      fakeHost(() => ({ ...readyReport, state: 'stopped', action: 'restart' }))
    )
    for (const command of [list(), terminal()])
      expect(await stopped.runtime.execute(command)).toMatchObject({
        ok: false,
        error: { message: 'Session stopped' },
      })
  })
})

const snapshot = (state: string, detail?: string): MachinePrerequisiteSnapshot => ({
  machineId: 'local',
  observedAt: '2026-12-07T00:00:00.000Z',
  items: [
    {
      id: 'git',
      label: 'Git',
      requiredFor: ['local', 'worktree', 'sandbox'],
      state: 'ready',
      installable: false,
    },
    {
      id: 'docker-sandboxes',
      label: 'Docker Sandboxes',
      requiredFor: ['sandbox'],
      state: state as never,
      ...(detail ? { detail } : {}),
      installable: true,
    },
  ],
})

describe('the New session menu', () => {
  test('Sandbox follows the Docker Sandboxes check: ready starts, the rest say why', () => {
    expect(sandboxCapabilityOf(undefined)).toBeUndefined()
    expect(sandboxCapabilityOf(snapshot('ready'))).toEqual({ mode: 'sandbox', state: 'ready' })
    expect(sandboxCapabilityOf(snapshot('missing'))).toMatchObject({
      state: 'needs_setup',
      hint: 'Install Docker Sandboxes.',
    })
    expect(
      sandboxCapabilityOf(snapshot('missing', 'Sign in to Docker with sbx login.'))
    ).toMatchObject({
      state: 'needs_setup',
      hint: 'Sign in to Docker with sbx login.',
    })
    expect(sandboxCapabilityOf(snapshot('outdated'))).toMatchObject({
      hint: 'Update Docker Sandboxes.',
    })
    expect(sandboxCapabilityOf(snapshot('installing'))).toMatchObject({
      hint: 'Docker Sandboxes is installing.',
    })
    expect(sandboxCapabilityOf(snapshot('unsupported', 'Needs Apple silicon.'))).toMatchObject({
      state: 'unsupported',
      hint: 'Needs Apple silicon.',
    })
    const ready = newSessionExecution({
      gitbutler: undefined,
      worktreesOff: false,
      prerequisites: snapshot('ready'),
    })
    expect(ready.capabilities.sandbox.state).toBe('ready')
    const notInstalled = newSessionExecution({
      gitbutler: undefined,
      worktreesOff: false,
      prerequisites: snapshot('missing'),
    })
    expect(notInstalled.capabilities.sandbox.state).toBe('needs_setup')
  })

  test('a mode that cannot start shows one line and is disabled; setup is its own action', () => {
    const modes = newSessionExecution({
      gitbutler: undefined,
      worktreesOff: false,
      prerequisites: snapshot('missing', 'Sign in to Docker with sbx login.'),
    }).capabilities
    expect(modeChoiceDetail(modes.local)).toBeUndefined()
    expect(modeChoiceDetail(modes.sandbox)).toBe('Sign in to Docker with sbx login.')
    expect(
      setupModes([modes.local, modes.worktree, modes.sandbox]).map((mode) => mode.mode)
    ).toEqual(['sandbox'])
    for (const line of [modes.sandbox].map(modeChoiceDetail)) expect(line).not.toContain('—')
  })
})

// #336 Q08: right after a Sandbox session was created, Files listed the HOST folder (.env and all)
// until the first guest read. Its Files and Source control wait on the guest instead.
describe("a new Sandbox session's Files wait on its guest", () => {
  const base = { sessionId: 's1', recordMode: 'sandbox', guestKnown: false }
  test('waits while its own context is not read yet, whatever context is on hand', () => {
    expect(sandboxGuestPending({ ...base, contextSessionId: undefined })).toBe(true)
    expect(sandboxGuestPending({ ...base, contextSessionId: 'other-session' })).toBe(true)
    expect(
      sandboxGuestPending({
        ...base,
        recordMode: undefined,
        guestKnown: true,
        contextSessionId: '',
      })
    ).toBe(true)
  })
  test('its own context decides once read; other sessions never wait', () => {
    expect(sandboxGuestPending({ ...base, contextSessionId: 's1' })).toBe(false)
    expect(
      sandboxGuestPending({ ...base, recordMode: 'worktree', contextSessionId: undefined })
    ).toBe(false)
    expect(
      sandboxGuestPending({ ...base, sessionId: undefined, contextSessionId: undefined })
    ).toBe(false)
  })
})

test('an editor of a Sandbox session reads and saves in the guest, never on this computer', async () => {
  const host = fakeHost(() => readyReport)
  let state: 'ready' | 'stopped' = 'ready'
  const editor = createGuestEditorRuntime(
    host.runtime,
    createRuntimeGuestBridge(host.runtime, () => scope),
    'session-1',
    async () => ({
      sessionId: 'session-1',
      projectId: 'p',
      hostId,
      mode: 'sandbox',
      resource: { kind: 'sandbox', sandboxId: 'adea-1', name: 'adea-1', guestPath: '/ws' },
      state,
      generation: 3,
    })
  )
  const path = { worktreeId: ANCHOR, rootIdentity: { mtimeNs: '0', size: '0' }, relativePath: 'a' }
  const run = (operation: 'dev.files.stat' | 'dev.files.write' | 'dev.files.readStream') =>
    editor.execute({
      schemaVersion: 1,
      requestId: 'request-1',
      scope,
      operation,
      body: {
        worktreeId: ANCHOR,
        path,
        ...(operation === 'dev.files.write'
          ? {
              expectedIdentity: { mtimeNs: '1', size: '1' },
              content: new Uint8Array([97]),
              eolPolicy: 'preserve',
            }
          : {}),
      },
    } as DevCommand)
  await run('dev.files.stat')
  await run('dev.files.write')
  expect(host.received.map((command) => [command.operation, command.body])).toMatchObject([
    ['dev.sandbox.guest', { runtimeSessionId: 'session-1', read: 'dev.files.stat', path: 'a' }],
    ['dev.sandbox.saveFile', { runtimeSessionId: 'session-1', path: 'a', contentBase64: 'YQ==' }],
  ])
  // No byte stream of this computer's file, and nothing at all once the sandbox stopped.
  expect(editor.streams?.()).toBeUndefined()
  expect(await run('dev.files.readStream')).toMatchObject({ ok: false })
  state = 'stopped'
  expect(await run('dev.files.write')).toMatchObject({
    ok: false,
    error: { message: 'Session stopped' },
  })
  expect(host.received).toHaveLength(2)
})
