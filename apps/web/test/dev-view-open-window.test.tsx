// "Open in new window" (adea#404) on the Dev sidebar: offered only where the host can make
// windows, and it asks the host for the row's session with its name.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ComponentProps } from '@solidjs/web'

GlobalRegistrator.register()
afterAll(() => GlobalRegistrator.unregister())

const { render } = await import('@solidjs/web')
const { workspaceStore } = await import('@adea-ai/state')
const { DevWorkspaceSidebar } =
  await import('../../../packages/dev-view/src/sidebar/dev-workspace-sidebar')

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
async function waitFor(find: () => boolean) {
  for (let i = 0; i < 100 && !find(); i++) await tick()
  expect(find()).toBe(true)
}

const menuItem = (id: string) =>
  [...document.querySelectorAll<HTMLElement>('[data-menu-item-id]')].find(
    (element) => element.getAttribute('data-menu-item-id') === id
  )

function mount(openInNewWindow?: (target: unknown) => void) {
  workspaceStore.setState({
    collapsedProjectIds: workspaceStore
      .getState()
      .collapsedProjectIds.filter((id) => id !== 'project'),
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
    announce() {},
    ...(openInNewWindow ? { openInNewWindow } : {}),
  } as unknown as ComponentProps<typeof DevWorkspaceSidebar>
  const root = document.createElement('div')
  root.className = 'dev-workspace'
  document.body.append(root)
  const dispose = render(() => <DevWorkspaceSidebar {...props} />, root)
  const openMenu = async () => {
    const label = '[aria-label="Worktree options for feature/demo"]'
    await waitFor(() => root.querySelector(label) !== null)
    root.querySelector<HTMLElement>(label)!.focus()
    const real = () => root.querySelector(`${label}:not([data-row-action-placeholder])`)
    await waitFor(() => real() !== null)
    ;(real() as HTMLElement).click()
    await waitFor(() => document.querySelector('[data-menu-item-id]') !== null)
  }
  return {
    openMenu,
    item: menuItem,
    dispose: () => {
      dispose()
      root.remove()
      document.body.innerHTML = ''
    },
  }
}

test('the session row offers a new window on the desktop and opens its session there', async () => {
  const opened: unknown[] = []
  const view = mount((target) => opened.push(target))
  try {
    await view.openMenu()
    await waitFor(() => view.item('open-in-new-window') !== undefined)
    expect(view.item('open-in-new-window')!.textContent).toContain('Open in new window')
    view.item('open-in-new-window')!.click()
    await waitFor(() => opened.length === 1)
    expect(opened[0]).toMatchObject({ kind: 'session', projectId: 'project', sessionId: 'session' })
    expect(typeof (opened[0] as { title: unknown }).title).toBe('string')
  } finally {
    view.dispose()
  }
})

test('without a host that makes windows the item is not offered', async () => {
  const view = mount()
  try {
    await view.openMenu()
    await waitFor(() => view.item('copy-path') !== undefined)
    expect(view.item('open-in-new-window')).toBeUndefined()
  } finally {
    view.dispose()
  }
})
