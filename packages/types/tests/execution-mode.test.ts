import { describe, expect, test } from 'bun:test'

import { decodeRuntimeSession, devOperationDecoders } from '../src/dev-runtime'
import {
  assertExecutionUnchanged,
  createExecutionProviderRegistry,
  executionCapabilities,
  ExecutionError,
  ExecutionImmutableError,
  executionModeOfWorktreeKind,
  isExecutionMode,
  legacyWorktreesExecutionMode,
  LOCAL_SHARED_FOLDER_NOTE,
  legacyWorktreesFor,
  machineDefaultExecutionMode,
  planExecutionModeMigration,
  resolveExecutionMode,
  routableExecutionContext,
  sessionExecutionMode,
  type ExecutionProvider,
  type SessionExecutionContext,
} from '../src/execution-mode'
import { missingPrerequisites } from '../src/machine-prerequisites'

const mac = { platform: 'darwin', gitbutler: 'supported' } as const
const macWithout = { platform: 'darwin', gitbutler: 'missing' } as const
const windows = { platform: 'win32', gitbutler: 'unavailable' } as const

describe('execution modes', () => {
  test('there are exactly three, and remote is not one', () => {
    expect(['local', 'worktree', 'sandbox'].every(isExecutionMode)).toBe(true)
    for (const value of ['remote', 'ssh', '', null, undefined, 'Local']) {
      expect(isExecutionMode(value)).toBe(false)
    }
  })

  test('resolves session > project > machine', () => {
    expect(resolveExecutionMode({ machineDefault: 'worktree' })).toEqual({
      mode: 'worktree',
      source: 'machine',
    })
    expect(resolveExecutionMode({ machineDefault: 'worktree', projectOverride: 'local' })).toEqual({
      mode: 'local',
      source: 'project',
    })
    expect(
      resolveExecutionMode({
        machineDefault: 'worktree',
        projectOverride: 'local',
        sessionOverride: 'sandbox',
      })
    ).toEqual({ mode: 'sandbox', source: 'session' })
  })

  test('a session recorded before modes reads its mode from its checkout', () => {
    expect(executionModeOfWorktreeKind('primary')).toBe('local')
    expect(executionModeOfWorktreeKind('managed')).toBe('worktree')
    expect(executionModeOfWorktreeKind('external')).toBe('worktree')
    expect(sessionExecutionMode({ executionMode: 'sandbox' }, 'primary')).toBe('sandbox')
    expect(sessionExecutionMode({}, 'primary')).toBe('local')
    expect(sessionExecutionMode({})).toBeUndefined()
  })

  test("an existing session's host and mode never change", () => {
    const bound = { hostId: 'local', mode: 'worktree' } as const
    expect(() => assertExecutionUnchanged(bound, { ...bound })).not.toThrow()
    expect(() => assertExecutionUnchanged(bound, { ...bound, mode: 'local' })).toThrow(
      ExecutionImmutableError
    )
    expect(() => assertExecutionUnchanged(bound, { ...bound, hostId: 'ssh:devbox' })).toThrow(
      ExecutionImmutableError
    )
  })
})

