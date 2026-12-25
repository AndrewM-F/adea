// Settings › Source control, driven through a fake GitButler client the way a person uses it:
// each installation state reads as its badges, caption and button, an install shows progress and
// lands on the installed row, the Execution mode row names this computer's mode and links to
// Settings › Machines › Execution (adea#325), the worktree rows show only for Worktree, Windows
// keeps Worktree, and the worktree folder (now on the Execution page) authorizes a path. The DOM is
// registered before the components load because Solid's browser build decides what it is when it
// is imported.
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { GitButlerState } from '@adea-ai/types/dev-runtime'
import { platformModifierKey } from '@adea-ai/ui/components/ui/kbd'

import {
  defaultWorkspacePreferences,
  type WorkspacePreferences,
  type WorkspaceSettingsProvider,
} from '../../src/platform'
import type { SourceControlGitButler } from '../../src/source-control-settings'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { SourceControlPanel, SourceControlSettings, WorktreeFolderSetting, effectiveWorktreesOn } =
  await import('../../src/source-control-settings')
const { WorkspaceSettingsPanel } = await import('../../src/workspace-settings')

// Timers run on a fake clock the tests move, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
  clearRecordedToasts()
})

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`the panel never showed ${what}`)
    await jest.advanceTimersByTimeAsync(10)
  }
}

const installedState: GitButlerState = {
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
  sessionBranches: [],
}

const missingState: GitButlerState = {
  ...installedState,
  gitbutler: { state: 'missing' },
  worktrees: true,
  consent: 'pending',
}

const windowsState: GitButlerState = {
  ...installedState,
  gitbutler: { state: 'unavailable', reason: 'unsupported_platform' },
  // 'auto' on Windows stays Worktree (no GitButler); Local is still selectable there (adea#325).
  worktrees: true,
  worktreesLocked: false,
}

function fakeGitButler(initial: GitButlerState, script: { installSteps?: GitButlerState[] } = {}) {
  let current = initial
  const steps = [...(script.installSteps ?? [])]
  const calls: string[] = []
  const gitbutler: SourceControlGitButler = {
    async status() {
      calls.push('status')
      if (current.install.state === 'installing' && steps.length > 0) current = steps.shift()!
      return current
    },
    async install() {
      calls.push('install')
      current = { ...current, install: { state: 'installing', phase: 'downloading', percent: 40 } }
      return current
    },
    async cancelInstall() {
      calls.push('cancelInstall')
      current = { ...current, install: { state: 'idle' } }
      return current
    },
    async openApp() {
      calls.push('openApp')
      return current
    },
    async setMetrics(choice: 'off' | 'kept') {
      calls.push(`metrics:${choice}`)
      current = { ...current, metrics: choice }
      return current
    },
    async authorizeWorktreeFolder(path: string) {
      calls.push(`authorize:${path}`)
      return `${path.replace(/\/$/, '')}`
    },
  }
  return { gitbutler, calls }
}

function mount(element: () => ReturnType<typeof SourceControlSettings>) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(element, container))
  return container
}

const text = (container: HTMLElement) => container.textContent ?? ''
const status = (container: HTMLElement) =>
  container.querySelector('[data-slot="gitbutler-status"]')?.textContent
const button = (container: HTMLElement, name: string) =>
  [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === name)
const locationSelect = (container: HTMLElement) =>
  container.querySelector<HTMLSelectElement>('select[aria-label="Worktree location"]')!
const pick = (select: HTMLSelectElement, value: string) => {
  select.value = value
  select.dispatchEvent(new Event('change', { bubbles: true }))
}
const toggle = (container: HTMLElement, label: string) =>
  container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)

const modeRow = (container: HTMLElement) =>
  [...container.querySelectorAll('[data-slot="settings-row"]')].find((row) =>
    row.textContent?.startsWith('Execution mode')
  )?.textContent ?? text(container)
const LOCAL = 'Local. Set per machine in Machines › Execution.'
const WORKTREE = 'Worktree. Set per machine in Machines › Execution.'

