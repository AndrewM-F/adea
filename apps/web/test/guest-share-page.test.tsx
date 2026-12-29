// Opening a guest link replaces the page and the button that asked for it: focus follows, and the
// suggestion box has it back once a suggestion was sent.
import { afterAll, afterEach, beforeEach, expect, jest, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'https://adea.test/guest' })

const link = { shareId: 'share-1', token: 't', key: 'k' }
const real = await import('../src/lib/guest-share-open')
let sent: string[] = []
let revoked = false
void mock.module('../src/lib/guest-share-open', () => ({
  ...real,
  takeGuestLink: () => link,
  keptGuestBinding: () => undefined,
  guestBinding: () => 'binding',
  openGuestShare: async () => ({
    status: revoked ? 'gone' : 'open',
    opened: {
      allowFeedback: true,
      expiresAt: '2030-01-01T00:00:00.000Z',
      snapshot: {
        title: 'Release plan',
        sharedBy: 'Sam',
        messages: [{ author: 'Sam', role: 'person', text: 'Ship it' }],
      },
    },
  }),
  suggestToOwner: async (_link: unknown, _binding: string, text: string) => {
    sent.push(text)
    return 'sent'
  },
}))

const { render } = await import('@solidjs/web')
const { GuestSharePage } = await import('../src/components/guest-share-page')

let dispose: (() => void) | undefined
beforeEach(() => {
  sent = []
  revoked = false
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
})
afterAll(async () => {
  mock.restore()
  await GlobalRegistrator.unregister()
})

async function until(check: () => boolean) {
  for (let turn = 0; turn < 200 && !check(); turn += 1)
    await new Promise((resolve) => setTimeout(resolve, 5))
}

test('focus follows the shared conversation in, and stays in the suggestion box', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  dispose = render(() => <GuestSharePage />, container)
  const button = (name: string) =>
    [...container.querySelectorAll('button')].find((each) => each.textContent?.trim() === name)!
  await until(() => Boolean(button('Open shared conversation')))
  button('Open shared conversation').focus()
  button('Open shared conversation').click()
  await until(() => container.querySelector('h1')?.textContent === 'Release plan')
  expect(document.activeElement).toBe(container.querySelector('h1'))

  const box = container.querySelector('textarea')!
  box.value = 'Looks good'
  box.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => !button('Send suggestion').disabled)
  button('Send suggestion').focus()
  button('Send suggestion').click()
  // The browser drops focus from a control as it is disabled; happy-dom leaves it.
  button('Send suggestion').blur()
  await until(() => sent.length === 1 && box.value === '')
  expect(document.activeElement).toBe(box)
})

test('a revoked conversation leaves a page nobody has touched for a while', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  dispose = render(() => <GuestSharePage />, container)
  const open = () =>
    [...container.querySelectorAll('button')].find(
      (each) => each.textContent?.trim() === 'Open shared conversation'
    )
  await until(() => Boolean(open()))
  jest.useFakeTimers()
  try {
    open()!.click()
    await jest.advanceTimersByTimeAsync(10)
    expect(container.textContent).toContain('Ship it')
    // Longer than an unattended page keeps its ordinary polls going.
    await jest.advanceTimersByTimeAsync(20 * 60_000)
    expect(container.textContent).toContain('Ship it')
    revoked = true
    await jest.advanceTimersByTimeAsync(60_000)
    expect(container.textContent).not.toContain('Ship it')
  } finally {
    jest.useRealTimers()
  }
})
