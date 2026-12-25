import { onCleanup } from 'solid-js'
import { createWebVoiceClient } from '@adea-ai/app-framework/voice'
import VoicePanel from '@adea-ai/workspace-ui/workspace-voice-settings'

/** Dictation and read aloud in this browser. Speech is recognised by the device, not by ADEA. */
export default function VoiceSettings() {
  const voice = createWebVoiceClient()
  onCleanup(() => voice.dispose())
  return <VoicePanel client={voice} />
}
