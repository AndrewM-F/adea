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
  createRuntimeGuestBridge,
  sandboxReportLine,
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
