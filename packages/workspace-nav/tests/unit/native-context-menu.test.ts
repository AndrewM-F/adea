import { expect, test } from 'bun:test'

import { allowsNativeContextMenu, suppressNativeContextMenu } from '../../src/native-context-menu'

// A stand-in element: `closest` answers whether the target sits in an editable field.
const target = (editable: boolean) =>
  ({ closest: () => (editable ? {} : null) }) as unknown as Element

test('only editable text keeps the native context menu', () => {
  expect(allowsNativeContextMenu(target(true))).toBe(true)
  expect(allowsNativeContextMenu(target(false))).toBe(false)
  expect(allowsNativeContextMenu(null)).toBe(false)
})

test('the guard blocks the native menu inside the element, after its own handlers, and lets go', () => {
  const listeners = new Set<(event: MouseEvent) => void>()
  const view = {
    addEventListener: (_type: string, listener: (event: MouseEvent) => void) =>
      listeners.add(listener),
    removeEventListener: (_type: string, listener: (event: MouseEvent) => void) =>
      listeners.delete(listener),
  }
  const element = { ownerDocument: { defaultView: view } } as unknown as HTMLElement
  const fire = (path: unknown[], editable = false, prevented = false) => {
    let defaultPrevented = prevented
    const event = {
      get defaultPrevented() {
        return defaultPrevented
      },
      preventDefault: () => {
        defaultPrevented = true
      },
      composedPath: () => path,
      target: target(editable),
    } as unknown as MouseEvent
    for (const listener of listeners) listener(event)
    return defaultPrevented
  }

  const release = suppressNativeContextMenu(element)
  expect(fire([element])).toBe(true)
  expect(fire([element], true)).toBe(false)
  expect(fire([{}])).toBe(false)
  release()
  expect(listeners.size).toBe(0)
  expect(fire([element])).toBe(false)
})
