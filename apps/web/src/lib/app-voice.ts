// The device's voice client and the one-time fold of the old dictation preferences into it.
// Dictation and read aloud keep their choices in the framework's per-device Voice settings; the
// composer's old `dictationLocale` preference and the `adea:dictation-auto-send:v1` flag are read
// once here, folded in with `withLegacyDictationPreferences`, and never read again.
import type { VoiceClient } from '@adea-ai/app-framework/voice'
import { withLegacyDictationPreferences } from '@adea-ai/voice/settings'
import type { WorkspaceSettingsProvider } from '@adea-ai/workspace-ui/platform'

const LEGACY_AUTO_SEND_KEY = 'adea:dictation-auto-send:v1'
const MIGRATED_KEY = 'adea:voice-legacy-dictation-migrated:v1'

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>

function deviceStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

/**
 * Folds the legacy dictation language and auto-send flag into `client`'s settings, once per
 * device. A choice already made in the Voice settings wins. When the stored preferences cannot be
 * read the fold waits for the next start rather than marking itself done.
 */
export async function migrateLegacyDictationPreferences(
  client: VoiceClient,
  preferences: Pick<WorkspaceSettingsProvider, 'load'> | undefined,
  storage: Storage | undefined = deviceStorage()
): Promise<void> {
  try {
    if (storage?.getItem(MIGRATED_KEY) === 'done') return
    const autoSend = storage?.getItem(LEGACY_AUTO_SEND_KEY) === 'on'
    const locale = preferences ? (await preferences.load()).dictationLocale : undefined
    if (autoSend || locale?.trim()) {
      client.settings.write(
        withLegacyDictationPreferences(client.settings.read().settings, { locale, autoSend })
      )
    }
    storage?.removeItem(LEGACY_AUTO_SEND_KEY)
    storage?.setItem(MIGRATED_KEY, 'done')
  } catch {
    // Unreadable preferences or storage: try again on the next start.
  }
}
