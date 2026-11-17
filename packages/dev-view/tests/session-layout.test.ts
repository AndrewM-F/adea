import { expect, test } from 'bun:test'

import { DEV_SESSION_LAYOUT_STORAGE_KEY, readDevSessionLayout } from '../src/layout/session-layout'
import { clampSidebarSplit, readSidebarSplit } from '../src/sidebar/sidebar-split'

function memoryStorage(entries: Record<string, string> = {}) {
  const map = new Map(Object.entries(entries))
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  }
}

test('the session layout is vertical until the person picks horizontal', () => {
  expect(readDevSessionLayout(memoryStorage())).toBe('vertical')
  expect(
    readDevSessionLayout(memoryStorage({ [DEV_SESSION_LAYOUT_STORAGE_KEY]: 'horizontal' }))
  ).toBe('horizontal')
  expect(readDevSessionLayout(memoryStorage({ [DEV_SESSION_LAYOUT_STORAGE_KEY]: 'grid' }))).toBe(
    'vertical'
  )
})

test('the old Tabs switch, when on, carries over once as the horizontal layout', () => {
  const storage = memoryStorage({ 'adea.dev-tabs.enabled.v1': 'true' })
  expect(readDevSessionLayout(storage)).toBe('horizontal')
  expect(storage.map.get(DEV_SESSION_LAYOUT_STORAGE_KEY)).toBe('horizontal')
  expect(storage.map.has('adea.dev-tabs.enabled.v1')).toBe(false)
})

test('the sidebar split starts at half and stays between 15% and 85%', () => {
  expect(readSidebarSplit(memoryStorage())).toBe(0.5)
  expect(readSidebarSplit(memoryStorage({ 'adea.dev-sidebar.split.v1': '0.3' }))).toBe(0.3)
  expect(readSidebarSplit(memoryStorage({ 'adea.dev-sidebar.split.v1': 'nope' }))).toBe(0.5)
  expect(clampSidebarSplit(0.02)).toBe(0.15)
  expect(clampSidebarSplit(0.99)).toBe(0.85)
})
