// The person's Pi Roam theme mode and output detail, followed on this device and sent from it. It
// renders nothing, and mounts only where the host gives the workspace a Roam connection.
import { useTheme } from '@adea-ai/app-framework/appearance-host'
import {
  chatPreferences,
  setChatPreferences,
  subscribeChatPreferences,
  type OutputDetail,
} from '@adea-ai/dev-view/chat-preferences'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamPreferenceOps } from '@adea-ai/types/roam/preferences'
import {
  detailCodec,
  syncRoamPreferences,
  themeCodec,
  type DevicePreference,
  type ThemeMode,
} from '@adea-ai/workspace-ui/roam-preference-sync'
import { browserStorage } from '@adea-ai/state'
import { createEffect, untrack } from 'solid-js'

export function RoamPreferenceSync(props: { roam: RoamConnection<RoamPreferenceOps> }) {
  const appearance = useTheme()
  const themeListeners = new Set<() => void>()
  createEffect(
    () => appearance.selection().appearance,
    () => {
      for (const listener of themeListeners) listener()
    }
  )
  // Picking a mode counts as the person's own pick, so a desktop theme being followed gives way to
  // Light or Dark here exactly as it does when they pick one in Settings.
  const theme: DevicePreference<ThemeMode> = {
    ...themeCodec,
    read: () => untrack(() => appearance.selection().appearance),
    write: (mode) => appearance.update({ mode }),
    subscribe: (listener) => {
      themeListeners.add(listener)
      return () => themeListeners.delete(listener)
    },
  }
  // Only the Agent view's detail: Dev chats are not Roam conversations and keep their own.
  const detail: DevicePreference<OutputDetail> = {
    ...detailCodec,
    read: () => chatPreferences().agentDetail,
    write: (agentDetail) => setChatPreferences({ agentDetail }),
    subscribe: subscribeChatPreferences,
  }
  createEffect(
    () => props.roam,
    (roam) => {
      const storage = browserStorage()
      return syncRoamPreferences({ roam, theme, detail, ...(storage ? { storage } : {}) })
    }
  )
  return null
}
