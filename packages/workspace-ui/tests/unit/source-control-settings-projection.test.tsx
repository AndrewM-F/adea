// Settings › Source control projection/cache bounds: a 1024-branch runtime state poll with the
// same visible status must not read or re-render that state, the folder select reuses its fixed
// option nodes when a location is saved, and the worktree shortcut scan is reused warm.
import { afterAll, afterEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { GitButlerState } from '@adea-ai/types/dev-runtime'
import { platformModifierKey } from '@adea-ai/ui/components/ui/kbd'

GlobalRegistrator.register({ url: 'http://localhost/' })

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { SourceControlSettings, WorktreeFolderSetting } =
  await import('../../src/source-control-settings')
const {
  projectSourceControlView,
  projectWorktreeFolder,
  sameSourceControlView,
  worktreeShortcutKeys,
} = await import('../../src/source-control-settings-model')
const { clearRecordedToasts } = await import('./toast-recorder')

type SourceControlGitButler = import('../../src/source-control-settings').SourceControlGitButler

afterEach(() => {
  clearRecordedToasts()
  document.body.innerHTML = ''
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const branches = (seed: number) =>
  Array.from({ length: 1024 }, (_, index) => ({
    sessionId: `session-${seed}-${String(index).padStart(4, '0')}`,
    branch: `adea/session-${seed}-${index}`,
  }))

const installedState = (seed = 0): GitButlerState => ({
  gitbutler: {
    state: 'installed',
    version: '0.23.2',
    path: '/Applications/GitButler.app/Contents/MacOS/but',
    channel: 'app',
    supported: true,
  },
  testedVersion: '0.23.2',
  downloadMb: 48,
  install: { state: 'idle' },
  worktrees: false,
  worktreesLocked: false,
  consent: 'accepted',
  metrics: 'off',
  sessionBranches: branches(seed),
})

const missingState = (seed = 0): GitButlerState => ({
  ...installedState(seed),
  gitbutler: { state: 'missing' },
  worktrees: true,
  metrics: undefined,
})

function fakeGitButler(
  status: () => Promise<GitButlerState>,
  calls: string[] = []
): SourceControlGitButler {
  return {
    status,
    async install() {
      calls.push('install')
      return status()
    },
    async cancelInstall() {
      calls.push('cancelInstall')
      return status()
    },
    async openApp() {
      calls.push('openApp')
      return status()
    },
    async setMetrics(choice) {
      calls.push(`metrics:${choice}`)
      return status()
    },
    async authorizeWorktreeFolder(path) {
      calls.push(`authorize:${path}`)
      return path
    },
  }
}

const micro = async () => {
  for (let index = 0; index < 6; index += 1) await Promise.resolve()
  flush()
}

const disposers: Array<() => void> = []
const mount = (element: () => ReturnType<typeof SourceControlSettings>) => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(element, container))
  return container
}
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
})

type Counters = Record<string, number>

const isShortcutList = (list: unknown[]) =>
  list.length > 0 &&
  typeof list[0] === 'object' &&
  list[0] !== null &&
  'scope' in (list[0] as object) &&
  'defaultChord' in (list[0] as object)
const isShortcutRows = (list: unknown[]) =>
  list.length > 0 &&
  typeof list[0] === 'object' &&
  list[0] !== null &&
  'id' in (list[0] as object) &&
  Array.isArray((list[0] as { keys?: unknown }).keys) &&
  Array.isArray((list[0] as { conflicts?: unknown }).conflicts)
const isLocationPair = (list: unknown[]) =>
  list.length === 2 && list[0] === 'project' && list[1] === 'home'
const classify = (list: unknown[]) =>
  isShortcutList(list)
    ? 'shortcutList'
    : isShortcutRows(list)
      ? 'shortcutRows'
      : isLocationPair(list)
        ? 'locationPair'
        : undefined

