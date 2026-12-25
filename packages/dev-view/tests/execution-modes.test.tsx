// Execution modes in Dev view (adea#325, adea#337): the Machines settings target, the machine
// list and access rules, reading and writing a machine's default through fakes, the prerequisite
// fleet as the modes read it (#330), the sidebar's resolution of a new session's mode, and the mode mark on a tab
// ([mode][harness][title]). The DOM is registered before the components load because Solid's
// browser build decides what it is when it is imported.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type {
  DevCommand,
  DevReply,
  GitButlerState,
  HostPrerequisiteReport,
  PrerequisiteStatus,
} from '@adea-ai/types/dev-runtime'
import { GITBUTLER_WORKTREE_NOTE } from '@adea-ai/types/execution-mode'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const {
  targetAfterHashChange,
  machineSettingsTarget,
  machineSetupMode,
  openMachineSettings,
  selectMachineSettingsTarget,
} = await import('../src/machines/machine-settings-target')
const {
  createMachineFence,
  executionAccess,
  findMachineTarget,
  machineAccess,
  machineTargets,
  projectOverridesRevision,
  readMachineExecution,
  setProjectOverride,
  withPrerequisites,
  writeMachineDefault,
} = await import('../src/machines/machine-execution')
const { createPrerequisiteFleet, fleetMachinePrerequisites, machinePrerequisiteSnapshot } =
  await import('../src/prerequisites')
const { newLockedReview, newSessionExecution, sessionTabMode } =
  await import('../src/sidebar/session-execution')
const { lockedChoiceDetail, modeChoiceNote } = await import('../src/sidebar/new-session-menu')
const { ExecutionModeMark, executionModeText } = await import('../src/execution-mode')
const { DevSessionTabs } = await import('../src/sidebar/session-tabs')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})

const gitbutler = (overrides: Partial<GitButlerState> = {}): GitButlerState => ({
  gitbutler: {
    state: 'installed',
    version: '0.23.2',
    path: '/bin/but',
    channel: 'app',
    supported: true,
  },
  testedVersion: '0.23.2',
  downloadMb: 48,
  install: { state: 'idle' },
  worktrees: true,
  worktreesLocked: false,
  consent: 'accepted',
  sessionBranches: [],
  ...overrides,
})

function fakeRuntime(values: Record<string, unknown> = {}) {
  const commands: DevCommand[] = []
  return {
    commands,
    runtime: {
      state: () => ({ status: 'ready' }),
      preferenceScope: () => ({
        accountId: '00000000-0000-4000-8000-000000000001',
        workspaceId: '00000000-0000-4000-8000-000000000002',
        runtimeNodeId: '00000000-0000-4000-8000-000000000003',
      }),
      async execute(command: DevCommand): Promise<DevReply> {
        commands.push(command)
        return {
          schemaVersion: 1,
          operation: command.operation,
          requestId: '',
          ok: true,
          value: values[command.operation] ?? {},
        } as DevReply
      },
    } as never,
  }
}

function localPreferences(stored: {
  executionMode: 'local' | 'worktree' | 'sandbox' | null
  worktrees: 'auto' | 'on' | 'off'
}) {
  const writes: unknown[] = []
  return {
    writes,
    local: {
      read: async () => stored,
      write: async (patch: unknown) => void writes.push(patch),
    },
  }
}

describe('the Machines settings target', () => {
  test('entering Settings starts on This computer unless a shortcut named a machine', () => {
    expect(targetAfterHashChange('', '#settings/machine-execution', 'ssh:box', undefined)).toBe(
      'local'
    )
    expect(targetAfterHashChange('', '#settings/machine-execution', 'local', 'ssh:box')).toBe(
      'ssh:box'
    )
  })

  test('moving between Settings pages keeps the target', () => {
    expect(
      targetAfterHashChange('#settings/machines', '#settings/machine-agents', 'ssh:box', undefined)
    ).toBe('ssh:box')
  })

  test('a shortcut opens the page on the machine it names', () => {
    openMachineSettings('machine-execution', 'ssh:box')
    flush()
    expect(machineSettingsTarget()).toBe('ssh:box')
    expect(window.location.hash).toBe('#settings/machine-execution')
  })

  test("Set up on a mode opens Execution on that mode's readiness; changing machine clears it", () => {
    openMachineSettings('machine-execution', 'local', 'worktree')
    flush()
    expect(machineSetupMode()).toBe('worktree')
    selectMachineSettingsTarget('ssh:box')
    flush()
    expect(machineSetupMode()).toBeUndefined()
  })
})

