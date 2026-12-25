import { ChoiceGroup } from '@adea-ai/app-ui/components/choice-group'
import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import {
  paneFocusMode,
  setPaneFocusMode,
  subscribePaneFocusMode,
  type PaneFocusMode,
} from '@adea-ai/ui/components/layout/split-layout/pane-focus'
import { createSignal, onCleanup } from 'solid-js'
import { onOtherWindowSave } from './other-window-storage'

const PANE_FOCUS_KEY = 'adea:pane-focus-mode:v1'

// The choice is kept in memory once read, so an open window takes over what another one saved.
onOtherWindowSave(PANE_FOCUS_KEY, () =>
  setPaneFocusMode(localStorage.getItem(PANE_FOCUS_KEY) === 'click' ? 'click' : 'hover')
)

/** Settings › Input & notifications › Panes: whether a pane takes focus on hover or on click. */
export function PaneFocusSetting() {
  const [value, setValue] = createSignal<PaneFocusMode>(paneFocusMode())
  onCleanup(subscribePaneFocusMode(() => setValue(paneFocusMode())))
  return (
    <SettingsRow
      label="Focus panes on"
      help="Hover makes the pane under the pointer active, so typing goes there. Applies to every pane. Saved on this computer."
    >
      <ChoiceGroup<PaneFocusMode>
        aria-label="Focus panes on"
        value={value()}
        options={[
          { value: 'hover', label: 'Hover' },
          { value: 'click', label: 'Click' },
        ]}
        onChange={setPaneFocusMode}
      />
    </SettingsRow>
  )
}
