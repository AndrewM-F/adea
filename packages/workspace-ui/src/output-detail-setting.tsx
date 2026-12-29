import {
  chatPreferences,
  setChatPreferences,
  subscribeChatPreferences,
  type ChatPreferences,
  type OutputDetail,
} from '@adea-ai/dev-view/chat-preferences'
import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import { createSignal, onCleanup } from 'solid-js'

const VIEWS = [
  { key: 'agentDetail', label: 'Agent view detail', help: 'How much tool output shows.' },
  { key: 'chatDetail', label: 'Dev chat detail', help: 'How much tool output shows.' },
] as const

const isDetail = (value: string | null): value is OutputDetail =>
  value === 'minimal' || value === 'standard' || value === 'detailed'

/** One view's output detail: Minimal, Standard or Detailed. */
function OutputDetailRow(props: {
  field: keyof Pick<ChatPreferences, 'agentDetail' | 'chatDetail'>
  label: string
  help: string
}) {
  const [detail, setDetail] = createSignal(chatPreferences()[props.field])
  onCleanup(subscribeChatPreferences(() => setDetail(chatPreferences()[props.field])))
  return (
    <SettingsRow label={props.label} help={props.help}>
      <ToggleGroup
        aria-label={props.label}
        value={detail()}
        onChange={(value: string | null) => {
          if (isDetail(value)) setChatPreferences({ [props.field]: value })
        }}
      >
        <ToggleGroupItem value="minimal">Minimal</ToggleGroupItem>
        <ToggleGroupItem value="standard">Standard</ToggleGroupItem>
        <ToggleGroupItem value="detailed">Detailed</ToggleGroupItem>
      </ToggleGroup>
    </SettingsRow>
  )
}

/**
 * Settings › Agents › Sessions: how much of an agent's work each view shows. The Agent view starts
 * at Minimal (the answer, with its work folded into one line), Dev chat at Standard
 * (everything the agent wrote, with the steps between it folded).
 */
export function OutputDetailSetting() {
  return (
    <>
      {VIEWS.map((view) => (
        <OutputDetailRow field={view.key} label={view.label} help={view.help} />
      ))}
    </>
  )
}