function instrumentArrays() {
  const counters: Counters = {}
  const saved = new Map<string, unknown>()
  for (const name of ['filter', 'map'] as const) {
    const original = Array.prototype[name] as (...args: unknown[]) => unknown
    saved.set(name, original)
    // oxlint-disable-next-line no-extend-native
    Array.prototype[name] = function (this: unknown[], ...args: unknown[]) {
      const kind = classify(this)
      if (!kind) return original.apply(this, args)
      counters[`${kind}.${name}Calls`] = (counters[`${kind}.${name}Calls`] ?? 0) + 1
      if (typeof args[0] === 'function') {
        const callback = args[0] as (...values: unknown[]) => unknown
        let visits = 0
        args[0] = function (this: unknown, ...values: unknown[]) {
          visits += 1
          return callback.apply(this, values)
        }
        const result = original.apply(this, args)
        counters[`${kind}.${name}Operands`] = (counters[`${kind}.${name}Operands`] ?? 0) + visits
        return result
      }
      counters[`${kind}.${name}Operands`] = (counters[`${kind}.${name}Operands`] ?? 0) + this.length
      return original.apply(this, args)
    } as (typeof Array.prototype)[typeof name]
  }
  return {
    counters,
    reset() {
      for (const key of Object.keys(counters)) delete counters[key]
    },
    restore() {
      for (const name of ['filter', 'map'] as const) {
        // oxlint-disable-next-line no-extend-native
        Array.prototype[name] = saved.get(name) as (typeof Array.prototype)[typeof name]
      }
    },
  }
}

const keys = (container: HTMLElement) =>
  [...container.querySelectorAll('[data-slot="kbd-group"] [data-slot="kbd"]')].map(
    (cap) => cap.textContent
  )

const optionNodes = (container: HTMLElement) =>
  new Map(
    [...container.querySelectorAll('option')].map((option) => [
      (option as HTMLOptionElement).value,
      option,
    ])
  )

