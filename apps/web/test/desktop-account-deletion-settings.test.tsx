// Settings › Account › Delete account in the desktop app. The deletion route is injected, so the
// test needs no bridge, browser or account.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DesktopAccountCheck } from '../src/lib/desktop-account-deletion'

GlobalRegistrator.register({ url: 'http://127.0.0.1/#settings/account' })

const { render } = await import('solid-js/web')
const { DesktopAccountDeletionSettings } =
  await import('../src/components/desktop-account-deletion-settings')

const disposers: Array<() => void> = []
const calls: string[] = []
let openFailure: unknown = null
let checkResult: DesktopAccountCheck = 'exists'

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  calls.length = 0
  openFailure = null
  checkResult = 'exists'
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function mount(busy = false) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const deletion = {
    open: async () => {
      calls.push('open')
      if (openFailure) throw openFailure
    },
    check: async () => {
      calls.push('check')
      return checkResult
    },
  }
  disposers.push(
    render(() => <DesktopAccountDeletionSettings busy={busy} deletion={deletion} />, container)
  )
  return container
}

async function settle() {
  for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setTimeout(resolve, 0))
}

const button = (container: HTMLElement, label: string) =>
  [...container.querySelectorAll('button')].find((node) => node.textContent?.trim() === label)
const notice = (container: HTMLElement) =>
  container.querySelector('[data-desktop-account-deletion-notice]')?.textContent?.trim() ?? ''

describe('desktop Delete account settings', () => {
  test('says what happens, then opens the hosted page and waits for the outcome', async () => {
    const container = mount()
    expect(container.textContent).toContain('confirm with your password')
    expect(container.textContent).toContain('refuses while the account owns a team workspace')
    expect(container.textContent).toContain('This computer keeps its data')
    button(container, 'Delete account…')!.click()
    await settle()
    expect(calls).toEqual(['open'])
    expect(container.textContent).toContain('Finish in your browser')
    expect(button(container, 'Check account')).toBeDefined()
  })

  test('a failed open changes nothing and says so', async () => {
    openFailure = new Error('untrusted external url')
    const container = mount()
    button(container, 'Delete account…')!.click()
    await settle()
    expect(notice(container)).toBe('Adea could not open your browser. Nothing was changed.')
    expect(button(container, 'Delete account…')).toBeDefined()
  })

  test('an account that still exists keeps waiting; an unreachable one asks to retry', async () => {
    const container = mount()
    button(container, 'Delete account…')!.click()
    await settle()
    button(container, 'Check account')!.click()
    await settle()
    expect(notice(container)).toContain('This account still exists')
    checkResult = 'offline'
    button(container, 'Check account')!.click()
    await settle()
    expect(notice(container)).toContain('could not reach your account')
    expect(calls).toEqual(['open', 'check', 'check'])
  })

  test('a signed-out app leaves the notice to its owner', async () => {
    checkResult = 'signed_out'
    const container = mount()
    button(container, 'Delete account…')!.click()
    await settle()
    button(container, 'Check account')!.click()
    await settle()
    expect(notice(container)).toBe('')
  })

  test('an account switch during the check changes nothing and says so', async () => {
    checkResult = 'stale'
    const container = mount()
    button(container, 'Delete account…')!.click()
    await settle()
    button(container, 'Check account')!.click()
    await settle()
    expect(notice(container)).toBe('This app changed accounts while checking. Nothing was changed.')
  })

  test('cancel returns to the start; busy disables deleting', async () => {
    const container = mount()
    button(container, 'Delete account…')!.click()
    await settle()
    button(container, 'Cancel')!.click()
    await settle()
    expect(button(container, 'Delete account…')).toBeDefined()
    const busy = mount(true)
    expect(button(busy, 'Delete account…')!.disabled).toBe(true)
  })
})
