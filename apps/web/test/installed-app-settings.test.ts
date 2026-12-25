import { expect, test } from 'bun:test'
import type { AppSettingField } from '@adea-ai/app-sdk/settings'

import { createInstalledAppSettings } from '../src/lib/installed-app-settings'

const FIELDS: readonly AppSettingField[] = [
  { key: 'name', type: 'text', label: 'Name', default: '' },
  { key: 'size', type: 'number', label: 'Size', default: 5 },
]

function desktopStore(initial?: Record<string, unknown>) {
  const kept: { record: Record<string, unknown> | undefined } = { record: initial }
  return {
    kept,
    store: {
      read: async () => kept.record,
      write: async (values: Readonly<Record<string, unknown>>) => {
        kept.record = { ...values }
      },
    },
  }
}

const onFailure = () => {}

test('two windows changing different settings of one app keep both', async () => {
  const { kept, store } = desktopStore({ name: 'old', size: 5 })
  const first = createInstalledAppSettings({ fields: FIELDS, store, onFailure })
  const second = createInstalledAppSettings({ fields: FIELDS, store, onFailure })
  await first.setSetting('name', 'mine')
  await second.setSetting('size', 8)
  expect(kept.record).toEqual({ name: 'mine', size: 8 })
})

test('a setting a newer version of the app stored stays', async () => {
  const { kept, store } = desktopStore({ name: 'old', size: 'huge', later: true })
  const app = createInstalledAppSettings({ fields: FIELDS, store, onFailure })
  await app.setSetting('name', 'mine')
  expect(kept.record).toEqual({ name: 'mine', size: 'huge', later: true })
  expect(app.settings()).toEqual({ name: 'mine', size: 5 })
})

test('quick changes in one window all land', async () => {
  const { kept, store } = desktopStore()
  const app = createInstalledAppSettings({ fields: FIELDS, store, onFailure })
  void app.setSetting('name', 'a')
  void app.setSetting('name', 'ab')
  await app.setSetting('size', 9)
  expect(kept.record).toEqual({ name: 'ab', size: 9 })
})

test('a change the store refuses is reported', async () => {
  let failures = 0
  const { store } = desktopStore({ name: 'kept', size: 5 })
  const app = createInstalledAppSettings({
    fields: FIELDS,
    store: {
      ...store,
      write: async () => {
        throw new Error('storage_full')
      },
    },
    onFailure: () => (failures += 1),
  })
  await app.setSetting('name', 'lost')
  expect(failures).toBe(1)
})