const directory = () =>
  machineTargets({
    ssh: [
      { name: 'zeta', state: 'connected', executionMode: 'worktree' } as never,
      { name: 'alpha', state: 'connected' } as never,
    ],
    direct: [
      { id: 'd1', name: 'mini', state: 'unreachable' } as never,
      { id: 'd2', name: 'old', state: 'revoked' } as never,
    ],
    peers: [
      {
        via: 'account',
        machineId: 'account:n1',
        name: 'studio',
        grant: 'live',
        state: 'reachable',
      } as never,
    ],
    nearby: [{ id: 'lan:abc', label: 'guest', machineCode: 'abc' } as never],
  })

describe('machines and access', () => {
  test("the machine directory's ids: This computer first, account machines included, nothing only seen or revoked", () => {
    const targets = directory()
    expect(targets.map((target) => target.id)).toEqual([
      'local',
      'ssh:alpha',
      'device:n1',
      'ssh:zeta',
      'direct:d1',
    ])
    expect(findMachineTarget(targets, 'ssh:zeta')!.storedMode).toBe('worktree')
    expect(findMachineTarget(targets, 'direct:d1')!.off).toBe(true)
    expect(findMachineTarget(targets, 'lan:abc')).toBeUndefined()
  })

  test('an offline or unlisted machine is read-only, with the reason', () => {
    const targets = directory()
    const local = findMachineTarget(targets, 'local')
    const offline = findMachineTarget(targets, 'direct:d1')
    expect(machineAccess(local, false)).toEqual({ writable: true })
    expect(machineAccess(offline, true).writable).toBe(false)
    expect(machineAccess(undefined, true)).toEqual({
      writable: false,
      why: 'That machine is no longer listed.',
    })
  })

  test("an account machine's default is set on that machine, not stored here", () => {
    const targets = directory()
    const device = findMachineTarget(targets, 'device:n1')!
    const ssh = findMachineTarget(targets, 'ssh:alpha')!
    expect(executionAccess(device, machineAccess(device, true))).toMatchObject({ writable: false })
    expect(executionAccess(ssh, machineAccess(ssh, true))).toEqual({ writable: true })
  })

  test('a fence drops the answer for a machine that is no longer selected', () => {
    const fence = createMachineFence()
    const first = fence.begin('ssh:alpha')
    const second = fence.begin('local')
    expect(first.current()).toBe(false)
    expect(second.current()).toBe(true)
  })
})

