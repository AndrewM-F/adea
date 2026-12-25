import { afterEach, expect, test } from 'bun:test'

import { createDesktopAppPackages } from '../src/lib/desktop-app-packages'

const before = (globalThis as { window?: unknown }).window
afterEach(() => {
  ;(globalThis as { window?: unknown }).window = before
})

test('a secret the computer refused to keep says why in words', async () => {
  let code = 'secret_store_unavailable'
  ;(globalThis as { window?: unknown }).window = {
    __adeaDesktop: { invoke: () => Promise.reject(new Error(code)) },
  }
  const { secrets } = createDesktopAppPackages({} as never)
  const store = secrets('dev.example.app')
  await expect(store.set('apiKey', 'fake')).rejects.toThrow("password store didn't answer")
  await expect(store.delete('apiKey')).rejects.toThrow("password store didn't answer")
  code = 'secret_value_too_large'
  await expect(store.set('apiKey', 'fake')).rejects.toThrow('That value is too long.')
})
