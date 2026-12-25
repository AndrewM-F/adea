// While a framed app has the focus, the window's shortcuts still reach the window; what the person
// types in the app stays there.
import { afterAll, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { forwardWindowKeys } = await import('../../src/frame-client')

const sent: string[] = []
forwardWindowKeys(window, (message) => {
  if (message.type === 'key') sent.push(message.key.key)
})
beforeEach(() => {
  sent.length = 0
  document.body.innerHTML = '<button>Go</button><input /><div contenteditable="true"></div>'
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const press = (selector: string, init: KeyboardEventInit) =>
  document
    .querySelector(selector)!
    .dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))

test('Ctrl, Cmd, Alt and function-key shortcuts reach the window', () => {
  press('button', { key: 'k', ctrlKey: true })
  press('button', { key: 'k', metaKey: true })
  press('button', { key: '2', altKey: true })
  press('button', { key: 'T', altKey: true, shiftKey: true })
  press('button', { key: 'F2' })
  expect(sent).toEqual(['k', 'k', '2', 'T', 'F2'])
})

test('plain keys stay in the app, and so do Alt keys in its text fields', () => {
  press('button', { key: 'a' })
  press('button', { key: 'Enter', shiftKey: true })
  for (const field of ['input', '[contenteditable]']) {
    // Alt with an arrow moves by word on a Mac, and Alt with a letter writes a symbol.
    press(field, { key: 'ArrowLeft', altKey: true })
    press(field, { key: '†', altKey: true })
  }
  expect(sent).toEqual([])
  press('input', { key: 'k', ctrlKey: true })
  expect(sent).toEqual(['k'])
})