describe("a machine's default", () => {
  const [local, ssh] = machineTargets({
    ssh: [{ name: 'alpha', state: 'connected' } as never],
  })

  test('This computer reads the earlier Worktrees switch until a mode is chosen, and writes both', async () => {
    const prefs = localPreferences({ executionMode: null, worktrees: 'auto' })
    const snapshot = await readMachineExecution(local!, {
      local: prefs.local,
      gitbutlerStatus: async () => gitbutler({ worktrees: false }),
      browserPlatform: 'MacIntel',
    })
    // auto with a supported GitButler is Local; GitButler then manages the checkout.
    expect(snapshot.defaultMode).toBe('local')
    expect(snapshot.origin).toBe('legacy')
    // A new session on the current default cannot force Worktree, but Settings can choose it.
    expect(snapshot.capabilities.worktree.state).toBe('ready')
    expect(snapshot.capabilities.sandbox.state).toBe('unsupported')
    await writeMachineDefault(local!, 'local', snapshot, prefs, { writable: true })
    await writeMachineDefault(local!, 'worktree', snapshot, prefs, { writable: true })
    expect(prefs.writes).toEqual([
      { executionMode: 'local', worktrees: 'off' },
      { executionMode: 'worktree', worktrees: 'on' },
    ])
    await expect(
      writeMachineDefault(local!, 'sandbox', snapshot, prefs, { writable: true })
    ).rejects.toThrow('Sandboxes are not available on this computer yet.')
    expect(prefs.writes.length).toBe(2)
  })

  // Andrew Dec 10: GitButler must not block worktrees. A project override (and New session) can
  // pick Worktree with Local the default and GitButler on the checkout; it says the branch is
  // outside GitButler.
  test('a project override can pick Worktree while GitButler manages the checkout', async () => {
    const held = await readMachineExecution(local!, {
      local: localPreferences({ executionMode: 'local', worktrees: 'off' }).local,
      gitbutlerStatus: async () => gitbutler({ worktrees: false }),
      browserPlatform: 'Linux x86_64',
    })
    expect(held.capabilities.worktree.state).toBe('ready')
    expect(held.projectCapabilities.worktree).toEqual({
      mode: 'worktree',
      state: 'ready',
      note: GITBUTLER_WORKTREE_NOTE,
    })
    expect(held.projectCapabilities.local.state).toBe('ready')
    // With Worktree the default, or without GitButler, an override may pick it.
    for (const [preference, worktrees] of [
      [{ executionMode: 'worktree', worktrees: 'on' }, true],
      [{ executionMode: 'local', worktrees: 'off' }, undefined],
    ] as const) {
      const free = await readMachineExecution(local!, {
        local: localPreferences(preference).local,
        ...(worktrees === undefined
          ? {}
          : { gitbutlerStatus: async () => gitbutler({ worktrees }) }),
        browserPlatform: 'Linux x86_64',
      })
      expect(free.projectCapabilities.worktree.state).toBe('ready')
    }
  })

  test('another machine stores its default through dev.machine.describe; read-only writes nothing', async () => {
    const { runtime, commands } = fakeRuntime()
    const prefs = localPreferences({ executionMode: null, worktrees: 'auto' })
    const snapshot = await readMachineExecution(ssh!, { local: prefs.local })
    expect(snapshot.defaultMode).toBe('local')
    expect(snapshot.capabilities.worktree.state).toBe('unsupported')
    await writeMachineDefault(ssh!, 'local', snapshot, { ...prefs, runtime }, { writable: true })
    expect(commands.map((command) => [command.operation, command.body])).toEqual([
      ['dev.machine.describe', { name: 'alpha', executionMode: 'local' }],
    ])
    await expect(
      writeMachineDefault(
        ssh!,
        'local',
        snapshot,
        { ...prefs, runtime },
        {
          writable: false,
          why: 'offline',
        }
      )
    ).rejects.toThrow('offline')
    expect(commands.length).toBe(1)
  })

  test('a project override is set, and cleared with null, at the project version', async () => {
    const { runtime, commands } = fakeRuntime()
    await setProjectOverride(runtime, { id: 'p1', version: 3 }, 'worktree')
    await setProjectOverride(runtime, { id: 'p1', version: 4 }, null)
    expect(commands.map((command) => command.body)).toEqual([
      { projectId: 'p1', expectedVersion: 3, patch: { executionMode: 'worktree' } },
      { projectId: 'p1', expectedVersion: 4, patch: { executionMode: null } },
    ])
    expect(commands[0]!.resource).toEqual({ kind: 'project', id: 'p1', generation: 3 })
  })

  // #336 Q10: the override saved, but New session kept reading the projection from before it and
  // still made a worktree. Each saved override tells Dev to read its projection again.
  test('a saved override signals Dev to reload the projection it reads modes from', async () => {
    const { runtime } = fakeRuntime()
    const before = projectOverridesRevision()
    await setProjectOverride(runtime, { id: 'p1', version: 3 }, 'sandbox')
    expect(projectOverridesRevision()).toBe(before + 1)
  })
})

