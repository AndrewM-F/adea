// A waiting SSH question reaches the person once, with fixed text, when nothing on screen shows it.
import { describe, expect, test } from 'bun:test'

import {
  ASKPASS_NOTIFICATION_BODY,
  createAskpassNotifier,
  requestNativeAskpassNotification,
} from '../shell/src/notifications/askpass-notifications'

function harness(options: { focused?: boolean; enabled?: boolean } = {}) {
  let waiting: { id: string }[] = []
  const listeners = new Set<() => void>()
  let clock = 1_000_000
  let focused = options.focused ?? true
  let requests = 0
  const notifier = createAskpassNotifier({
    pending: () => waiting,
    onChange: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    windowFocused: () => focused,
    enabled: () => options.enabled ?? true,
    request: () => {
      requests += 1
    },
    now: () => clock,
  })
  return {
    notifier,
    ask(id: string) {
      waiting = [...waiting, { id }]
      for (const listener of listeners) listener()
    },
    end(id: string) {
      waiting = waiting.filter((entry) => entry.id !== id)
      for (const listener of listeners) listener()
    },
    tick(ms: number) {
      clock += ms
    },
    focus(value: boolean) {
      focused = value
    },
    requests: () => requests,
    listeners: () => listeners.size,
  }
}

describe('SSH question notifications', () => {
  test('with Settings closed, each new question is told once', () => {
    const h = harness()
    h.ask('q1')
    expect(h.requests()).toBe(1)
    // The same question changing nothing else, or ending, tells nobody again.
    h.ask('q2')
    expect(h.requests()).toBe(2)
    h.end('q1')
    h.end('q2')
    expect(h.requests()).toBe(2)
  })

  test('with Settings, Machines open in the front window, the form is enough', () => {
    const h = harness()
    h.notifier.viewed()
    h.tick(2_000)
    h.ask('q1')
    expect(h.requests()).toBe(0)
    // Closed for longer than its slowest read: the next question is told.
    h.tick(10_000)
    h.ask('q2')
    expect(h.requests()).toBe(1)
  })

  test('a window in the background is told even when Settings is open', () => {
    const h = harness({ focused: false })
    h.notifier.viewed()
    h.ask('q1')
    expect(h.requests()).toBe(1)
  })

  test('respects the person turning off "needs your input" notifications', () => {
    const h = harness({ enabled: false })
    h.ask('q1')
    expect(h.requests()).toBe(0)
  })

  test('stops listening when disposed', () => {
    const h = harness()
    h.notifier.dispose()
    expect(h.listeners()).toBe(0)
  })

  test('the OS gets fixed text only, silent when the sound is off', () => {
    const shown: unknown[] = []
    const api = { showNotification: (request: unknown) => shown.push(request) }
    expect(requestNativeAskpassNotification(api, { sound: false })).toEqual({ status: 'requested' })
    expect(shown).toEqual([{ title: 'ADEA', body: ASKPASS_NOTIFICATION_BODY, silent: true }])
    expect(requestNativeAskpassNotification(undefined)).toEqual({
      status: 'unavailable',
      reason: 'api_missing',
    })
    expect(
      requestNativeAskpassNotification({
        showNotification: () => {
          throw new Error('denied')
        },
      })
    ).toEqual({ status: 'unavailable', reason: 'request_failed' })
  })
})
