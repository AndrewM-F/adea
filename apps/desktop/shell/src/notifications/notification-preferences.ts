// Which native notifications the person turned on, and whether they play the system sound. The
// choices live in the renderer's saved preferences (`desktop-state/preferences.json`, written by
// the desktop preferences commands); the shell reads them when an event arrives, so a change in Settings
// applies to the next notification with no restart. Anything missing or malformed means on.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  normalizeNotificationPreferences,
  type CompletionSound,
  type NotificationPreferenceValues,
} from '@adea-ai/types/notification-preferences'
import type { ChatNotificationKind } from '@adea-ai/dev-view/chat/notifications'

const KIND_PREFERENCE: Readonly<
  Record<ChatNotificationKind, Exclude<keyof NotificationPreferenceValues, 'completionSound'>>
> = {
  awaiting_approval: 'notifyApprovals',
  awaiting_input: 'notifyInput',
  completed: 'notifyFinished',
  failed: 'notifyErrors',
}

export type NotificationPreferences = Readonly<{
  enabledKinds: ReadonlySet<ChatNotificationKind>
  sound: boolean
  /** The chime for a finished turn (completion-sound.ts); on by default. */
  completionSound: CompletionSound
}>

export function readNotificationPreferences(dataDir: string): NotificationPreferences {
  let saved: unknown
  try {
    saved = JSON.parse(readFileSync(join(dataDir, 'desktop-state', 'preferences.json'), 'utf8'))
  } catch {
    // No saved preferences yet: everything is on.
  }

  const preferences = normalizeNotificationPreferences(saved)
  const enabled = new Set<ChatNotificationKind>()
  for (const [kind, key] of Object.entries(KIND_PREFERENCE))
    if (preferences[key]) enabled.add(kind as ChatNotificationKind)
  return {
    enabledKinds: enabled,
    sound: preferences.notificationSound,
    completionSound: preferences.completionSound,
  }
}