const prerequisiteStatus = (
  id: PrerequisiteStatus['id'],
  state: PrerequisiteStatus['state'],
  extra: Partial<PrerequisiteStatus> = {}
): PrerequisiteStatus => ({
  id,
  state,
  install: { available: true },
  job: { state: 'idle' },
  deferred: false,
  ...extra,
})

const prerequisiteReport = (
  git: PrerequisiteStatus['state'] = 'missing'
): HostPrerequisiteReport => ({
  host: { platform: 'darwin', arch: 'arm64' },
  observedAt: '2026-12-07T00:00:00.000Z',
  prerequisites: [
    prerequisiteStatus('git', git, git === 'ready' ? {} : { reason: 'not_installed' }),
    prerequisiteStatus('gitbutler', 'ready', { version: '0.23.2' }),
    prerequisiteStatus('docker-sandboxes', 'missing', {
      reason: 'outdated',
      job: {
        state: 'running',
        phase: 'downloading',
        percent: 40,
        startedAt: '2026-12-07T00:00:00.000Z',
      },
    }),
  ],
  modes: [],
})

describe('prerequisites as the execution modes read them (#330)', () => {
  test('a report reads as one row per prerequisite, with the modes that need it', () => {
    const snapshot = machinePrerequisiteSnapshot('local', prerequisiteReport())
    expect(snapshot.machineId).toBe('local')
    expect(snapshot.items).toEqual([
      expect.objectContaining({
        id: 'git',
        label: 'Git',
        requiredFor: ['worktree'],
        state: 'missing',
      }),
      expect.objectContaining({
        id: 'gitbutler',
        requiredFor: [],
        recommendedFor: ['local'],
        state: 'ready',
        version: '0.23.2',
      }),
      expect.objectContaining({
        id: 'docker-sandboxes',
        requiredFor: ['sandbox'],
        state: 'installing',
        percent: 40,
      }),
    ])
  })

  test('the fleet answers for the machine asked, and reading never installs', async () => {
    const calls: string[] = []
    const fleet = createPrerequisiteFleet({
      port: (machineId) =>
        machineId === 'local'
          ? {
              status: async () => (calls.push('status'), prerequisiteReport()),
              install: async () => (calls.push('install'), prerequisiteReport('ready')),
              cancel: async () => (calls.push('cancel'), prerequisiteReport()),
              defer: async () => (calls.push('defer'), prerequisiteReport()),
            }
          : undefined,
      // The report has an install running for good: the wait between two reads of it never ends.
      sleep: () => new Promise(() => undefined),
    })
    const prerequisites = fleetMachinePrerequisites(fleet)
    const snapshot = await prerequisites.read('local')
    expect(snapshot.items.map((item) => item.id)).toEqual(['git', 'gitbutler', 'docker-sandboxes'])
    await expect(prerequisites.read('ssh:alpha')).rejects.toThrow('That machine is not connected.')
    expect(calls).toEqual(['status'])
    const installed = await prerequisites.install!('local', 'git')
    expect(installed.items[0]!.state).toBe('ready')
    expect(calls).toEqual(['status', 'install'])
  })

  test('a mode still missing a required prerequisite needs setup; unsupported stays unsupported', () => {
    const { capabilities } = newSessionExecution({ gitbutler: undefined, worktreesOff: false })
    const withMissing = withPrerequisites(
      capabilities,
      machinePrerequisiteSnapshot('local', prerequisiteReport())
    )
    expect(withMissing.local.state).toBe('ready')
    expect(withMissing.worktree).toEqual({
      mode: 'worktree',
      state: 'needs_setup',
      prerequisites: ['git'],
      hint: 'Needs Git.',
    })
    // Sandbox on This computer reads its Docker Sandboxes check (adea#336): an update is setup.
    expect(withMissing.sandbox).toMatchObject({ state: 'needs_setup' })
    expect(withPrerequisites(capabilities, undefined)).toBe(capabilities)
    expect(
      newSessionExecution({
        gitbutler: undefined,
        worktreesOff: false,
        prerequisites: machinePrerequisiteSnapshot('local', prerequisiteReport()),
      }).capabilities.worktree.state
    ).toBe('needs_setup')
  })
})