describe('legacy Worktrees migration', () => {
  test('on is Worktree, off is Local, auto follows the host, never Sandbox', () => {
    expect(legacyWorktreesExecutionMode('on', mac)).toBe('worktree')
    expect(legacyWorktreesExecutionMode('off', mac)).toBe('local')
    expect(legacyWorktreesExecutionMode('auto', mac)).toBe('local')
    expect(legacyWorktreesExecutionMode('auto', macWithout)).toBe('worktree')
    expect(legacyWorktreesExecutionMode('auto', { ...mac, gitbutler: 'outdated' })).toBe('worktree')
  })

  test('Windows has no GitButler: auto stays Worktree as today, on/off are kept', () => {
    expect(legacyWorktreesExecutionMode('auto', windows)).toBe('worktree')
    expect(legacyWorktreesExecutionMode('off', windows)).toBe('local')
    expect(legacyWorktreesExecutionMode('on', windows)).toBe('worktree')
    expect(
      machineDefaultExecutionMode({ executionMode: null, worktrees: 'auto' }, windows)
    ).toEqual({ mode: 'worktree', origin: 'legacy' })
    expect(machineDefaultExecutionMode({ executionMode: null, worktrees: 'off' }, windows)).toEqual(
      { mode: 'local', origin: 'legacy' }
    )
  })

  test('a stored default wins, and reading never changes it (idempotent)', () => {
    const legacy = { executionMode: null, worktrees: 'off' } as const
    const first = machineDefaultExecutionMode(legacy, mac)
    expect(first).toEqual({ mode: 'local', origin: 'legacy' })
    expect(machineDefaultExecutionMode(legacy, mac)).toEqual(first)
    expect(
      machineDefaultExecutionMode({ executionMode: 'worktree', worktrees: 'off' }, mac)
    ).toEqual({ mode: 'worktree', origin: 'stored' })
  })

  test('a chosen mode keeps older hosts behaving the same', () => {
    expect(legacyWorktreesFor('local')).toBe('off')
    expect(legacyWorktreesFor('worktree')).toBe('on')
    expect(legacyWorktreesFor('sandbox')).toBeUndefined()
  })

  test('conflicting workspace choices become project overrides', () => {
    const choices = [
      { workspaceId: 'home', preference: 'off', projectIds: ['a', 'b'] },
      { workspaceId: 'team', preference: 'on', projectIds: ['c', 'b'] },
    ] as const
    const plan = planExecutionModeMigration({
      storedDefault: null,
      host: mac,
      currentWorkspaceId: 'home',
      choices,
      existingOverrides: new Set(),
    })
    expect(plan.machineDefault).toBe('local')
    expect(plan.projectOverrides).toEqual([
      { projectId: 'c', mode: 'worktree' },
      { projectId: 'b', mode: 'worktree' },
    ])
    // Applied once, it plans nothing new.
    const again = planExecutionModeMigration({
      storedDefault: 'local',
      host: mac,
      currentWorkspaceId: 'home',
      choices,
      existingOverrides: new Set(['b', 'c']),
    })
    expect(again).toEqual({ projectOverrides: [] })
  })

  test('without a current workspace the most common meaning wins, Worktree on a tie', () => {
    const plan = planExecutionModeMigration({
      storedDefault: null,
      host: mac,
      choices: [
        { workspaceId: 'a', preference: 'off', projectIds: ['x'] },
        { workspaceId: 'b', preference: 'on', projectIds: ['y'] },
      ],
      existingOverrides: new Set(),
    })
    expect(plan.machineDefault).toBe('worktree')
    expect(plan.projectOverrides).toEqual([{ projectId: 'x', mode: 'local' }])
    for (const override of plan.projectOverrides) expect(override.mode).not.toBe('sandbox')
  })
})

describe('capabilities', () => {
  test('this computer runs Local and Worktree; Sandbox needs a provider', () => {
    const caps = executionCapabilities({ hostId: 'local', platform: 'darwin', reachable: true })
    expect(caps.local.state).toBe('ready')
    expect(caps.worktree.state).toBe('ready')
    expect(caps.sandbox).toMatchObject({ state: 'unsupported', reason: 'provider_unavailable' })
  })

  test('GitButler managing the checkout rules out one-off worktrees, and says so', () => {
    const caps = executionCapabilities({
      hostId: 'local',
      platform: 'darwin',
      reachable: true,
      gitButlerMode: true,
    })
    expect(caps.local.state).toBe('ready')
    expect(caps.worktree).toMatchObject({ state: 'unsupported', reason: 'machine_mode' })
  })

  test('Local and Worktree run on Windows like on every OS', () => {
    const caps = executionCapabilities({ hostId: 'local', platform: 'win32', reachable: true })
    expect(caps.local).toEqual({ mode: 'local', state: 'ready', note: LOCAL_SHARED_FOLDER_NOTE })
    expect(caps.worktree).toEqual({ mode: 'worktree', state: 'ready' })
  })

  test('an SSH machine runs Local in its roots; an offline machine runs nothing', () => {
    const ssh = executionCapabilities({ hostId: 'ssh:devbox', reachable: true })
    expect(ssh.local.state).toBe('ready')
    expect(ssh.worktree).toMatchObject({ state: 'unsupported', reason: 'host_kind' })
    const offline = executionCapabilities({ hostId: 'ssh:devbox', reachable: false })
    for (const mode of ['local', 'worktree', 'sandbox'] as const)
      expect(offline[mode]).toMatchObject({ state: 'unsupported', reason: 'host_offline' })
  })

  test('a registered sandbox provider reports its own readiness', () => {
    const caps = executionCapabilities({
      hostId: 'local',
      platform: 'linux',
      reachable: true,
      sandbox: { mode: 'sandbox', state: 'needs_setup', prerequisites: ['docker'], hint: 'x' },
    })
    expect(caps.sandbox.state).toBe('needs_setup')
  })

  test('missing prerequisites are the required ones not ready', () => {
    const snapshot = {
      machineId: 'local',
      observedAt: '2026-12-06T00:00:00.000Z',
      items: [
        { id: 'git', label: 'Git', requiredFor: ['local', 'worktree'], state: 'ready' },
        {
          id: 'gitbutler',
          label: 'GitButler',
          requiredFor: [],
          recommendedFor: ['local'],
          state: 'missing',
        },
        { id: 'docker', label: 'Docker', requiredFor: ['sandbox'], state: 'missing' },
      ],
    } as const
    const asSnapshot = {
      ...snapshot,
      items: snapshot.items.map((item) => ({ ...item, installable: false })),
    }
    expect(missingPrerequisites(asSnapshot, 'local')).toEqual([])
    expect(missingPrerequisites(asSnapshot, 'sandbox').map((item) => item.id)).toEqual(['docker'])
    expect(missingPrerequisites(undefined, 'sandbox')).toEqual([])
  })
})

