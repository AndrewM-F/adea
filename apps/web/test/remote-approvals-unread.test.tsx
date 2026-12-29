// The Approvals page while a machine, or the relay to it, does not answer.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const relay = await import('../src/lib/remote-relay')
const { render } = await import('@solidjs/web')
const { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } =
  await import('@tanstack/solid-router')
const { ApprovalsPage } = await import('../src/components/remote/approvals-page')
const { RemoteShell } = await import('../src/components/remote/remote-shell')
const { remoteClient } = await import('../src/lib/remote-client')

const request = spyOn(globalThis, 'fetch').mockImplementation(
  (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch
)
let dispose: (() => void) | undefined
const restores: (() => void)[] = []

afterEach(() => {
  dispose?.()
  dispose = undefined
  for (const restore of restores.splice(0)) restore()
  document.body.innerHTML = ''
})

afterAll(async () => {
  request.mockRestore()
  await GlobalRegistrator.unregister()
})

async function openApprovals(
  events: () => Promise<unknown>,
  observed?: 'running' | 'awaiting_input'
) {
  const client = remoteClient()
  const spies = [
    spyOn(relay, 'connectRemoteWorkspace').mockImplementation(async () => 'connected'),
    spyOn(client, 'listWorkspaces').mockImplementation(
      async () => [{ id: 'w1', name: 'Personal', isPersonal: true }] as never
    ),
    spyOn(client, 'listChannels').mockImplementation(
      async () => [{ id: 'c1', title: 'Release', lifecycleState: 'active' }] as never
    ),
    spyOn(client, 'getChannelLeadTurns').mockImplementation(
      async () =>
        ({
          leadTurns: [{ state: 'running', intentId: 'i1', dispatchId: 'd1', messageId: 'm1' }],
        }) as never
    ),
    // The machine status read is new. Exercise its fallback directly instead of waiting for
    // the generic HTTP 503 retry schedule (which can outlast the UI assertion on busy runners).
    spyOn(client, 'getLeadTurnStatus').mockImplementation(async () => {
      if (!observed) throw new Error('RELAY_DEVICE_OFFLINE')
      return { leadTurn: { state: observed } } as never
    }),
    spyOn(client, 'getLeadTurnChildren').mockImplementation(
      async () => ({ children: [] }) as never
    ),
    spyOn(client, 'leadTurnEvents').mockImplementation(() => ({ events }) as never),
  ]
  restores.push(() => spies.forEach((spy) => spy.mockRestore()))
  const root = createRootRoute()
  const route = createRoute({
    getParentRoute: () => root,
    path: '/approvals',
    component: () => (
      <RemoteShell>
        <ApprovalsPage />
      </RemoteShell>
    ),
  })
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: ['/approvals'] }),
  })
  await router.load()
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <RouterProvider router={router as never} />, host)
}

async function shows(text: string) {
  const deadline = Date.now() + 3000
  for (;;) {
    if (document.body.textContent?.includes(text)) return
    if (Date.now() > deadline) throw new Error(`not shown: ${document.body.textContent}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('a running turn whose machine does not answer is never called caught up', async () => {
  await openApprovals(async () => {
    throw new Error('RELAY_DEVICE_OFFLINE')
  })
  await shows('Can’t load every approval')
  expect(document.body.textContent).not.toContain('All caught up')
})

test('an unreadable turn status with a confirmed empty event window is caught up', async () => {
  let reads = 0
  await openApprovals(async () => {
    reads += 1
    return { events: [], nextSeq: 0, complete: true }
  })
  await shows('All caught up')
  expect(reads).toBe(1)
})

test('a machine-confirmed running turn needs no approval event read', async () => {
  let reads = 0
  await openApprovals(async () => {
    reads += 1
    return { events: [], nextSeq: 0, complete: true }
  }, 'running')
  await shows('All caught up')
  expect(reads).toBe(0)
})
