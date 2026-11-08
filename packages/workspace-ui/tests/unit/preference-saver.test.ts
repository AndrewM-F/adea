// Overlapping Settings writes: the newest pick wins on screen, and an older
// save's response (success or failure) never rewrites it.
import { describe, expect, test } from 'bun:test'

import { createPreferenceSaver, type PreferenceSaveState } from '../../src/preference-saver'
import { PreferenceSaveOutcomeUnknown } from '../../src/preferences'

type Prefs = Readonly<{ icon: 'white' | 'violet' | 'black' }>

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function harness() {
  let shown: Prefs = { icon: 'white' }
  const states: PreferenceSaveState[] = []
  const writes = new Map<Prefs['icon'], ReturnType<typeof deferred<Prefs>>>()
  const previousValues = new Map<Prefs['icon'], Prefs>()
  const saver = createPreferenceSaver<Prefs>({
    read: () => shown,
    write: (value) => {
      shown = value
    },
    persist: (value, previous) => {
      previousValues.set(value.icon, previous)
      const pending = deferred<Prefs>()
      writes.set(value.icon, pending)
      return pending.promise
    },
    state: (next) => void states.push(next),
  })
  const pick = (icon: Prefs['icon']) => saver.saveOrRevert((current) => ({ ...current, icon }))
  return { pick, saver, writes, previousValues, states, shown: () => shown }
}