describe("a new session's mode in the sidebar", () => {
  test('session choice, then project override, then the machine default', () => {
    expect(newSessionExecution({ gitbutler: undefined, worktreesOff: false }).mode).toBe('worktree')
    expect(newSessionExecution({ gitbutler: undefined, worktreesOff: true }).mode).toBe('local')
    const project = newSessionExecution({
      gitbutler: undefined,
      worktreesOff: false,
      projectOverride: 'local',
    })
    expect([project.mode, project.source, project.projectDefault]).toEqual([
      'local',
      'project',
      'local',
    ])
    const once = newSessionExecution({
      gitbutler: gitbutler({ executionMode: 'local' }),
      worktreesOff: true,
      projectOverride: 'local',
      sessionOverride: 'worktree',
    })
    expect([once.mode, once.source, once.projectDefault, once.machineDefault]).toEqual([
      'worktree',
      'session',
      'local',
      'local',
    ])
  })

  test('GitButler managing the checkout leaves Worktree ready, never Sandbox ready', () => {
    const execution = newSessionExecution({
      gitbutler: gitbutler({ worktrees: false }),
      worktreesOff: true,
    })
    expect(execution.capabilities.local.state).toBe('ready')
    expect(execution.capabilities.worktree.state).toBe('ready')
    expect(modeChoiceNote(execution.capabilities.worktree)).toBe(GITBUTLER_WORKTREE_NOTE)
    expect(execution.capabilities.sandbox.state).toBe('unsupported')
  })

  // adea#327: Local's sessions and panes share one folder; the menu says so on the Local row.
  test('Local warns that its sessions share the folder', () => {
    const execution = newSessionExecution({ gitbutler: undefined, worktreesOff: true })
    expect(modeChoiceNote(execution.capabilities.local)).toBe(
      "Sessions share this folder and see each other's changes."
    )
    expect(modeChoiceNote(execution.capabilities.worktree)).toBeUndefined()
    expect(modeChoiceNote(execution.capabilities.sandbox)).toBeUndefined()
  })

  test("a tab's mode is the recorded one, else its checkout's", () => {
    expect(sessionTabMode('worktree', 'primary')).toBe('worktree')
    expect(sessionTabMode(undefined, 'primary')).toBe('local')
    expect(sessionTabMode(undefined, 'managed')).toBe('worktree')
    expect(sessionTabMode(undefined, undefined)).toBeUndefined()
  })
})

const modeTab = (label: string) => ({
  id: 'leaf-1',
  label,
  status: 'idle' as const,
  execution: { mode: 'worktree' as const, machine: 'This computer', environment: 'fix-x' },
})

describe('the mode mark on a session tab', () => {
  test('reads [mode][harness][title], names the mode for screen readers, and survives a rename', () => {
    expect(
      executionModeText({ mode: 'worktree', machine: 'This computer', environment: 'fix-x' })
    ).toBe('Worktree on This computer · fix-x')
    const host = document.createElement('div')
    document.body.append(host)
    const [label, setLabel] = createSignal('Session')
    dispose = render(
      () => (
        <DevSessionTabs
          projectName="App"
          tabs={[modeTab(label())]}
          activeId="leaf-1"
          onSelect={() => undefined}
          onClose={() => undefined}
        />
      ),
      host
    )
    flush()
    const trigger = host.querySelector('[data-dev-session-tab="leaf-1"]')!
    const order = [
      ...trigger.querySelectorAll(
        '[data-execution-mode], [data-slot="entity-icon-stack"], [data-dev-session-tab-label]'
      ),
    ]
    expect(order[0]!.getAttribute('data-execution-mode')).toBe('worktree')
    expect(order.at(-1)!.hasAttribute('data-dev-session-tab-label')).toBe(true)
    expect(trigger.textContent).toContain('Worktree on This computer · fix-x')
    setLabel('Renamed')
    flush()
    const renamed = host.querySelector('[data-dev-session-tab="leaf-1"]')!
    expect(
      renamed.querySelector('[data-execution-mode]')?.getAttribute('data-execution-mode')
    ).toBe('worktree')
    expect(renamed.textContent).toContain('Renamed')
  })
})

