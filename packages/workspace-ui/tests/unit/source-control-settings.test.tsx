// Settings › Source control, driven through a fake GitButler client the way a person uses it:
// each installation state reads as its badges, caption and button, an install shows progress and
// lands on the installed row, the Worktrees switch writes an explicit preference and re-reads the
// runtime, its extra rows show only while it is on, and Windows keeps it on and locked. The DOM is
// registered before the components load because Solid's browser build decides what it is when it
// is imported.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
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

const { recordedTitles } = await import('./toast-recorder')

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { SourceControlSettings } = await import('../../src/source-control-settings')
const { WorkspaceSettingsPanel } = await import('../../src/workspace-settings')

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
    await new Promise((resolve) => setTimeout(resolve, 10))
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
  worktrees: true,
  worktreesLocked: true,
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
const browseButton = (container: HTMLElement) =>
  container.querySelector<HTMLButtonElement>('button[aria-label="Browse for a folder"]')
const toggle = (container: HTMLElement, label: string) =>
  container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)

const OFF = 'Off. All work stays in the main checkout, on GitButler branches.'
const ON = 'On. Each session can get its own worktree folder.'

/** The panel over a fake client, with the preferences held the way the settings panel holds them. */
function panel(
  gitbutler: SourceControlGitButler | undefined,
  initial: Partial<Pick<WorkspacePreferences, 'worktrees' | 'worktreeCopyEnv'>> = {},
  pickFolder?: () => Promise<string | null>
) {
  const [worktrees, setWorktrees] = createSignal<WorkspacePreferences['worktrees']>(
    initial.worktrees ?? 'auto'
  )
  const [copyEnv, setCopyEnv] = createSignal(initial.worktreeCopyEnv ?? true)
  const [folder, setFolder] = createSignal('')
  const writes: unknown[] = []
  const container = mount(() => (
    <SourceControlSettings
      gitbutler={gitbutler}
      worktrees={worktrees()}
      worktreeCopyEnv={copyEnv()}
      onWorktreesChange={(value) => {
        writes.push({ worktrees: value })
        setWorktrees(value)
      }}
      onWorktreeCopyEnvChange={(value) => {
        writes.push({ worktreeCopyEnv: value })
        setCopyEnv(value)
      }}
      worktreeFolder={folder()}
      onWorktreeFolderChange={(value) => {
        writes.push({ worktreeFolder: value })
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

  test('cancel stops an install, and a failed install offers Try again', async () => {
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
      () => text(second).includes('The download was interrupted.'),
      'the install failure'
    )
    button(second, 'Try again')!.click()
    await waitFor(() => failed.calls.includes('install'), 'a retried install')
  })

  test('the Worktrees switch reads its caption, writes an explicit choice and re-reads status', async () => {
    const { gitbutler, calls } = fakeGitButler(installedState)
    const { container, writes } = panel(gitbutler)
    await waitFor(() => status(container) === 'Ready', 'the Ready chip')
    // 'auto' with GitButler installed is off: no worktree rows.
    expect(toggle(container, 'Worktrees')?.checked).toBe(false)
    expect(text(container)).toContain(OFF)
    expect(text(container)).not.toContain('Worktree folder')
    expect(text(container)).not.toContain('New worktree')
    expect(toggle(container, 'Copy into new worktrees')).toBeNull()

    const reads = calls.filter((call) => call === 'status').length
    toggle(container, 'Worktrees')!.click()
    await waitFor(() => text(container).includes(ON), 'the On caption')
    expect(writes).toEqual([{ worktrees: 'on' }])
    await waitFor(
      () => calls.filter((call) => call === 'status').length > reads,
      'a status re-read'
    )
    expect(text(container)).toContain('New worktree')
    expect(text(container)).toContain('Creates a worktree and starts a session.')
    // The bound chord with the platform's keys: ⌘⇧N on Apple, Alt+Shift+N elsewhere.
    expect(
      [...container.querySelectorAll('[data-slot="kbd-group"] [data-slot="kbd"]')].map(
        (cap) => cap.textContent
      )
    ).toEqual(platformModifierKey() === '⌘' ? ['⌘', '⇧', 'N'] : ['⇧', 'Alt', 'N'])
    expect(container.querySelector('[data-slot="worktree-folder"]')?.textContent).toBe(
      '<project folder>/adea-worktrees/<repo>/<name>'
    )
    expect(browseButton(container)).toBeNull()
    expect(text(container)).toContain('.env, .env.local and .worktreeinclude')
    expect(toggle(container, 'Copy into new worktrees')?.checked).toBe(true)
    toggle(container, 'Copy into new worktrees')!.click()
    expect(writes).toEqual([{ worktrees: 'on' }, { worktreeCopyEnv: false }])

    toggle(container, 'Worktrees')!.click()
    await waitFor(() => text(container).includes(OFF), 'the Off caption')
    expect(writes.at(-1)).toEqual({ worktrees: 'off' })
    expect(text(container)).not.toContain('Worktree folder')
  })

  test('an explicit preference wins over the runtime default', async () => {
    const { gitbutler } = fakeGitButler(missingState)
    const { container } = panel(gitbutler, { worktrees: 'off' })
    await waitFor(() => status(container) === 'Not installed', 'the Not installed badge')
    expect(toggle(container, 'Worktrees')?.checked).toBe(false)
    expect(text(container)).toContain(OFF)
  })

  test('Windows keeps worktrees on and locked, with no install', async () => {
    const { gitbutler } = fakeGitButler(windowsState)
    const { container } = panel(gitbutler, { worktrees: 'off' })
    await waitFor(() => status(container) === 'Not available on Windows', 'the Windows badge')
    expect(text(container)).toContain('Windows keeps worktrees on.')
    expect(button(container, 'Install')).toBeUndefined()
    const worktrees = toggle(container, 'Worktrees')!
    expect(worktrees.checked).toBe(true)
    expect(worktrees.disabled).toBe(true)
    expect(text(container)).toContain(ON)
    expect(text(container)).toContain('Worktree folder')
  })

  test('without a runtime the switch follows auto as on', () => {
    const { container } = panel(undefined)
    expect(text(container)).toContain('Available in the ADEA desktop app.')
    expect(toggle(container, 'Worktrees')?.checked).toBe(true)
    expect(text(container)).toContain(ON)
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
    toggle(container, 'Copy into new worktrees')!.click()
    await waitFor(() => updates.length === 1, 'a saved preference')
    expect(updates).toEqual([{ worktreeCopyEnv: false }])
    toggle(container, 'Worktrees')!.click()
    await waitFor(() => updates.length === 2, 'the worktrees choice')
    expect(updates[1]).toEqual({ worktrees: 'off' })
    await waitFor(() => text(container).includes(OFF), 'the Off caption')
  })

  test('Browse picks a folder, has the runtime authorize it, and saves it; Reset restores the default', async () => {
    const { gitbutler, calls } = fakeGitButler(missingState)
    const { container, writes } = panel(gitbutler, {}, async () => '/Users/x/Worktrees')
    await waitFor(() => text(container).includes(ON), 'the On caption')
    browseButton(container)!.click()
    await waitFor(() => writes.length > 0, 'the folder saved')
    expect(calls).toContain('authorize:/Users/x/Worktrees')
    expect(writes).toEqual([{ worktreeFolder: '/Users/x/Worktrees' }])
    await waitFor(
      () =>
        container.querySelector('[data-slot="worktree-folder"]')?.textContent ===
        '/Users/x/Worktrees/<repo>/<name>',
      'the new folder shown'
    )
    button(container, 'Reset')!.click()
    await waitFor(() => writes.length === 2, 'the folder reset')
    expect(writes[1]).toEqual({ worktreeFolder: '' })
  })

  test('a cancelled pick saves nothing', async () => {
    const { gitbutler, calls } = fakeGitButler(missingState)
    const { container, writes } = panel(gitbutler, {}, async () => null)
    await waitFor(() => text(container).includes(ON), 'the On caption')
    browseButton(container)!.click()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(writes).toEqual([])
    expect(calls.some((call) => call.startsWith('authorize:'))).toBe(false)
  })

  test('a folder typed into the path field is authorized and saved on Enter', async () => {
    const { gitbutler, calls } = fakeGitButler(missingState)
    const { container, writes } = panel(gitbutler)
    await waitFor(() => text(container).includes(ON), 'the On caption')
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
    expect(writes).toEqual([{ worktreeFolder: '/Users/x/Trees' }])
  })
})
