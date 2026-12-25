// Locked review (adea#452): benign fixtures for each acceptance case. Nothing here starts a
// process or touches a file; the runner's own enforcement is proven by the device run.
import { describe, expect, test } from 'bun:test'

import { devOperationDefinitions } from '../src/dev-runtime-registry'
import {
  assertExecutionUnchanged,
  ExecutionImmutableError,
  type SessionExecutionContext,
} from '../src/execution-mode'
import {
  deviceFolderHostId,
  directFolderHostId,
  LOCAL_FOLDER_HOST_ID,
  sshFolderHostId,
} from '../src/machine-host'
import {
  assertLockedOperationAllowed,
  childLaunchAccess,
  compareRunnerVersions,
  LOCKED_CREDENTIAL_VARIABLES,
  LOCKED_GUEST_PROBE,
  LOCKED_REVIEW_ACTION_REASONS,
  LOCKED_REVIEW_ACTIONS,
  LOCKED_REVIEW_GUARANTEES,
  LOCKED_REVIEW_LABEL,
  LOCKED_REVIEW_QUALIFICATIONS,
  LOCKED_SOURCE_TARGET,
  lockedNetworkDenies,
  lockedReviewActionOf,
  lockedReviewCapability,
  LockedReviewError,
  proveLockedMounts,
  proveLockedNetwork,
  readLockedGuestProbe,
  type LockedReviewHostFacts,
  type LockedReviewQualification,
  type RunnerNetworkRule,
} from '../src/locked-review'
import {
  LOCKED_REVIEW_TOOLS,
  reconcileReconnectedContext,
  refuseOffRouteCommand,
  routeSessionTool,
  SESSION_TOOL_UNAVAILABLE_LABELS,
  SESSION_TOOLS,
  sessionToolAvailability,
  SessionToolUnavailableError,
  type SandboxGuestBridge,
} from '../src/session-execution-routing'

const thisDevice = deviceFolderHostId('node-a')

const qualified: LockedReviewQualification = {
  mechanism: 'docker_sandbox_clone',
  platform: 'darwin',
  arch: 'arm64',
  minVersion: '0.56.0',
  guarantees: LOCKED_REVIEW_GUARANTEES,
  evidence: 'fixture',
}

function facts(overrides: Partial<LockedReviewHostFacts> = {}): LockedReviewHostFacts {
  return {
    hostId: thisDevice,
    reachable: true,
    platform: 'darwin',
    arch: 'arm64',
    mode: 'sandbox',
    sandboxReady: true,
    runnerVersion: '0.56.0',
    ...overrides,
  }
}

const guest: SandboxGuestBridge = {
  available: true,
  supports: () => true,
  invoke: async () => undefined as never,
  forwardPort: async () => undefined as never,
  closePort: async () => undefined,
  closeSession: async () => undefined,
}

function lockedContext(overrides: Partial<SessionExecutionContext> = {}): SessionExecutionContext {
  return {
    sessionId: 'review-1',
    projectId: 'project-1',
    hostId: thisDevice,
    mode: 'sandbox',
    access: 'locked_read_only',
    resource: { kind: 'sandbox', sandboxId: 'adea-review', name: 'adea-review', guestPath: '/w' },
    state: 'ready',
    generation: 2,
    ...overrides,
  }
}

