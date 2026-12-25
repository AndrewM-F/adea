import { afterAll, afterEach, expect, mock, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://localhost/machines' })

const { render } = await import('@solidjs/web')
const { createEffect, createSignal } = await import('solid-js')
const { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } =
  await import('@tanstack/solid-router')
const { RemoteShell } = await import('../src/components/remote/remote-shell')
const { ApprovalsPage } = await import('../src/components/remote/approvals-page')
const { MachinesPage } = await import('../src/components/remote/machines-page')
const { useRemoteShell } = await import('../src/components/remote/shell/remote-shell-context')

// The pages' reads have no server here; what is under test is setting them up and taking them down.
const request = spyOn(globalThis, 'fetch').mockImplementation(
  (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch
)
let dispose: (() => void) | undefined

afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})

afterAll(async () => {
  request.mockRestore()
  await GlobalRegistrator.unregister()
})

async function waitFor(read: () => boolean, message: string) {
  const deadline = Date.now() + 3000
  while (!read()) {
    if (Date.now() > deadline)
      throw new Error(`${message}: ${document.body.textContent?.slice(0, 300)}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function open(page: () => ReturnType<typeof MachinesPage>) {
  const root = createRootRoute()
  const route = createRoute({
    getParentRoute: () => root,
    path: '/machines',
    component: () => <RemoteShell>{page()}</RemoteShell>,
    errorComponent: ({ error }) => <p>Page crashed: {String(error)}</p>,
  })
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: ['/machines'] }),
  })
  await router.load()
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <RouterProvider router={router as never} />, host)
}

test('a page can mark its place in the navigation from an effect', async () => {
  const [waiting, setWaiting] = createSignal(true)
  let runs = 0
  await open(() => {
    const shell = useRemoteShell()
    createEffect(waiting, (on) => {
      runs += 1
      return shell.setNavBadge('tasks', on)
    })
    return <p>Tasks page</p>
  })
  await waitFor(() => runs === 1, 'the badge was not set')
  // A rerun runs the first pass's cleanup, which is where a returned value is called.
  setWaiting(false)
  await waitFor(() => runs === 2, 'the badge did not change')
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(document.body.textContent).toContain('Tasks page')
  expect(document.body.textContent).not.toContain('Page crashed')
})

test('the Machines page opens and stops its timers when it closes', async () => {
  const stopped = spyOn(globalThis, 'clearInterval')
  await open(() => <MachinesPage />)
  await waitFor(
    () => document.querySelector('[aria-label="Refresh"]') !== null,
    'the page did not open'
  )
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(document.body.textContent).not.toContain('Page crashed')
  const before = stopped.mock.calls.length
  dispose?.()
  dispose = undefined
  expect(stopped.mock.calls.length - before).toBeGreaterThanOrEqual(2)
  stopped.mockRestore()
})

const approve = () =>
  [...document.querySelectorAll('button')].filter(
    (button) => button.textContent?.trim() === 'Approve'
  )

test.each([['Approvals', () => <ApprovalsPage />]] as const)(
  'a decision under way on %s stays with its row when the list is read again',
  async (_name, page) => {
    const actual = { ...(await import('../src/lib/remote-approvals')) }
    const waiting = new Set(['One', 'Two'])
    const decisions: string[] = []
    const first = Promise.withResolvers<void>()
    let reads = 0
    void mock.module('../src/lib/remote-approvals', () => ({
      ...actual,
      loadRemoteApprovals: async () => {
        reads += 1
        // Approval ids are only unique within their turn.
        return {
          approvals: [...waiting].map((prompt) => ({
            workspaceId: 'wsp_1',
            workspaceName: 'Personal',
            channelId: 'chn_1',
            channelTitle: 'Release',
            dispatchId: `dispatch_${prompt}`,
            approvalId: 'ap1',
            prompt,
            effectDigest: `sha256:${prompt}`,
          })),
          workspaces: [
            {
              workspaceId: 'wsp_1',
              workspaceName: 'Personal',
              isPersonal: true,
              access: 'connected',
            },
          ],
        }
      },
      decideRemoteApproval: ({ prompt }: { prompt: string }) => {
        decisions.push(prompt)
        return prompt === 'One' ? first.promise : new Promise<void>(() => undefined)
      },
    }))
    try {
      await open(page)
      await waitFor(() => approve().length === 2, 'the two requests were not listed')
      const [one, second] = approve()
      one!.click()
      second!.click()
      await waitFor(() => second!.disabled, 'the second decision did not start')
      waiting.delete('One')
      first.resolve()
      await waitFor(() => reads === 2 && approve().length === 1, 'the list was not read again')
      expect(approve()[0]!.disabled).toBe(true)
      approve()[0]!.click()
      expect(decisions).toEqual(['One', 'Two'])
    } finally {
      void mock.module('../src/lib/remote-approvals', () => actual)
    }
  }
)
