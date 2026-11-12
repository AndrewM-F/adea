import {
  setThreadTitleStyle,
  subscribeThreadTitleStyle,
  threadTitleStyle,
  type ThreadTitleStyle,
} from '@adea-ai/dev-view/chat/model/thread-title'
import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { createSignal, onCleanup } from 'solid-js'

const OPTIONS: ReadonlyArray<Readonly<{ value: ThreadTitleStyle; label: string }>> = [
  { value: 'typed', label: 'Your first message' },
  { value: 'tidy', label: 'A short title from it' },
  { value: 'default', label: 'Leave unnamed' },
]

/** Settings › Agents › Sessions: how a Dev conversation is named from the first message. */
export function ThreadNamingSetting() {
  const [style, setStyle] = createSignal<ThreadTitleStyle>(threadTitleStyle())
  onCleanup(subscribeThreadTitleStyle(() => setStyle(threadTitleStyle())))
  return (
    <SettingsRow label="Name conversations from" help="Titles come from your first message.">
      <NativeSelect
        aria-label="Name conversations from"
        value={style()}
        options={[...OPTIONS]}
        onChange={(event) => {
          const value = event.currentTarget.value
          setThreadTitleStyle(value === 'tidy' || value === 'default' ? value : 'typed')
        }}
      />
    </SettingsRow>
  )
}
