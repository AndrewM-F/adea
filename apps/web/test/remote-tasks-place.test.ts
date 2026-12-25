import { afterAll, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://localhost/tasks' })
globalThis.IntersectionObserver = class {
  observe() {}
  disconnect() {}
} as never

const task = (index: number) => ({
  id: `thr_${index}`,
  title: `Task ${index}`,
  workspaceId: 'wsp_1',
  lifecycleState: index % 2 ? 'completed' : 'queued',
  priority: 'normal',
  version: 1,
  dependencyIds: [],
  conversation: {},
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
})
void mock.module('../src/lib/remote-client', () => ({
  remoteUserId: async () => 'usr_1',
  remoteClient: () => ({
    listWorkspaces: async () => [{ id: 'wsp_1', name: 'Home' }],
    listTasks: async () => Array.from({ length: 8 }, (_, index) => task(index)),
    listAgents: async () => [],
    listProjects: async () => [],
    getAwaitingLeadTurns: async () => ({ leadTurns: [] }),
    getActiveLeadTurns: async () => ({ leadTurns: [] }),
    getChannelLeadTurns: async () => ({ leadTurns: [] }),
  }),
}))
const { render } = await import('@solidjs/web')
const { createComponent, flush } = await import('solid-js')
const router = await import('@tanstack/solid-router')
const { TasksPage } = await import('../src/components/remote/tasks/tasks-page')
const { RemoteShellContext } = await import('../src/components/remote/shell/remote-shell-context')

afterAll(() => GlobalRegistrator.unregister())

const settle = async () => {
  for (let turn = 0; turn < 6; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
    flush()
  }
}
const list = () => document.querySelector<HTMLElement>('[aria-label="Task list"] .overflow-y-auto')!
const group = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('[aria-expanded]')].find((entry) =>
    entry.textContent?.includes(name)
  )!

test('Back from another page finds the task list where it was left', async () => {
  const root = router.createRootRoute({ component: router.Outlet })
  const page = (path: string, component: () => unknown) =>
    router.createRoute({ getParentRoute: () => root, path, component: component as never })
  const history = router.createMemoryHistory({ initialEntries: ['/tasks'] })
  const routes = router.createRouter({
    history,
    routeTree: root.addChildren([page('/tasks', TasksPage), page('/home', () => 'Home page')]),
  })
  const dispose = render(
    () =>
      createComponent(RemoteShellContext, {
        value: { showPage: () => () => undefined } as never,
        get children() {
          return createComponent(router.RouterProvider, { router: routes as never })
        },
      }),
    document.body
  )
  await settle()
  group('Resolved').click()
  await settle()
  list().scrollTop = 420
  list().dispatchEvent(new Event('scroll'))

  await routes.navigate({ to: '/home' as never })
  await settle()
  expect(document.body.textContent).toContain('Home page')
  history.back()
  await settle()
  expect(group('Resolved').getAttribute('aria-expanded')).toBe('true')
  expect(list().scrollTop).toBe(420)

  // Opened anew, it starts at the top, where what needs the person is.
  await routes.navigate({ to: '/home' as never })
  await routes.navigate({ to: '/tasks' as never })
  await settle()
  expect(list().scrollTop).toBe(0)
  dispose()
})
