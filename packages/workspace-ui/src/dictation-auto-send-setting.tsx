import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { createSignal, onCleanup } from 'solid-js'

import {
  dictationAutoSend,
  setDictationAutoSend,
  subscribeDictationAutoSend,
} from './dictation-auto-send'

/** Settings › Input & notifications › Dictation: send a dictated message as soon as it is typed out. */
export function DictationAutoSendSetting() {
  const [on, setOn] = createSignal(dictationAutoSend())
  onCleanup(subscribeDictationAutoSend(() => setOn(dictationAutoSend())))
  return (
    <SettingsRow
      label="Send after dictating"
      help="Sends the message as soon as the transcript is in, instead of leaving it in the draft to edit. Off by default: read what was heard before it goes."
    >
      <Switch
        checked={on()}
        onChange={(checked: boolean) => setDictationAutoSend(checked)}
        aria-label="Send after dictating"
        children={false}
      />
    </SettingsRow>
  )
}
