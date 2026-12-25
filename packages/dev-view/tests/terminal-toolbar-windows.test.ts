import { afterEach, expect, test } from 'bun:test'

import {
  setTerminalAppearance,
  setTerminalView,
  toolbarPreferences,
  updateToolbarPreferences,
} from '../src/terminal/toolbar-preferences'

const KEY = 'adea.dev.terminal.toolbar.v1'
const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
afterEach(() => {
  if (original) Object.defineProperty(globalThis, 'window', original)
  else delete (globalThis as { window?: unknown }).window
})

test("another window's terminal settings reach this one and are not written back over", () => {
  const entries = new Map<string, string>()
  const events = new EventTarget()
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      localStorage: {
        getItem: (key: string) => entries.get(key) ?? null,
        setItem: (key: string, value: string) => void entries.set(key, value),
      },
      addEventListener: events.addEventListener.bind(events),
    },
  })
  expect(toolbarPreferences().view).toBe('adea')

  entries.set(KEY, JSON.stringify(setTerminalView(toolbarPreferences(), 'shell')))
  events.dispatchEvent(Object.assign(new Event('storage'), { key: KEY }))
  expect(toolbarPreferences().view).toBe('shell')

  updateToolbarPreferences((current) => setTerminalAppearance(current, { cursorBlink: false }))
  expect(JSON.parse(entries.get(KEY)!)).toMatchObject({
    view: 'shell',
    appearance: { cursorBlink: false },
  })
})
