import {
  isShortcutChanged,
  sameChord,
  setShortcutPlatform,
  shortcutBindings,
  shortcutEntry,
} from '@adea-ai/dev-view/shortcuts'
import {
  isShortcutOff,
  resetShortcuts,
  setShortcutChord,
} from '@adea-ai/dev-view/shortcut-settings'
import { RoamError } from '@adea-ai/types/roam/core'
import type { RoamCommandOps, RoamKeyChange } from '@adea-ai/types/roam/commands'
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { commandAvailability } from '../../src/roam/commands/command-scope'
import { mergeBindings, syncShortcuts } from '../../src/roam/commands/shortcut-sync'
import { fakeRoam } from './roam-views-fake'
import { promisesSettled } from './until'

const READ = 'agent.mark-all-read'
const UNREAD = 'agent.mark-unread'
const ALT_X = { key: 'x', alt: true }

/** Only what was saved is left, as when the app starts again. */
const restart = () => {
  const state = (globalThis as Record<symbol, unknown>)[
    Symbol.for('adea.dev-view.shortcut-rebinding')
  ] as Record<string, unknown>
  Object.assign(state, {
    loaded: false,
    unsaved: false,
    overrides: new Map(),
    effective: undefined,
  })
}

beforeEach(() => {
  setShortcutPlatform('linux')
  resetShortcuts()
})
afterAll(() => {
  resetShortcuts()
  setShortcutPlatform(undefined)
})

function memory() {
  const kept = new Map<string, string>()
  return {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
  }
}

/** One person's preference in Roam, and this computer's connection to it. */
function account(mine: Record<string, unknown> = {}, storage = memory(), person = 'per_1') {
  const held = { mine, offline: false }
  const states: string[] = []
  const roam = fakeRoam<RoamCommandOps>({
    'commands.setKeys': ({ changes }: { changes: Record<string, RoamKeyChange | null> }) => {
      if (held.offline) throw new RoamError('unavailable')
      const next = { ...held.mine }
      for (const [id, change] of Object.entries(changes))
        if (change === null) delete next[id]
        else next[id] = change
      held.mine = next
      return next
    },
  })
  const start = () =>
    syncShortcuts({
      roam: roam.connection,
      person,
      storage,
      onState: (state) => states.push(state),
    })
  const tell = async () => {
    roam.emit('commands.keys', { mine: held.mine, pi: {}, admin: {} })
    await promisesSettled()
  }
  return { held, roam, start, states, storage, tell }
}

