// The window calls the port an app's sidecar names, with the window's own origin.
import { afterEach, expect, test } from 'bun:test'

import { fetchFromSidecar } from '../../src/host'

const running = (port: number) => () => ({ status: 'running' as const, info: { port } })

const { fetch: realFetch, location: realLocation } = globalThis
afterEach(() => {
  globalThis.fetch = realFetch
  Object.defineProperty(globalThis, 'location', { value: realLocation, configurable: true })
})

test("a sidecar's own port is called and the window's own is refused", async () => {
  const called: string[] = []
  globalThis.fetch = (async (url: string) => {
    called.push(url)
    return new Response('ok')
  }) as unknown as typeof fetch
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'http://127.0.0.1:4789' },
    configurable: true,
  })

  expect(await (await fetchFromSidecar(running(4100), '/api')).text()).toBe('ok')
  await expect(fetchFromSidecar(running(4789), '/api')).rejects.toThrow('not its own')
  expect(called).toEqual(['http://127.0.0.1:4100/api'])
})
