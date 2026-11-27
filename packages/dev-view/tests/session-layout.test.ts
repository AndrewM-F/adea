import { expect, test } from 'bun:test'

import { DEV_SESSION_LAYOUT_STORAGE_KEY, readDevSessionLayout } from '../src/layout/session-layout'
import {
  SIDEBAR_PROJECTS_PADDING_PX,
  autoSidebarSplit,
  clampSidebarSplit,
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

test('a kept sidebar split stays between 15% and 85%; none kept fits the projects', () => {
  expect(readSidebarSplit(memoryStorage())).toBeUndefined()
  expect(readSidebarSplit(memoryStorage({ 'adea.dev-sidebar.split.v3': '0.3' }))).toBe(0.3)
  expect(readSidebarSplit(memoryStorage({ 'adea.dev-sidebar.split.v3': 'nope' }))).toBeUndefined()
  expect(clampSidebarSplit(0.02)).toBe(0.15)
  expect(clampSidebarSplit(0.99)).toBe(0.85)
})

test('the projects take the height their rows need, with room below, up to half', () => {
  // Three rows (3 x 36px) in an 800px sidebar: the rows and their 24px of padding.
  expect(autoSidebarSplit(108, 800)).toBeCloseTo((108 + SIDEBAR_PROJECTS_PADDING_PX) / 800)
  // Never smaller than the divider allows.
  expect(autoSidebarSplit(10, 800)).toBe(0.15)
  // More projects than half the sidebar holds: an even split, and Projects scrolls.
  expect(autoSidebarSplit(900, 800)).toBe(0.5)
  expect(autoSidebarSplit(390, 800)).toBe(0.5)
  // Not measured yet: an even split.
  expect(autoSidebarSplit(108, 0)).toBe(0.5)
  expect(autoSidebarSplit(0, 800)).toBe(0.5)
})
