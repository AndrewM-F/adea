import { ChoiceGroup } from '@adea-ai/app-ui/components/choice-group'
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
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { createSignal, onCleanup } from 'solid-js'

const AUTOSAVE_OPTIONS = [
  { value: 'off', label: 'Off' },
  { value: 'delay', label: 'After typing' },
  { value: 'blur', label: 'On blur' },
] as const satisfies ReadonlyArray<{ value: EditorAutosave; label: string }>

/** Settings › Input & notifications › Files: what the tree lists and when an open file saves itself. Word wrap is in Appearance › Code. */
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
      <SettingsRow label="Autosave" help="Save edits automatically. Never overwrites disk changes.">
        <ChoiceGroup
          aria-label="Autosave"
          value={preferences().autosave}
          options={AUTOSAVE_OPTIONS}
          onChange={(autosave) => setEditorPreferences({ autosave })}
        />
      </SettingsRow>
    </SettingsSection>
  )
}
