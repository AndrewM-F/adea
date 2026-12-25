// Dev view setup (adea#333-#335), driven the way a person uses it over fakes: a fresh setup opens
// at Welcome and every step is saved, so leaving and coming back resumes where it was left; Skip
// and Skip setup record what was skipped for discovery; a machine reached two ways is one machine
// and a resume never lists a device twice; one machine's failed install stays on that machine and
// setup continues with the machine that is ready; a project listed finishes the setup. The DOM is
// registered before the components load because Solid's browser build decides what it is when it
// is imported.
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type {
  DevCommand,
  GitButlerState,
  HostPrerequisiteReport,
  PrerequisiteStatus,
} from '@adea-ai/types/dev-runtime'
import type { MachineTarget } from '@adea-ai/dev-view/machine-execution'

GlobalRegistrator.register()

const { recordedTitles, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const model = await import('../../src/dev-onboarding/model')
const { noteDevProjects } = await import('../../src/dev-onboarding/progress')
const { DevOnboarding } = await import('../../src/dev-onboarding/dev-onboarding')
const { MachinesStage } = await import('../../src/dev-onboarding/machines-stage')
const { ExecutionStage, executionReadiness, modeChoices } =
  await import('../../src/dev-onboarding/execution-stage')
const { AgentsStage, agentStatus, bulkInstallable, needsCheck } =
  await import('../../src/dev-onboarding/agents-stage')
const { addProjectAdapter, firstProjectCaption } =
  await import('../../src/dev-onboarding/first-project')
const { createPrerequisiteFleet } = await import('@adea-ai/dev-view/prerequisites')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function memoryStorage(initial?: unknown) {
  const values = new Map<string, string>()
  if (initial !== undefined) values.set(model.DEV_ONBOARDING_STORAGE_KEY, JSON.stringify(initial))
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    saved: () => model.parseDevOnboarding(values.get(model.DEV_ONBOARDING_STORAGE_KEY)),
  }
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`never saw ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
    flush()
  }
}

function mount(element: () => ReturnType<typeof DevOnboarding>) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(element, container))
  flush()
  return container
}

const button = (container: HTMLElement, name: string) =>
  [...container.querySelectorAll('button')].find(
    (candidate) => candidate.textContent?.trim() === name
  )
const click = (container: HTMLElement, name: string) => {
  const found = button(container, name)
  if (!found) throw new Error(`no ${name} button in: ${container.textContent}`)
  found.click()
  flush()
}

const target = (id: MachineTarget['id'], extra: Partial<MachineTarget> = {}): MachineTarget => ({
  id,
  aliases: [id],
  title: id === 'local' ? 'This computer' : id.split(':')[1]!,
  kind: id === 'local' ? 'this-computer' : 'server',
  descriptor: null,
  reach: id === 'local' ? 'here' : 'reachable',
  off: false,
  ...extra,
})

const localPrefs = () => {
  const writes: unknown[] = []
  return {
    writes,
    local: {
      read: async () => ({ executionMode: null, worktrees: 'auto' as const }),
      write: async (patch: unknown) => {
        writes.push(patch)
        return patch
      },
    },
  }
}

const devbox = (reach: MachineTarget['reach']) =>
  [{ id: 'ssh:devbox', title: 'devbox', kind: 'server', off: false, reach }] as never

describe('setup progress (model)', () => {
  test('anything unreadable is a fresh setup', () => {
    expect(model.parseDevOnboarding('{nope')).toEqual(model.initialDevOnboarding)
    expect(model.parseDevOnboarding(JSON.stringify({ version: 9 }))).toEqual(
      model.initialDevOnboarding
    )
    const parsed = model.parseDevOnboarding(
      JSON.stringify({
        version: 1,
        status: 'in_progress',
        stage: 'agents',
        done: ['welcome', 'bogus'],
        machines: ['local', 'local', 'not a host', 'ssh:devbox'],
        execution: { mode: 'worktree', overrides: { 'ssh:devbox': 'local', x: 'sandbox' } },
      })
    )
    expect(parsed.stage).toBe('agents')
    expect(parsed.done).toEqual(['welcome'])
    expect(parsed.machines).toEqual(['local', 'ssh:devbox'])
    expect(parsed.execution).toEqual({ mode: 'worktree', overrides: { 'ssh:devbox': 'local' } })
  })

  test('skip records the stage for discovery; doing it later clears the skip', () => {
    let state = model.openDevOnboarding(model.initialDevOnboarding)
    state = model.advanceDevOnboarding(state, 'done')
    expect(state.stage).toBe('machines')
    state = model.advanceDevOnboarding(state, 'skipped')
    expect(state.stage).toBe('execution')
    expect(state.skipped).toEqual(['machines'])
    state = model.backDevOnboarding(state)
    state = model.advanceDevOnboarding(state, 'done')
    expect(state.skipped).toEqual([])
    state = model.advanceDevOnboarding(state, 'skipped')
    state = model.advanceDevOnboarding(state, 'skipped')
    expect(model.discoveryTips(state).map((tip) => tip.stage)).toEqual(['execution', 'agents'])
    expect(model.discoveryText(state)).toContain('Settings › Machines › Harnesses')
  })

  test('a machine being picked keeps the focus when the machines are read again', () => {
    const [targets, setTargets] = createSignal<readonly MachineTarget[]>(devbox('connecting'))
    const host = document.body.appendChild(document.createElement('div'))
    disposers.push(
      render(() => <MachinesStage targets={targets()} selected={[]} onChange={() => {}} />, host)
    )
    flush()
    const box = host.querySelector<HTMLElement>('[data-machine-id] input')!
    box.focus()
    setTargets(devbox('reachable'))
    flush()
    expect(host.querySelector('[data-machine-reach="reachable"]')).not.toBeNull()
    expect(host.querySelector('[data-machine-id] input') === box).toBe(true)
    expect(document.activeElement === box).toBe(true)
  })

  test('a machine reached two ways resolves to one entry, This computer first', () => {
    const known = [
      target('local'),
      { ...target('direct:box'), aliases: ['direct:box', 'ssh:box'] },
      target('ssh:devbox'),
    ]
    expect(
      model.resolveSetupMachines(
        ['ssh:box', 'direct:box', 'ssh:gone', 'local', 'ssh:devbox', 'ssh:devbox'],
        known
      )
    ).toEqual(['local', 'direct:box', 'ssh:devbox'])
    expect(model.resolveSetupMachines(['ssh:gone'], known)).toEqual(['local'])
  })

  test('This computer can be left out only while another machine is in', () => {
    expect(model.toggleSetupMachine(['local'], 'local')).toEqual(['local'])
    const both = model.toggleSetupMachine(['local'], 'ssh:devbox')
    expect(both).toEqual(['local', 'ssh:devbox'])
    expect(model.toggleSetupMachine(both, 'local')).toEqual(['ssh:devbox'])
    expect(model.toggleSetupMachine(['ssh:devbox'], 'local')).toEqual(['local', 'ssh:devbox'])
  })

  test('setup continues once one machine is ready', () => {
    expect(model.canContinueWith(['offline', 'needs_setup'])).toBe(false)
    expect(model.canContinueWith(['offline', 'ready'])).toBe(true)
  })
})

describe('a project listed finishes the setup', () => {
  test('someone who already has projects never sees it', () => {
    const storage = memoryStorage()
    noteDevProjects(2, storage)
    expect(storage.saved().status).toBe('completed')
    expect(model.showsDevOnboarding(storage.saved())).toBe(false)
  })

  test('a setup waiting on its project picker finishes; a dismissed one stays dismissed', () => {
    const waiting = memoryStorage({
      ...model.initialDevOnboarding,
      status: 'opening_project',
      stage: 'project',
    })
    noteDevProjects(0, waiting)
    expect(waiting.saved().status).toBe('opening_project')
    noteDevProjects(1, waiting)
    expect(waiting.saved().status).toBe('completed')
    expect(waiting.saved().done).toContain('project')

    const dismissed = memoryStorage({ ...model.initialDevOnboarding, status: 'dismissed' })
    noteDevProjects(1, dismissed)
    expect(dismissed.saved().status).toBe('dismissed')
  })
})

function setup(
  storage: ReturnType<typeof memoryStorage>,
  extra: {
    opened?: string[]
    gitbutler?: GitButlerState
    harnesses?: Parameters<typeof DevOnboarding>[0]['harnesses']
  } = {}
) {
  const { local } = localPrefs()
  const opened = extra.opened ?? []
  const gitbutler = extra.gitbutler
  return mount(() => (
    <DevOnboarding
      local={local}
      storage={storage}
      fallback={<p data-fallback>Add a project</p>}
      firstProject={addProjectAdapter({ onAddProject: () => opened.push('picker') })}
      listTargets={async () => [target('local'), target('ssh:devbox')]}
      prerequisites={createPrerequisiteFleet({ port: () => undefined })}
      {...(gitbutler ? { gitbutlerStatus: async () => gitbutler } : {})}
      {...(extra.harnesses ? { harnesses: extra.harnesses } : {})}
    />
  ))
}

/** This computer without GitButler, never asked about it. */
const noGitButler: GitButlerState = {
  gitbutler: { state: 'missing' },
  testedVersion: '0.23.2',
  downloadMb: 60,
  install: { state: 'idle' },
  worktrees: true,
  worktreesLocked: false,
  consent: 'pending',
  sessionBranches: [],
}

describe('the setup screen', () => {
  test('opens at Welcome, saves each step and resumes where it was left', async () => {
    const storage = memoryStorage()
    let container = setup(storage)
    expect(container.textContent).toContain('Welcome to Dev view')
    expect(storage.saved().status).toBe('in_progress')
    click(container, 'Get started')
    expect(container.textContent).toContain('Where do you want to work?')
    await waitFor(() => container.querySelectorAll('[data-machine-id]').length === 2, 'machines')
    expect(storage.saved().stage).toBe('machines')

    // Leave and come back: the same stage, This computer still the only machine chosen.
    for (const dispose of disposers.splice(0)) dispose()
    container = setup(storage)
    expect(container.textContent).toContain('Where do you want to work?')
    await waitFor(() => container.querySelectorAll('[data-machine-id]').length === 2, 'machines')
    const boxes = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    expect(boxes.map((box) => box.checked)).toEqual([true, false])
  })

  test('the keyboard stays in the setup from one stage to the next', () => {
    const container = setup(memoryStorage())
    // The step's title takes the focus, so that a screen reader reads the new step.
    const title = () => container.querySelector('#dev-onboarding-title')
    // Opening the Dev view never takes the focus from where the person is.
    expect(document.activeElement).not.toBe(title())
    button(container, 'Get started')!.focus()
    click(container, 'Get started')
    expect(document.activeElement).toBe(title())
    button(container, 'Back')!.focus()
    click(container, 'Back')
    expect(document.activeElement).toBe(title())
  })

  test('a stored machine listed under two ids is shown and kept once', async () => {
    const storage = memoryStorage({
      ...model.initialDevOnboarding,
      status: 'in_progress',
      stage: 'machines',
      machines: ['local', 'ssh:box', 'direct:box', 'direct:box'],
    })
    const { local } = localPrefs()
    const container = mount(() => (
      <DevOnboarding
        local={local}
        storage={storage}
        fallback={<p />}
        firstProject={addProjectAdapter({ onAddProject: () => undefined })}
        listTargets={async () => [
          target('local'),
          { ...target('direct:box'), aliases: ['direct:box', 'ssh:box'] },
        ]}
        prerequisites={createPrerequisiteFleet({ port: () => undefined })}
      />
    ))
    await waitFor(() => container.querySelectorAll('[data-machine-id]').length === 2, 'machines')
    expect(
      [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].every(
        (box) => box.checked
      )
    ).toBe(true)
    click(container, 'Continue')
    expect(storage.saved().machines).toEqual(['local', 'direct:box'])
  })

  test('a machine keeps its checkbox, and the focus on it, as the list is read again', async () => {
    // The poll runs when the test says so.
    let poll: (() => void) | undefined
    const realSetInterval = globalThis.setInterval
    const interval = spyOn(globalThis, 'setInterval').mockImplementation(((
      run: () => void,
      ms: number
    ) => {
      if (ms !== 4_000) return realSetInterval(run, ms)
      poll = run
      return 0
    }) as never)
    try {
      let reads = 0
      const { local } = localPrefs()
      const container = mount(() => (
        <DevOnboarding
          local={local}
          storage={memoryStorage({
            ...model.initialDevOnboarding,
            status: 'in_progress',
            stage: 'machines',
          })}
          fallback={<p />}
          firstProject={addProjectAdapter({ onAddProject: () => undefined })}
          listTargets={async () => {
            reads += 1
            return [
              target('local'),
              { ...target('ssh:devbox'), reach: reads > 1 ? 'unreachable' : 'reachable' },
            ]
          }}
          prerequisites={createPrerequisiteFleet({ port: () => undefined })}
        />
      ))
      const row = () => container.querySelectorAll<HTMLElement>('[data-machine-id]')[1]
      await waitFor(() => row() !== undefined, 'machines')
      const box = row()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!
      box.focus()
      poll!()
      await waitFor(() => row()?.textContent?.includes('Offline') === true, 'the second read')
      expect(document.activeElement).toBe(box)
    } finally {
      interval.mockRestore()
    }
  })

  test('a reload on How or Agents checks every chosen machine, not only this computer', async () => {
    const left = { ...model.initialDevOnboarding, status: 'in_progress' as const }
    const how = setup(
      memoryStorage({ ...left, stage: 'execution', machines: ['local', 'ssh:devbox'] })
    )
    const readiness = () =>
      [...how.querySelectorAll<HTMLElement>('[data-execution-machine]')].map(
        (row) => `${row.dataset.executionMachine} ${row.dataset.readiness}`
      )
    await waitFor(() => readiness().length === 2, 'both machines')
    await waitFor(() => !readiness().join().includes('checking'), `an answer in ${readiness()}`)
    expect(readiness()).toEqual(['local ready', 'ssh:devbox ready'])

    // This computer left out: its agents are not the ones to show.
    const loaded: string[] = []
    const view = { target: { kind: 'unavailable', message: 'Offline.' } }
    const harnesses = {
      load: async (id: string) => void loaded.push(id),
      select: () => undefined,
      view: () => view,
      viewFor: () => view,
    }
    const agents = setup(memoryStorage({ ...left, stage: 'agents', machines: ['ssh:devbox'] }), {
      harnesses: harnesses as never,
    })
    const panel = () => agents.querySelector<HTMLElement>('[data-machine-harnesses]')
    await waitFor(() => panel() !== null, 'the agents')
    expect(panel()!.dataset.machineHarnesses).toBe('ssh:devbox')
    expect(loaded).toEqual(['ssh:devbox'])
  })

  test('Skip setup shows Dev view as it was, and Resume setup comes back', () => {
    const storage = memoryStorage()
    const container = setup(storage)
    click(container, 'Skip setup')
    expect(container.querySelector('[data-fallback]')).not.toBeNull()
    expect(storage.saved().status).toBe('dismissed')
    click(container, 'Resume setup')
    expect(container.textContent).toContain('Welcome to Dev view')
  })

  test('focus follows the setup when the button just pressed goes away', () => {
    const container = setup(memoryStorage())
    // Showing up takes no focus: Dev view opens with the person elsewhere.
    expect(document.activeElement).toBe(document.body)
    const press = (name: string) => {
      button(container, name)!.focus()
      click(container, name)
    }
    const title = () => container.querySelector<HTMLElement>('#dev-onboarding-title')
    press('Get started')
    expect(title()?.textContent).toBe('Where do you want to work?')
    expect(document.activeElement).toBe(title())
    press('Back')
    expect(title()?.textContent).toBe('Welcome to Dev view')
    expect(document.activeElement).toBe(title())
    press('Skip setup')
    expect(document.activeElement).toBe(container.querySelector('[data-dev-onboarding="finished"]'))
    press('Resume setup')
    expect(document.activeElement).toBe(title())
  })

  test('the last stage opens the add-project picker; a project listed then finishes', () => {
    const storage = memoryStorage({
      ...model.initialDevOnboarding,
      status: 'in_progress',
      stage: 'project',
      execution: { mode: 'local', overrides: {} },
    })
    const opened: string[] = []
    const container = setup(storage, { opened })
    expect(container.textContent).toContain(
      'Your default agent opens in it, or a terminal if none is installed.'
    )
    expect(container.textContent).not.toContain('GitButler')
    click(container, 'Choose a folder')
    expect(opened).toEqual(['picker'])
    expect(storage.saved().status).toBe('opening_project')
    noteDevProjects(1, storage)
    expect(storage.saved().status).toBe('completed')
  })

  // #348 Q01: with no GitButler the stage said "a terminal opens", but Codex (the default agent)
  // opened, and then the GitButler install offer.
  test('the last stage says the default agent opens, then names the GitButler offer', async () => {
    const storage = memoryStorage({
      ...model.initialDevOnboarding,
      status: 'in_progress',
      stage: 'project',
      execution: { mode: 'local', overrides: {} },
    })
    const container = setup(storage, { gitbutler: noGitButler })
    const caption = () =>
      container.querySelector('[data-onboarding-project-caption]')?.textContent ?? ''
    await waitFor(() => caption().includes('GitButler'), 'the GitButler offer named')
    expect(caption()).toBe(
      'Your default agent opens in it, or a terminal if none is installed. ADEA then offers to install GitButler.'
    )
    expect(caption()).not.toContain(String.fromCharCode(0x2014))
  })

  test('the GitButler offer is named only where Dev view makes it', () => {
    const opens = 'Your default agent opens in it, or a terminal if none is installed.'
    const offer = `${opens} ADEA then offers to install GitButler.`
    expect(firstProjectCaption('local', noGitButler)).toBe(offer)
    expect(firstProjectCaption('local', undefined)).toBe(opens)
    // Answered before, installed, or not available (Windows): no offer.
    expect(firstProjectCaption('local', { ...noGitButler, consent: 'skipped' })).toBe(opens)
    expect(firstProjectCaption('local', { ...noGitButler, consent: 'accepted' })).toBe(opens)
    expect(
      firstProjectCaption('local', {
        ...noGitButler,
        gitbutler: { state: 'unavailable', reason: 'unsupported_platform' },
      })
    ).toBe(opens)
    // An SSH machine's project never gets This computer's offer.
    expect(firstProjectCaption('ssh:devbox', noGitButler)).toBe(opens)
  })

  test('Skip on the last stage finishes the setup with the empty Dev view', () => {
    const storage = memoryStorage({
      ...model.initialDevOnboarding,
      status: 'in_progress',
      stage: 'project',
    })
    const container = setup(storage)
    click(container, 'Skip')
    expect(storage.saved().status).toBe('completed')
    expect(storage.saved().skipped).toContain('project')
    expect(container.querySelector('[data-fallback]')).not.toBeNull()
  })
})

const status = (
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

const report = (git: PrerequisiteStatus['state']): HostPrerequisiteReport => ({
  host: { platform: 'darwin', arch: 'arm64' },
  observedAt: '2026-12-07T00:00:00.000Z',
  prerequisites: [
    status('git', git, git === 'ready' ? {} : { reason: 'not_installed' }),
    status('gitbutler', 'ready'),
    status('docker-sandboxes', 'missing', { reason: 'not_installed' }),
  ],
  modes: [],
})

describe('How do you want to work? (per-machine failures)', () => {
  test('a mode a machine cannot run says why', () => {
    expect(executionReadiness({ off: true }, undefined)).toBe('offline')
    expect(executionReadiness({ off: false }, undefined)).toBe('checking')
    expect(
      executionReadiness(
        { off: false },
        { mode: 'sandbox', state: 'unsupported', reason: 'provider_unavailable', hint: 'x' }
      )
    ).toBe('unsupported')
  })

  test('Windows recommends Worktree and never pairs Local with GitButler (adea#336)', () => {
    const windows = modeChoices('win32')
    expect(windows.find((choice) => choice.recommended)?.mode).toBe('worktree')
    expect(windows.find((choice) => choice.mode === 'local')?.pairs).toBe('With Git')
    expect(windows.some((choice) => choice.pairs.includes('GitButler'))).toBe(false)
    for (const platform of ['darwin', 'linux', ''])
      expect(modeChoices(platform).find((choice) => choice.recommended)?.mode).toBe('local')
  })

  // #348 Q01: with no GitButler installed, Local is plain git in your folder.
  test('Local pairs with GitButler only where GitButler is installed', () => {
    for (const platform of ['darwin', 'linux']) {
      expect(modeChoices(platform, true).find((choice) => choice.mode === 'local')?.pairs).toBe(
        'With GitButler'
      )
      const without = modeChoices(platform, false)
      expect(without.find((choice) => choice.mode === 'local')?.pairs).toBe('With Git')
      expect(without.some((choice) => choice.pairs.includes('GitButler'))).toBe(false)
      expect(without.find((choice) => choice.recommended)?.mode).toBe('local')
    }
  })

  // ADEA does not run on a machine added over SSH, so it cannot answer for its prerequisites.
  test('an SSH machine is not asked for its prerequisites', async () => {
    const asked: string[] = []
    const fleet = createPrerequisiteFleet({
      port: (machineId) => {
        asked.push(machineId)
        return undefined
      },
    })
    const { local } = localPrefs()
    const container = mount(() => (
      <ExecutionStage
        targets={[target('local'), target('ssh:devbox')]}
        local={local}
        fleet={fleet}
        mode="local"
        overrides={{}}
        onChange={() => undefined}
        onDone={() => undefined}
        onSkip={() => undefined}
        onBack={() => undefined}
      />
    ))
    const row = (id: string) =>
      container.querySelector<HTMLElement>(`[data-execution-machine="${id}"]`)
    await waitFor(() => row('ssh:devbox')?.dataset.readiness === 'ready', 'the SSH machine is read')
    expect(asked).toEqual(['local'])
  })

  // A setup resumed at this stage mounts it before the machine list is in.
  test('a machine that arrives after the stage opened is read too', async () => {
    const reads: string[] = []
    const fleet = createPrerequisiteFleet({
      port: (machineId) => ({
        status: async () => {
          reads.push(machineId)
          return report('ready')
        },
        install: async () => report('ready'),
        cancel: async () => report('ready'),
        defer: async () => report('ready'),
      }),
    })
    const [targets, setTargets] = createSignal<readonly MachineTarget[]>([target('local')])
    const container = mount(() => (
      <ExecutionStage
        targets={targets()}
        local={localPrefs().local}
        fleet={fleet}
        mode="local"
        overrides={{}}
        onChange={() => undefined}
        onDone={() => undefined}
        onSkip={() => undefined}
        onBack={() => undefined}
      />
    ))
    const readiness = (id: string) =>
      container.querySelector<HTMLElement>(`[data-execution-machine="${id}"]`)?.dataset.readiness
    await waitFor(() => readiness('local') === 'ready', 'this computer read')
    setTargets([target('local'), target('direct:box', { directId: 'box' })])
    await waitFor(() => readiness('direct:box') === 'ready', 'the late machine read')
    expect(reads).toEqual(['local', 'direct:box'])
  })

  test('one machine failing its install keeps its retry; setup continues with the other', async () => {
    let localGit: PrerequisiteStatus['state'] = 'missing'
    let localInstalls = 0
    const calls: string[] = []
    const fleet = createPrerequisiteFleet({
      port: (machineId) =>
        machineId === 'local'
          ? {
              status: async () => report(localGit),
              install: async () => {
                localInstalls += 1
                calls.push('install:local')
                if (localInstalls === 1) throw new Error('The download failed.')
                localGit = 'ready'
                return report(localGit)
              },
              cancel: async () => report(localGit),
              defer: async () => report(localGit),
            }
          : {
              status: async () => report('ready'),
              install: async () => {
                calls.push('install:box')
                return report('ready')
              },
              cancel: async () => report('ready'),
              defer: async () => report('ready'),
            },
    })
    const commands: DevCommand[] = []
    const runtime = {
      state: () => ({ status: 'ready' }),
      preferenceScope: () => ({
        accountId: '00000000-0000-4000-8000-000000000001',
        workspaceId: '00000000-0000-4000-8000-000000000002',
        runtimeNodeId: '00000000-0000-4000-8000-000000000003',
      }),
      execute: async (command: DevCommand) => {
        commands.push(command)
        return { ok: true, value: {} }
      },
    } as never
    const { local, writes } = localPrefs()
    const done: string[] = []
    const container = mount(() => (
      <ExecutionStage
        targets={[target('local'), target('direct:box', { directId: 'box' })]}
        runtime={runtime}
        local={local}
        fleet={fleet}
        mode="worktree"
        overrides={{ 'direct:box': 'local' }}
        onChange={() => undefined}
        onDone={() => done.push('done')}
        onSkip={() => undefined}
        onBack={() => undefined}
      />
    ))
    const row = (id: string) =>
      container.querySelector<HTMLElement>(`[data-execution-machine="${id}"]`)!
    await waitFor(
      () =>
        row('local')?.dataset.readiness === 'needs_setup' &&
        row('direct:box')?.dataset.readiness === 'ready',
      'both machines read'
    )
    // Approved installs run per machine; This computer's fails, and a toast names it.
    const install = button(container, "Install what's needed")!
    install.focus()
    click(container, "Install what's needed")
    // The browser drops focus from a control as it is disabled; happy-dom leaves it.
    install.blur()
    await waitFor(() => recordedTitles().includes('Setup did not finish on This computer.'), 'fail')
    expect(document.activeElement).toBe(install)
    expect(calls).toEqual(['install:local'])
    expect(row('direct:box').dataset.readiness).toBe('ready')
    // Continue works with the one ready machine.
    expect(button(container, 'Continue')?.disabled).toBe(false)
    // Retry on that machine only, from its own list.
    const retry = row('local').querySelector<HTMLButtonElement>(
      '[data-prerequisite-action="retry"], [data-prerequisite-action="install"]'
    )
    expect(retry).not.toBeNull()
    retry!.click()
    await waitFor(() => row('local').dataset.readiness === 'ready', 'retried install')
    expect(localInstalls).toBe(2)

    click(container, 'Continue')
    await waitFor(() => done.length === 1, 'continue')
    expect(writes).toEqual([{ executionMode: 'worktree', worktrees: 'on' }])
    expect(commands.some((command) => command.operation === 'dev.machine.describe')).toBe(true)
  })
})

const view = (machineId: string, entries: unknown[], access: 'full' | 'view' = 'full') => ({
  machineId,
  loading: false,
  scanning: false,
  target: { kind: 'ready', machineId, scope: {}, local: machineId === 'local', access },
  inventory: { machineId, host: { scanned: true, entries } },
})
const claude = (state: string) => ({
  harnessId: 'claude-code',
  displayName: 'Claude Code',
  state,
  install: 'one_click',
})

describe('Which agents do you use?', () => {
  test('each machine has its own status; an unreachable one says so', () => {
    const views: Record<string, unknown> = {
      local: view('local', [claude('installed')]),
      'ssh:devbox': {
        machineId: 'ssh:devbox',
        loading: false,
        scanning: false,
        target: { kind: 'unavailable', machineId: 'ssh:devbox', reason: 'ssh', message: 'x' },
      },
    }
    const controller = { viewFor: (id: string) => views[id] } as never
    expect(agentStatus(controller, 'local')).toEqual({ label: '1 installed', tone: 'success' })
    expect(agentStatus(controller, 'ssh:devbox').label).toBe('Not reachable')
  })

  test('an install found on disk but never run is checked when the step shows, never Unhealthy', () => {
    // omarchy device run, Dec 18: harnesses read "Unhealthy" until Rescan while the runtime said
    // "installation has not been checked yet". The step runs the check itself and reads Checking.
    const unchecked = { ...claude('installed'), unchecked: true }
    const views: Record<string, unknown> = {
      local: view('local', [unchecked]),
      'direct:a': view('direct:a', [claude('installed')]),
      'direct:b': view('direct:b', [unchecked], 'view'),
      'direct:c': { ...view('direct:c', [unchecked]), scanning: true },
    }
    const controller = { viewFor: (id: string) => views[id] } as never
    expect(needsCheck(controller, 'local')).toBe(true)
    expect(needsCheck(controller, 'direct:a')).toBe(false)
    // A machine the person may only view is never run from here.
    expect(needsCheck(controller, 'direct:b')).toBe(false)
    expect(agentStatus(controller, 'direct:c')).toEqual({ label: 'Checking', tone: 'pending' })
  })

  test('a harness missing on several writable machines installs on all of them', () => {
    const views: Record<string, unknown> = {
      local: view('local', [claude('available')]),
      'direct:a': view('direct:a', [claude('available')]),
      'direct:b': view('direct:b', [claude('available')], 'view'),
    }
    const controller = { viewFor: (id: string) => views[id] } as never
    expect(bulkInstallable(controller, ['local', 'direct:a', 'direct:b'])).toEqual([
      { harnessId: 'claude-code', name: 'Claude Code', machines: ['local', 'direct:a'] },
    ])
  })
})

const both = (entries: unknown[]) => ({
  local: view('local', entries),
  'direct:a': view('direct:a', entries),
})

describe('focus among the agents to install', () => {
  test('goes to the next one as an install lands, then to Continue', async () => {
    const codex = { ...claude('available'), harnessId: 'codex', displayName: 'Codex' }
    const [views, setViews] = createSignal<Record<string, unknown>>(
      both([claude('available'), codex])
    )
    const controller = {
      view: () => views().local,
      viewFor: (id: string) => views()[id],
      installer: () => undefined,
      load: async () => undefined,
      select: () => undefined,
      install: async () => undefined,
    } as never
    const container = mount(() => (
      <AgentsStage
        targets={[target('local'), target('direct:a')]}
        controller={controller}
        onDone={() => undefined}
        onSkip={() => undefined}
        onBack={() => undefined}
      />
    ))
    const press = (name: string) => {
      button(container, name)!.focus()
      click(container, name)
    }
    press('Install Claude Code on all')
    setViews(both([claude('installed'), codex]))
    flush()
    expect(button(container, 'Install Claude Code on all')).toBeUndefined()
    expect(document.activeElement).toBe(button(container, 'Install Codex on all')!)
    press('Install Codex on all')
    setViews(both([claude('installed'), { ...codex, state: 'installed' }]))
    flush()
    expect(document.activeElement).toBe(button(container, 'Continue')!)
  })
})

describe('the first project adapter (#326)', () => {
  test('This computer opens the picker; an SSH machine opens its folder step', () => {
    const opened: (string | undefined)[] = []
    const adapter = addProjectAdapter({ onAddProject: (machine) => opened.push(machine) })
    expect(adapter.supports('local')).toBe(true)
    expect(adapter.supports('ssh:dev%20box')).toBe(true)
    expect(adapter.supports('direct:abc')).toBe(false)
    adapter.open('local')
    adapter.open('ssh:dev%20box')
    adapter.open('direct:abc')
    expect(opened).toEqual([undefined, 'dev box'])
  })
})
