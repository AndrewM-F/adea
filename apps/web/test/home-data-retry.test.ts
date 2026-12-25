// Home reads the Dev side through a module it loads on demand. One failed load (offline) must not
// leave Home without it until the page is reloaded.
import { expect, mock, test } from 'bun:test'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'

let up = false
let loads = 0
mock.module('@adea-ai/dev-view/home-sources', () => {
  loads += 1
  if (!up) throw new TypeError('Failed to fetch dynamically imported module')
  return { readHomeDevSources: async () => ({ sessions: [] }) }
})
const { readHomeDev } = await import('../src/lib/home-data')

test('a read after a failed load loads the Dev sources again', async () => {
  const runtime = {} as DevRuntimeService
  await expect(readHomeDev(runtime)).rejects.toThrow('Failed to fetch')
  up = true
  expect(await readHomeDev(runtime)).toEqual({ sessions: [] } as never)
  expect(loads).toBe(2)
})
