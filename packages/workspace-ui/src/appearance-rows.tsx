import { ChoiceGroup } from '@adea-ai/app-ui/components/choice-group'
import {
  devSessionLayout,
  setDevSessionLayout,
  type DevSessionLayout,
} from '@adea-ai/dev-view/terminal-preferences'
import {
  CHAT_UI_AGENTS,
  sessionSurfacePreferences,
  setDefaultSessionSurface,
  type SessionSurface,
} from '@adea-ai/dev-view/session-surface'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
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
  Info,
  ListOrdered,
  MessageSquare,
  PanelsTopLeft,
  WrapText,
} from '@lucide/solid'
import { createSignal, onCleanup, Show } from 'solid-js'
import { setTooltipStyle, tooltipStyle, type TooltipStyle } from './tooltip-style'
import {
  chooseWindowGlass,
  chooseWindowOpacity,
  chooseWindowTransparency,
  windowOpacitySnapshot,
  WINDOW_GLASS_MAX,
  WINDOW_GLASS_MIN,
  WINDOW_TRANSPARENCY_MAX,
  WINDOW_TRANSPARENCY_MIN,
  type WindowOpacity,
  type WindowOpacitySnapshot,
} from './window-opacity'

export { TerminalAppearanceRows } from './terminal-settings'

/** The hover text beside Agent view: which agents Chat UI shows, and what the others do. */
const AGENT_VIEW_NOTICE = `Chat UI shows ${new Intl.ListFormat('en', { type: 'conjunction' }).format(Object.values(CHAT_UI_AGENTS))} sessions. Other agents, such as Antigravity, keep their sessions in a form ADEA can't read yet, so they open in their Agent TUI.`

const SESSION_LAYOUT_OPTIONS = [
  { value: 'horizontal', label: 'Horizontal' },
  { value: 'vertical', label: 'Vertical' },
] as const satisfies ReadonlyArray<{ value: DevSessionLayout; label: string }>

const TOOLTIP_OPTIONS = [
  { value: 'theme', label: 'Theme' },
  { value: 'inverted', label: 'Inverted' },
] as const satisfies ReadonlyArray<{ value: TooltipStyle; label: string }>
// Omarchy's three levels (Appearance › Windows › Window Opacity); its Glassy is called Glass here.
const WINDOW_OPACITY_OPTIONS = [
  { value: 'opaque', label: 'Opaque' },
  { value: 'transparent', label: 'Transparent' },
  { value: 'glassy', label: 'Glass' },
] as const satisfies ReadonlyArray<{ value: WindowOpacity; label: string }>

/**
 * The strength slider under Window Opacity, for the level that has one: Transparent's focused
 * opacity (Omarchy's 98.5%; the unfocused window stays 2.5 points below) or Glass's opacity over
 * the blur (Omarchy's 75%). Opaque has none.
 */
const STRENGTH_SLIDERS = {
  transparent: {
    label: 'Window opacity while transparent',
    min: WINDOW_TRANSPARENCY_MIN,
    max: WINDOW_TRANSPARENCY_MAX,
    value: (state: WindowOpacitySnapshot) => state.transparency,
    choose: chooseWindowTransparency,
  },
  glassy: {
    label: 'Window opacity while glass',
    min: WINDOW_GLASS_MIN,
    max: WINDOW_GLASS_MAX,
    value: (state: WindowOpacitySnapshot) => state.glass,
    choose: chooseWindowGlass,
  },
} as const

const AGENT_VIEW_OPTIONS = [
  { value: 'terminal', label: 'Agent TUI' },
  { value: 'chat', label: 'Chat UI' },
] as const satisfies ReadonlyArray<{ value: SessionSurface; label: string }>

/**
 * The app's rows in Appearance › Global, after the theme library and before the UI and Content
 * fonts, which sit right under Agent view. The desktop's own theme needs no row: while the
 * appearance is left on System, the app follows it (system-theme.ts). Tabs: Horizontal (the
 * default) lists projects only in the Dev sidebar and shows sessions as tabs; Vertical lists each
 * project's sessions under it. Agent view: how every agent session's pane shows its agent, as
 * the harness's own TUI (the default) or as Adea's chat over the same session. It is its own
 * choice, apart from Appearance › Terminal's Terminal view; a pane's own Show Chat UI / Show
 * Agent TUI action moves just that pane.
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
            compact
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
      {/* The level's strength, only while the window is Transparent or Glass. The slider stays
          mounted while it moves: only a change of level swaps it. */}
      <Show
        when={(() => {
          const state = windowOpacitySnapshot()
          return state?.available && state.effective !== 'opaque' ? state.effective : undefined
        })()}
        keyed
      >
        {(level) => {
          const slider = STRENGTH_SLIDERS[level]
          const value = () => {
            const state = windowOpacitySnapshot()
            return state ? slider.value(state) : slider.max
          }
          return (
            <AppearanceSettingsRow title="Opacity" icon={<Droplet />}>
              <span class="flex w-56 max-w-full min-w-0 items-center gap-3">
                <Slider
                  class="flex-1"
                  aria-label={slider.label}
                  minValue={slider.min * 100}
                  maxValue={slider.max * 100}
                  step={0.5}
                  value={[value() * 100]}
                  onChange={(next: number[]) => {
                    const percent = next[0]
                    if (percent !== undefined) slider.choose(percent / 100)
                  }}
                />
                <span class="w-12 shrink-0 text-end text-sm text-muted-foreground tabular-nums">
                  {Math.round(value() * 1000) / 10}%
                </span>
              </span>
            </AppearanceSettingsRow>
          )
        }}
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
        <div class="flex items-center gap-1">
          {/* Which agents Chat UI shows; the rest stay in their own TUI under Chat UI too. */}
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Which agents Chat UI shows"
            tooltip={AGENT_VIEW_NOTICE}
            data-agent-view-info=""
          >
            <Info aria-hidden="true" />
          </ActionButton>
          <ChoiceGroup
            aria-label="Agent view"
            value={sessionSurfacePreferences().defaultSurface}
            options={AGENT_VIEW_OPTIONS}
            onChange={setDefaultSessionSurface}
          />
        </div>
      </AppearanceSettingsRow>
    </>
  )
}

/**
 * The app's rows closing Appearance › Global, after the fonts. Tooltips: every tip on the theme's
 * overlay surface (the default) or as the inverted, high-contrast chip (tooltip-style.ts).
 */
export function GlobalAppearanceRowsAfterFonts() {
  return (
    <AppearanceSettingsRow title="Tooltips" icon={<MessageSquare />}>
      <ChoiceGroup
        aria-label="Tooltips"
        value={tooltipStyle()}
        options={TOOLTIP_OPTIONS}
        onChange={setTooltipStyle}
      />
    </AppearanceSettingsRow>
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
