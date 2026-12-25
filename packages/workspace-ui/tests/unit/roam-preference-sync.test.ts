// The device's theme mode and output detail against a Roam that several devices share: they
// converge, a choice made before Roam is kept, and one person's values never become another's.
import { describe, expect, test } from 'bun:test'
import { RoamError, type RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamPreferenceOps, RoamPreferences } from '@adea-ai/types/roam/preferences'

import {
  detailCodec,
  ROAM_PREFERENCES_KEY,
  syncRoamPreferences,
  themeCodec,
} from '../../src/roam/preference-sync'
import { promisesSettled } from './until'

type Values = RoamPreferences['values']
type Listener = { person: string; send(): void }

/** One Roam with each person's own values, and a connection for each device. */
function fakeRoam() {
  const people = new Map<string, Values>()
  const listeners = new Set<Listener>()
  const writes: string[] = []
  const state = { fail: false }
  const valuesOf = (person: string): Values =>
    people.get(person) ?? {
      theme: { version: 1, value: 'system' },
      language: { version: 1, value: null },
      detail: { version: 1, value: 2 },
      shortcuts: { version: 1, value: {} },
    }
  const connect = (person: string) =>
    ({
      async call(op: string, input: { name: keyof Values; version: number; value: unknown }) {
        if (op !== 'preferences.set') throw new Error(op)
        await Promise.resolve()
        if (state.fail) throw new RoamError('unavailable')
        writes.push(`${person} ${input.name} ${String(input.value)}`)
        people.set(person, {
          ...valuesOf(person),
          [input.name]: { version: input.version, value: input.value },
        })
        for (const each of listeners) if (each.person === person) each.send()
      },
      watch(_op: string, _input: unknown, handlers: { onEvent(event: RoamPreferences): void }) {
        const listener = {
          person,
          send: () => handlers.onEvent({ kind: 'preferences', person, values: valuesOf(person) }),
        }
        listeners.add(listener)
        listener.send()
        return () => listeners.delete(listener)
      },
    }) as unknown as RoamConnection<RoamPreferenceOps>
  return { connect, valuesOf, writes, state }
}

function setting<Value extends string>(value: Value) {
  const listeners = new Set<() => void>()
  let current = value
  const write = (next: Value) => {
    current = next
    for (const listener of listeners) listener()
  }
  return {
    read: () => current,
    write,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

function device(
  theme: 'system' | 'light' | 'dark' = 'system',
  detail: 'minimal' | 'standard' | 'detailed' = 'minimal'
) {
  const saved = new Map<string, string>()
  const storage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => void saved.set(key, value),
  }
  const themeSetting = { ...themeCodec, ...setting(theme) }
  const detailSetting = { ...detailCodec, ...setting(detail) }
  return {
    theme: themeSetting,
    detail: detailSetting,
    saved,
    follow: (roam: RoamConnection<RoamPreferenceOps>) =>
      syncRoamPreferences({ roam, theme: themeSetting, detail: detailSetting, storage }),
  }
}

describe('Roam preferences on a device', () => {
  test('keeps what was chosen before Roam, and the second device takes it', async () => {
    const roam = fakeRoam()
    const first = device('dark', 'detailed')
    first.follow(roam.connect('ana'))
    await promisesSettled()
    expect(roam.valuesOf('ana').theme?.value).toBe('dark')
    expect(roam.valuesOf('ana').detail?.value).toBe(4)
    expect(first.theme.read()).toBe('dark')

    const second = device('light', 'standard')
    second.follow(roam.connect('ana'))
    await promisesSettled()
    expect(second.theme.read()).toBe('dark')
    expect(second.detail.read()).toBe('detailed')
  })

  test('a change on either device reaches the other, and settles', async () => {
    const roam = fakeRoam()
    const [first, second] = [device(), device()]
    first.follow(roam.connect('ana'))
    second.follow(roam.connect('ana'))
    await promisesSettled()
    first.theme.write('light')
    await promisesSettled()
    expect(second.theme.read()).toBe('light')
    second.theme.write('dark')
    second.detail.write('standard')
    await promisesSettled()
    expect(first.theme.read()).toBe('dark')
    expect(first.detail.read()).toBe('standard')
    const { length } = roam.writes
    await promisesSettled()
    expect(roam.writes).toHaveLength(length)
  })

  test('quick changes end on the last one everywhere', async () => {
    const roam = fakeRoam()
    const [first, second] = [device(), device()]
    first.follow(roam.connect('ana'))
    second.follow(roam.connect('ana'))
    await promisesSettled()
    first.theme.write('light')
    first.theme.write('dark')
    await promisesSettled()
    expect([first.theme.read(), second.theme.read(), roam.valuesOf('ana').theme?.value]).toEqual([
      'dark',
      'dark',
      'dark',
    ])
  })

  test('the next person on a device gets their own values, never the last person’s', async () => {
    const roam = fakeRoam()
    const shared = device('dark', 'detailed')
    const stop = shared.follow(roam.connect('ana'))
    await promisesSettled()
    stop()
    roam.writes.length = 0
    const stopBen = shared.follow(roam.connect('ben'))
    await promisesSettled()
    expect(roam.writes).toEqual([])
    expect(shared.theme.read()).toBe('system')
    expect(shared.detail.read()).toBe('standard')
    stopBen()
    shared.follow(roam.connect('ana'))
    await promisesSettled()
    expect(shared.theme.read()).toBe('dark')
    expect(roam.valuesOf('ben').theme?.value).toBe('system')
  })

  test('a change made while this device was away wins over what it last agreed', async () => {
    const roam = fakeRoam()
    const [first, second] = [device(), device()]
    const stop = first.follow(roam.connect('ana'))
    await promisesSettled()
    stop()
    second.follow(roam.connect('ana'))
    await promisesSettled()
    second.theme.write('light')
    await promisesSettled()
    first.theme.write('dark')
    first.follow(roam.connect('ana'))
    await promisesSettled()
    expect(first.theme.read()).toBe('light')
  })

  test('a failed save keeps the choice here and sends it with the next change', async () => {
    const roam = fakeRoam()
    const first = device()
    first.follow(roam.connect('ana'))
    await promisesSettled()
    roam.state.fail = true
    first.theme.write('dark')
    await promisesSettled()
    expect(first.theme.read()).toBe('dark')
    expect(roam.valuesOf('ana').theme?.value).toBe('system')
    roam.state.fail = false
    first.detail.write('detailed')
    first.theme.write('dark')
    await promisesSettled()
    expect(roam.valuesOf('ana').theme?.value).toBe('dark')
  })

  test('leaves alone what this Adea does not know, and a damaged record', async () => {
    const roam = fakeRoam()
    const connection = roam.connect('ana')
    await connection.call('preferences.set', { name: 'theme', version: 1, value: 'sepia' })
    await connection.call('preferences.set', { name: 'detail', version: 1, value: 3 })
    roam.writes.length = 0
    const first = device('dark', 'detailed')
    first.saved.set(ROAM_PREFERENCES_KEY, '{broken')
    first.follow(connection)
    await promisesSettled()
    expect(first.theme.read()).toBe('dark')
    expect(first.detail.read()).toBe('detailed')
    expect(roam.writes).toEqual([])
  })
})
