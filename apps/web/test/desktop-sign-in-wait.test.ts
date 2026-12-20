import { describe, expect, test } from 'bun:test'

import {
  createDesktopSignInWait,
  DESKTOP_SIGN_IN_TIMEOUT_MESSAGE,
  DESKTOP_SIGN_IN_WAIT_MS,
  DESKTOP_SIGN_IN_LINK_USED_MESSAGE,
  desktopSignInRefusalMessage,
} from '../src/lib/desktop-sign-in-wait'

/** A manual clock: timers fire only when the test says so. */
function clock() {
  const timers = new Map<number, { run: () => void; ms: number }>()
  let next = 0
  return {
    timers,
    setTimer: (run: () => void, ms: number) => {
      timers.set(++next, { run, ms })
      return next
    },
    clearTimer: (handle: unknown) => void timers.delete(handle as number),
    fire() {
      for (const [id, timer] of timers) {
        timers.delete(id)
        timer.run()
      }
    },
  }
}

function harness() {
  const time = clock()
  const abandoned: Array<{ previous: string; message: string }> = []
  const wait = createDesktopSignInWait<string>({
    onAbandon: (previous, message) => abandoned.push({ previous, message }),
    setTimer: time.setTimer,
    clearTimer: time.clearTimer,
  })
  return { time, abandoned, wait }
}

const REASONS = [
  'malformed',
  'untrusted-target',
  'credential-bearing',
  'duplicate-parameters',
  'unexpected-parameters',
  'fragment-present',
  'wrong-instance',
  'replay',
  'no-pending-attempt',
  'binding-failed',
  'delivery-failed',
] as const

describe('desktop sign-in wait (#267)', () => {
  test('an unanswered sign-in is abandoned after the attempt lifetime', () => {
    const { time, abandoned, wait } = harness()
    wait.start('guest')
    expect([...time.timers.values()].map((timer) => timer.ms)).toEqual([DESKTOP_SIGN_IN_WAIT_MS])
    time.fire()
    expect(abandoned).toEqual([{ previous: 'guest', message: DESKTOP_SIGN_IN_TIMEOUT_MESSAGE }])
    expect(wait.previous()).toBeUndefined()
  })

  for (const reason of REASONS)
    test(`a ${reason} refusal ends the wait with its sentence`, () => {
      const { time, abandoned, wait } = harness()
      wait.start('guest')
      wait.refuse(reason)
      expect(abandoned).toEqual([
        { previous: 'guest', message: desktopSignInRefusalMessage(reason) },
      ])
      // The timer is gone: no second abandon later.
      expect(time.timers.size).toBe(0)
    })

  test('a refusal with no sign-in in flight abandons nothing and says so', () => {
    const { abandoned, wait } = harness()
    // False: the entry then toasts the refusal itself (a used link opened again).
    expect(wait.refuse('replay')).toBe(false)
    expect(abandoned).toEqual([])
    wait.start('guest')
    expect(wait.refuse('replay')).toBe(true)
    expect(abandoned).toEqual([{ previous: 'guest', message: DESKTOP_SIGN_IN_LINK_USED_MESSAGE }])
  })

  test('a delivered callback settles the wait; the timer never fires', () => {
    const { time, abandoned, wait } = harness()
    wait.start('guest')
    wait.settle()
    time.fire()
    expect(abandoned).toEqual([])
  })

  test('signing in again restarts the wait with one timer', () => {
    const { time, abandoned, wait } = harness()
    wait.start('guest')
    wait.start('guest')
    expect(time.timers.size).toBe(1)
    time.fire()
    expect(abandoned).toHaveLength(1)
  })

  test('every reason has a sentence and none echoes callback contents', () => {
    for (const reason of [...REASONS, undefined]) {
      const message = desktopSignInRefusalMessage(reason)
      expect(message).toMatch(/[Ss]ign in again\.$|Click Sign in to get a new one\.$/u)
      expect(message).not.toMatch(/code=|state=|nonce=|adea:\/\//u)
    }
  })

  test('a link opened again after it was used says so and points at Sign in', () => {
    for (const reason of ['replay', 'no-pending-attempt'])
      expect(desktopSignInRefusalMessage(reason)).toBe(
        'This sign-in link was already used. Click Sign in to get a new one.'
      )
    expect(DESKTOP_SIGN_IN_LINK_USED_MESSAGE).toBe(desktopSignInRefusalMessage('replay'))
  })
})
