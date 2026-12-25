import { afterAll, expect, mock, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://localhost/home' })

// Home's other reads have no server here.
const request = spyOn(globalThis, 'fetch').mockImplementation(
  (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch
)
const loadRemoteApprovals = mock(async () => ({ approvals: [], workspaces: [] }))
const actual = await import('../src/lib/remote-approvals')
void mock.module('../src/lib/remote-approvals', () => ({ ...actual, loadRemoteApprovals }))
const { render } = await import('@solidjs/web')
const { createComponent, flush } = await import('solid-js')
const { noteNoticeArrived } = await import('../src/lib/push/arrived')
const { useRemoteApprovals } = await import('../src/components/remote/remote-approvals-view')
const { RemoteShellContext } = await import('../src/components/remote/shell/remote-shell-context')
const { createHomeReadings } = await import('../src/components/remote/home/home-readings')

afterAll(async () => {
  request.mockRestore()
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 5))
  flush()
}

/** Mounts `use` inside a frame and says how many approval reads one arriving notice adds. */
async function readsForNotice(use: () => unknown): Promise<number> {
  const conversations = Object.assign(() => [], { latest: [], loading: false, error: undefined })
  const Page = () => {
    use()
    return null
  }
  const dispose = render(
    () =>
      createComponent(RemoteShellContext, {
        value: { conversations, refetchConversations: () => undefined } as never,
        get children() {
          return createComponent(Page, {})
        },
      }),
    document.createElement('div')
  )
  flush()
  await settle()
  loadRemoteApprovals.mockClear()
  noteNoticeArrived()
  await settle()
  dispose()
  return loadRemoteApprovals.mock.calls.length
}

test('a notice that arrives while Octy is on screen shows there at once', async () => {
  // The worker shows no banner then: the page has to.
  expect(await readsForNotice(useRemoteApprovals)).toBe(1)
  expect(await readsForNotice(createHomeReadings)).toBe(1)
})
