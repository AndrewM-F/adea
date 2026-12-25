import { expect, test } from 'bun:test'

import { answerFile } from '../src/service-worker/shell'

const origin = 'https://octy.test'

/** A cache lists its entries in the order they were added, as a browser's does. */
function memoryCaches() {
  const entries = new Map<string, Response>()
  const cache = {
    delete: async (key: string | Request) =>
      entries.delete(typeof key === 'string' ? key : key.url),
    keys: async () => [...entries.keys()].map((url) => new Request(url)),
    match: async (key: string) => entries.get(key)?.clone(),
    put: async (key: string, response: Response) => void entries.set(key, response),
  }
  return { open: async () => cache as unknown as Cache }
}

test('a file every version of the app loads stays kept through many updates', async () => {
  let online = true
  const env = {
    caches: memoryCaches(),
    origin,
    fetch: async () => {
      if (!online) throw new TypeError('offline')
      const response = new Response('code')
      Object.defineProperty(response, 'type', { value: 'basic' })
      return response
    },
  }
  const load = (name: string) =>
    answerFile(env, new Request(`${origin}/start-assets/${name}.js`), 'hashed-file')
  for (let version = 0; version < 4; version += 1) {
    await load('shared')
    for (let file = 0; file < 150; file += 1) await load(`v${version}-${file}`)
  }
  online = false
  expect(await (await load('shared')).text()).toBe('code')
  // The first version's own files made room.
  await expect(load('v0-0')).rejects.toThrow('offline')
})
