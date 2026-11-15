import { ChoiceGroup } from '@adea-ai/app-ui/components/choice-group'
import {
  setThreadTitleStyle,
  subscribeThreadTitleStyle,
  threadTitleStyle,
  type ThreadTitleStyle,
} from '@adea-ai/dev-view/chat/model/thread-title'
import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { createSignal, onCleanup } from 'solid-js'

const OPTIONS: ReadonlyArray<Readonly<{ value: ThreadTitleStyle; label: string }>> = [
  { value: 'typed', label: 'First message' },
  { value: 'tidy', label: 'Short title' },
  { value: 'default', label: 'Unnamed' },
]

/** Settings › Agents › Sessions: how a Dev conversation is named from the first message. */
export function ThreadNamingSetting() {
  const [style, setStyle] = createSignal<ThreadTitleStyle>(threadTitleStyle())
  onCleanup(subscribeThreadTitleStyle(() => setStyle(threadTitleStyle())))
  return (
    <SettingsRow label="Name conversations from" help="Titles come from your first message.">
      <ChoiceGroup
        aria-label="Name conversations from"
        value={style()}
        options={OPTIONS}
        onChange={setThreadTitleStyle}
      />
    </SettingsRow>
  )
}
