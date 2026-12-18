// The "Open at login" row, exercised as a person uses it. It shows only where the shell can
// register a login item, the switch reflects the shell's answer after each change, and a refused
// change says so in a toast and leaves the switch as it was. The DOM is registered before the components load
// because Solid's browser build decides what it is when it is imported.
import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { LoginItemService, LoginItemStatus } from '../../src/platform'

GlobalRegistrator.register()

// Record toast titles instead of mounting a toaster; the real module goes back afterwards.
const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const toasts: string[] = []
let toastId = 0
const shown = (title: string) => {
  toasts.push(title)
  return ++toastId
}
mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    error: shown,
    warning: shown,
    info: shown,
    success: shown,
    dismiss: () => undefined,
  },
}))

const { render } = await import('@solidjs/web')
const { LoginItemSetting } = await import('../../src/login-item-setting')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  toasts.length = 0
})
afterAll(async () => {
  void mock.module(TOAST_MODULE, () => realToastModule)
  await GlobalRegistrator.unregister()
})

const { until } = await import('./until')
/** Waits for what the row shows after its async read. */
const waitFor = (check: () => boolean, what: string) => until(check, what, 5_000)

function mount(service: LoginItemService) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(() => <LoginItemSetting service={service} />, container))
  const toggle = () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')
  return { container, toggle }
}

describe('Open at login', () => {
  test('shows nothing where the shell cannot register a login item', async () => {
    let answered: Promise<LoginItemStatus> | undefined
    const { container } = mount({
      status: () => (answered = Promise.resolve({ supported: false, enabled: false })),
      setEnabled: async () => ({ supported: false, enabled: false }),
    })
    // The row reads the answer in a handler attached before this await, so it has drawn by now.
    await answered
    expect(container.textContent).not.toContain('Open at login')
  })

  test('turns on and off through the shell and follows its answer', async () => {
    let current: LoginItemStatus = { supported: true, enabled: false }
    const calls: boolean[] = []
    const { container, toggle } = mount({
      status: async () => current,
      setEnabled: async (enabled) => {
        calls.push(enabled)
        current = { supported: true, enabled }
        return current
      },
    })
    await waitFor(() => toggle() !== null, 'the switch')
    expect(container.textContent).toContain('Open at login')
    expect(toggle()!.checked).toBe(false)
    toggle()!.click()
    await waitFor(() => toggle()!.checked, 'the switch on')
    toggle()!.click()
    await waitFor(() => !toggle()!.checked, 'the switch off')
    expect(calls).toEqual([true, false])
  })

  test('a refused change says so and keeps the switch where it was', async () => {
    const { toggle } = mount({
      status: async () => ({ supported: true, enabled: false }),
      setEnabled: async () => {
        throw new Error('login_item_unavailable')
      },
    })
    await waitFor(() => toggle() !== null, 'the switch')
    toggle()!.click()
    await waitFor(() => toasts.includes('Could not change this.'), 'the toast')
    expect(toggle()!.checked).toBe(false)
  })
})
