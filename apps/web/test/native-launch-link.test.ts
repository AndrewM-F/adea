import { afterEach, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'https://octy.test/home' })
Object.defineProperty(navigator, 'userAgent', {
  configurable: true,
  value: 'Mozilla/5.0 (Linux; Android 16) OctyShell/1 (production)',
})

let openedWhileRunning: ((event: { url: string }) => void) | undefined
const app = {
  // Android keeps answering with the link that started the app, whatever opened it since.
  getLaunchUrl: async () => ({ url: 'octy://tasks/wsp_1/first' }),
  minimizeApp: async () => undefined,
  addListener: async (event: string, listener: (event: { url: string }) => void) => {
    if (event === 'appUrlOpen') openedWhileRunning = listener
    return { remove: async () => undefined }
  },
}
void mock.module('@capacitor/core', () => ({ registerPlugin: () => app }))
const { watchNativeApp } = await import('../src/lib/native/bridge')
const { clearOfflineAccount } = await import('../src/lib/offline/account')

let stop: (() => void) | undefined
/** One page load inside the app, and the paths it opened. */
async function load() {
  stop?.()
  const opened: string[] = []
  stop = watchNativeApp({
    open: (path) => opened.push(path),
    back: () => undefined,
    pathname: () => '/home',
  })
  await new Promise((resolve) => setTimeout(resolve, 5))
  return opened
}

afterEach(async () => {
  stop?.()
})

test('the link that started the app opens once', async () => {
  expect(await load()).toEqual(['/tasks/wsp_1/first'])
  expect(await load()).toEqual([])
  openedWhileRunning!({ url: 'octy://tasks/wsp_1/second' })
  expect(await load()).toEqual([])
  // The next person to sign in does not start on the last one's page either.
  await clearOfflineAccount()
  expect(await load()).toEqual([])
})