describe('source control settings projections', () => {
  test('the projected view matches the panel values and compares every displayed field', () => {
    const installed = installedState(1)
    expect(projectSourceControlView(installed, null, 'auto')).toEqual({
      gitbutlerState: 'installed',
      installedVersion: '0.23.2',
      installedPath: '/Applications/GitButler.app/Contents/MacOS/but',
      installedSupported: true,
      installState: 'idle',
      installPercent: 0,
      installFailed: false,
      installFailedMessage: undefined,
      metricsPending: false,
      worktreesOn: false,
      modeLabel: 'Local',
    })
    const missing = missingState(2)
    expect(projectSourceControlView(missing, 'worktree', 'off')).toMatchObject({
      gitbutlerState: 'missing',
      installedVersion: '',
      worktreesOn: true,
      modeLabel: 'Worktree',
    })
    const installing = {
      ...missing,
      install: { state: 'installing', phase: 'downloading', percent: 40 },
    } as const
    expect(projectSourceControlView(installing, null, 'on')).toMatchObject({
      installState: 'installing',
      installPercent: 40,
      worktreesOn: true,
      modeLabel: 'Worktree',
    })
    const failed = {
      ...missing,
      install: { state: 'failed', message: 'The download was interrupted.' },
    } as const
    expect(projectSourceControlView(failed, null, 'off')).toMatchObject({
      installState: 'failed',
      installFailed: true,
      installFailedMessage: 'The download was interrupted.',
      worktreesOn: false,
    })

    const base = projectSourceControlView({ ...installed, metrics: 'pending' }, null, 'auto')
    const sameVisible = projectSourceControlView(
      {
        ...installed,
        testedVersion: '9.9.9',
        downloadMb: 999,
        worktreesLocked: true,
        consent: 'skipped',
        metrics: 'pending',
        gitbutler: {
          ...installed.gitbutler,
          channel: 'brew',
        },
        sessionBranches: branches(99),
      },
      null,
      'auto'
    )
    expect(sameSourceControlView(base, sameVisible)).toBe(true)

    const changed: Array<
      [
        string,
        Parameters<typeof projectSourceControlView>,
        Parameters<typeof projectSourceControlView>,
      ]
    > = [
      [
        'gitbutler state',
        [{ ...installed, gitbutler: { state: 'missing' } }, null, 'auto'],
        [{ ...installed }, null, 'auto'],
      ],
      [
        'version',
        [{ ...installed, gitbutler: { ...installed.gitbutler, version: '0.23.3' } }, null, 'auto'],
        [{ ...installed }, null, 'auto'],
      ],
      [
        'path',
        [{ ...installed, gitbutler: { ...installed.gitbutler, path: '/opt/but' } }, null, 'auto'],
        [{ ...installed }, null, 'auto'],
      ],
      [
        'supported',
        [{ ...installed, gitbutler: { ...installed.gitbutler, supported: false } }, null, 'auto'],
        [{ ...installed }, null, 'auto'],
      ],
      [
        'install state',
        [
          { ...installed, install: { state: 'installing', phase: 'downloading', percent: 1 } },
          null,
          'worktree',
        ],
        [{ ...installed }, null, 'worktree'],
      ],
      [
        'install percent',
        [
          { ...installed, install: { state: 'installing', phase: 'downloading', percent: 41 } },
          null,
          'worktree',
        ],
        [
          { ...installed, install: { state: 'installing', phase: 'downloading', percent: 40 } },
          null,
          'worktree',
        ],
      ],
      [
        'install failure',
        [{ ...installed, install: { state: 'failed', message: 'No network.' } }, null, 'auto'],
        [{ ...installed, install: { state: 'failed', message: 'Disk full.' } }, null, 'auto'],
      ],
      [
        'metrics pending',
        [{ ...installed, metrics: 'pending' }, null, 'auto'],
        [{ ...installed, metrics: 'off' }, null, 'auto'],
      ],
      [
        'runtime worktrees',
        [{ ...installed, worktrees: true }, null, 'auto'],
        [{ ...installed, worktrees: false }, null, 'auto'],
      ],
      ['execution mode', [{ ...installed }, 'worktree', 'auto'], [{ ...installed }, null, 'auto']],
    ]
    for (const [name, leftInput, rightInput] of changed) {
      const left = projectSourceControlView(...leftInput)
      const right = projectSourceControlView(...rightInput)
      expect(sameSourceControlView(left, right), name).toBe(false)
    }
  })

  test('the worktree folder projection keeps the fixed choices stable and labels exact', () => {
    const project = projectWorktreeFolder('project', '')
    expect(project.selected).toBe('project')
    expect(project.folderName).toBe('<project>/.adea/worktrees/<name>')
    expect(project.options.map((option) => option.value)).toEqual(['project', 'home', 'choose'])
    expect(project.options.map((option) => option.label)).toEqual([
      'In the project · <project>/.adea/worktrees',
      'In your home folder · ~/.adea/worktrees/<project>',
      'Choose folder…',
    ])
    const home = projectWorktreeFolder('home', '')
    expect(home.selected).toBe('home')
    expect(home.folderName).toBe('~/.adea/worktrees/<project>/<name>')
    expect(home.options[0]).toBe(project.options[0])
    expect(home.options[1]).toBe(project.options[1])
    expect(home.options[2]).toBe(project.options[2])
    const custom = projectWorktreeFolder('custom', '/Users/x/Worktrees')
    expect(custom.selected).toBe('custom')
    expect(custom.folderName).toBe('/Users/x/Worktrees/<project>/<name>')
    expect(custom.options.map((option) => [option.value, option.label])).toEqual([
      ['project', 'In the project · <project>/.adea/worktrees'],
      ['home', 'In your home folder · ~/.adea/worktrees/<project>'],
      ['custom', '/Users/x/Worktrees'],
      ['choose', 'Choose folder…'],
    ])
    expect(custom.options[0]).toBe(project.options[0])
    expect(custom.options[1]).toBe(project.options[1])
    expect(custom.options[3]).toBe(project.options[2])
    // A custom location with no saved folder keeps showing the project choice.
    expect(projectWorktreeFolder('custom', '')).toMatchObject({
      selected: 'project',
      folderName: '<project>/.adea/worktrees/<name>',
    })
    expect(projectWorktreeFolder('custom', '').options).toHaveLength(3)
  })

  test('the worktree shortcut keys are cached and re-resolved when the platform modifier changes', () => {
    const first = worktreeShortcutKeys()
    const expected = platformModifierKey() === '⌘' ? ['⌘', '⇧', 'N'] : ['⇧', 'Alt', 'N']
    expect(first).toEqual(expected)
    expect(worktreeShortcutKeys()).toBe(first)
    // A modifier change must miss the cache rather than keep the old labels.
    const navigatorPrototype = Object.getPrototypeOf(navigator)
    const original = Object.getOwnPropertyDescriptor(navigatorPrototype, 'platform')
    const changedPlatform = platformModifierKey() === '⌘' ? 'Win32' : 'MacIntel'
    Object.defineProperty(navigatorPrototype, 'platform', {
      configurable: true,
      get: () => changedPlatform,
    })
    try {
      const changed = worktreeShortcutKeys()
      expect(changed).not.toBe(first)
      expect(changed).not.toEqual(first)
    } finally {
      if (original) Object.defineProperty(navigatorPrototype, 'platform', original)
      else delete (navigatorPrototype as { platform?: string }).platform
    }
    expect(worktreeShortcutKeys()).toEqual(expected)
  })
})