const sandboxReport = (state: PrerequisiteStatus['state']): HostPrerequisiteReport => ({
  ...prerequisiteReport('ready'),
  prerequisites: [
    prerequisiteStatus('git', 'ready', {}),
    prerequisiteStatus(
      'docker-sandboxes',
      state,
      state === 'ready' ? {} : { reason: 'not_installed' }
    ),
  ],
})

describe('Setup and Settings read Sandbox as New session does (adea#336)', () => {
  test("This computer's Sandbox is ready once sbx is, though no provider answered the read", async () => {
    const [local, ssh] = machineTargets({
      ssh: [{ name: 'alpha', state: 'connected' } as never],
    })
    const prefs = localPreferences({ executionMode: null, worktrees: 'auto' })
    const snapshot = await readMachineExecution(local!, {
      local: prefs.local,
      browserPlatform: 'Win32',
    })
    expect(snapshot.capabilities.sandbox.state).toBe('unsupported')
    const shown = withPrerequisites(
      snapshot.capabilities,
      machinePrerequisiteSnapshot('local', sandboxReport('ready'))
    )
    expect(shown.sandbox).toEqual({ mode: 'sandbox', state: 'ready' })
    expect(
      newSessionExecution({
        gitbutler: undefined,
        worktreesOff: false,
        prerequisites: machinePrerequisiteSnapshot('local', sandboxReport('ready')),
      }).capabilities.sandbox
    ).toEqual(shown.sandbox)
    // Saving Sandbox as the default goes through with what the person saw.
    await writeMachineDefault(local!, 'sandbox', { ...snapshot, capabilities: shown }, prefs, {
      writable: true,
    })
    expect(prefs.writes).toEqual([{ executionMode: 'sandbox' }])
    // Missing sbx is setup; another machine is never read from This computer's check.
    expect(
      withPrerequisites(
        snapshot.capabilities,
        machinePrerequisiteSnapshot('local', sandboxReport('missing'))
      ).sandbox.state
    ).toBe('needs_setup')
    const remote = await readMachineExecution(ssh!, { local: prefs.local })
    expect(
      withPrerequisites(
        remote.capabilities,
        machinePrerequisiteSnapshot(ssh!.id, sandboxReport('ready'))
      ).sandbox.state
    ).toBe('unsupported')
  })
})

describe('Locked review in the New session menu (adea#452)', () => {
  test('follows the rule the host applies, with its reason', () => {
    expect(newLockedReview(undefined)).toBeUndefined()
    const missing = newLockedReview(machinePrerequisiteSnapshot('local', prerequisiteReport()))!
    expect(missing.state).toBe('unsupported')
    expect(lockedChoiceDetail(missing)).toBe('Locked review needs Docker Sandboxes.')
    const unqualified = newLockedReview({
      machineId: 'local',
      host: { platform: 'win32', arch: 'x64' },
      observedAt: '2026-12-24T00:00:00.000Z',
      items: [
        {
          id: 'docker-sandboxes',
          label: 'Docker Sandboxes',
          requiredFor: ['sandbox'],
          state: 'ready',
          version: '0.56.0',
          installable: false,
        },
      ],
    })!
    expect(lockedChoiceDetail(unqualified)).toBe(
      'Locked review is not qualified on this computer yet.'
    )
  })

  test('a locked session is marked with a lock and named for it', () => {
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(
      () => <ExecutionModeMark mode="sandbox" machine="This computer" locked tooltip={false} />,
      host
    )
    flush()
    expect(host.querySelector('[data-locked-review]')).not.toBeNull()
    expect(host.querySelector('[data-execution-mode-icon]')).toBeNull()
    expect(host.textContent).toContain('Locked review on This computer')
    expect(executionModeText({ mode: 'sandbox' })).toBe('Sandbox')
  })
})
