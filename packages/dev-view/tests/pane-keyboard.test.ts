// Which panes take the keyboard when a session's saved layout arrives.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
afterAll(() => GlobalRegistrator.unregister())
afterEach(() => document.body.replaceChildren())

const { panesTakeKeys } = await import('../src/layout/pane-keyboard')

function focused(html: string): Element | null {
  document.body.innerHTML = html
  document.querySelector<HTMLElement>('[data-focused]')!.focus()
  return document.activeElement
}

test('a page that shows its first session leaves the keyboard at its top', () => {
  expect(document.activeElement === document.body).toBe(true)
  expect(panesTakeKeys(document.activeElement, undefined)).toBe(false)
  expect(panesTakeKeys(null, undefined)).toBe(false)
})

test('a menu opened before the first session is on show keeps the keyboard', () => {
  const item = focused(
    '<div role="menu"><div role="menuitem" tabindex="0" data-focused></div></div>'
  )
  expect(item?.getAttribute('role')).toBe('menuitem')
  expect(panesTakeKeys(item, undefined)).toBe(false)
})

test('a session switch hands the keys to the panes that came back', () => {
  expect(panesTakeKeys(document.activeElement, 'session-before')).toBe(true)
  const row = focused('<button data-focused>Fix login</button>')
  expect(panesTakeKeys(row, 'session-before')).toBe(true)
})

test('someone typing outside the panes keeps the keys; one typing in a pane follows it', () => {
  const field = focused('<input data-focused aria-label="Search" />')
  expect(panesTakeKeys(field, 'session-before')).toBe(false)
  expect(panesTakeKeys(field, undefined)).toBe(false)
  const terminal = focused('<div data-pane-id="a"><textarea data-focused></textarea></div>')
  expect(panesTakeKeys(terminal, 'session-before')).toBe(true)
  expect(panesTakeKeys(terminal, undefined)).toBe(true)
})
