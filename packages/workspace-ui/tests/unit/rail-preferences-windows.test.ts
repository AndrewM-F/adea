// Two windows with the same rail: the record one saves is never lost to the other's older copy.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
afterAll(() => GlobalRegistrator.unregister())

const {
  defaultRailPreferences,
  followRailPreferences,
  RAIL_PREFERENCES_STORAGE_KEY,
  readRailPreferences,
  setRailItemHidden,
} = await import('../../src/rail-preferences')

let stop: (() => void) | undefined
afterEach(() => {
  stop?.()
  localStorage.clear()
})

function openWindow(openApp: string) {
  let shown = readRailPreferences(localStorage)
  const rail = followRailPreferences({
    shown: () => shown,
    show: (next) => (shown = next),
    turnsOffOpenApp: (next) => next.hidden.includes(openApp),
  })
  stop = rail.stop
  return { rail, hidden: () => shown.hidden }
}

function otherWindowHides(id: string) {
  const next = setRailItemHidden(defaultRailPreferences, id, true)
  localStorage.setItem(RAIL_PREFERENCES_STORAGE_KEY, JSON.stringify(next))
  window.dispatchEvent(new StorageEvent('storage', { key: RAIL_PREFERENCES_STORAGE_KEY }))
}

test('an app another window took out of the rail leaves this one too and stays out', () => {
  const here = openWindow('agent')
  otherWindowHides('kanban')
  expect(here.hidden()).toEqual(['kanban'])
  here.rail.save(setRailItemHidden(here.rail.latest(), 'notes', true))
  expect(readRailPreferences(localStorage).hidden).toEqual(['kanban', 'notes'])
})

test('the app open here stays, and the next change still keeps the other window’s', () => {
  const here = openWindow('dev')
  otherWindowHides('dev')
  expect(here.hidden()).toEqual([])
  here.rail.save(setRailItemHidden(here.rail.latest(), 'notes', true))
  expect(readRailPreferences(localStorage).hidden).toEqual(['dev', 'notes'])
})
