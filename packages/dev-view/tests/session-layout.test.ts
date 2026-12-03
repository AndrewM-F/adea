import { expect, test } from 'bun:test'

import { DEV_SESSION_LAYOUT_STORAGE_KEY, readDevSessionLayout } from '../src/layout/session-layout'
import {
  SIDEBAR_SPLIT_DEFAULT,
  clampSidebarSplit,
  fittedSidebarSplit,
  readSidebarSplit,
} from '../src/sidebar/sidebar-split'

function memoryStorage(entries: Record<string, string> = {}) {
  const map = new Map(Object.entries(entries))
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  }
}

test('the session layout is horizontal until the person picks vertical', () => {
  expect(readDevSessionLayout(memoryStorage())).toBe('horizontal')
  expect(
    readDevSessionLayout(memoryStorage({ [DEV_SESSION_LAYOUT_STORAGE_KEY]: 'vertical' }))
  ).toBe('vertical')
  expect(
    readDevSessionLayout(memoryStorage({ [DEV_SESSION_LAYOUT_STORAGE_KEY]: 'horizontal' }))
  ).toBe('horizontal')
  expect(readDevSessionLayout(memoryStorage({ [DEV_SESSION_LAYOUT_STORAGE_KEY]: 'grid' }))).toBe(
    'horizontal'
  )
})

test('the old Tabs switch, when on, carries over once as the horizontal layout', () => {
  const storage = memoryStorage({ 'adea.dev-tabs.enabled.v1': 'true' })
  expect(readDevSessionLayout(storage)).toBe('horizontal')
  expect(storage.map.get(DEV_SESSION_LAYOUT_STORAGE_KEY)).toBe('horizontal')
  expect(storage.map.has('adea.dev-tabs.enabled.v1')).toBe(false)
})

test('a kept sidebar split stays between 15% and 50%; none kept is fitted', () => {
  expect(SIDEBAR_SPLIT_DEFAULT).toBe(0.5)
  expect(readSidebarSplit(memoryStorage())).toBeUndefined()
  expect(readSidebarSplit(memoryStorage({ 'adea.dev-sidebar.split.v3': '0.3' }))).toBe(0.3)
  expect(readSidebarSplit(memoryStorage({ 'adea.dev-sidebar.split.v3': 'nope' }))).toBeUndefined()
  expect(clampSidebarSplit(0.02)).toBe(0.15)
  expect(clampSidebarSplit(0.99)).toBe(0.5)
})

test('by default Projects takes what its rows need, up to half; Files takes the rest', () => {
  // Not measured yet: half.
  expect(fittedSidebarSplit(0, 800)).toBe(0.5)
  expect(fittedSidebarSplit(200, 0)).toBe(0.5)
  // Three projects (about 120px with the padding) in an 800px sidebar: the rows, rounded up, and
  // a pixel of slack so sub-pixel layout never shows a scrollbar.
  expect(fittedSidebarSplit(119.4, 800)).toBeCloseTo(121 / 800, 6)
  // More projects than half holds: half, and Projects scrolls.
  expect(fittedSidebarSplit(600, 800)).toBe(0.5)
  // One project in a tall sidebar: never under the smallest share.
  expect(fittedSidebarSplit(40, 1200)).toBe(0.15)
})
