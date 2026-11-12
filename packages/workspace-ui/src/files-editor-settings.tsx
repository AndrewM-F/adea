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
        help="Show dotfiles and Git-ignored files."
      >
        <Switch
          checked={showHidden()}
          onChange={(checked: boolean) => setFilesPreferences({ showHidden: checked })}
          aria-label="Show hidden and ignored files"
          children={false}
        />
      </SettingsRow>
      <SettingsRow label="Word wrap" help="Wrap long lines to the editor width.">
        <Switch
          checked={preferences().wordWrap}
          onChange={(checked: boolean) => setEditorPreferences({ wordWrap: checked })}
          aria-label="Word wrap"
          children={false}
        />
      </SettingsRow>
      <SettingsRow label="Autosave" help="Save edits automatically. Never overwrites disk changes.">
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
