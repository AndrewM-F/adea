import { expect, test } from 'bun:test'
import {
  createWindowEventRate,
  electrobunWindowEventTimer,
  FOCUSED_WINDOW_EVENTS_MS,
  UNFOCUSED_AFTER_MS,
  UNFOCUSED_WINDOW_EVENTS_MS,
} from '../shell/src/linux-window-events'

const settle = () => Bun.sleep(UNFOCUSED_AFTER_MS + 50)

test('window events slow down once no window has the focus, and speed up with the next focus', async () => {
  const set: number[] = []
  const rate = createWindowEventRate((ms) => set.push(ms) > 0)
  rate.setFocused(true)
  expect(set).toEqual([])
  // Focus moving to another Adea window: blur, then focus.
  rate.setFocused(false)
  rate.setFocused(true)
  await settle()
  expect(set).toEqual([])
  rate.setFocused(false)
  await settle()
  rate.setFocused(true)
  expect(set).toEqual([UNFOCUSED_WINDOW_EVENTS_MS, FOCUSED_WINDOW_EVENTS_MS])
})

test('a timer that could not be changed is tried again, and no timer is a no-op', async () => {
  const set: number[] = []
  const rate = createWindowEventRate((ms) => set.push(ms) > 1)
  rate.setFocused(false)
  await settle()
  rate.setFocused(false)
  await settle()
  expect(set).toEqual([UNFOCUSED_WINDOW_EVENTS_MS, UNFOCUSED_WINDOW_EVENTS_MS])
  createWindowEventRate(undefined).setFocused(false)
})

test('a process without the Electrobun wrapper has no timer to change', () => {
  expect(electrobunWindowEventTimer(() => undefined, '/nonexistent/libNativeWrapper.so')).toBe(
    undefined
  )
})
