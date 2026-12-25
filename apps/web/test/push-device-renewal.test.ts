// Keeping this browser registered for notifications (adea#431): when it registers again, and with
// which choices.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test'
import { IDBFactory } from 'fake-indexeddb'
import { defaultPushPreferences, type PushPreferences } from '@adea-ai/types/push'

type Sent = Readonly<{ timeZone: string; deviceId?: string; preferences?: PushPreferences }>
/** The server's row for this browser; a sign-in that ended deleted it. */
let row: Readonly<{ id: string; preferences: PushPreferences }> | null = null
const sent: Sent[] = []
const relayJson = mock(async (_path: string, init: RequestInit): Promise<unknown> => {
  if (init.method !== 'POST') return { platforms: ['web'], publicKey: 'AAAA', device: row }
  const input = JSON.parse(String(init.body)) as Sent
  sent.push(input)
  row = {
    id: row?.id ?? `device-${sent.length}`,
    preferences: input.preferences ?? row?.preferences ?? defaultPushPreferences,
  }
  return { device: row }
})
void mock.module('../src/lib/remote-client', () => ({ remoteClient: () => ({ relayJson }) }))

let permission = 'granted'
const subscription = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
  options: { applicationServerKey: new Uint8Array([0, 0, 0]).buffer },
}
const stubs: Record<string, unknown> = {
  Notification: {
    get permission() {
      return permission
    },
    requestPermission: async () => permission,
  },
  window: { PushManager: {}, Notification: {}, matchMedia: () => ({ matches: false }) },
  navigator: {
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0',
    maxTouchPoints: 0,
    serviceWorker: {
      ready: Promise.resolve({ pushManager: { getSubscription: async () => subscription } }),
    },
  },
}
const originals = new Map(
  ['indexedDB', ...Object.keys(stubs)].map((name) => [
    name,
    Object.getOwnPropertyDescriptor(globalThis, name),
  ])
)
for (const [name, value] of Object.entries(stubs))
  Object.defineProperty(globalThis, name, { configurable: true, value })
const { enablePush, readPushState, renewPushDevice, savePushPreferences } =
  await import('../src/lib/push/client')

const signedIn = { owner: 'acc_1', sessionId: 'ses_1' }
const zone = process.env.TZ
beforeEach(async () => {
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: new IDBFactory() })
  permission = 'granted'
  row = null
  process.env.TZ = 'Europe/Berlin'
  await enablePush(signedIn)
  sent.length = 0
})
afterAll(() => {
  if (zone === undefined) delete process.env.TZ
  else process.env.TZ = zone
  for (const [name, original] of originals)
    if (original) Object.defineProperty(globalThis, name, original)
    else Reflect.deleteProperty(globalThis, name)
})

test('quiet hours follow a phone to another time zone', async () => {
  await renewPushDevice(signedIn)
  expect(sent).toEqual([])
  process.env.TZ = 'America/New_York'
  await renewPushDevice(signedIn)
  expect(sent.map(({ timeZone }) => timeZone)).toEqual(['America/New_York'])
  await renewPushDevice(signedIn)
  expect(sent).toHaveLength(1)
})

test('signing in again keeps what this browser asked to hear about', async () => {
  const quiet = { ...defaultPushPreferences.quietHours, enabled: true }
  await savePushPreferences({ ...defaultPushPreferences, replies: false, quietHours: quiet })
  // A password reset or an expired session ends the sign-in, and its registration with it.
  row = null
  await renewPushDevice({ ...signedIn, sessionId: 'ses_2' })
  expect(row!).toMatchObject({ preferences: { replies: false, quietHours: { enabled: true } } })
})

test('a permission taken back reads as off, whatever the server still has', async () => {
  expect(await readPushState()).toMatchObject({ state: 'on' })
  permission = 'default'
  expect(await readPushState()).toEqual({ state: 'off' })
})