describe('session execution context', () => {
  const context: SessionExecutionContext = {
    sessionId: 's',
    projectId: 'p',
    hostId: 'local',
    mode: 'worktree',
    resource: { kind: 'worktree', worktreeId: 'w', path: '/repo-wt' },
    state: 'ready',
    generation: 3,
  }

  test('only a ready context at the expected generation routes', () => {
    expect(routableExecutionContext(context, 3)).toBe(context)
    expect(() => routableExecutionContext(context, 2)).toThrow(ExecutionError)
    expect(() => routableExecutionContext(undefined)).toThrow(ExecutionError)
    for (const state of [
      'offline',
      'booting',
      'stopped',
      'failed',
      'archived',
      'unknown',
    ] as const) {
      expect(() => routableExecutionContext({ ...context, state })).toThrow(ExecutionError)
    }
  })

  test('an offline context says so, and nothing falls back', () => {
    try {
      routableExecutionContext({ ...context, state: 'offline' })
      throw new Error('expected a refusal')
    } catch (error) {
      expect(error).toBeInstanceOf(ExecutionError)
      expect((error as ExecutionError).code).toBe('host_offline')
    }
  })

  test('the provider registry holds one provider per mode', () => {
    const registry = createExecutionProviderRegistry()
    const provider = { mode: 'worktree' } as ExecutionProvider
    const unregister = registry.register(provider)
    expect(registry.get('worktree')).toBe(provider)
    expect(() => registry.register(provider)).toThrow()
    expect(() => registry.get('sandbox')).toThrow(ExecutionError)
    unregister()
    expect(registry.has('worktree')).toBe(false)
  })
})

describe('wire records', () => {
  const scope = {
    accountId: '00000000-0000-4000-8000-000000000001',
    workspaceId: '00000000-0000-4000-8000-000000000002',
    runtimeNodeId: '00000000-0000-4000-8000-000000000003',
  }
  const session = {
    id: 'session-1',
    scope,
    projectId: '00000000-0000-4000-8000-000000000010',
    repoId: 'repo',
    worktreeId: 'wt',
    lifecycle: 'ready',
    archived: false,
    projection: 'structured',
    generation: 1,
    version: 1,
  }
  test('a session carries its mode, and an older one decodes without it', () => {
    expect(() => decodeRuntimeSession({ ...session, executionMode: 'local' })).not.toThrow()
    expect(() => decodeRuntimeSession(session)).not.toThrow()
    expect(() => decodeRuntimeSession({ ...session, executionMode: 'remote' })).toThrow()
  })

  test('session create takes a mode; project update sets or clears an override', () => {
    const create = devOperationDecoders['dev.session.create'].request
    expect(() =>
      create({ projectId: 'p', repoId: 'r', worktreeId: 'w', executionMode: 'worktree' })
    ).not.toThrow()
    expect(() =>
      create({ projectId: 'p', repoId: 'r', worktreeId: 'w', executionMode: 'remote' })
    ).toThrow()
    const update = devOperationDecoders['dev.project.update'].request
    for (const executionMode of ['local', null])
      expect(() =>
        update({ projectId: 'p', expectedVersion: 1, patch: { executionMode } })
      ).not.toThrow()
    expect(() =>
      update({ projectId: 'p', expectedVersion: 1, patch: { executionMode: 'remote' } })
    ).toThrow()
  })

  test("a machine's description carries its default mode", () => {
    const describeMachine = devOperationDecoders['dev.machine.describe'].request
    expect(() => describeMachine({ name: 'devbox', executionMode: 'local' })).not.toThrow()
    expect(() => describeMachine({ name: 'devbox', executionMode: 'cloud' })).toThrow()
  })
})
