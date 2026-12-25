import { afterAll, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ComponentProps } from '@solidjs/web'

GlobalRegistrator.register()
afterAll(() => GlobalRegistrator.unregister())

const { render } = await import('@solidjs/web')
const { toast } = await import('@adea-ai/ui/components/ui/toast')
const { workspaceStore } = await import('@adea-ai/state')
const { ChecksView } =
  await import('../../../packages/dev-view/src/source-control-app/components/checks')
const { ProvidersDialog } =
  await import('../../../packages/dev-view/src/source-control-app/components/dialogs')
const { DevWorkspaceSidebar } =
  await import('../../../packages/dev-view/src/sidebar/dev-workspace-sidebar')

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
async function waitFor(find: () => boolean) {
  for (let i = 0; i < 100 && !find(); i++) await tick()
  expect(find()).toBe(true)
}

test('sidebar copy path announces success, failure, and fallback', async () => {
  const previousCollapsed = [...workspaceStore.getState().collapsedProjectIds]
  workspaceStore.setState({
    collapsedProjectIds: previousCollapsed.filter((id) => id !== 'project'),
  })
  const copied: string[] = []
  const announcements: string[] = []
  let fail = false
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        if (fail) throw new Error('denied')
        copied.push(text)
      },
    },
  })
  const props = {
    fixture: true,
    runtime: {},
    bindings: [
      {
        id: 'project',
        name: 'Example',
        repository: 'example/repo',
        branch: 'main',
        sessions: [{ id: 'session', title: 'Session', state: 'active', worktreeId: 'checkout' }],
        worktrees: [
          {
            id: 'checkout',
            projectId: 'project',
            kind: 'primary',
            headRef: 'feature/demo',
            canonicalRoot: '/fixture/demo',
          },
        ],
      },
    ],
    selectedProjectId: 'project',
    selectedSessionId: 'session',
    compactOpen: true,
    wideViewportAtLoad: true,
    onOpenChange() {},
    onSelectSession() {},
    onBindingsChanged() {},
    announce: (message: string) => announcements.push(message),
  } as unknown as ComponentProps<typeof DevWorkspaceSidebar>
  const root = document.createElement('div')
  root.className = 'dev-workspace'
  document.body.append(root)
  const dispose = render(() => <DevWorkspaceSidebar {...props} />, root)
  let disposed = false
  const selectMenu = async (id: string) => {
    const project = [...root.querySelectorAll('[role="treeitem"]')].find(
      (item) => item.getAttribute('data-tree-id') === 'project:project'
    ) as HTMLElement
    if (project?.getAttribute('aria-expanded') === 'false') project.click()
    await waitFor(
      () => root.querySelector('[aria-label="Worktree options for feature/demo"]') !== null
    )
    // Until the row is used its menu is a placeholder; keyboard focus mounts the real trigger.
    root.querySelector<HTMLElement>('[aria-label="Worktree options for feature/demo"]')!.focus()
    const realTrigger = () =>
      root.querySelector(
        '[aria-label="Worktree options for feature/demo"]:not([data-row-action-placeholder])'
      )
    await waitFor(() => realTrigger() !== null)
    // A click opens the menu, as a press of the trigger does.
    const trigger = realTrigger() as HTMLElement
    trigger.click()
    const item = () =>
      [...document.querySelectorAll('[data-menu-item-id]')].find(
        (element) => element.getAttribute('data-menu-item-id') === id
      )
    await waitFor(() => item() !== undefined)
    const chosen = item() as HTMLElement
    chosen.click()
  }
  const copyPath = () => selectMenu('copy-path')
  try {
    await waitFor(
      () => document.querySelector('[aria-label="Worktree options for feature/demo"]') !== null
    )
    await copyPath()
    await waitFor(() => announcements.includes('Path copied.'))
    expect(copied).toEqual(['/fixture/demo'])
    fail = true
    await copyPath()
    await waitFor(() => announcements.includes('Path could not be copied.'))
    expect(copied).toEqual(['/fixture/demo'])
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: () => {
        copied.push(document.querySelector('textarea')!.value)
        return true
      },
    })
    await copyPath()
    await waitFor(() => announcements.filter((message) => message === 'Path copied.').length === 2)
    expect(copied).toEqual(['/fixture/demo', '/fixture/demo'])
    let finishFirst!: () => void
    let writes = 0
    const first = new Promise<void>((resolve) => {
      finishFirst = resolve
    })
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async () => {
          writes++
          if (writes === 1) return first
          throw new Error('denied')
        },
      },
    })
    const before = announcements.length
    await copyPath()
    await copyPath()
    await waitFor(() => announcements.length === before + 1)
    expect(announcements.at(-1)).toBe('Path could not be copied.')
    finishFirst()
    await tick()
    expect(announcements).toHaveLength(before + 1)
    let finishBeforeError!: () => void
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: () =>
          new Promise<void>((resolve) => {
            finishBeforeError = resolve
          }),
      },
    })
    await copyPath()
    await selectMenu('open-in-finder')
    await waitFor(() => announcements.length === before + 2)
    expect(announcements.at(-1)).toContain('Dev Runtime isn’t ready')
    finishBeforeError()
    await tick()
    expect(announcements).toHaveLength(before + 2)
    let finishAfterDispose!: () => void
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: () =>
          new Promise<void>((resolve) => {
            finishAfterDispose = resolve
          }),
      },
    })
    await copyPath()
    dispose()
    disposed = true
    finishAfterDispose()
    await tick()
    expect(announcements).toHaveLength(before + 2)
  } finally {
    if (!disposed) dispose()
    root.remove()
    workspaceStore.setState({ collapsedProjectIds: previousCollapsed })
    Reflect.deleteProperty(navigator, 'clipboard')
    Reflect.deleteProperty(document, 'execCommand')
  }
})

