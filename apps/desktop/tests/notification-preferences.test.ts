// The notification choices the shell reads from the saved preferences: each event kind has its own
// switch, the sound has one, and anything unreadable means on.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readNotificationPreferences } from '../shell/src/notifications/notification-preferences'

const created: string[] = []
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { force: true, recursive: true })
})
function dataDir(body?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'adea-notification-prefs-'))
  created.push(dir)
  if (body !== undefined) {
    mkdirSync(join(dir, 'desktop-state'))
    writeFileSync(join(dir, 'desktop-state', 'preferences.json'), body)
  }
  return dir
}
const ALL = ['awaiting_approval', 'awaiting_input', 'completed', 'failed']

describe('notification preferences', () => {
  test('everything is on with no saved preferences or unreadable ones', () => {
    for (const dir of [dataDir(), dataDir('not json'), dataDir('null'), dataDir('[]')]) {
      const prefs = readNotificationPreferences(dir)
      expect([...prefs.enabledKinds].toSorted()).toEqual(ALL)
      expect(prefs.sound).toBe(true)
    }
  })

  test('each switch turns off only its own kind, and the sound switch only the sound', () => {
    const prefs = readNotificationPreferences(
      dataDir(
        JSON.stringify({
          notifyApprovals: false,
          notifyErrors: false,
          notificationSound: false,
          notifyFinished: 'no',
        })
      )
    )
    expect([...prefs.enabledKinds].toSorted()).toEqual(['awaiting_input', 'completed'])
    expect(prefs.sound).toBe(false)
  })
})
