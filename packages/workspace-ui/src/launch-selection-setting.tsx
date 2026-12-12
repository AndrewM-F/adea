import {
  launchSelectionMemory,
  setRememberLaunchSelection,
  subscribeLaunchSelectionMemory,
} from './launch-selection-memory'
import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { createSignal, onCleanup } from 'solid-js'

/** Settings › Agents › Sessions: whether Dev chat's Customize starts from the last harness and model. */
export function LaunchSelectionSetting() {
  const [remember, setRemember] = createSignal(launchSelectionMemory().remember)
  onCleanup(subscribeLaunchSelectionMemory(() => setRemember(launchSelectionMemory().remember)))
  return (
    <SettingsRow
      label="Remember harness and model"
      help="Dev chat's Customize starts from the harness and model you picked last, and the reasoning level you chose for each harness, as long as this computer still offers them. Turning it off forgets them. Kept on this computer."
    >
      <Switch
        checked={remember()}
        onChange={(checked: boolean) => setRememberLaunchSelection(checked)}
        aria-label="Remember harness and model"
        children={false}
      />
    </SettingsRow>
  )
}
