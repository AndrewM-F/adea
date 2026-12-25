// The voice package keeps its settings in memory once read, so a window that is already open kept its
// old copy: "Offline only" turned on in one window did not hold in another, and the next voice change
// there wrote the old settings back.
import type { VoiceClient } from '@adea-ai/app-framework/voice'

// The voice package's own key, spelled out because importing it pulls its reader into startup.
const VOICE_SETTINGS_KEY = 'adea:voice-settings:v2'

/**
 * Takes over the voice settings another window saved; returns the way to stop. `write` checks them,
 * and writing back the text that is already stored raises no event, so windows never answer each
 * other.
 */
export function followOtherWindowSettings(
  voice: Pick<VoiceClient, 'settings'> | undefined,
  target: EventTarget = window
): () => void {
  const follow = (event: Event) => {
    const { key, newValue } = event as StorageEvent
    if (key === VOICE_SETTINGS_KEY && newValue) voice?.settings.write(JSON.parse(newValue))
  }
  target.addEventListener('storage', follow)
  return () => target.removeEventListener('storage', follow)
}
