import { afterAll, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'https://octy.test/home' })

const { render } = await import('@solidjs/web')
const { useRemoteUserId } = await import('../src/lib/remote-user')
const { reportOffline, reportOnline } = await import('../src/lib/offline/status')

const session = {
  user: { id: 'person', email: 'person@example.test', emailVerified: true, name: 'Person' },
  session: { id: 'session', userId: 'person', expiresAt: '2099-01-01T00:00:00.000Z' },
}
let reachable = false
const request = spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL) => {
  if (!reachable) throw new TypeError('Failed to fetch')
  const url = String(input instanceof Request ? input.url : input)
  return Response.json(
    url.includes('/api/auth/')
      ? session
      : { principal: { userId: 'person', temporary: false }, workspaces: [] }
  )
}) as typeof fetch)

afterAll(async () => {
  request.mockRestore()
  await GlobalRegistrator.unregister()
})

function Page() {
  const userId = useRemoteUserId()
  return <p>{userId.loading ? 'asking' : (userId() ?? 'nobody')}</p>
}

async function shows(text: string) {
  const deadline = Date.now() + 2000
  while (document.body.textContent !== text && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 10))
  expect(document.body.textContent).toBe(text)
}

test('a page opened without a connection learns who is signed in once it is back', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => <Page />, host)
  reportOffline()
  await shows('nobody')

  reachable = true
  reportOnline()
  await shows('person')
  dispose()
})
