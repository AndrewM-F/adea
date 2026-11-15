import { ChoiceGroup } from '@adea-ai/app-ui/components/choice-group'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import {
  devTabsEnabled,
  listShellProfiles,
  resolveDefaultShellProfileId,
  setDefaultShellProfile,
  setDevTabsEnabled,
  setTerminalAppearance,
  setTerminalView,
  toolbarPreferences,
  updateToolbarPreferences,
  type BlockDensity,
  type TerminalCursorStyle,
  type TerminalView,
} from '@adea-ai/dev-view/terminal-preferences'
import type { ShellProfile } from '@adea-ai/types/dev-runtime'
import { AppearanceSettingsRow } from '@adea-ai/ui/components/composites/appearance-editor'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import {
  LayoutPanelTop,
  MoveVertical,
  PanelBottom,
  PanelsTopLeft,
  Rows3,
  SquareTerminal,
  TextCursor,
} from 'lucide-solid'
import { createSignal, onMount, Show } from 'solid-js'

import { TerminalToolbarChips } from './terminal-toolbar-chips'

const LOGIN_SHELL = ''

const VIEW_OPTIONS = [
  { value: 'adea', label: 'ADEA' },
  { value: 'shell', label: 'Shell' },
] as const satisfies ReadonlyArray<{ value: TerminalView; label: string }>

const CURSOR_OPTIONS = [
  { value: 'bar', label: 'Bar' },
  { value: 'block', label: 'Block' },
  { value: 'underline', label: 'Underline' },
] as const satisfies ReadonlyArray<{ value: TerminalCursorStyle; label: string }>

const DENSITY_OPTIONS = [
  { value: 'comfortable', label: 'Dividers' },
  { value: 'compact', label: 'Compact' },
] as const satisfies ReadonlyArray<{ value: BlockDensity; label: string }>

const LINE_HEIGHTS = [1, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6]

/**
 * The terminal's rows in Appearance › Terminal, after the theme and the Terminal font: the shell
 * new terminals start, the view, line height, cursor, block style and the bottom toolbar.
 *
 * Every choice is saved on this device and reaches the open terminals at once: they read the
 * same preference signal, so the panel shows the change beside it as it is made.
 */
export function TerminalAppearanceRows(props: { runtime?: DevRuntimeService }) {
  const [profiles, setProfiles] = createSignal<readonly ShellProfile[] | undefined>()
  const preferences = toolbarPreferences
  const appearance = () => preferences().appearance

  onMount(() => {
    const runtime = props.runtime
    const scope = runtime?.preferenceScope?.()
    if (!runtime || !scope) {
      setProfiles([])
      return
    }
    void listShellProfiles({ execute: (command) => runtime.execute(command), scope }).then(
      setProfiles,
      () => setProfiles([])
    )
  })

  const loginShell = () => profiles()?.find((profile) => profile.login)
  const savedShell = () =>
    resolveDefaultShellProfileId(profiles() ?? [], preferences().defaultShellProfileId) ??
    LOGIN_SHELL

  return (
    <>
      <Show when={(profiles()?.length ?? 0) > 0}>
        <AppearanceSettingsRow title="Default shell" icon={<SquareTerminal />}>
          <NativeSelect
            aria-label="Default shell"
            size="sm"
            value={savedShell()}
            options={[
              {
                value: LOGIN_SHELL,
                label: loginShell() ? `Login shell (${loginShell()!.label})` : 'Login shell',
              },
              ...(profiles() ?? []).map((profile) => ({
                value: profile.id,
                label:
                  profile.integration === false ? `${profile.label} (no blocks)` : profile.label,
              })),
            ]}
            onChange={(event) => {
              const value = event.currentTarget.value
              updateToolbarPreferences((saved) =>
                setDefaultShellProfile(saved, value === LOGIN_SHELL ? undefined : value)
              )
            }}
          />
        </AppearanceSettingsRow>
      </Show>
      <AppearanceSettingsRow title="Terminal view" icon={<LayoutPanelTop />}>
        <ChoiceGroup
          aria-label="Terminal view"
          value={preferences().view}
          options={VIEW_OPTIONS}
          onChange={(view) => updateToolbarPreferences((saved) => setTerminalView(saved, view))}
        />
      </AppearanceSettingsRow>
      <AppearanceSettingsRow title="Tabs" icon={<PanelsTopLeft />}>
        <Switch
          checked={devTabsEnabled()}
          onChange={(checked: boolean) => setDevTabsEnabled(checked)}
          aria-label="Tabs"
          children={false}
        />
      </AppearanceSettingsRow>
      <AppearanceSettingsRow title="Line height" icon={<MoveVertical />}>
        <NativeSelect
          aria-label="Terminal line height"
          size="sm"
          value={String(appearance().lineHeight)}
          options={LINE_HEIGHTS.map((height) => ({
            value: String(height),
            label: height.toFixed(1),
          }))}
          onChange={(event) => {
            const value = Number(event.currentTarget.value)
            updateToolbarPreferences((saved) => setTerminalAppearance(saved, { lineHeight: value }))
          }}
        />
      </AppearanceSettingsRow>
      <AppearanceSettingsRow title="Cursor" icon={<TextCursor />}>
        <div class="flex flex-wrap items-center gap-3">
          <ChoiceGroup
            aria-label="Cursor style"
            value={appearance().cursorStyle}
            options={CURSOR_OPTIONS}
            onChange={(cursorStyle) =>
              updateToolbarPreferences((saved) => setTerminalAppearance(saved, { cursorStyle }))
            }
          />
          <Switch
            checked={appearance().cursorBlink}
            onChange={(checked: boolean) =>
              updateToolbarPreferences((saved) =>
                setTerminalAppearance(saved, { cursorBlink: checked })
              )
            }
            aria-label="Blink cursor"
            children="Blink"
          />
        </div>
      </AppearanceSettingsRow>
      <AppearanceSettingsRow title="Block style" icon={<Rows3 />}>
        <ChoiceGroup
          aria-label="Block style"
          value={appearance().blockDensity}
          options={DENSITY_OPTIONS}
          onChange={(blockDensity) =>
            updateToolbarPreferences((saved) => setTerminalAppearance(saved, { blockDensity }))
          }
        />
      </AppearanceSettingsRow>
      <AppearanceSettingsRow title="Bottom toolbar" icon={<PanelBottom />} stacked>
        <TerminalToolbarChips />
      </AppearanceSettingsRow>
    </>
  )
}
