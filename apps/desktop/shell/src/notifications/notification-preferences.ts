// Which native notifications the person turned on, and whether they play the system sound. The
// choices live in the renderer's saved preferences (`desktop-state/preferences.json`, written by
// `desktop_preferences_save`); the shell reads them when an event arrives, so a change in Settings
// applies to the next notification with no restart. Anything missing or malformed means on.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { ChatNotificationKind } from '@adea-ai/dev-view/chat/notifications'

const KIND_PREFERENCE: Readonly<Record<ChatNotificationKind, string>> = {
  awaiting_approval: 'notifyApprovals',
  awaiting_input: 'notifyInput',
  completed: 'notifyFinished',
  failed: 'notifyErrors',
}

export type NotificationPreferences = Readonly<{
  enabledKinds: ReadonlySet<ChatNotificationKind>
  sound: boolean
}>

export function readNotificationPreferences(dataDir: string): NotificationPreferences {
  let saved: Record<string, unknown> = {}
  try {
    const raw: unknown = JSON.parse(
      readFileSync(join(dataDir, 'desktop-state', 'preferences.json'), 'utf8')
    )
    if (raw && typeof raw === 'object') saved = raw as Record<string, unknown>
  } catch {
    // No saved preferences yet: everything is on.
  }
  const enabled = new Set<ChatNotificationKind>()
  for (const [kind, key] of Object.entries(KIND_PREFERENCE))
    if (saved[key] !== false) enabled.add(kind as ChatNotificationKind)
  return { enabledKinds: enabled, sound: saved.notificationSound !== false }
}
