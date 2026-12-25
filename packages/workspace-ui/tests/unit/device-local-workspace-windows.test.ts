// Two Adea windows share the look this computer gave its own workspaces. A change made in one must
// not undo what the other saved since this one started.
import type { WorkspaceSummary } from '@adea-ai/types'
import { expect, test } from 'bun:test'

import {
  createDeviceLocalIdentity,
  deviceLocalWorkspaceStorageKey,
} from '../../src/device-local-workspace'

const workspace = (id: string) =>
  ({ id, name: 'Home', accent: null, isPersonal: true, logo: { kind: 'home' } }) as WorkspaceSummary

/** The storage both windows of this computer share. */
function sharedStorage() {
  const values = new Map<string, string>()
  const storage = {
    blocked: false,
    getItem: (key: string) => {
      if (storage.blocked) throw new Error('blocked')
      return values.get(key) ?? null
    },
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  }
  return storage as typeof storage & Storage
}

test('a change here keeps the name and the workspace another window saved', async () => {
  const storage = sharedStorage()
  const here = createDeviceLocalIdentity(storage)
  const there = createDeviceLocalIdentity(storage)
  await there.update('home', { name: 'Studio' })
  await there.update('lab', { name: 'Lab' })
  await here.update('home', { scene: 'work' })

  const restarted = createDeviceLocalIdentity(storage)
  expect(restarted.apply(workspace('home'))).toMatchObject({ name: 'Studio', scene: 'work' })
  expect(restarted.apply(workspace('lab')).name).toBe('Lab')
})

test('a change here does not lose earlier ones when the saved look cannot be read', async () => {
  const storage = sharedStorage()
  const here = createDeviceLocalIdentity(storage)
  await here.update('home', { name: 'Studio' })
  storage.blocked = true
  await here.update('home', { scene: 'work' })
  storage.blocked = false
  expect(createDeviceLocalIdentity(storage).apply(workspace('home'))).toMatchObject({
    name: 'Studio',
    scene: 'work',
  })
  storage.setItem(deviceLocalWorkspaceStorageKey, '{cut off')
  await here.update('home', { name: 'Desk' })
  expect(createDeviceLocalIdentity(storage).apply(workspace('home'))).toMatchObject({
    name: 'Desk',
    scene: 'work',
  })
})