describe('capability by host', () => {
  test('unsupported by default: nothing is qualified until a device run passes', () => {
    expect(LOCKED_REVIEW_QUALIFICATIONS).toEqual([])
    expect(lockedReviewCapability(facts())).toEqual({
      state: 'unsupported',
      reason: 'not_qualified',
      hint: 'Locked review is not qualified on this computer yet.',
    })
  })

  test('a qualified platform, architecture and runner version is ready', () => {
    const capability = lockedReviewCapability(facts(), [qualified])
    expect(capability.state).toBe('ready')
    expect(lockedReviewCapability(facts({ runnerVersion: '0.57.1' }), [qualified]).state).toBe(
      'ready'
    )
    expect(lockedReviewCapability(facts({ hostId: LOCAL_FOLDER_HOST_ID }), [qualified]).state).toBe(
      'ready'
    )
  })

  test('Windows, another architecture, an older or unknown runner are not qualified', () => {
    for (const overrides of [
      { platform: 'win32' },
      { platform: 'linux' },
      { arch: 'x64' },
      { runnerVersion: '0.55.0' },
      { runnerVersion: undefined },
      { platform: undefined },
    ])
      expect(lockedReviewCapability(facts(overrides), [qualified])).toMatchObject({
        state: 'unsupported',
        reason: 'not_qualified',
      })
  })

  test('a qualification that does not prove every guarantee qualifies nothing', () => {
    const partial = { ...qualified, guarantees: LOCKED_REVIEW_GUARANTEES.slice(1) }
    expect(lockedReviewCapability(facts(), [partial]).state).toBe('unsupported')
  })

  test('SSH and directly paired machines, Local, Worktree and an offline host each say why', () => {
    const cases: Array<[Partial<LockedReviewHostFacts>, string, string]> = [
      [
        { hostId: sshFolderHostId('box') },
        'host_kind',
        'Locked review runs on this computer only.',
      ],
      [
        { hostId: directFolderHostId('peer') },
        'host_kind',
        'Locked review runs on this computer only.',
      ],
      [{ mode: 'local' }, 'mode', 'Locked review runs in a Sandbox.'],
      [{ mode: 'worktree' }, 'mode', 'Locked review runs in a Sandbox.'],
      [{ sandboxReady: false }, 'provider_unavailable', 'Locked review needs Docker Sandboxes.'],
      [{ reachable: false }, 'host_offline', 'This machine is offline.'],
    ]
    for (const [overrides, reason, hint] of cases)
      expect(lockedReviewCapability(facts(overrides), [qualified])).toEqual({
        state: 'unsupported',
        reason: reason as never,
        hint,
      })
  })

  test('runner versions compare part by part; text is no version', () => {
    expect(compareRunnerVersions('0.56.0', '0.56')).toBe(0)
    expect(compareRunnerVersions('v0.10.0', '0.9.9')).toBe(1)
    expect(compareRunnerVersions('0.55.9', '0.56.0')).toBe(-1)
    expect(compareRunnerVersions('dev', '0.56.0')).toBeUndefined()
  })
})

