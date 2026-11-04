// The "Open at login" row, exercised as a person uses it. It shows only where the shell can
// register a login item, the switch reflects the shell's answer after each change, and a refused
// change says so and leaves the switch as it was. The DOM is registered before the components load
// because Solid's browser build decides what it is when it is imported.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { LoginItemService, LoginItemStatus } from '../../src/platform'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { LoginItemSetting } = await import('../../src/login-item-setting')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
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

function mount(service: LoginItemService) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(() => <LoginItemSetting service={service} />, container))
  const toggle = () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')
  return { container, toggle }
}

describe('Open at login', () => {
  test('shows nothing where the shell cannot register a login item', async () => {
    const { container } = mount({
      status: async () => ({ supported: false, enabled: false }),
      setEnabled: async () => ({ supported: false, enabled: false }),
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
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
    const { container, toggle } = mount({
      status: async () => ({ supported: true, enabled: false }),
      setEnabled: async () => {
        throw new Error('login_item_unavailable')
      },
    })
    await waitFor(() => toggle() !== null, 'the switch')
    toggle()!.click()
    await waitFor(() => container.textContent!.includes('Could not change this.'), 'the notice')
    expect(toggle()!.checked).toBe(false)
  })
})
