import { ChoiceGroup } from '@adea-ai/app-ui/components/choice-group'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import {
  listShellProfiles,
  resolveDefaultShellProfileId,
  setDefaultShellProfile,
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
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import { cn } from '@adea-ai/app-ui/lib/utils'
import {
  AudioLines,
  LayoutPanelTop,
  MoveVertical,
  PanelBottom,
  Rows3,
  SquareTerminal,
  TextCursor,
} from '@lucide/solid'
import { createSignal, For, onSettled, Show } from 'solid-js'

import { TerminalToolbarChips } from './terminal-toolbar-chips'

const LOGIN_SHELL = ''

const VIEW_OPTIONS = [
  { value: 'adea', label: 'ADEA' },
  { value: 'shell', label: 'Shell (PS1)' },
] as const satisfies ReadonlyArray<{ value: TerminalView; label: string }>

const CURSOR_OPTIONS = [
  { value: 'bar', label: 'Bar' },
  { value: 'block', label: 'Block' },
  { value: 'underline', label: 'Underline' },
] as const satisfies ReadonlyArray<{ value: TerminalCursorStyle; label: string }>

/** A cursor style drawn as the terminal draws it, inside a one-character cell. */
function CursorGlyph(props: { shape: TerminalCursorStyle }) {
  return (
    <span aria-hidden="true" class="relative block h-3.5 w-2">
      <span
        class={cn('absolute bg-current', {
          'inset-y-0 start-0 w-0.5': props.shape === 'bar',
          'inset-0': props.shape === 'block',
          'inset-x-0 bottom-0 h-0.5': props.shape === 'underline',
        })}
      />
    </span>
  )
}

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

  onSettled(() => {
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
        {/* One line beside the title: the style as three glyph buttons, then Blink. It wraps
            under the title only when the panel is too narrow for both. */}
        <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
          <ToggleGroup
            attached
            aria-label="Cursor style"
            value={appearance().cursorStyle}
            onChange={(value: string | null) => {
              const option = CURSOR_OPTIONS.find((candidate) => candidate.value === value)
              if (option && option.value !== appearance().cursorStyle)
                updateToolbarPreferences((saved) =>
                  setTerminalAppearance(saved, { cursorStyle: option.value })
                )
            }}
          >
            <For each={CURSOR_OPTIONS}>
              {(option) => (
                <ToggleGroupItem
                  value={option.value}
                  variant="outline"
                  size="icon-xs"
                  aria-label={option.label}
                  title={option.label}
                >
                  <CursorGlyph shape={option.value} />
                </ToggleGroupItem>
              )}
            </For>
          </ToggleGroup>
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
      <AppearanceSettingsRow title="Screen reader" icon={<AudioLines />}>
        <Switch
          aria-label="Screen reader"
          checked={appearance().screenReader}
          onChange={(screenReader: boolean) =>
            updateToolbarPreferences((saved) => setTerminalAppearance(saved, { screenReader }))
          }
        />
      </AppearanceSettingsRow>
      <AppearanceSettingsRow title="Toolbar" icon={<PanelBottom />} stacked>
        <TerminalToolbarChips />
      </AppearanceSettingsRow>
    </>
  )
}
