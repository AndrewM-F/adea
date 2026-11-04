import {
  editorPreferences,
  setEditorPreferences,
  subscribeEditorPreferences,
  type EditorAutosave,
} from '@adea-ai/dev-view/editor-preferences'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { createSignal, onCleanup } from 'solid-js'

/** Settings › Input & notifications › Files editor: word wrap and autosave for an open file. */
export function FilesEditorSettings() {
  const [preferences, setPreferences] = createSignal(editorPreferences())
  onCleanup(subscribeEditorPreferences(() => setPreferences(editorPreferences())))
  return (
    <SettingsSection title="Files editor">
      <SettingsRow
        label="Word wrap"
        help="Long lines wrap to the width of the editor instead of scrolling sideways. Applies to files that are already open."
      >
        <Switch
          checked={preferences().wordWrap}
          onChange={(checked: boolean) => setEditorPreferences({ wordWrap: checked })}
          aria-label="Word wrap"
          children={false}
        />
      </SettingsRow>
      <SettingsRow
        label="Autosave"
        help="Saves an edited file for you. A file that changed on disk under you is never overwritten: it still asks you to reload or overwrite."
      >
        <NativeSelect
          aria-label="Autosave"
          value={preferences().autosave}
          options={[
            { value: 'off', label: 'Off' },
            { value: 'delay', label: 'After you stop typing' },
            { value: 'blur', label: 'When the editor loses focus' },
          ]}
          onChange={(event) => {
            const value = event.currentTarget.value
            setEditorPreferences({
              autosave: (value === 'delay' || value === 'blur'
                ? value
                : 'off') satisfies EditorAutosave,
            })
          }}
        />
      </SettingsRow>
    </SettingsSection>
  )
}