describe('preference saver', () => {
  test('a failed save puts back what was shown', async () => {
    const h = harness()
    const result = h.pick('violet')
    expect(h.shown().icon).toBe('violet')
    h.writes.get('violet')!.reject(new Error('disk full'))
    expect(await result).toBe(false)
    expect(h.shown().icon).toBe('white')
    expect(h.states).toEqual(['saving', 'error'])
  })

  test('the persistence call receives the previous value', async () => {
    const h = harness()
    const result = h.pick('violet')
    expect(h.previousValues.get('violet')).toEqual({ icon: 'white' })
    h.writes.get('violet')!.resolve({ icon: 'violet' })
    expect(await result).toBe(true)
  })

  test('an unknown save outcome keeps the optimistic value without reverting', async () => {
    const h = harness()
    const result = h.pick('violet')
    const cause = new Error('desktop request timed out')
    const outcome = new PreferenceSaveOutcomeUnknown('Preference save timed out', { cause })
    expect(outcome.cause).toBe(cause)
    h.writes.get('violet')!.reject(outcome)
    expect(await result).toBe(false)
    expect(h.shown().icon).toBe('violet')
    expect(h.states).toEqual(['saving', 'unknown'])
  })

  test('an authoritative refresh replaces a setting with an unknown save outcome', async () => {
    const h = harness()
    const result = h.pick('violet')
    h.writes.get('violet')!.reject(new PreferenceSaveOutcomeUnknown())
    await result

    const refresh = deferred<Prefs>()
    const reconciliation = h.saver.reconcile(() => refresh.promise)
    refresh.resolve({ icon: 'white' })
    expect(await reconciliation).toBe('applied')
    expect(h.shown().icon).toBe('white')
    expect(h.states.at(-1)).toBe('saved')
  })

  test('a failed authoritative refresh leaves the unknown value and status intact', async () => {
    const h = harness()
    const result = h.pick('violet')
    h.writes.get('violet')!.reject(new PreferenceSaveOutcomeUnknown())
    await result

    expect(await h.saver.reconcile(async () => Promise.reject(new Error('offline')))).toBe('failed')
    expect(h.shown().icon).toBe('violet')
    expect(h.states.at(-1)).toBe('unknown')
  })

  test('a newer save supersedes a pending authoritative refresh', async () => {
    const h = harness()
    const result = h.pick('violet')
    h.writes.get('violet')!.reject(new PreferenceSaveOutcomeUnknown())
    await result

    const refresh = deferred<Prefs>()
    const reconciliation = h.saver.reconcile(() => refresh.promise)
    const black = h.pick('black')
    h.writes.get('black')!.resolve({ icon: 'black' })
    expect(await black).toBe(true)
    refresh.resolve({ icon: 'violet' })
    expect(await reconciliation).toBe('superseded')
    expect(h.shown().icon).toBe('black')
    expect(h.states.at(-1)).toBe('saved')
  })

  test('an older failure does not restore a stale value over a newer pick that saved', async () => {
    const h = harness()
    const violet = h.pick('violet')
    const black = h.pick('black')
    h.writes.get('black')!.resolve({ icon: 'black' })
    expect(await black).toBe(true)
    h.writes.get('violet')!.reject(new Error('late failure'))
    expect(await violet).toBe(false)
    expect(h.shown().icon).toBe('black')
    expect(h.states.at(-1)).toBe('saved')
  })

  test('an older unknown outcome does not replace a newer saved outcome', async () => {
    const h = harness()
    const violet = h.pick('violet')
    const black = h.pick('black')
    h.writes.get('black')!.resolve({ icon: 'black' })
    expect(await black).toBe(true)
    h.writes.get('violet')!.reject(new PreferenceSaveOutcomeUnknown())
    expect(await violet).toBe(false)
    expect(h.shown().icon).toBe('black')
    expect(h.states.at(-1)).toBe('saved')
  })

  test('a newer definite failure preserves an older unresolved unknown outcome', async () => {
    const h = harness()
    const violet = h.pick('violet')
    const black = h.pick('black')
    h.writes.get('violet')!.reject(new PreferenceSaveOutcomeUnknown())
    expect(await violet).toBe(false)
    h.writes.get('black')!.reject(new Error('request failed before dispatch'))
    expect(await black).toBe(false)
    expect(h.shown().icon).toBe('black')
    expect(h.states.at(-1)).toBe('unknown')
  })

  test('an older success does not replace a newer unknown outcome', async () => {
    const h = harness()
    const violet = h.pick('violet')
    const black = h.pick('black')
    h.writes.get('violet')!.resolve({ icon: 'violet' })
    expect(await violet).toBe(true)
    expect(h.shown().icon).toBe('black')
    h.writes.get('black')!.reject(new PreferenceSaveOutcomeUnknown())
    expect(await black).toBe(false)
    expect(h.shown().icon).toBe('black')
    expect(h.states.at(-1)).toBe('unknown')
  })

  test('an older success does not overwrite a newer pick with its stored value', async () => {
    const h = harness()
    const violet = h.pick('violet')
    const black = h.pick('black')
    h.writes.get('violet')!.resolve({ icon: 'violet' })
    await violet
    expect(h.shown().icon).toBe('black')
    h.writes.get('black')!.resolve({ icon: 'black' })
    await black
    expect(h.shown().icon).toBe('black')
  })

  test('two overlapping failures return to the persisted value, newest failing first', async () => {
    const h = harness()
    const violet = h.pick('violet')
    const black = h.pick('black')
    h.writes.get('black')!.reject(new Error('black failed'))
    expect(await black).toBe(false)
    // The older write is still in flight, so nothing is reverted yet.
    expect(h.shown().icon).toBe('black')
    h.writes.get('violet')!.reject(new Error('violet failed'))
    expect(await violet).toBe(false)
    expect(h.shown().icon).toBe('white')
    expect(h.states.at(-1)).toBe('error')
  })

  test('two overlapping failures return to the persisted value, oldest failing first', async () => {
    const h = harness()
    const violet = h.pick('violet')
    const black = h.pick('black')
    h.writes.get('violet')!.reject(new Error('violet failed'))
    expect(await violet).toBe(false)
    expect(h.shown().icon).toBe('black')
    h.writes.get('black')!.reject(new Error('black failed'))
    expect(await black).toBe(false)
    expect(h.shown().icon).toBe('white')
    expect(h.states.at(-1)).toBe('error')
  })

  test('a newest failure returns to the older pick that did persist', async () => {
    const h = harness()
    const violet = h.pick('violet')
    const black = h.pick('black')
    h.writes.get('violet')!.resolve({ icon: 'violet' })
    await violet
    expect(h.shown().icon).toBe('black')
    h.writes.get('black')!.reject(new Error('black failed'))
    await black
    expect(h.shown().icon).toBe('violet')
  })

  test('a newer pick after a failure is not undone by the older failure settling', async () => {
    const h = harness()
    const violet = h.pick('violet')
    const black = h.pick('black')
    h.writes.get('black')!.reject(new Error('black failed'))
    await black
    const white = h.pick('white')
    h.writes.get('violet')!.reject(new Error('violet failed'))
    await violet
    expect(h.shown().icon).toBe('white')
    h.writes.get('white')!.resolve({ icon: 'white' })
    await white
    expect(h.shown().icon).toBe('white')
    expect(h.states.at(-1)).toBe('saved')
  })

  test('with nothing to persist to, a save reports false and keeps nothing', async () => {
    let shown: Prefs = { icon: 'white' }
    const saver = createPreferenceSaver<Prefs>({
      read: () => shown,
      write: (value) => {
        shown = value
      },
      persist: () => undefined,
      state: () => undefined,
    })
    expect(await saver.saveOrRevert((c) => ({ ...c, icon: 'violet' }))).toBe(false)
    expect(shown.icon).toBe('white')
  })
})
