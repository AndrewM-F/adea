import { afterAll, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://localhost/agents/ws-1/ch-1' })

const home = 'http://localhost/home'
const kept = new Map<string, string>()
const cache = {
  match: async (key: string) => (kept.has(key) ? new Response(kept.get(key)) : undefined),
  put: async (key: string, response: Response) => void kept.set(key, await response.text()),
}
Object.defineProperty(globalThis, 'caches', {
  configurable: true,
  value: { match: cache.match, open: async () => cache },
})
Object.defineProperty(navigator, 'serviceWorker', {
  configurable: true,
  value: { ready: Promise.resolve(), controller: {} },
})
let answer = () => new Response('new version')
const request = spyOn(globalThis, 'fetch').mockImplementation((async () =>
  answer()) as unknown as typeof fetch)
const { keepPagesForOffline } = await import('../src/lib/offline/account')

afterAll(async () => {
  request.mockRestore()
  await GlobalRegistrator.unregister()
})

test('Home opens offline from the version last used, also for someone who only follows links', async () => {
  // Every page without its own document opens through Home, whose old files make room in time.
  kept.set(home, 'old version')
  await keepPagesForOffline(async () => undefined)
  expect(kept.get(home)).toBe('new version')

  // A server that fails takes nothing away.
  answer = () => new Response('down', { status: 503 })
  await keepPagesForOffline(async () => undefined)
  expect(kept.get(home)).toBe('new version')
})
