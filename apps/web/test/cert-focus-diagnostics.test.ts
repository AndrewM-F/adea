import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import {
  finishCertFocusDiagnostics,
  installCertFocusDiagnostics,
} from '../e2e/support/cert-focus-diagnostics'

GlobalRegistrator.register({ url: 'https://example.invalid/' })

afterEach(() => {
  finishCertFocusDiagnostics(false)
  document.body.replaceChildren()
})
afterAll(() => GlobalRegistrator.unregister())

test('failure telemetry records only bounded focus categories and allowed keyboard phases', () => {
  const secret = 'DO-NOT-RETAIN-PRIVATE-VALUE'
  history.replaceState(null, '', `/?scene=${secret}&token=${secret}`)
  installCertFocusDiagnostics()
  const menu = document.body.appendChild(document.createElement('div'))
  menu.setAttribute('role', 'menu')
  const item = menu.appendChild(document.createElement('button'))
  item.setAttribute('aria-label', secret)
  item.textContent = secret
  item.setAttribute('role', 'menuitem')
  item.focus()
  for (let i = 0; i < 30; i++) {
    item.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
  }
  item.dispatchEvent(new KeyboardEvent('keydown', { key: secret, bubbles: true }))
  item.setAttribute('role', secret)
  item.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
  const summary = finishCertFocusDiagnostics(true)!
  expect(summary.length).toBeLessThanOrEqual(4096)
  expect(summary).not.toContain(secret)
  expect(summary).not.toContain('token')
  const parsed = JSON.parse(summary)
  expect(parsed.schema).toBe('adea-cert-focus/v1')
  expect(parsed.events).toHaveLength(24)
  expect(parsed.events.at(-1)).toEqual({
    phase: 'failure',
    role: 'other',
    inside: 'menu',
    scene: true,
  })
  expect(parsed.events.some((event: { phase: string }) => event.phase === 'key-Tab')).toBeTrue()
  expect(
    parsed.events.every(
      (event: object) => Object.keys(event).toSorted().join(',') === 'inside,phase,role,scene'
    )
  ).toBeTrue()
})

test('success emits nothing and both listeners are removed on finish or replacement', () => {
  const removal = spyOn(document, 'removeEventListener')
  const removed = () => removal.mock.calls.map(([type]) => type)
  try {
    installCertFocusDiagnostics()
    installCertFocusDiagnostics()
    expect(removed()).toEqual(['focusin', 'keydown'])
    expect(finishCertFocusDiagnostics(false)).toBeUndefined()
    expect(removed()).toEqual(['focusin', 'keydown', 'focusin', 'keydown'])
    expect(finishCertFocusDiagnostics(true)).toBeUndefined()
  } finally {
    removal.mockRestore()
  }
})
