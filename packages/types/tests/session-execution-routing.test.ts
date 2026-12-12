import { describe, expect, test } from 'bun:test'

import { devOperationDefinitions } from '../src/dev-runtime-registry'
import {
  ExecutionError,
  ExecutionImmutableError,
  type SessionExecutionContext,
} from '../src/execution-mode'
import { deviceFolderHostId, directFolderHostId, sshFolderHostId } from '../src/machine-host'
import {
  CLIENT_LOCAL_OPERATIONS,
  executionResourceKey,
  isSessionTool,
  planSessionLifecycle,
  reconcileReconnectedContext,
  refuseOffRouteCommand,
  restorePaneBindings,
  routeSessionTool,
  SANDBOX_UNAVAILABLE_LABEL,
  SESSION_LIFECYCLE_ACTIONS,
  SESSION_LIFECYCLE_EFFECTS,
  SESSION_TOOL_ACCESS,
  SESSION_TOOLS,
  SESSION_TOOL_UNAVAILABLE_LABELS,
  sessionToolAvailability,
  sessionToolMatrix,
  sessionToolOfOperation,
  SessionToolUnavailableError,
  unavailableGuestBridge,
  type SandboxGuestBridge,
} from '../src/session-execution-routing'

const thisDevice = deviceFolderHostId('node-a')
const otherDevice = deviceFolderHostId('node-b')

function context(overrides: Partial<SessionExecutionContext> = {}): SessionExecutionContext {
  return {
    sessionId: 'session-1',
    projectId: 'project-1',
    hostId: thisDevice,
    mode: 'worktree',
    resource: { kind: 'worktree', worktreeId: 'wt-1', path: '/repo/.worktrees/one' },
    state: 'ready',
    generation: 3,
    ...overrides,
  }
}

const checkout = (path = '/repo') => ({ kind: 'checkout', worktreeId: 'wt-primary', path }) as const
const sandbox = {
  kind: 'sandbox',
  sandboxId: 'sbx-1',
  name: 'calm-otter',
  guestPath: '/work',
} as const

describe('session tools', () => {
  test('every runtime operation a tool names exists in the registry', () => {
    for (const tool of SESSION_TOOLS) {
      expect(isSessionTool(tool)).toBe(true)
      expect(SESSION_TOOL_ACCESS[tool]).toBeDefined()
      const route = routeSessionTool(context(), tool, { runtimeHostId: thisDevice })
      for (const operation of route.operations)
        expect(Object.hasOwn(devOperationDefinitions, operation)).toBe(true)
    }
    expect(isSessionTool('nope')).toBe(false)
  })

  test('operations map back to their tool; workspace-wide ones are not session-scoped', () => {
    expect(sessionToolOfOperation('dev.files.write')).toBe('files_write')
    expect(sessionToolOfOperation('dev.git.commit')).toBe('git_write')
    expect(sessionToolOfOperation('dev.terminal.create')).toBe('terminal')
    expect(sessionToolOfOperation('dev.browser.laneCreate')).toBe('port_forward')
    expect(sessionToolOfOperation('dev.project.list')).toBeUndefined()
    expect(sessionToolOfOperation('dev.machine.list')).toBeUndefined()
  })
})

