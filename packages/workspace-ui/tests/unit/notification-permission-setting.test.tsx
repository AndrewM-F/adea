// Settings › Notifications › Permission, exercised as a person uses it: the OS answer in one
// word, Open System Settings only when notifications are off, Send test with its outcome as a
// toast, and a fresh read when the window comes back from System Settings. The DOM is
// registered before the components load because Solid's browser build decides what it is when it
// is imported.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type {
  NotificationPermissionService,
  NotificationPermissionStatus,
  NotificationTestResult,
} from '../../src/platform'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')

const { render } = await import('@solidjs/web')
const { NotificationPermissionSetting, notificationStatusText, notificationTestText } =
  await import('../../src/notification-permission-setting')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`the row never showed ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function service(
  patch: Partial<NotificationPermissionService> & { current?: () => NotificationPermissionStatus }
) {
  const calls: string[] = []
  const value: NotificationPermissionService = {
    status: async () => {
      calls.push('status')
      return patch.current?.() ?? { state: 'granted', canOpenSettings: true }
    },
    openSettings: async () => {
      calls.push('openSettings')
      return { opened: true }
    },
    sendTest: async () => {
      calls.push('sendTest')
      return { sent: true }
    },
    ...patch,
  }
  return { calls, value }
}

function mount(value: NotificationPermissionService) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(() => <NotificationPermissionSetting service={value} />, container))
  const button = (label: string) =>
    [...container.querySelectorAll('button')].find((element) => element.textContent === label)
  return { container, button }
}

describe('notification permission wording', () => {
  test('each OS answer has one short status; no answer shows none', () => {
    const text = (state: NotificationPermissionStatus['state']) =>
      notificationStatusText({ state, canOpenSettings: true })
    expect(text('granted')).toBe('Allowed')
    expect(text('denied')).toBe('Not allowed')
    expect(text('not_determined')).toBe('Not asked yet')
    expect(text('unknown')).toBeUndefined()
    expect(notificationStatusText(undefined)).toBeUndefined()
  })

  // Mac check of !885: "Not asked yet" beside "macOS has not allowed ADEA yet" after a test.
  test('after a test the status follows its answer until a read catches up', () => {
    const notAsked: NotificationPermissionStatus = {
      state: 'not_determined',
      canOpenSettings: true,
    }
    expect(notificationStatusText(notAsked, { sent: false, reason: 'not_allowed' })).toBe(
      'Not allowed'
    )
    expect(notificationStatusText(notAsked, { sent: false, reason: 'denied' })).toBe('Not allowed')
    expect(notificationStatusText(notAsked, { sent: true })).toBe('Allowed')
    expect(notificationStatusText(notAsked, { sent: false, reason: 'unavailable' })).toBe(
      'Not asked yet'
    )
    expect(notificationStatusText(notAsked, 'failed')).toBe('Not asked yet')
    // Linux's refusals are not a permission answer; they leave the status as read.
    expect(notificationStatusText(notAsked, { sent: false, reason: 'no_service' })).toBe(
      'Not asked yet'
    )
    // A grant read after a refused test is newer than it.
    expect(
      notificationStatusText(
        { state: 'granted', canOpenSettings: true },
        { sent: false, reason: 'not_allowed' }
      )
    ).toBe('Allowed')
  })

  test('Send test says what happened', () => {
    const results: [NotificationTestResult | 'failed', string][] = [
      [{ sent: true }, 'Sent.'],
      [{ sent: false, reason: 'denied' }, 'Not sent: notifications are off.'],
      [{ sent: false, reason: 'not_allowed' }, 'Not shown: macOS has not allowed ADEA yet.'],
      [{ sent: false, reason: 'unavailable' }, 'Could not send.'],
      [{ sent: false, reason: 'no_notifier' }, 'Not sent: notify-send is not installed.'],
      [{ sent: false, reason: 'no_service' }, 'Not sent: no notification service is running.'],
      ['failed', 'Could not send.'],
    ]
    for (const [result, text] of results) expect(notificationTestText(result)).toBe(text)
  })
})

describe('Notifications › Permission', () => {
  test('allowed shows the status and Send test, without Open System Settings', async () => {
    const { value } = service({})
    const { container, button } = mount(value)
    await waitFor(() => container.textContent!.includes('Allowed'), 'the status')
    expect(button('Send test')).toBeDefined()
    expect(button('Open System Settings')).toBeUndefined()
  })

  test('not allowed offers Open System Settings, which asks the shell', async () => {
    const { value, calls } = service({
      current: () => ({ state: 'denied', canOpenSettings: true }),
    })
    const { container, button } = mount(value)
    await waitFor(() => button('Open System Settings') !== undefined, 'Open System Settings')
    expect(container.textContent).toContain('Not allowed')
    button('Open System Settings')!.click()
    await waitFor(() => calls.includes('openSettings'), 'the pane request')
  })

  test('no pane on this platform means no Open System Settings, even when off', async () => {
    const { value } = service({ current: () => ({ state: 'denied', canOpenSettings: false }) })
    const { container, button } = mount(value)
    await waitFor(() => container.textContent!.includes('Not allowed'), 'the status')
    expect(button('Open System Settings')).toBeUndefined()
  })

  test('an unknown answer hides the status but keeps Send test', async () => {
    const { value, calls } = service({
      current: () => ({ state: 'unknown', canOpenSettings: false }),
    })
    const { container, button } = mount(value)
    await waitFor(() => calls.includes('status'), 'a status read')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(container.querySelector('[data-notification-permission-status]')).toBeNull()
    expect(button('Send test')).toBeDefined()
  })

  test('Send test reports its outcome in a toast and reads the status again', async () => {
    const { value, calls } = service({
      current: () => ({ state: 'not_determined', canOpenSettings: true }),
    })
    const { container, button } = mount(value)
    await waitFor(() => container.textContent!.includes('Not asked yet'), 'the status')
    button('Send test')!.click()
    await waitFor(() => recordedTitles().includes('Sent.'), 'the outcome')
    await waitFor(() => calls.filter((call) => call === 'status').length >= 2, 'a fresh read')
    expect(calls).toContain('sendTest')
  })

  test('a test that cannot be sent says so', async () => {
    const { value } = service({
      sendTest: async () => {
        throw new Error('bridge down')
      },
    })
    const { button } = mount(value)
    await waitFor(() => button('Send test') !== undefined, 'Send test')
    button('Send test')!.click()
    await waitFor(() => recordedTitles().includes('Could not send.'), 'the failure')
  })

  test('coming back to the window reads the status again', async () => {
    let state: NotificationPermissionStatus['state'] = 'denied'
    const { value } = service({ current: () => ({ state, canOpenSettings: true }) })
    const { container } = mount(value)
    await waitFor(() => container.textContent!.includes('Not allowed'), 'the first status')
    state = 'granted'
    window.dispatchEvent(new Event('focus'))
    await waitFor(() => container.textContent!.includes('Allowed'), 'the new status')
    expect(container.textContent).not.toContain('Not allowed')
  })

  test('turning notifications off after a test that worked shows Not allowed', async () => {
    let state: NotificationPermissionStatus['state'] = 'granted'
    const { value } = service({ current: () => ({ state, canOpenSettings: true }) })
    const { container, button } = mount(value)
    await waitFor(() => container.textContent!.includes('Allowed'), 'the first status')
    button('Send test')!.click()
    await waitFor(() => recordedTitles().includes('Sent.'), 'the outcome')
    state = 'denied'
    window.dispatchEvent(new Event('focus'))
    await waitFor(() => button('Open System Settings') !== undefined, 'the new status')
    expect(container.textContent).toContain('Not allowed')
  })
})
