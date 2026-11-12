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
    <SettingsRow label="Send after dictating" help="Send dictation without reviewing it.">
      <Switch
        checked={on()}
        onChange={(checked: boolean) => setDictationAutoSend(checked)}
        aria-label="Send after dictating"
        children={false}
      />
    </SettingsRow>
  )
}