describe('tools and operations in a locked session', () => {
  test('reads and the review agent are offered; everything else says Locked review', () => {
    for (const tool of SESSION_TOOLS) {
      const result = sessionToolAvailability(lockedContext(), tool, { guest })
      if (LOCKED_REVIEW_TOOLS.has(tool)) expect(result.state).toBe('available')
      else
        expect(result).toMatchObject({
          state: 'unavailable',
          reason: 'locked',
          label: LOCKED_REVIEW_LABEL,
        })
    }
    expect([...LOCKED_REVIEW_TOOLS].toSorted()).toEqual([
      'files_read',
      'harness_chat',
      'harness_tui',
      'search',
      'source_control',
      'watcher',
    ])
  })

  test('the same session launched for write keeps every tool', () => {
    const writable = lockedContext({ access: 'write' })
    for (const tool of SESSION_TOOLS)
      expect(sessionToolAvailability(writable, tool, { guest }).state).toBe('available')
    const legacy = lockedContext({ access: undefined })
    expect(sessionToolAvailability(legacy, 'files_write', { guest }).state).toBe('available')
  })

  test('locked is not view only: a different reason and label from a view grant', () => {
    expect(SESSION_TOOL_UNAVAILABLE_LABELS.locked).toBe('Locked review')
    expect(SESSION_TOOL_UNAVAILABLE_LABELS.read_only).toBe('View only')
    try {
      routeSessionTool(lockedContext(), 'git_write', { guest })
      throw new Error('routed')
    } catch (error) {
      expect(error).toBeInstanceOf(SessionToolUnavailableError)
      expect((error as SessionToolUnavailableError).reason).toBe('locked')
      expect((error as SessionToolUnavailableError).code).toBe('host_read_only')
    }
  })

  test('a write command is refused at the client boundary; a read goes', () => {
    const host = lockedContext({
      mode: 'worktree',
      resource: { kind: 'worktree', worktreeId: 'wt-1', path: '/repo' },
    })
    const authority = { runtimeHostId: thisDevice }
    for (const operation of [
      'dev.files.write',
      'dev.files.delete',
      'dev.git.stage',
      'dev.git.commit',
      'dev.git.pushCommit',
      'dev.git.fetch',
      'dev.terminal.create',
      'dev.browser.laneCreate',
    ])
      expect(refuseOffRouteCommand(host, { operation }, authority)).toMatchObject({
        state: 'unavailable',
        reason: 'locked',
      })
    for (const operation of [
      'dev.files.read',
      'dev.files.search',
      'dev.git.diff',
      'dev.git.status',
    ])
      expect(refuseOffRouteCommand(host, { operation }, authority)).toBeUndefined()
  })

  test('each withheld action has its own reason, and each runtime write maps to one', () => {
    for (const action of LOCKED_REVIEW_ACTIONS) {
      const reason = LOCKED_REVIEW_ACTION_REASONS[action]
      expect(reason.length).toBeGreaterThan(0)
      expect(reason).not.toContain('\u2014')
    }
    expect(lockedReviewActionOf('dev.files.write')).toBe('edit_file')
    expect(lockedReviewActionOf('dev.sandbox.saveFile')).toBe('edit_file')
    expect(lockedReviewActionOf('dev.terminal.create')).toBe('run_command')
    expect(lockedReviewActionOf('dev.git.hunkStagingCommit')).toBe('stage')
    expect(lockedReviewActionOf('dev.sandbox.gitIndex')).toBe('stage')
    expect(lockedReviewActionOf('dev.git.discardCommit')).toBe('commit')
    expect(lockedReviewActionOf('dev.git.pushPlan')).toBe('push')
    expect(lockedReviewActionOf('guest.port.forward')).toBe('open_port')
    expect(lockedReviewActionOf('dev.files.read')).toBeUndefined()
    expect(lockedReviewActionOf('dev.git.diff')).toBeUndefined()
    // Every operation the locked rule names is a real one.
    const known = new Set(Object.keys(devOperationDefinitions))
    for (const operation of known)
      if (lockedReviewActionOf(operation)) expect(operation.startsWith('dev.')).toBe(true)
    for (const operation of [
      'dev.files.write',
      'dev.git.pushCommit',
      'dev.sandbox.saveFile',
      'dev.sandbox.gitIndex',
    ])
      expect(known.has(operation)).toBe(true)
  })

  test('the host check refuses with the action reason, and lets write sessions through', () => {
    expect(() => assertLockedOperationAllowed('locked_read_only', 'dev.git.pushCommit')).toThrow(
      'Locked review cannot push or fetch.'
    )
    expect(() => assertLockedOperationAllowed('locked_read_only', 'dev.files.read')).not.toThrow()
    expect(() => assertLockedOperationAllowed('write', 'dev.git.pushCommit')).not.toThrow()
  })
})

describe('bound at launch', () => {
  test('a reconnect that comes back with other access is refused', () => {
    expect(() =>
      reconcileReconnectedContext(
        lockedContext(),
        lockedContext({ access: 'write', generation: 3 })
      )
    ).toThrow(ExecutionImmutableError)
    expect(() =>
      reconcileReconnectedContext(lockedContext(), lockedContext({ access: undefined }))
    ).toThrow("a session's access cannot change")
    expect(
      reconcileReconnectedContext(lockedContext(), lockedContext({ generation: 4 })).access
    ).toBe('locked_read_only')
  })

  test('a session recorded before access was is write, and stays write', () => {
    expect(() =>
      assertExecutionUnchanged(
        { hostId: thisDevice, mode: 'sandbox' },
        { hostId: thisDevice, mode: 'sandbox', access: 'write' }
      )
    ).not.toThrow()
    expect(() =>
      assertExecutionUnchanged(
        { hostId: thisDevice, mode: 'sandbox' },
        { hostId: thisDevice, mode: 'sandbox', access: 'locked_read_only' }
      )
    ).toThrow(ExecutionImmutableError)
  })

  test('child launches inherit the lock; a writable child is a separate launch', () => {
    expect(childLaunchAccess('locked_read_only')).toBe('locked_read_only')
    expect(childLaunchAccess('locked_read_only', 'locked_read_only')).toBe('locked_read_only')
    expect(() => childLaunchAccess('locked_read_only', 'write')).toThrow(LockedReviewError)
    expect(() => childLaunchAccess('locked_read_only', 'write')).toThrow(
      'Start a new session to make changes.'
    )
    expect(childLaunchAccess('write')).toBe('write')
    expect(childLaunchAccess('write', 'locked_read_only')).toBe('locked_read_only')
  })
})

