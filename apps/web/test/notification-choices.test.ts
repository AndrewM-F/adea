import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://localhost/settings/notifications' })

const { defaultPushPreferences } = await import('@adea-ai/types/push')
type Preferences = typeof defaultPushPreferences
const on = (preferences: Preferences) => ({
  state: 'on',
  device: { id: 'd1', platform: 'web', preferences, timeZone: 'UTC' },
})
/** What the server holds for this device; undefined is off. */
let kept: Preferences | undefined
const saves: { preferences: Preferences; take: () => void; refuse: () => void }[] = []
const client = await import('../src/lib/push/client')
void mock.module('../src/lib/push/client', () => ({
  ...client,
  readPushState: async () => (kept ? on(kept) : { state: 'off' }),
  enablePush: async () => on((kept = defaultPushPreferences)),
  savePushPreferences: (preferences: Preferences) =>
    new Promise<ReturnType<typeof on>['device']>((resolve, reject) =>
      saves.push({
        preferences,
        take: () => {
          kept = preferences
          resolve(on(preferences).device)
        },
        refuse: () => reject(new Error('Refused')),
      })
    ),
}))
const account = await import('../src/lib/offline/account')
void mock.module('../src/lib/offline/account', () => ({
  ...account,
  confirmOfflineAccount: async () => ({ owner: 'person-a', sessionId: 's1' }),
}))
const { render } = await import('@solidjs/web')
const { createComponent, flush } = await import('solid-js')
const { RemoteShellContext } = await import('../src/components/remote/shell/remote-shell-context')
const { NotificationsPage } = await import('../src/components/remote/settings/notifications-page')

const settle = async () => {
  for (let turn = 0; turn < 4; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2))
    flush()
  }
}
const choice = (label: string) =>
  document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
const toggle = async (label: string) => {
  choice(label)!.click()
  await settle()
}
let dispose: (() => void) | undefined
async function open() {
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () =>
      createComponent(RemoteShellContext, {
        value: { showPage: () => () => undefined } as never,
        get children() {
          return createComponent(NotificationsPage, {})
        },
      }),
    host
  )
  await settle()
}
beforeEach(() => {
  kept = defaultPushPreferences
  saves.length = 0
})
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(() => GlobalRegistrator.unregister())

test('a choice that could not be saved takes back no later one', async () => {
  await open()
  const before = [choice('Replies')!.checked, choice('Failures')!.checked]
  await toggle('Replies')
  await toggle('Failures')
  saves[0]!.refuse()
  await settle()
  // The later save holds both choices.
  expect([choice('Replies')!.checked, choice('Failures')!.checked]).toEqual(before.map((v) => !v))
  saves[1]!.take()
  await settle()
  expect([choice('Replies')!.checked, choice('Failures')!.checked]).toEqual(before.map((v) => !v))
})

test('a choice that could not be saved shows what the server has', async () => {
  kept = undefined
  await open()
  ;[...document.querySelectorAll('button')]
    .find((entry) => entry.textContent === 'Turn on')!
    .click()
  await settle()
  const before = choice('Replies')!.checked
  await toggle('Replies')
  expect(choice('Replies')!.checked).toBe(!before)
  saves[0]!.refuse()
  await settle()
  expect(choice('Replies')!.checked).toBe(before)
})