describe('shortcuts kept with the person', () => {
  test('a change made here is sent under this app’s own id, and only that change', async () => {
    const other = { 'pi.new': { add: ['mod+n'] }, 'adea.mac.agent.mark-unread': { add: ['cmd+u'] } }
    const { held, roam, start, states, tell } = account({ ...other })
    const stop = start()
    await tell()
    expect(roam.calls).toEqual([])
    expect(states).toEqual(['synced'])
    setShortcutChord(UNREAD, ALT_X)
    await promisesSettled()
    expect(held.mine).toEqual({ ...other, 'adea.linux.agent.mark-unread': { add: ['alt+x'] } })
    setShortcutChord(UNREAD, null)
    await promisesSettled()
    expect(held.mine['adea.linux.agent.mark-unread']).toEqual({ add: [] })
    resetShortcuts(UNREAD)
    await promisesSettled()
    expect(held.mine).toEqual(other)
    stop()
  })

  test('a change made on another computer applies here, reset and turned off included', async () => {
    const { held, roam, start, tell } = account({
      'adea.linux.agent.mark-unread': { add: ['alt+x'] },
      'adea.linux.agent.mark-all-read': { add: [] },
    })
    const stop = start()
    await tell()
    expect(shortcutEntry(UNREAD).chord).toEqual(ALT_X)
    expect(isShortcutOff(READ)).toBe(true)
    held.mine = {}
    await tell()
    expect(isShortcutChanged(UNREAD) || isShortcutChanged(READ)).toBe(false)
    expect(roam.calls).toEqual([])
    stop()
  })

  test('a change made while disconnected is sent later without undoing one made elsewhere', async () => {
    const { held, roam, start, states, tell } = account()
    const stop = start()
    await tell()
    held.offline = true
    setShortcutChord(UNREAD, ALT_X)
    await promisesSettled()
    expect(states.at(-1)).toBe('device')
    expect(shortcutEntry(UNREAD).chord).toEqual(ALT_X)
    roam.end('commands.keys', new RoamError('unavailable'))
    stop()

    held.offline = false
    held.mine = { 'adea.linux.agent.mark-all-read': { add: ['alt+y'] } }
    const again = start()
    await tell()
    expect(held.mine).toEqual({
      'adea.linux.agent.mark-all-read': { add: ['alt+y'] },
      'adea.linux.agent.mark-unread': { add: ['alt+x'] },
    })
    expect(shortcutBindings()).toEqual({ [UNREAD]: 'alt+x', [READ]: 'alt+y' })
    expect(states.at(-1)).toBe('synced')
    again()
  })

  test('another person on this computer gets their own keys and none of the last person’s', async () => {
    const storage = memory()
    const first = account({}, storage, 'per_1')
    const stop = first.start()
    await first.tell()
    setShortcutChord(UNREAD, ALT_X)
    await promisesSettled()
    stop()
    const second = account({}, storage, 'per_2')
    const stopSecond = second.start()
    await second.tell()
    expect(second.held.mine).toEqual({})
    expect(isShortcutChanged(UNREAD)).toBe(false)
    stopSecond()
    const back = account(first.held.mine, storage, 'per_1')
    const stopBack = back.start()
    await back.tell()
    expect(shortcutEntry(UNREAD).chord).toEqual(ALT_X)
    stopBack()
  })

  test('keeps a shortcut that only a newer version of the app knows', async () => {
    const newer = { 'adea.linux.future.command': { add: ['alt+q'] } }
    const { held, start, tell } = account({ ...newer })
    const stop = start()
    await tell()
    setShortcutChord(UNREAD, ALT_X)
    await promisesSettled()
    await tell()
    resetShortcuts(UNREAD)
    await promisesSettled()
    expect(held.mine).toEqual(newer)
    stop()
  })

  describe('after this computer could not keep or read its own copy', () => {
    const SAVED = 'adea:shortcut-overrides:v2'
    const mine = {
      'adea.linux.agent.mark-unread': { add: ['alt+x'] },
      'adea.linux.agent.mark-all-read': { add: [] },
    }
    let device: ReturnType<typeof memory> & { removeItem: (key: string) => void }
    let refused: string | undefined
    beforeEach(() => {
      const kept = new Map<string, string>()
      refused = undefined
      device = {
        getItem: (key) => kept.get(key) ?? null,
        setItem: (key, value) => {
          if (key === refused) throw new Error('QuotaExceededError')
          kept.set(key, value)
        },
        removeItem: (key) => void kept.delete(key),
      }
      Object.defineProperty(globalThis, 'localStorage', { value: device, configurable: true })
      restart()
    })
    afterEach(() => {
      Reflect.deleteProperty(globalThis, 'localStorage')
      restart()
    })
    test('damaged saved shortcuts never remove the person’s shortcuts elsewhere', async () => {
      const { held, start, tell } = account({ ...mine }, device)
      const stop = start()
      await tell()
      stop()
      device.setItem(SAVED, '{"version":2,"bin')
      restart()
      // A change before the connection is back saves a new, shorter list.
      setShortcutChord('app.search', null)
      restart()
      const again = start()
      await tell()
      expect(held.mine).toMatchObject(mine)
      expect(shortcutBindings()).toEqual({ [UNREAD]: 'alt+x', [READ]: null, 'app.search': null })
      again()
    })

    test('a change this computer could not save is not undone everywhere at the next start', async () => {
      const { held, start, tell } = account({}, device)
      const stop = start()
      await tell()
      refused = SAVED
      held.mine = { ...mine }
      await tell()
      stop()
      restart()
      refused = undefined
      const again = start()
      await tell()
      expect(held.mine).toEqual(mine)
      expect(shortcutBindings()).toEqual({ [UNREAD]: 'alt+x', [READ]: null })
      again()
    })

    test('keys only a newer version can use stay with the person', async () => {
      const later = { ...mine, 'adea.linux.agent.later': { add: ['alt+j'] } }
      const bindings = { [UNREAD]: 'alt+x', [READ]: null, 'agent.later': 'alt+j' }
      // What the newer version left on this computer.
      device.setItem(SAVED, JSON.stringify({ version: 2, platform: 'linux', bindings }))
      device.setItem(
        'adea:shortcut-sync:v1',
        JSON.stringify({ person: 'per_1', platform: 'linux', bindings })
      )
      const { held, start, tell } = account({ ...later }, device)
      const stop = start()
      await tell()
      expect(held.mine).toEqual(later)
      stop()
    })
  })

  test('a computer new to the person adds what they lack and gives way where they differ', () => {
    expect(mergeBindings({ a: '1', b: '2' }, { b: '3' }, undefined)).toEqual({ a: '1', b: '3' })
    expect(mergeBindings({}, { a: '1' }, { a: '1' })).toEqual({})
    expect(mergeBindings({ a: null }, {}, { a: null })).toEqual({})
  })
})

test('a command is offered only with the right it uses, and in the state it needs', () => {
  const viewer = { may: ['read'], working: false }
  const member = { may: ['read', 'send', 'stop'], working: false }
  expect(commandAvailability(undefined, { tick: 'send' }).available).toBe(false)
  expect(commandAvailability(viewer, { tick: 'send' }).available).toBe(false)
  expect(commandAvailability(member, { tick: 'send' }).available).toBe(true)
  const stop = { tick: 'stop', while: 'working' } as const
  expect(commandAvailability(member, stop)).toEqual({
    available: false,
    reason: 'The agent is not working.',
  })
  expect(commandAvailability({ ...member, working: true }, stop).available).toBe(true)
})

test('two shortcuts given the same keys on two computers do not both run', async () => {
  const { roam, start, tell } = account({ [`adea.linux.${UNREAD}`]: { add: ['alt+x'] } })
  setShortcutChord(READ, ALT_X)
  const stop = start()
  await tell()
  expect([READ, UNREAD].filter((id) => sameChord(shortcutEntry(id).chord, ALT_X))).toHaveLength(1)
  // The two computers do not go on correcting each other.
  const sent = roam.calls.length
  await tell()
  expect(roam.calls).toHaveLength(sent)
  stop()
})