describe('launch proof', () => {
  const source = { source: '/repo', target: LOCKED_SOURCE_TARGET, readOnly: true }

  test('the runner must list the source read-only and nothing writable', () => {
    expect(proveLockedMounts([source])).toBeUndefined()
    expect(proveLockedMounts(undefined)).toBe('mounts_unknown')
    expect(proveLockedMounts([])).toBe('source_not_mounted')
    expect(proveLockedMounts([{ ...source, readOnly: false }])).toBe('writable_mount')
    expect(
      proveLockedMounts([
        source,
        { source: '/home/me/.claude', target: '/home/agent/.claude', readOnly: false },
      ])
    ).toBe('writable_mount')
    expect(proveLockedMounts([{ ...source, target: '/work' }])).toBe('source_not_mounted')
  })

  test('the guest check only reads, and names no value', () => {
    expect(LOCKED_GUEST_PROBE).not.toMatch(
      /\b(?:rm|mv|touch|tee|git (?:push|commit|add))\b|>\s*"?\$1/
    )
    for (const name of LOCKED_CREDENTIAL_VARIABLES) expect(LOCKED_GUEST_PROBE).toContain(name)
    expect(LOCKED_GUEST_PROBE).toContain('ADEA_LOCK=ok')
  })

  test('its answer: ok, a writable source, a credential, or no answer', () => {
    expect(readLockedGuestProbe(0, 'ADEA_LOCK=ok\n')).toBeUndefined()
    expect(readLockedGuestProbe(3, 'ADEA_LOCK=writable_source\n')).toBe('writable_source')
    expect(readLockedGuestProbe(4, 'ADEA_LOCK=credential_present\n')).toBe('credential_present')
    expect(readLockedGuestProbe(0, '')).toBe('probe_failed')
    expect(readLockedGuestProbe(125, 'ADEA_LOCK=ok\n')).toBe('probe_failed')
  })
})

const allow = (resource: string, sandbox?: string): RunnerNetworkRule => ({
  decision: 'allow',
  resource,
  ...(sandbox ? { sandbox } : {}),
})

describe('the network lock', () => {
  const policy = [
    allow('api.anthropic.com:443'),
    allow('platform.claude.com:443'),
    allow('mcp-proxy.anthropic.com:443'),
    allow('**.github.com:443'),
    allow('**.googleapis.com:443'),
    allow('10.0.0.0/8'),
    allow('claude.ai:443', 'review'),
    allow('internal.example:443', 'another-sandbox'),
  ]

  test('denies every other host the sandbox could reach, its own rules included', () => {
    expect(lockedNetworkDenies(policy, 'review')).toEqual({
      denies: [
        '**.github.com:443',
        '**.googleapis.com:443',
        '10.0.0.0/8',
        'claude.ai:443',
        'mcp-proxy.anthropic.com:443',
      ],
    })
  })

  test('a rule that opens the whole network, or an unread policy, is no lock', () => {
    for (const resource of ['**', '*', '**.anthropic.com:443', '*.com', 'all', '**:443'])
      expect(lockedNetworkDenies([...policy, allow(resource)], 'review')).toEqual({
        failure: 'network_open',
      })
    expect(lockedNetworkDenies(undefined, 'review')).toEqual({ failure: 'network_unknown' })
    expect(proveLockedNetwork(undefined, 'review')).toBe('network_unknown')
  })

  test('is proven only when every deny is in the policy, for this sandbox', () => {
    const wanted = lockedNetworkDenies(policy, 'review')
    if ('failure' in wanted) throw new Error(wanted.failure)
    const denied = (sandbox: string, resources = wanted.denies): RunnerNetworkRule[] => [
      ...policy,
      ...resources.map((resource) => ({ decision: 'deny' as const, resource, sandbox })),
    ]
    expect(proveLockedNetwork(denied('review'), 'review')).toBeUndefined()
    expect(proveLockedNetwork(denied('another-sandbox'), 'review')).toBe('network_open')
    expect(proveLockedNetwork(denied('review', wanted.denies.slice(1)), 'review')).toBe(
      'network_open'
    )
    // A host the machine opens later is open until it is denied too.
    expect(proveLockedNetwork([...denied('review'), allow('new.example:443')], 'review')).toBe(
      'network_open'
    )
  })
})