describe('source control settings render bounds', () => {
  test('a warm worktree mount reuses the shortcut scan and keeps the chord labels', async () => {
    const state = installedState(3)
    const client = fakeGitButler(async () => state)
    const props = {
      gitbutler: client,
      executionMode: 'worktree' as const,
      worktrees: 'auto' as const,
      worktreeCopyEnv: true,
      onWorktreeCopyEnvChange: () => undefined,
    }
    const first = mount(() => SourceControlSettings(props))
    await micro()
    expect(keys(first)).toEqual(platformModifierKey() === '⌘' ? ['⌘', '⇧', 'N'] : ['⇧', 'Alt', 'N'])

    const arrays = instrumentArrays()
    try {
      const second = mount(() => SourceControlSettings(props))
      arrays.reset()
      await micro()
      expect(keys(second)).toEqual(
        platformModifierKey() === '⌘' ? ['⌘', '⇧', 'N'] : ['⇧', 'Alt', 'N']
      )
      expect(arrays.counters['shortcutList.filterCalls'] ?? 0).toBe(0)
      expect(arrays.counters['shortcutList.filterOperands'] ?? 0).toBe(0)
      expect(arrays.counters['shortcutRows.mapCalls'] ?? 0).toBe(0)
    } finally {
      arrays.restore()
    }

    // Toggling Worktree rows off and back on also stays warm.
    const [mode, setMode] = createSignal<'local' | 'worktree'>('local')
    const container = mount(() =>
      SourceControlSettings({
        gitbutler: client,
        get executionMode() {
          return mode()
        },
        worktrees: 'auto',
        worktreeCopyEnv: true,
        onWorktreeCopyEnvChange: () => undefined,
      })
    )
    await micro()
    const toggleArrays = instrumentArrays()
    try {
      setMode('worktree')
      await micro()
      expect(toggleArrays.counters['shortcutList.filterCalls'] ?? 0).toBe(0)
      expect(toggleArrays.counters['shortcutList.filterOperands'] ?? 0).toBe(0)
      expect(keys(container)).toEqual(
        platformModifierKey() === '⌘' ? ['⌘', '⇧', 'N'] : ['⇧', 'Alt', 'N']
      )
    } finally {
      toggleArrays.restore()
    }
  })

  test('an unchanged refresh with 1024 session branches reads no branches and keeps the DOM', async () => {
    const reads: Counters = {}
    const counted = (state: GitButlerState): GitButlerState =>
      new Proxy(state, {
        get(target, property, receiver) {
          if (typeof property === 'string') {
            reads[property] = (reads[property] ?? 0) + 1
          }
          return Reflect.get(target, property, receiver)
        },
      })
    const firstState = counted(installedState(10))
    const nextState = counted(installedState(11))
    const [client, setClient] = createSignal(fakeGitButler(async () => firstState))
    const container = mount(() =>
      SourceControlSettings({
        get gitbutler() {
          return client()
        },
        executionMode: 'worktree',
        worktrees: 'auto',
        worktreeCopyEnv: true,
        onWorktreeCopyEnvChange: () => undefined,
      })
    )
    await micro()
    const statusChip = container.querySelector('[data-slot="gitbutler-status"]')
    const versionChip = container.querySelector('[data-slot="gitbutler-version"]')
    expect(statusChip?.textContent).toBe('Ready')
    expect(versionChip?.textContent).toBe('0.23.2')

    for (const key of Object.keys(reads)) delete reads[key]
    setClient(fakeGitButler(async () => nextState))
    await micro()
    expect(reads.sessionBranches ?? 0).toBe(0)
    expect(reads.gitbutler ?? 0).toBeLessThanOrEqual(1)
    expect(reads.install ?? 0).toBeLessThanOrEqual(1)
    expect(reads.metrics ?? 0).toBeLessThanOrEqual(1)
    expect(container.querySelector('[data-slot="gitbutler-status"]')).toBe(statusChip)
    expect(container.querySelector('[data-slot="gitbutler-version"]')).toBe(versionChip)
    expect(container.textContent).toContain('Ready')
  })

  test('a visible status change still updates the panel after the equality check', async () => {
    const first = installedState(20)
    const second: GitButlerState = {
      ...installedState(21),
      gitbutler: {
        ...installedState(21).gitbutler,
        version: '0.24.0',
        path: '/opt/GitButler/but',
        supported: false,
      },
      metrics: 'pending',
    }
    const [client, setClient] = createSignal(fakeGitButler(async () => first))
    const container = mount(() =>
      SourceControlSettings({
        get gitbutler() {
          return client()
        },
        executionMode: 'worktree',
        worktrees: 'auto',
        worktreeCopyEnv: true,
        onWorktreeCopyEnvChange: () => undefined,
      })
    )
    await micro()
    expect(container.querySelector('[data-slot="gitbutler-status"]')?.textContent).toBe('Ready')

    setClient(fakeGitButler(async () => second))
    await micro()
    expect(container.querySelector('[data-slot="gitbutler-version"]')?.textContent).toBe('0.24.0')
    expect(container.querySelector('[data-slot="gitbutler-status"]')?.textContent).toBe(
      'Update needed'
    )
    expect(container.textContent).toContain('/opt/GitButler/but')
    expect(container.querySelector('[data-slot="gitbutler-metrics"]')).not.toBeNull()
  })

  test('folder selection and save reuse option nodes and format no option labels', async () => {
    const client = fakeGitButler(async () => missingState(30))
    const [location, setLocation] = createSignal<'project' | 'home' | 'custom'>('project')
    const [folder, setFolder] = createSignal('')
    const writes: unknown[] = []
    const container = mount(() =>
      WorktreeFolderSetting({
        gitbutler: client,
        get location() {
          return location()
        },
        get worktreeFolder() {
          return folder()
        },
        pickFolder: async () => '/Users/x/Worktrees',
        onWorktreeLocationChange: (nextLocation, value) => {
          writes.push({ worktreeLocation: nextLocation, worktreeFolder: value })
          setLocation(nextLocation)
          setFolder(value)
        },
      })
    )
    flush()
    const select = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Worktree location"]'
    )!
    const before = optionNodes(container)
    const arrays = instrumentArrays()
    try {
      select.value = 'home'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await micro()
      expect(arrays.counters['locationPair.mapCalls'] ?? 0).toBe(0)
      expect(arrays.counters['locationPair.mapOperands'] ?? 0).toBe(0)
      for (const value of ['project', 'home', 'choose']) {
        expect(optionNodes(container).get(value)).toBe(before.get(value))
      }
      expect(container.querySelector('[data-slot="worktree-folder"]')?.textContent).toBe(
        '~/.adea/worktrees/<project>/<name>'
      )
      expect(writes[0]).toEqual({ worktreeLocation: 'home', worktreeFolder: '' })

      select.value = 'choose'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await micro()
      expect(arrays.counters['locationPair.mapCalls'] ?? 0).toBe(0)
      expect(arrays.counters['locationPair.mapOperands'] ?? 0).toBe(0)
      const afterSave = optionNodes(container)
      for (const value of ['project', 'home', 'choose']) {
        expect(afterSave.get(value)).toBe(before.get(value))
      }
      expect(afterSave.get('custom')).toBeDefined()
      expect(afterSave.get('custom')?.textContent).toBe('/Users/x/Worktrees')
      expect(container.querySelector('[data-slot="worktree-folder"]')?.textContent).toBe(
        '/Users/x/Worktrees/<project>/<name>'
      )
      expect(writes[1]).toEqual({
        worktreeLocation: 'custom',
        worktreeFolder: '/Users/x/Worktrees',
      })
    } finally {
      arrays.restore()
    }
  })

  test('typing a folder path keeps the option nodes and saves the typed path', async () => {
    const client = fakeGitButler(async () => missingState(31))
    const [location, setLocation] = createSignal<'project' | 'home' | 'custom'>('project')
    const [folder, setFolder] = createSignal('')
    const writes: unknown[] = []
    const container = mount(() =>
      WorktreeFolderSetting({
        gitbutler: client,
        get location() {
          return location()
        },
        get worktreeFolder() {
          return folder()
        },
        onWorktreeLocationChange: (nextLocation, value) => {
          writes.push({ worktreeLocation: nextLocation, worktreeFolder: value })
          setLocation(nextLocation)
          setFolder(value)
        },
      })
    )
    flush()
    const select = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Worktree location"]'
    )!
    select.value = 'choose'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    flush()
    const field = container.querySelector<HTMLInputElement>('input[aria-label="Worktree folder"]')!
    const before = optionNodes(container)
    const arrays = instrumentArrays()
    try {
      field.focus()
      flush()
      field.value = '/Users/x/Trees'
      field.dispatchEvent(new Event('input', { bubbles: true }))
      flush()
      expect(arrays.counters['locationPair.mapCalls'] ?? 0).toBe(0)
      for (const value of ['project', 'home', 'choose']) {
        expect(optionNodes(container).get(value)).toBe(before.get(value))
      }
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await micro()
      expect(writes).toEqual([{ worktreeLocation: 'custom', worktreeFolder: '/Users/x/Trees' }])
      expect(container.querySelector('[data-slot="worktree-folder"]')?.textContent).toBe(
        '/Users/x/Trees/<project>/<name>'
      )
    } finally {
      arrays.restore()
    }
  })

  test('unchanged install polls keep rescheduling and land when the install finishes', async () => {
    jest.useFakeTimers()
    try {
      let statusCalls = 0
      const installing = {
        ...missingState(40),
        install: { state: 'installing', phase: 'downloading', percent: 40 },
      } as GitButlerState
      const client = fakeGitButler(async () => {
        statusCalls += 1
        return statusCalls >= 3
          ? installedState(41)
          : { ...installing, sessionBranches: branches(statusCalls) }
      })
      const container = mount(() =>
        SourceControlSettings({
          gitbutler: client,
          executionMode: 'worktree',
          worktrees: 'auto',
          worktreeCopyEnv: true,
          onWorktreeCopyEnvChange: () => undefined,
        })
      )
      await jest.advanceTimersByTimeAsync(0)
      flush()
      expect(container.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe(
        '40'
      )
      await jest.advanceTimersByTimeAsync(700)
      flush()
      expect(statusCalls).toBe(2)
      expect(container.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe(
        '40'
      )
      await jest.advanceTimersByTimeAsync(700)
      flush()
      expect(statusCalls).toBe(3)
      expect(container.querySelector('[data-slot="gitbutler-status"]')?.textContent).toBe('Ready')
      expect(container.textContent).toContain('Open GitButler')
    } finally {
      jest.useRealTimers()
    }
  })
})
