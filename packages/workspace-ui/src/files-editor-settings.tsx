import {
  editorPreferences,
  setEditorPreferences,
  subscribeEditorPreferences,
  type EditorAutosave,
} from '@adea-ai/dev-view/editor-preferences'
import {
  filesPreferences,
  setFilesPreferences,
  subscribeFilesPreferences,
} from '@adea-ai/dev-view/files-preferences'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { createSignal, onCleanup } from 'solid-js'

/** Settings › Input & notifications › Files: what the tree lists, and word wrap and autosave for an open file. */
export function FilesEditorSettings() {
  const [preferences, setPreferences] = createSignal(editorPreferences())
  onCleanup(subscribeEditorPreferences(() => setPreferences(editorPreferences())))
  const [showHidden, setShowHidden] = createSignal(filesPreferences().showHidden)
  onCleanup(subscribeFilesPreferences(() => setShowHidden(filesPreferences().showHidden)))
  return (
    <SettingsSection title="Files">
      <SettingsRow
        label="Show hidden and ignored files"
        help="Lists files that start with a dot and files Git ignores, such as build output and node_modules. Turn it off for a shorter tree. The Git folder itself is never listed."
      >
        <Switch
          checked={showHidden()}
          onChange={(checked: boolean) => setFilesPreferences({ showHidden: checked })}
          aria-label="Show hidden and ignored files"
          children={false}
        />
      </SettingsRow>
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
