import {
  chatPreferences,
  setChatPreferences,
  subscribeChatPreferences,
} from '@adea-ai/dev-view/chat-preferences'
import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { createSignal, onCleanup } from 'solid-js'

/** Settings › Agents › Sessions: whether each of your messages in a Dev conversation shows its time. */
export function ChatTimesSetting() {
  const [showTimes, setShowTimes] = createSignal(chatPreferences().showTimes)
  onCleanup(subscribeChatPreferences(() => setShowTimes(chatPreferences().showTimes)))
  return (
    <SettingsRow label="Show message times" help="Show send times under Dev messages.">
      <Switch
        checked={showTimes()}
        onChange={(checked: boolean) => setChatPreferences({ showTimes: checked })}
        aria-label="Show message times"
        children={false}
      />
    </SettingsRow>
  )
}