/** The panel over a fake client, with the preferences held the way the settings panel holds them. */
function panel(
  gitbutler: SourceControlGitButler | undefined,
  initial: Partial<
    Pick<WorkspacePreferences, 'worktrees' | 'worktreeCopyEnv' | 'executionMode'>
  > = {}
) {
  const [copyEnv, setCopyEnv] = createSignal(initial.worktreeCopyEnv ?? true)
  const writes: unknown[] = []
  const opened: string[] = []
  const container = mount(() => (
    <SourceControlSettings
      gitbutler={gitbutler}
      executionMode={initial.executionMode ?? null}
      worktrees={initial.worktrees ?? 'auto'}
      worktreeCopyEnv={copyEnv()}
      onWorktreeCopyEnvChange={(value) => {
        writes.push({ worktreeCopyEnv: value })
        setCopyEnv(value)
      }}
      onOpenExecution={() => opened.push('execution')}
    />
  ))
  return { container, writes, opened }
}

/** The worktree folder row over a fake client, holding the folder the way Settings does. */
function folderSetting(
  gitbutler: SourceControlGitButler,
  pickFolder?: () => Promise<string | null>
) {
  const [location, setLocation] = createSignal<'project' | 'home' | 'custom'>('project')
  const [folder, setFolder] = createSignal('')
  const writes: unknown[] = []
  const container = mount(() => (
    <WorktreeFolderSetting
      gitbutler={gitbutler}
      location={location()}
      worktreeFolder={folder()}
      onWorktreeLocationChange={(nextLocation, value) => {
        writes.push({ worktreeLocation: nextLocation, worktreeFolder: value })
        setLocation(nextLocation)
        setFolder(value)
      }}
      {...(pickFolder ? { pickFolder } : {})}
    />
  ))
  return { container, writes }
}

