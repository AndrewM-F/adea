import { ChoiceGroup } from '@adea-ai/app-ui/components/choice-group'
import {
  devSessionLayout,
  setDevSessionLayout,
  type DevSessionLayout,
} from '@adea-ai/dev-view/terminal-preferences'
import {
  sessionSurfacePreferences,
  setDefaultSessionSurface,
  type SessionSurface,
} from '@adea-ai/dev-view/session-surface'
import {
  editorPreferences,
  setEditorPreferences,
  subscribeEditorPreferences,
} from '@adea-ai/dev-view/editor-preferences'
import { AppearanceSettingsRow } from '@adea-ai/ui/components/composites/appearance-editor'
import { Slider } from '@adea-ai/ui/components/ui/slider'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import {
  Blend,
  Bot,
  Droplet,
  Highlighter,
  ListOrdered,
  PanelsTopLeft,
  WrapText,
} from '@lucide/solid'
import { createSignal, onCleanup, Show } from 'solid-js'
import {
  chooseWindowOpacity,
  chooseWindowTransparency,
  windowOpacitySnapshot,
  WINDOW_TRANSPARENCY_MAX,
  WINDOW_TRANSPARENCY_MIN,
  type WindowOpacity,
} from './window-opacity'

export { TerminalAppearanceRows } from './terminal-settings'

const SESSION_LAYOUT_OPTIONS = [
  { value: 'horizontal', label: 'Horizontal' },
  { value: 'vertical', label: 'Vertical' },
] as const satisfies ReadonlyArray<{ value: DevSessionLayout; label: string }>

// Omarchy's names for the same three levels (Appearance › Windows › Window Opacity).
const WINDOW_OPACITY_OPTIONS = [
  { value: 'opaque', label: 'Opaque' },
  { value: 'transparent', label: 'Transparent' },
  { value: 'glassy', label: 'Glassy' },
] as const satisfies ReadonlyArray<{ value: WindowOpacity; label: string }>

const AGENT_VIEW_OPTIONS = [
  { value: 'terminal', label: 'Agent TUI' },
  { value: 'chat', label: 'Chat UI' },
] as const satisfies ReadonlyArray<{ value: SessionSurface; label: string }>

/**
 * The app's rows closing Appearance › Global. The desktop's own theme needs no row: while the
 * appearance is left on System, the app follows it (system-theme.ts). Tabs: Horizontal (the
 * default) lists projects only in the Dev sidebar and shows sessions as tabs; Vertical lists each
 * project's sessions under it. Agent view: how every agent session's pane shows its agent, as
 * the harness's own TUI (the default) or as Adea's chat over the same session. It is its own
 * choice, apart from Appearance › Terminal's Terminal view, and the panes carry no switch.
 * Window Opacity fades the whole desktop window (only where the shell can, so never on the web):
 * it shows the desktop's own level until the person picks one, and says when it follows Omarchy.
 */
export function GlobalAppearanceRows() {
  return (
    <>
      <Show when={windowOpacitySnapshot()?.available ? windowOpacitySnapshot() : undefined}>
        {(state) => (
          <AppearanceSettingsRow
            title="Window Opacity"
            icon={<Blend />}
            description={
              state().choice === 'system' && state().systemSource === 'omarchy'
                ? 'Following Omarchy'
                : undefined
            }
          >
            <ChoiceGroup
              aria-label="Window Opacity"
              value={state().effective}
              options={WINDOW_OPACITY_OPTIONS}
              onChange={chooseWindowOpacity}
            />
          </AppearanceSettingsRow>
        )}
      </Show>
      {/* Transparent's strength, only while the window is Transparent: the focused window's
          opacity, Omarchy's 98.5% until moved (the unfocused window stays 2.5 points below). */}
      <Show
        when={
          windowOpacitySnapshot()?.available && windowOpacitySnapshot()?.effective === 'transparent'
            ? windowOpacitySnapshot()
            : undefined
        }
      >
        {(state) => (
          <AppearanceSettingsRow title="Opacity" icon={<Droplet />}>
            <span class="flex w-56 max-w-full min-w-0 items-center gap-3">
              <Slider
                class="flex-1"
                aria-label="Window opacity while transparent"
                minValue={WINDOW_TRANSPARENCY_MIN * 100}
                maxValue={WINDOW_TRANSPARENCY_MAX * 100}
                step={0.5}
                value={[state().transparency * 100]}
                onChange={(value: number[]) => {
                  const next = value[0]
                  if (next !== undefined) chooseWindowTransparency(next / 100)
                }}
              />
              <span class="w-12 shrink-0 text-end text-sm text-muted-foreground tabular-nums">
                {Math.round(state().transparency * 1000) / 10}%
              </span>
            </span>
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
      <AppearanceSettingsRow title="Agent view" icon={<Bot />}>
        <ChoiceGroup
          aria-label="Agent view"
          value={sessionSurfacePreferences().defaultSurface}
          options={AGENT_VIEW_OPTIONS}
          onChange={setDefaultSessionSurface}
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
