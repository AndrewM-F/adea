import { afterEach, beforeEach, expect, jest, test } from 'bun:test'
import {
  createWindowEventRate,
  electrobunWindowEventTimer,
  FOCUSED_WINDOW_EVENTS_MS,
  UNFOCUSED_AFTER_MS,
  UNFOCUSED_WINDOW_EVENTS_MS,
} from '../shell/src/window-event-rate'

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

const settle = () => jest.advanceTimersByTime(UNFOCUSED_AFTER_MS)

test('window events slow down once no window has the focus, and speed up with the next focus', () => {
  const set: number[] = []
  const rate = createWindowEventRate((ms) => set.push(ms) > 0)
  rate.setFocused(true)
  expect(set).toEqual([])
  // Focus moving to another Adea window: blur, then focus.
  rate.setFocused(false)
  rate.setFocused(true)
  settle()
  expect(set).toEqual([])
  rate.setFocused(false)
  jest.advanceTimersByTime(UNFOCUSED_AFTER_MS - 1)
  expect(set).toEqual([])
  jest.advanceTimersByTime(1)
  rate.setFocused(true)
  expect(set).toEqual([UNFOCUSED_WINDOW_EVENTS_MS, FOCUSED_WINDOW_EVENTS_MS])
})

test('a timer that could not be changed is tried again, and no timer is a no-op', () => {
  const set: number[] = []
  const rate = createWindowEventRate((ms) => set.push(ms) > 1)
  rate.setFocused(false)
  settle()
  rate.setFocused(false)
  settle()
  expect(set).toEqual([UNFOCUSED_WINDOW_EVENTS_MS, UNFOCUSED_WINDOW_EVENTS_MS])
  createWindowEventRate(undefined).setFocused(false)
})

test('dispose cancels a pending slowdown and ignores later focus changes', () => {
  const set: number[] = []
  const rate = createWindowEventRate((ms) => set.push(ms) > 0)
  rate.setFocused(false)
  rate.dispose()
  settle()
  rate.setFocused(true)
  rate.setFocused(false)
  settle()
  expect(set).toEqual([])
})

test('a process without the Electrobun wrapper has no timer to change', () => {
  expect(electrobunWindowEventTimer(() => undefined, '/nonexistent/libNativeWrapper.so')).toBe(
    undefined
  )
})
