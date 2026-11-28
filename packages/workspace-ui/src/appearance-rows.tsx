import { ChoiceGroup } from '@adea-ai/app-ui/components/choice-group'
import {
  devSessionLayout,
  setDevSessionLayout,
  type DevSessionLayout,
} from '@adea-ai/dev-view/terminal-preferences'
import {
  editorPreferences,
  setEditorPreferences,
  subscribeEditorPreferences,
} from '@adea-ai/dev-view/editor-preferences'
import { AppearanceSettingsRow } from '@adea-ai/ui/components/composites/appearance-editor'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { Highlighter, ListOrdered, MonitorCog, PanelsTopLeft, WrapText } from '@lucide/solid'
import { Show, createSignal, onCleanup } from 'solid-js'
import {
  followSystemTheme,
  setFollowSystemTheme,
  systemTheme,
  systemThemeLabel,
} from './system-theme'

export { TerminalAppearanceRows } from './terminal-settings'

const SESSION_LAYOUT_OPTIONS = [
  { value: 'horizontal', label: 'Horizontal' },
  { value: 'vertical', label: 'Vertical' },
] as const satisfies ReadonlyArray<{ value: DevSessionLayout; label: string }>

/**
 * The app's rows closing Appearance › Global. Follow system theme shows only on a desktop that
 * reports a theme (Linux: Omarchy, or the GNOME dark/light key); on, the desktop's theme selects
 * the mode and that mode's theme as it changes. Tabs: Horizontal (the default) lists projects only
 * in the Dev sidebar and shows sessions as tabs; Vertical lists each project's sessions under it.
 */
export function GlobalAppearanceRows() {
  return (
    <>
      <Show when={systemTheme()}>
        {(theme) => (
          <AppearanceSettingsRow
            title="Follow system theme"
            icon={<MonitorCog />}
            description={systemThemeLabel(theme())}
          >
            <Switch
              checked={followSystemTheme()}
              onChange={(checked: boolean) => setFollowSystemTheme(checked)}
              aria-label="Follow system theme"
              children={false}
            />
          </AppearanceSettingsRow>
        )}
      </Show>
      <AppearanceSettingsRow title="Tabs" icon={<PanelsTopLeft />}>
        <ChoiceGroup
          aria-label="Tabs"
          value={devSessionLayout()}
          options={SESSION_LAYOUT_OPTIONS}
          onChange={setDevSessionLayout}
        />
      </AppearanceSettingsRow>
    </>
  )
}

/**
 * The editor's rows in Appearance › Code, after the theme and the Code font: word wrap, line
 * numbers and the active-line highlight. An open file follows each switch as it is flipped.
 */
export function CodeAppearanceRows() {
  const [preferences, setPreferences] = createSignal(editorPreferences())
  onCleanup(subscribeEditorPreferences(() => setPreferences(editorPreferences())))
  return (
    <>
      <AppearanceSettingsRow title="Word wrap" icon={<WrapText />}>
        <Switch
          checked={preferences().wordWrap}
          onChange={(checked: boolean) => setEditorPreferences({ wordWrap: checked })}
          aria-label="Word wrap"
          children={false}
        />
      </AppearanceSettingsRow>
      <AppearanceSettingsRow title="Line numbers" icon={<ListOrdered />}>
        <Switch
          checked={preferences().lineNumbers}
          onChange={(checked: boolean) => setEditorPreferences({ lineNumbers: checked })}
          aria-label="Line numbers"
          children={false}
        />
      </AppearanceSettingsRow>
      <AppearanceSettingsRow title="Highlight current line" icon={<Highlighter />}>
        <Switch
          checked={preferences().highlightActiveLine}
          onChange={(checked: boolean) => setEditorPreferences({ highlightActiveLine: checked })}
          aria-label="Highlight current line"
          children={false}
        />
      </AppearanceSettingsRow>
    </>
  )
}
