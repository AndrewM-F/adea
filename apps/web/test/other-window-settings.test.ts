import { expect, test } from 'bun:test'
import { createVoiceSettingsStore } from '@adea-ai/voice/settings'

import { followOtherWindowSettings } from '../src/lib/other-window-settings'

/** Browser storage two windows share: a write that changes a value tells every other window. */
function sharedStorage() {
  const values = new Map<string, string>()
  const windows: EventTarget[] = []
  return {
    open() {
      const target = new EventTarget()
      windows.push(target)
      return {
        target,
        storage: {
          getItem: (key: string) => values.get(key) ?? null,
          setItem: (key: string, newValue: string) => {
            if (values.get(key) === newValue) return
            values.set(key, newValue)
            for (const other of windows)
              if (other !== target)
                other.dispatchEvent(Object.assign(new Event('storage'), { key, newValue }))
          },
          removeItem: (key: string) => void values.delete(key),
        },
      }
    },
  }
}

test('voice settings changed in one window hold in the other and are not written back', () => {
  const shared = sharedStorage()
  const [here, there] = [shared.open(), shared.open()]
  const mine = createVoiceSettingsStore(here.storage)
  const theirs = createVoiceSettingsStore(there.storage)
  followOtherWindowSettings({ settings: mine }, here.target)
  followOtherWindowSettings({ settings: theirs }, there.target)
  expect(theirs.read().settings.privacy.offlineOnly).toBe(false)

  mine.update({ privacy: { offlineOnly: true } })
  expect(theirs.read().settings.privacy.offlineOnly).toBe(true)

  theirs.update({ dictation: { autoSend: true } })
  expect(mine.read().settings.privacy.offlineOnly).toBe(true)
  expect(mine.read().settings.dictation.autoSend).toBe(true)
})