test('check log copy reports success, failure, and the WebView fallback', async () => {
  // The outcome is a toast; the spy records its titles instead of mounting a toaster.
  const toastTitles: string[] = []
  const showToast = spyOn(toast, 'show').mockImplementation((options) => {
    toastTitles.push(options.title)
    return toastTitles.length
  })
  const dismissToast = spyOn(toast, 'dismiss').mockImplementation(() => undefined)
  const lastToast = () => toastTitles.at(-1)
  const calls: string[] = []
  let fail = false
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (value: string) => {
        if (fail) throw new Error('denied')
        calls.push(value)
      },
    },
  })
  const props = {
    pr: { id: 'gl:example/project!1', headSha: 'abc' },
    commits: [],
    capabilities: { checkLogs: true },
    client: {
      checks: async () => [{ id: '1', name: 'Build', status: 'completed', conclusion: 'failure' }],
      checkLog: async () => ({ text: 'build completed\n', truncated: false }),
    },
    actions: { notify() {} },
    now: Date.now(),
  } as unknown as ComponentProps<typeof ChecksView>
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(() => <ChecksView {...props} />, root)
  try {
    await waitFor(() => root.textContent?.includes('No failure lines found.') === true)
    const button = [...root.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Copy'
    )!
    expect(button.disabled).toBe(true)
    const full = [...root.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Full log'
    )!
    full.click()
    await waitFor(() => !button.disabled)
    button.click()
    await waitFor(() => lastToast() === 'Log copied.')
    expect(calls).toEqual(['build completed'])
    fail = true
    button.click()
    await waitFor(() => lastToast() === 'Log could not be copied.')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: () => {
        calls.push(document.querySelector('textarea')!.value)
        return true
      },
    })
    toastTitles.length = 0
    button.click()
    await waitFor(() => lastToast() === 'Log copied.')
    expect(calls).toEqual(['build completed', 'build completed'])
    let finishCopy!: () => void
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: () =>
          new Promise<void>((resolve) => {
            finishCopy = resolve
          }),
      },
    })
    button.click()
    const failures = [...root.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Failures'
    )!
    failures.click()
    await waitFor(() => button.disabled)
    toastTitles.length = 0
    finishCopy()
    await tick()
    expect(toastTitles).not.toContain('Log copied.')
  } finally {
    showToast.mockRestore()
    dismissToast.mockRestore()
    dispose()
    root.remove()
    Reflect.deleteProperty(navigator, 'clipboard')
    Reflect.deleteProperty(document, 'execCommand')
  }
})

test('provider copy keeps the latest result when writes settle out of order', async () => {
  let resolveFirst!: () => void
  const first = new Promise<void>((resolve) => {
    resolveFirst = resolve
  })
  let writes = 0
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async () => {
        writes++
        if (writes === 1) return first
        if (writes === 2) throw new Error('denied')
      },
    },
  })
  const disconnected = { status: 'disconnected', reason: 'Unavailable' } as const
  const props = {
    open: true,
    accounts: { github: disconnected, gitlab: disconnected },
    settledAccounts: { github: disconnected, gitlab: disconnected },
    projectCounts: { github: 0, gitlab: 0 },
    onCheck() {},
    onClose() {},
  } as unknown as ComponentProps<typeof ProvidersDialog>
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(() => <ProvidersDialog {...props} />, root)
  try {
    await waitFor(() => document.querySelector('[aria-label="Copy gh auth login"]') !== null)
    const copy = document.querySelector('[aria-label="Copy gh auth login"]') as HTMLButtonElement
    copy.click()
    copy.click()
    await waitFor(
      () => document.body.textContent?.includes('Command could not be copied.') === true
    )
    resolveFirst()
    await tick()
    expect(document.body.textContent).toContain('Command could not be copied.')
    copy.click()
    await waitFor(
      () => document.body.textContent?.includes('Command could not be copied.') === false
    )
    expect(writes).toBe(3)
    // Only the name tells a screen reader that the copy worked.
    expect(copy.getAttribute('aria-label')).toBe('Copied gh auth login')
  } finally {
    dispose()
    root.remove()
    Reflect.deleteProperty(navigator, 'clipboard')
  }
})
