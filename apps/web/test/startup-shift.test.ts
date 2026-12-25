// Holding Shift while ADEA opens turns the person's own apps off until ADEA quits. Shift used as a
// key in those first seconds (Shift+Tab, a shortcut, a capital letter) must not.
import { afterAll, afterEach, beforeEach, expect, jest, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

let copies = 0
let started = 0
let startup: typeof import('../src/lib/startup-shift')
let clock: ReturnType<typeof spyOn>

beforeEach(async () => {
  jest.useFakeTimers()
  let now = 500
  clock = spyOn(performance, 'now').mockImplementation(() => now)
  wait = (ms) => {
    now += ms
    jest.advanceTimersByTime(ms)
  }
  started = 0
  // Each window reads the module once, from its first script.
  startup = (await import(
    `../src/lib/startup-shift?window=${++copies}`
  )) as typeof import('../src/lib/startup-shift')
  startup.onStartupShift(() => (started += 1))
})
afterEach(() => {
  wait(10_000)
  clock.mockRestore()
  jest.useRealTimers()
})
afterAll(() => GlobalRegistrator.unregister())

let wait: (ms: number) => void
const key = (type: 'keydown' | 'keyup', name: string, init: KeyboardEventInit = {}) =>
  window.dispatchEvent(new KeyboardEvent(type, { key: name, ...init }))
const move = (shiftKey: boolean) =>
  window.dispatchEvent(new PointerEvent('pointermove', { shiftKey }))

test('Shift+Tab, a shortcut and a capital letter leave safe mode off', () => {
  key('keydown', 'Shift')
  wait(300)
  key('keydown', 'Tab', { shiftKey: true })
  move(true)
  wait(1_200)
  key('keyup', 'Shift')

  key('keydown', 'Control')
  key('keydown', 'Shift', { ctrlKey: true })
  wait(1_200)
  key('keydown', '#', { ctrlKey: true, shiftKey: true })
  key('keyup', 'Shift')

  key('keydown', 'Shift')
  wait(100)
  key('keyup', 'Shift')
  wait(1_200)
  expect(started).toBe(0)
})

test('Shift held on its own starts safe mode once', () => {
  key('keydown', 'Shift')
  wait(500)
  key('keydown', 'Shift', { repeat: true })
  expect(started).toBe(0)
  wait(600)
  expect(started).toBe(1)
  key('keydown', 'Shift', { repeat: true })
  expect(started).toBe(1)
})

test('Shift held since before the window opened starts it at once', () => {
  expect(startup.shiftHeldAtStart()).toBe(false)
  key('keydown', 'Shift', { repeat: true })
  expect(started).toBe(1)
  expect(startup.shiftHeldAtStart()).toBe(true)

  // A part of the app that asks later hears it at once.
  let late = 0
  startup.onStartupShift(() => (late += 1))
  expect(late).toBe(1)
})

test('macOS repeats no modifier, so the pointer tells there', () => {
  move(false)
  expect(started).toBe(0)
  move(true)
  expect(started).toBe(1)
})

test('a Shift held once ADEA has opened does nothing', () => {
  wait(5_000)
  key('keydown', 'Shift')
  wait(2_000)
  move(true)
  expect(started).toBe(0)
})
