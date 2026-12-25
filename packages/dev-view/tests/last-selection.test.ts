import { afterEach, beforeEach, expect, test } from 'bun:test'

import { lastDevSelection, rememberDevSelection } from '../src/last-selection'

const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
beforeEach(() => {
  const items = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
    },
  })
})
afterEach(() => {
  if (original) Object.defineProperty(globalThis, 'localStorage', original)
  else Reflect.deleteProperty(globalThis, 'localStorage')
})

const projects = [
  { id: 'p1', sessions: [{ id: 'a', archived: false }] },
  {
    id: 'p2',
    sessions: [
      { id: 'b', archived: false },
      { id: 'c', archived: true },
    ],
  },
]

test('each workspace opens on what it last showed', () => {
  rememberDevSelection('w1', { projectId: 'p2', sessionId: 'b' })
  rememberDevSelection('w2', { projectId: 'p1' })
  expect(lastDevSelection('w1', projects)).toEqual({ projectId: 'p2', sessionId: 'b' })
  expect(lastDevSelection('w2', projects)).toEqual({ projectId: 'p1' })
  expect(lastDevSelection('w3', projects)).toBeUndefined()
})

test('what is gone since is left out, never asked for', () => {
  rememberDevSelection('w1', { projectId: 'p2', sessionId: 'c' })
  expect(lastDevSelection('w1', projects)).toEqual({ projectId: 'p2' })
  rememberDevSelection('w1', { projectId: 'removed', sessionId: 'x' })
  expect(lastDevSelection('w1', projects)).toBeUndefined()
  localStorage.setItem('adea.dev.last-selection.v1', 'not json')
  expect(lastDevSelection('w1', projects)).toBeUndefined()
})
