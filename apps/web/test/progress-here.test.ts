import { afterAll, beforeEach, expect, mock, test } from 'bun:test'
import { IDBFactory } from 'fake-indexeddb'
import { changePushPreferences, defaultPushPreferences } from '@adea-ai/types/push'

// The app's bridge, as an Android build without Firebase or an iPhone without a push key has it.
const calls: string[] = []
let receive = 'prompt'
let answer = 'granted'
void mock.module('../src/lib/native/bridge', () => ({
  plugins: async () => ({
    push: {
      checkPermissions: async () => ({ receive }),
      requestPermissions: async () => {
        calls.push('ask')
        return { receive: (receive = answer) }
      },
      createChannel: async () => undefined,
      register: async () => undefined,
      addListener: async (event: string, listener: (token: { value: string }) => void) => {
        if (event === 'registration') listener({ value: 'token' })
        return { remove: async () => undefined }
      },
    },
    glance: {
      setProgress: async ({ enabled }: { enabled: boolean }) => void calls.push(`show:${enabled}`),
      refresh: async () => void calls.push('refresh'),
    },
  }),
}))
/** What the phone sends the server when notifications are turned on. */
const sent: unknown[] = []
void mock.module('../src/lib/remote-client', () => ({
  remoteClient: () => ({
    relayJson: async (_path: string, { body }: RequestInit) => {
      const input = JSON.parse(String(body))
      sent.push(input)
      const preferences = changePushPreferences(
        input.preferences ?? defaultPushPreferences,
        input.change ?? {}
      )
      return { device: { id: 'device-1', preferences } }
    },
  }),
}))
const kept = new Map<string, string>()
const originals = (['localStorage', 'navigator', 'indexedDB', 'window'] as const).map(
  (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
)
const stub = (name: string, value: unknown) =>
  Object.defineProperty(globalThis, name, { configurable: true, value })
stub('localStorage', {
  getItem: (key: string) => kept.get(key) ?? null,
  setItem: (key: string, value: string) => void kept.set(key, value),
  removeItem: (key: string) => void kept.delete(key),
})
stub('indexedDB', new IDBFactory())
stub('window', { matchMedia: () => ({ matches: false }) })
const ANDROID = 'Mozilla/5.0 (Linux; Android 16) OctyShell/2 (preview)'
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) OctyShell/2 (preview; push)'
const phone = (userAgent: string) => stub('navigator', { userAgent })

const { handOverProgress, progressHere, setProgressHere } = await import('../src/lib/native/glance')
const { enablePush } = await import('../src/lib/push/client')

beforeEach(() => {
  phone(ANDROID)
  calls.length = 0
  kept.clear()
  receive = 'prompt'
  answer = 'granted'
})
afterAll(() => {
  for (const [name, original] of originals)
    if (original) Object.defineProperty(globalThis, name, original)
    else Reflect.deleteProperty(globalThis, name)
})

test('Android asks once, then shows the work and remembers it', async () => {
  expect(await progressHere()).toBe(false)
  expect(calls).toEqual([])
  expect(await setProgressHere(true)).toBe(true)
  expect(calls).toEqual(['ask', 'show:true', 'refresh'])
  expect(await progressHere()).toBe(true)
  // The key signing out removes with the others.
  expect([...kept.keys()].every((key) => key.startsWith('octy:'))).toBe(true)
  expect(await setProgressHere(false)).toBe(true)
  expect(calls.at(-1)).toBe('show:false')
  expect(await progressHere()).toBe(false)
})

test('a phone that refuses notifications shows nothing and says so', async () => {
  answer = 'denied'
  expect(await setProgressHere(true)).toBe(false)
  expect(calls).toEqual(['ask'])
  expect(await progressHere()).toBe(false)
  // Taken back in the phone's settings later.
  receive = answer = 'granted'
  await setProgressHere(true)
  receive = 'denied'
  expect(await progressHere()).toBe(false)
})

test('a Live Activity needs no permission', async () => {
  phone(IPHONE)
  receive = 'denied'
  expect(await setProgressHere(true)).toBe(true)
  expect(calls).toEqual(['show:true', 'refresh'])
  expect(await progressHere()).toBe(true)
})

test('nothing of it exists in a browser, in an older app, or once the server has the choice', async () => {
  await setProgressHere(true)
  phone('Mozilla/5.0 (Linux; Android 16)')
  expect(await progressHere()).toBe(false)
  phone('Mozilla/5.0 (Linux; Android 16) OctyShell/1 (preview)')
  expect(await progressHere()).toBe(false)
  phone(ANDROID)
  handOverProgress()
  expect(await progressHere()).toBe(false)
})

test('turning notifications on later keeps it on, as the choice of the device', async () => {
  phone(IPHONE)
  await setProgressHere(true)
  receive = 'granted'
  expect(await enablePush({ owner: 'acc_1', sessionId: 'ses_1' })).toMatchObject({
    state: 'on',
    device: { preferences: { ...defaultPushPreferences, progress: true } },
  })
  expect(sent).toHaveLength(1)
  expect(calls.at(-1)).toBe('show:true')
  expect(kept.size).toBe(0)
})
