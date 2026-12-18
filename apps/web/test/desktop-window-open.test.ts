// "Open in new window" (adea#404): a refusal from the shell, the pop-out cap included, or a shell
// that never answers, ends in one short toast rather than nothing.
import { expect, test } from 'bun:test'

import {
  desktopWindowOpenFailure,
  openDesktopWindow,
  openDesktopWindowOrToast,
} from '../src/lib/desktop-bridge'

const target = { kind: 'project', projectId: 'project', title: 'Example' } as const
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

test('the pop-out cap gets its own short message; anything else a generic one', () => {
  expect(desktopWindowOpenFailure(new Error('app_window_limit'))).toBe(
    'Too many windows open. Close one first.'
  )
  expect(desktopWindowOpenFailure(new Error('app_window_unavailable'))).toBe(
    'Couldn’t open a new window.'
  )
  expect(desktopWindowOpenFailure('nope')).toBe('Couldn’t open a new window.')
})

test('a window-limit refusal from the shell is toasted', async () => {
  const toasts: string[] = []
  openDesktopWindowOrToast(
    target,
    (message) => toasts.push(message),
    async () => {
      throw new Error('app_window_limit')
    }
  )
  await settle()
  expect(toasts).toEqual(['Too many windows open. Close one first.'])
})

test('an opened window says nothing', async () => {
  const toasts: string[] = []
  openDesktopWindowOrToast(
    target,
    (message) => toasts.push(message),
    async () => undefined
  )
  await settle()
  expect(toasts).toEqual([])
})

test('the limit travels through the bridge, and a shell that never answers times out', async () => {
  const bridge = globalThis as { window?: unknown }
  const previous = bridge.window
  try {
    bridge.window = {
      __adeaDesktop: {
        invoke: async (cmd: string) => {
          expect(cmd).toBe('desktop_window_open')
          throw new Error('app_window_limit')
        },
        listen: async () => () => undefined,
      },
    }
    await expect(openDesktopWindow(target)).rejects.toThrow('app_window_limit')
    bridge.window = {
      __adeaDesktop: {
        invoke: () => new Promise(() => undefined),
        listen: async () => () => undefined,
      },
    }
    await expect(openDesktopWindow(target, 20)).rejects.toThrow('app_window_timeout')
  } finally {
    bridge.window = previous
  }
})