describe('routing by mode and host', () => {
  test('Local routes to the project checkout on the session machine', () => {
    const route = routeSessionTool(
      context({ mode: 'local', resource: checkout() }),
      'files_write',
      { runtimeHostId: thisDevice }
    )
    expect(route).toMatchObject({
      via: 'runtime',
      hostId: thisDevice,
      mode: 'local',
      resource: { kind: 'worktree', id: 'wt-primary', generation: 3 },
      cwd: { on: 'host', path: '/repo' },
    })
  })

  test('Worktree routes every tool to the session worktree, never the checkout', () => {
    for (const tool of SESSION_TOOLS) {
      const route = routeSessionTool(context(), tool, { runtimeHostId: thisDevice })
      expect(route.resource.id).toBe('wt-1')
      expect(route.cwd.path).toBe('/repo/.worktrees/one')
    }
  })

  test('a session recorded as local is served only on its own machine', () => {
    const local = context({ hostId: 'local' })
    expect(sessionToolAvailability(local, 'terminal').state).toBe('available')
    expect(sessionToolAvailability(local, 'terminal', { runtimeHostId: 'local' }).state).toBe(
      'available'
    )
    expect(
      sessionToolAvailability(local, 'terminal', { runtimeHostId: otherDevice })
    ).toMatchObject({ state: 'unavailable', reason: 'wrong_host' })
  })

  test('identical paths on different machines are different resources', () => {
    const here = context({ hostId: thisDevice })
    const there = context({ hostId: otherDevice })
    expect(executionResourceKey(here)).not.toBe(executionResourceKey(there))
    // Bound to this device, the other machine's session is refused, though its path and
    // worktree id are the same: it is never served from this machine's files.
    expect(
      sessionToolAvailability(there, 'files_write', { runtimeHostId: thisDevice })
    ).toMatchObject({
      state: 'unavailable',
      reason: 'wrong_host',
      label: 'Session is on another machine',
    })
    expect(
      sessionToolAvailability(there, 'files_write', { runtimeHostId: otherDevice }).state
    ).toBe('available')
  })

  test('an SSH machine offers its dev.machine surface in its checkout and labels the rest', () => {
    const ssh = context({
      hostId: sshFolderHostId('build-box'),
      mode: 'local',
      resource: checkout(),
    })
    const matrix = sessionToolMatrix(ssh)
    const offered = SESSION_TOOLS.filter((tool) => matrix[tool].state === 'available')
    expect(offered).toEqual([
      'terminal',
      'harness_tui',
      'files_read',
      'files_write',
      'source_control',
      'dev_server',
    ])
    for (const tool of offered) {
      const result = matrix[tool]
      if (result.state !== 'available') throw new Error('expected a route')
      expect(result.route.via).toBe('machine')
      for (const operation of result.route.operations)
        expect(Object.hasOwn(devOperationDefinitions, operation)).toBe(true)
    }
    expect(matrix.git_write).toMatchObject({
      state: 'unavailable',
      reason: 'unsupported',
      label: 'Not available on this computer',
    })
    expect(matrix.port_forward).toMatchObject({ state: 'unavailable', reason: 'unsupported' })
    // A worktree on an SSH machine is not offered: refused, never routed to its checkout.
    const sshWorktree = context({ hostId: sshFolderHostId('build-box') })
    expect(sessionToolAvailability(sshWorktree, 'files_read')).toMatchObject({
      state: 'unavailable',
      reason: 'unsupported',
    })
  })

  test('a paired machine offers its allowlisted operations, and view access only reads', () => {
    const peer = context({ hostId: directFolderHostId('peer-1') })
    expect(sessionToolAvailability(peer, 'terminal', { peerAccess: 'full' })).toMatchObject({
      state: 'available',
      route: { via: 'peer' },
    })
    expect(sessionToolAvailability(peer, 'terminal', { peerAccess: 'view' })).toMatchObject({
      state: 'unavailable',
      reason: 'read_only',
      label: 'View only',
    })
    expect(sessionToolAvailability(peer, 'files_write', { peerAccess: 'full' })).toMatchObject({
      state: 'unavailable',
      reason: 'unsupported',
    })
    expect(sessionToolAvailability(peer, 'harness_chat', { peerAccess: 'full' })).toMatchObject({
      state: 'unavailable',
      reason: 'unsupported',
    })
  })
})

describe('sandbox', () => {
  const sandboxed = context({ mode: 'sandbox', resource: sandbox })

  test('every tool fails closed, labelled, until a guest bridge exists', async () => {
    for (const tool of SESSION_TOOLS) {
      const result = sessionToolAvailability(sandboxed, tool, { runtimeHostId: thisDevice })
      expect(result).toMatchObject({
        state: 'unavailable',
        reason: 'sandbox_unavailable',
        label: SANDBOX_UNAVAILABLE_LABEL,
      })
      expect(() => routeSessionTool(sandboxed, tool, { runtimeHostId: thisDevice })).toThrow(
        SessionToolUnavailableError
      )
    }
    expect(unavailableGuestBridge.available).toBe(false)
    await expect(unavailableGuestBridge.invoke('guest.fs.read', sandbox, {})).rejects.toMatchObject(
      {
        code: 'unsupported_mode',
        label: SANDBOX_UNAVAILABLE_LABEL,
      }
    )
    await expect(
      unavailableGuestBridge.forwardPort(sandbox, 'session-1', 3000)
    ).rejects.toBeInstanceOf(ExecutionError)
  })

  test('with a bridge, tools route to the guest path and never to a host path', () => {
    const bridge: SandboxGuestBridge = {
      available: true,
      supports: (tool) => tool !== 'git_write',
      invoke: async () => undefined as never,
      forwardPort: async () => {
        throw new Error('not in this test')
      },
      closePort: async () => undefined,
      closeSession: async () => undefined,
    }
    const route = routeSessionTool(sandboxed, 'files_write', { guest: bridge })
    expect(route).toMatchObject({
      via: 'guest',
      resource: { kind: 'sandbox', id: 'sbx-1' },
      cwd: { on: 'guest', path: '/work' },
    })
    expect(route.operations.every((operation) => operation.startsWith('guest.'))).toBe(true)
    expect(routeSessionTool(sandboxed, 'preview', { guest: bridge }).operations).toEqual([
      'guest.port.forward',
    ])
    expect(sessionToolAvailability(sandboxed, 'git_write', { guest: bridge })).toMatchObject({
      reason: 'sandbox_unavailable',
    })
    // Revocation still applies to the guest.
    expect(
      sessionToolAvailability(sandboxed, 'files_read', { guest: bridge, granted: false })
    ).toMatchObject({ reason: 'revoked' })
  })
})

