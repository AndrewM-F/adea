// Following the desktop's theme is one choice for this device: every open Adea window holds it.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'https://localhost/' })

const { flush } = await import('solid-js')
// A copy of its own: in one run of all files, an earlier file's window is the one it would hear.
const page = 'windows'
const {
  FOLLOW_SYSTEM_THEME_STORAGE_KEY,
  followSystemTheme,
  setFollowSystemTheme,
}: typeof import('../../src/system-theme') = await import(`../../src/system-theme?${page}`)

afterAll(async () => {
  localStorage.clear()
  await GlobalRegistrator.unregister()
})

/** What this window hears when another one stores its choice. */
function otherWindowStores(value: string) {
  localStorage.setItem(FOLLOW_SYSTEM_THEME_STORAGE_KEY, value)
  window.dispatchEvent(
    new StorageEvent('storage', { key: FOLLOW_SYSTEM_THEME_STORAGE_KEY, newValue: value })
  )
  flush()
}

test('a theme picked in another window stops this one following the desktop', () => {
  setFollowSystemTheme(true)
  flush()
  otherWindowStores('0')
  // Still following, this window would write the desktop's next theme over that pick.
  expect(followSystemTheme()).toBe(false)
  // Resuming there does not make this window write its older appearance over the new one.
  otherWindowStores('1')
  expect(followSystemTheme()).toBe(false)
})
