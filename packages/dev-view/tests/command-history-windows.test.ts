import { afterEach, expect, test } from 'bun:test'

import { projectCommandHistory, rememberProjectCommand } from '../src/terminal/command-history'

const KEY = 'adea.terminal.commandHistory.v1'
const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
afterEach(() => {
  if (original) Object.defineProperty(globalThis, 'window', original)
  else delete (globalThis as { window?: unknown }).window
})

test('commands from another window are kept, and signing out forgets them all', () => {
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
  const changed = () => events.dispatchEvent(Object.assign(new Event('storage'), { key: KEY }))
  rememberProjectCommand('p', 'bun test')

  entries.set(KEY, JSON.stringify({ p: ['bun lint', 'bun test'] }))
  changed()
  rememberProjectCommand('p', 'bun fmt')
  expect(JSON.parse(entries.get(KEY)!)).toEqual({ p: ['bun fmt', 'bun lint', 'bun test'] })

  entries.delete(KEY)
  changed()
  expect(projectCommandHistory('p')).toEqual([])
  rememberProjectCommand('p', 'ls')
  expect(JSON.parse(entries.get(KEY)!)).toEqual({ p: ['ls'] })
})