describe('context states and fencing', () => {
  test('a context that is not ready never routes, and says why', () => {
    const cases = [
      ['offline', 'offline', 'Machine offline', true],
      ['booting', 'starting', 'Session starting', true],
      ['preparing', 'starting', 'Session starting', true],
      ['stopped', 'stopped', 'Session stopped', false],
      ['failed', 'failed', 'Session failed', false],
      ['archived', 'archived', 'Session archived', false],
      ['unknown', 'unknown', 'Session unavailable', false],
    ] as const
    for (const [state, reason, label, retryable] of cases) {
      for (const mode of ['local', 'worktree', 'sandbox'] as const) {
        const result = sessionToolAvailability(context({ state, mode }), 'files_read', {
          runtimeHostId: thisDevice,
        })
        expect(result).toEqual({
          state: 'unavailable',
          tool: 'files_read',
          reason,
          label,
          retryable,
        })
      }
    }
    expect(sessionToolAvailability(undefined, 'terminal')).toMatchObject({ reason: 'unknown' })
  })

  test('a reply for an older generation is stale', () => {
    expect(
      sessionToolAvailability(
        context({ generation: 4 }),
        'git_write',
        { runtimeHostId: thisDevice },
        3
      )
    ).toMatchObject({ reason: 'stale', retryable: true })
    let thrown: unknown
    try {
      routeSessionTool(context({ generation: 4 }), 'git_write', { runtimeHostId: thisDevice }, 3)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toMatchObject({
      code: 'stale_context',
      retryable: true,
      label: 'Session changed',
    })
  })

  test('revocation stops every tool at once', () => {
    const matrix = sessionToolMatrix(context(), { runtimeHostId: thisDevice, granted: false })
    for (const tool of SESSION_TOOLS)
      expect(matrix[tool]).toMatchObject({ state: 'unavailable', reason: 'revoked' })
  })

  test('labels are short and free of em-dashes', () => {
    for (const label of Object.values(SESSION_TOOL_UNAVAILABLE_LABELS)) {
      expect(label.length).toBeLessThanOrEqual(32)
      expect(label).not.toContain('—')
    }
    for (const operation of CLIENT_LOCAL_OPERATIONS) expect(operation.label).not.toContain('—')
  })
})

describe('commands at the client boundary', () => {
  const authority = { runtimeHostId: thisDevice }

  test('a session command for the session worktree goes', () => {
    expect(
      refuseOffRouteCommand(
        context(),
        { operation: 'dev.files.write', resource: { kind: 'worktree', id: 'wt-1' } },
        authority
      )
    ).toBeUndefined()
    // Workspace-wide operations are not the session's to refuse.
    expect(
      refuseOffRouteCommand(context({ state: 'offline' }), { operation: 'dev.project.list' })
    ).toBeUndefined()
  })

  test('a write aimed at another worktree (the base checkout) is refused', () => {
    expect(
      refuseOffRouteCommand(
        context(),
        { operation: 'dev.files.write', resource: { kind: 'worktree', id: 'wt-primary' } },
        authority
      )
    ).toMatchObject({
      state: 'unavailable',
      reason: 'other_resource',
      label: 'Outside this session',
    })
    expect(
      refuseOffRouteCommand(
        context({ state: 'offline' }),
        { operation: 'dev.git.commit', resource: { kind: 'worktree', id: 'wt-1' } },
        authority
      )
    ).toMatchObject({ reason: 'offline' })
  })
})

describe('reconnect', () => {
  test('restores the exact session, resource and pane ids', () => {
    const before = context()
    const after = context({ generation: 5 })
    const restored = reconcileReconnectedContext(before, after)
    expect(restored).toBe(after)
    const key = executionResourceKey(before)
    const bindings = [
      {
        paneId: 'dev-terminal-1',
        sessionId: 'session-1',
        resourceKey: key,
        tool: 'terminal' as const,
        hostResourceId: 'term-1',
      },
      {
        paneId: 'dev-terminal-2',
        sessionId: 'session-1',
        resourceKey: key,
        tool: 'terminal' as const,
      },
      {
        paneId: 'dev-terminal-3',
        sessionId: 'session-2',
        resourceKey: key,
        tool: 'terminal' as const,
      },
      {
        paneId: 'dev-terminal-4',
        sessionId: 'session-1',
        resourceKey: executionResourceKey(context({ hostId: otherDevice })),
        tool: 'terminal' as const,
      },
    ]
    expect(restorePaneBindings(bindings, restored).map((binding) => binding.paneId)).toEqual([
      'dev-terminal-1',
      'dev-terminal-2',
    ])
  })

  test('a different resource, session or older generation is not this session', () => {
    const before = context()
    const moved = context({
      resource: { kind: 'worktree', worktreeId: 'wt-2', path: '/repo/.worktrees/one' },
    })
    expect(reconcileReconnectedContext(before, moved).state).toBe('unknown')
    const movedPath = context({ resource: { kind: 'worktree', worktreeId: 'wt-1', path: '/repo' } })
    expect(reconcileReconnectedContext(before, movedPath).state).toBe('unknown')
    expect(reconcileReconnectedContext(before, context({ sessionId: 'session-9' })).state).toBe(
      'unknown'
    )
    expect(reconcileReconnectedContext(before, context({ generation: 1 })).state).toBe('unknown')
    expect(reconcileReconnectedContext(before, undefined).state).toBe('unknown')
    expect(restorePaneBindings([], reconcileReconnectedContext(before, undefined))).toEqual([])
  })

  test('a host or mode change on reconnect is a bug and throws', () => {
    expect(() => reconcileReconnectedContext(context(), context({ hostId: otherDevice }))).toThrow(
      ExecutionImmutableError
    )
    expect(() => reconcileReconnectedContext(context(), context({ mode: 'local' }))).toThrow(
      ExecutionImmutableError
    )
  })
})

describe('lifecycle', () => {
  test('close, detach, stop, archive and delete are five different things', () => {
    const effects = SESSION_LIFECYCLE_ACTIONS.map((action) =>
      JSON.stringify(SESSION_LIFECYCLE_EFFECTS[action])
    )
    expect(new Set(effects).size).toBe(5)
    expect(SESSION_LIFECYCLE_EFFECTS.detach_client).toMatchObject({
      endsPaneProcess: false,
      endsSessionProcesses: false,
      removesResource: false,
    })
    expect(SESSION_LIFECYCLE_EFFECTS.close_pane.endsSessionProcesses).toBe(false)
    expect(SESSION_LIFECYCLE_EFFECTS.archive_session.removesResource).toBe(false)
    expect(
      SESSION_LIFECYCLE_ACTIONS.filter(
        (action) => SESSION_LIFECYCLE_EFFECTS[action].removesResource
      )
    ).toEqual(['delete_environment'])
  })

  test('only deleting can lose work, and it never does silently', () => {
    for (const action of SESSION_LIFECYCLE_ACTIONS.filter((item) => item !== 'delete_environment'))
      expect(planSessionLifecycle(action, { dirty: true, unpushed: true }).state).toBe('ready')
    expect(
      planSessionLifecycle('delete_environment', { dirty: true, unpushed: false })
    ).toMatchObject({
      state: 'blocked',
      reason: 'dirty',
    })
    expect(
      planSessionLifecycle('delete_environment', { dirty: false, unpushed: true })
    ).toMatchObject({
      state: 'blocked',
      reason: 'unpushed',
    })
    expect(planSessionLifecycle('delete_environment', undefined)).toMatchObject({
      state: 'blocked',
      reason: 'unknown_work',
    })
    expect(
      planSessionLifecycle('delete_environment', { dirty: false, unpushed: false }).state
    ).toBe('ready')
    expect(
      planSessionLifecycle('delete_environment', { dirty: true, unpushed: true }, true).state
    ).toBe('ready')
  })
})