describe('source control settings', () => {
  test('an installed GitButler shows its version, Ready, its path and Open GitButler', async () => {
    const { gitbutler, calls } = fakeGitButler(installedState)
    const { container } = panel(gitbutler)
    await waitFor(() => status(container) === 'Ready', 'the Ready chip')
    expect(container.querySelector('[data-slot="gitbutler-version"]')?.textContent).toBe('0.23.2')
    expect(text(container)).toContain('/Applications/GitButler.app/Contents/MacOS/but')
    expect(button(container, 'Install')).toBeUndefined()
    button(container, 'Open GitButler')!.click()
    await waitFor(() => calls.includes('openApp'), 'the app opening')
    // Credits, not a call to action: GitHub, the website and the license, opening elsewhere.
    const links = [...container.querySelectorAll('[data-slot="gitbutler-credits"] a')]
    expect(links.map((link) => link.textContent)).toEqual([
      'GitHub',
      'gitbutler.com',
      'FSL-1.1-MIT',
    ])
    for (const link of links) {
      expect(link.getAttribute('target')).toBe('_blank')
      expect(link.getAttribute('rel')).toBe('noreferrer')
    }
  })

  test("GitButler's metrics are asked about once: Turn off or Keep, then the notice goes (#319)", async () => {
    for (const [choice, label] of [
      ['off', 'Turn off'],
      ['kept', 'Keep'],
    ] as const) {
      const { gitbutler, calls } = fakeGitButler({ ...installedState, metrics: 'pending' })
      const { container } = panel(gitbutler)
      const notice = () => container.querySelector('[data-slot="gitbutler-metrics"]')
      await waitFor(() => notice() !== null, 'the metrics notice')
      expect(notice()!.textContent).toContain('GitButler sends usage metrics to GitButler.')
      button(container, label)!.click()
      await waitFor(() => calls.includes(`metrics:${choice}`), 'the answer')
      await waitFor(() => notice() === null, 'the notice to go')
    }
    // An answered question, or an older host that never asks, shows nothing.
    for (const state of [{ ...installedState, metrics: 'off' as const }, installedState]) {
      const { container } = panel(fakeGitButler(state).gitbutler)
      await waitFor(() => status(container) === 'Ready', 'the Ready chip')
      expect(container.querySelector('[data-slot="gitbutler-metrics"]')).toBeNull()
    }
  })

  test('GitButler is read once the runtime connects, when Source control opened before it', async () => {
    const scope = {
      accountId: '00000000-0000-4000-8000-000000000001',
      workspaceId: '00000000-0000-4000-8000-000000000002',
      runtimeNodeId: '00000000-0000-4000-8000-000000000003',
    }
    const [connected, setConnected] = createSignal(false)
    const runtime = {
      preferenceScope: () => (connected() ? scope : undefined),
      execute: async () => ({ ok: true, value: installedState }),
    } as unknown as NonNullable<Parameters<typeof SourceControlPanel>[0]['runtime']>
    const container = mount(() => (
      <SourceControlPanel
        runtime={runtime}
        worktrees="auto"
        worktreeCopyEnv
        onWorktreeCopyEnvChange={() => undefined}
      />
    ))
    await waitFor(
      () => text(container).includes("GitButler status isn't available right now."),
      'the status while nothing is connected'
    )
    setConnected(true)
    await waitFor(() => status(container) === 'Ready', 'the Ready chip')
  })

  test('a failed Open GitButler says so in a toast', async () => {
    const { gitbutler } = fakeGitButler(installedState)
    gitbutler.openApp = async () => {
      throw new Error('GitButler could not be opened.')
    }
    const { container } = panel(gitbutler)
    await waitFor(() => button(container, 'Open GitButler') !== undefined, 'Open GitButler')
    button(container, 'Open GitButler')!.click()
    await waitFor(
      () => recordedTitles().includes('GitButler could not be opened.'),
      'the open failure'
    )
  })

  test('a missing GitButler is recommended, installs with progress, and lands installed', async () => {
    const { gitbutler, calls } = fakeGitButler(missingState, { installSteps: [installedState] })
    const { container } = panel(gitbutler)
    await waitFor(() => status(container) === 'Not installed', 'the Not installed badge')
    expect(text(container)).toContain('Recommended')
    expect(text(container)).toContain('Every agent gets its own branch in one checkout.')
    button(container, 'Install')!.click()
    await waitFor(
      () => container.querySelector('[data-slot="gitbutler-install"]') !== null,
      'install progress'
    )
    expect(container.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe(
      '40'
    )
    expect(button(container, 'Cancel')).toBeDefined()
    expect(button(container, 'Install')).toBeUndefined()
    await waitFor(() => status(container) === 'Ready', 'the installed row after polling')
    expect(calls.slice(0, 3)).toEqual(['status', 'install', 'status'])
    expect(container.querySelector('[data-slot="gitbutler-install"]')).toBeNull()
  })

  test('cancel stops an install, and a failed install toasts and offers Try again on its row', async () => {
    const { gitbutler, calls } = fakeGitButler(missingState)
    const { container } = panel(gitbutler)
    await waitFor(() => button(container, 'Install') !== undefined, 'Install')
    button(container, 'Install')!.click()
    await waitFor(() => button(container, 'Cancel') !== undefined, 'Cancel')
    button(container, 'Cancel')!.click()
    await waitFor(() => button(container, 'Install') !== undefined, 'Install again after cancel')
    expect(calls).toContain('cancelInstall')

    const failed = fakeGitButler({
      ...missingState,
      install: { state: 'failed', message: 'The download was interrupted.' },
    })
    const second = panel(failed.gitbutler).container
    await waitFor(
      () => recordedTitles().includes('The download was interrupted.'),
      'the install failure toast'
    )
    expect(text(second)).not.toContain('The download was interrupted.')
    button(second, 'Try again')!.click()
    await waitFor(() => failed.calls.includes('install'), 'a retried install')
  })

  test('the Execution mode row names the mode, links to Execution, and shows worktree rows for Worktree', async () => {
    const { gitbutler } = fakeGitButler(installedState)
    const { container, writes, opened } = panel(gitbutler)
    await waitFor(() => status(container) === 'Ready', 'the Ready chip')
    // 'auto' with GitButler installed is Local: no worktree rows, and no Worktrees switch.
    expect(modeRow(container)).toContain(LOCAL)
    expect(toggle(container, 'Worktrees')).toBeNull()
    expect(text(container)).not.toContain('New worktree')
    expect(toggle(container, 'Copy into new worktrees')).toBeNull()
    button(container, 'Open Execution')!.click()
    expect(opened).toEqual(['execution'])

    const worktree = panel(fakeGitButler(installedState).gitbutler, { executionMode: 'worktree' })
    await waitFor(() => status(worktree.container) === 'Ready', 'the Ready chip')
    expect(modeRow(worktree.container)).toContain(WORKTREE)
    expect(text(worktree.container)).toContain('New worktree')
    expect(text(worktree.container)).toContain('Creates a worktree and starts a session.')
    // The bound chord with the platform's keys: ⌘⇧N on Apple, Alt+Shift+N elsewhere.
    expect(
      [...worktree.container.querySelectorAll('[data-slot="kbd-group"] [data-slot="kbd"]')].map(
        (cap) => cap.textContent
      )
    ).toEqual(platformModifierKey() === '⌘' ? ['⌘', '⇧', 'N'] : ['⇧', 'Alt', 'N'])
    const chord = worktree.container.querySelector('[data-slot="kbd-group"]')!
    expect(chord.closest('[aria-hidden="true"]')).toBeNull()
    expect(chord.getAttribute('aria-label')).toEndWith(' N')
    expect(text(worktree.container)).toContain('.env, .env.local and .worktreeinclude')
    expect(toggle(worktree.container, 'Copy into new worktrees')?.checked).toBe(true)
    toggle(worktree.container, 'Copy into new worktrees')!.click()
    expect(worktree.writes).toEqual([{ worktreeCopyEnv: false }])
    expect(writes).toEqual([])
  })

  test('a chosen execution mode wins over the legacy switch and the runtime default', async () => {
    const { container } = panel(fakeGitButler(missingState).gitbutler, {
      worktrees: 'on',
      executionMode: 'local',
    })
    await waitFor(() => status(container) === 'Not installed', 'the Not installed badge')
    expect(modeRow(container)).toContain(LOCAL)
    expect(text(container)).not.toContain('New worktree')
  })

  test('Windows runs Worktree by default without GitButler, and Local when chosen', async () => {
    const { container } = panel(fakeGitButler(windowsState).gitbutler)
    await waitFor(() => status(container) === 'Not available on Windows', 'the Windows badge')
    expect(button(container, 'Install')).toBeUndefined()
    expect(modeRow(container)).toContain(WORKTREE)
    const local = panel(fakeGitButler(windowsState).gitbutler, { executionMode: 'local' })
    await waitFor(() => status(local.container) === 'Not available on Windows', 'the badge')
    expect(modeRow(local.container)).toContain(LOCAL)
    expect(text(local.container)).not.toContain('New worktree')
  })

  test('without a runtime auto reads as Worktree', () => {
    const { container } = panel(undefined)
    expect(text(container)).toContain('Available in ADEA Desktop.')
    expect(modeRow(container)).toContain(WORKTREE)
  })

  test('effectiveWorktreesOn: the mode, then the legacy switch, then the runtime, on every OS', () => {
    expect(
      effectiveWorktreesOn({ executionMode: 'local', worktrees: 'on', state: windowsState })
    ).toBe(false)
    expect(
      effectiveWorktreesOn({ executionMode: null, worktrees: 'auto', state: windowsState })
    ).toBe(true)
    expect(effectiveWorktreesOn({ executionMode: 'local', worktrees: 'on' })).toBe(false)
    expect(effectiveWorktreesOn({ executionMode: 'worktree', worktrees: 'off' })).toBe(true)
    expect(effectiveWorktreesOn({ executionMode: 'sandbox', worktrees: 'on' })).toBe(false)
    expect(effectiveWorktreesOn({ executionMode: null, worktrees: 'off' })).toBe(false)
    expect(
      effectiveWorktreesOn({ executionMode: null, worktrees: 'auto', state: installedState })
    ).toBe(false)
    expect(effectiveWorktreesOn({ executionMode: null, worktrees: 'auto' })).toBe(true)
  })

  test('the Settings panel saves the Source control preferences', async () => {
    const updates: Partial<WorkspacePreferences>[] = []
    const settings: WorkspaceSettingsProvider = {
      async load() {
        return { ...defaultWorkspacePreferences, worktrees: 'on' }
      },
      async save() {
        throw new Error('full-snapshot save should not be used')
      },
      async update(patch) {
        updates.push(patch)
        return { ...defaultWorkspacePreferences, worktrees: 'on', ...patch }
      },
    }
    const container = mount(() => (
      <WorkspaceSettingsPanel
        section="source-control"
        accountAuthenticated
        accountLabel="Me"
        agents={[]}
        busy={false}
        onClose={() => undefined}
        onSelectSection={() => undefined}
        onOpenAgents={() => undefined}
        onSignIn={() => undefined}
        onSignOut={() => undefined}
        services={{ settings } as never}
        workspace={{ id: 'ws-1', name: 'Studio' } as never}
      />
    ))
    await waitFor(() => toggle(container, 'Copy into new worktrees') !== null, 'the loaded panel')
    expect(toggle(container, 'Worktrees')).toBeNull()
    toggle(container, 'Copy into new worktrees')!.click()
    await waitFor(() => updates.length === 1, 'a saved preference')
    expect(updates).toEqual([{ worktreeCopyEnv: false }])
  })

  test('the location defaults to the project; home and a chosen folder are saved', async () => {
    const { gitbutler, calls } = fakeGitButler(missingState)
    const { container, writes } = folderSetting(gitbutler, async () => '/Users/x/Worktrees')
    const select = locationSelect(container)
    expect(select.value).toBe('project')
    expect(container.querySelector('[data-slot="worktree-folder"]')?.textContent).toBe(
      '<project>/.adea/worktrees/<name>'
    )
    pick(select, 'home')
    await waitFor(() => writes.length === 1, 'home saved')
    expect(writes[0]).toEqual({ worktreeLocation: 'home', worktreeFolder: '' })
    await waitFor(
      () =>
        container.querySelector('[data-slot="worktree-folder"]')?.textContent ===
        '~/.adea/worktrees/<project>/<name>',
      'the home folder shown'
    )
    // Choose folder… opens the native picker, authorizes the folder and saves it as custom.
    pick(select, 'choose')
    await waitFor(() => writes.length === 2, 'the folder saved')
    expect(calls).toContain('authorize:/Users/x/Worktrees')
    expect(writes[1]).toEqual({ worktreeLocation: 'custom', worktreeFolder: '/Users/x/Worktrees' })
    await waitFor(
      () =>
        container.querySelector('[data-slot="worktree-folder"]')?.textContent ===
        '/Users/x/Worktrees/<project>/<name>',
      'the new folder shown'
    )
    pick(locationSelect(container), 'project')
    await waitFor(() => writes.length === 3, 'back to the project')
    expect(writes[2]).toEqual({ worktreeLocation: 'project', worktreeFolder: '' })
  })

  test('a cancelled pick saves nothing', async () => {
    const { gitbutler, calls } = fakeGitButler(missingState)
    const { container, writes } = folderSetting(gitbutler, async () => null)
    pick(locationSelect(container), 'choose')
    await jest.advanceTimersByTimeAsync(30)
    expect(writes).toEqual([])
    expect(calls.some((call) => call.startsWith('authorize:'))).toBe(false)
  })

  // A Linux desktop with no file chooser: Choose folder… did nothing, with no other way in.
  test('a picker that cannot open shows the path field', async () => {
    const { gitbutler } = fakeGitButler(missingState)
    const { container, writes } = folderSetting(gitbutler, async () => {
      throw new Error('folder_picker_unavailable')
    })
    pick(locationSelect(container), 'choose')
    await jest.advanceTimersByTimeAsync(30)
    flush()
    expect(container.querySelector('input[aria-label="Worktree folder"]')).not.toBeNull()
    expect(writes).toEqual([])
  })

  test('a folder typed into the path field is authorized and saved on Enter', async () => {
    const { gitbutler, calls } = fakeGitButler(missingState)
    const { container, writes } = folderSetting(gitbutler)
    // Without a native picker, Choose folder… opens the path field.
    pick(locationSelect(container), 'choose')
    flush()
    const field = container.querySelector<HTMLInputElement>('input[aria-label="Worktree folder"]')!
    expect(field.getAttribute('role')).toBe('combobox')
    field.focus()
    flush()
    field.value = '/Users/x/Trees'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    flush()
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await waitFor(() => writes.length > 0, 'the folder saved')
    expect(calls).toContain('authorize:/Users/x/Trees')
    expect(writes).toEqual([{ worktreeLocation: 'custom', worktreeFolder: '/Users/x/Trees' }])
  })
})
