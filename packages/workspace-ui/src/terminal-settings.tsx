import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import {
  listShellProfiles,
  resolveDefaultShellProfileId,
  setDefaultShellProfile,
  setTerminalAppearance,
  setTerminalView,
  AGENT_TOOLBAR_ITEMS,
  AGENT_TOOLBAR_LABELS,
  agentToolbarSide,
  isDefaultAgentToolbar,
  moveAgentToolbarItem,
  resetAgentToolbar,
  setAgentToolbarItem,
  setAgentToolbarSide,
  type AgentToolbarItem,
  type AgentToolbarSide,
  toolbarPreferences,
  updateToolbarPreferences,
  type BlockDensity,
  type TerminalCursorStyle,
  type TerminalView,
} from '@adea-ai/dev-view/terminal-preferences'
import type { ShellProfile } from '@adea-ai/types/dev-runtime'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Input } from '@adea-ai/ui/components/ui/input'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ArrowDown, ArrowLeftRight, ArrowUp, X } from 'lucide-solid'
import { createSignal, For, onMount, Show } from 'solid-js'

const LOGIN_SHELL = ''
const APP_FONT = ''

const VIEW_OPTIONS: ReadonlyArray<{ value: TerminalView; label: string }> = [
  { value: 'adea', label: 'ADEA' },
  { value: 'shell', label: 'Shell (PS1)' },
]

const CURSOR_OPTIONS: ReadonlyArray<{ value: TerminalCursorStyle; label: string }> = [
  { value: 'bar', label: 'Bar' },
  { value: 'block', label: 'Block' },
  { value: 'underline', label: 'Underline' },
]

const DENSITY_OPTIONS: ReadonlyArray<{ value: BlockDensity; label: string }> = [
  { value: 'comfortable', label: 'Dividers' },
  { value: 'compact', label: 'Compact' },
]

const FONT_SIZES = [10, 11, 12, 13, 14, 15, 16, 18, 20]
const LINE_HEIGHTS = [1, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6]

/**
 * Settings › Terminal: the shell new terminals start, the view, and type. Every choice is saved
 * on this device and applies without touching the person's shell startup files.
 */
export function TerminalSettings(props: { runtime?: DevRuntimeService }) {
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
      <SettingsSection title="Shell">
        <SettingsRow
          label="Default shell"
          help="New terminals start with it. ADEA adds blocks and exit codes to zsh, bash and fish without changing your startup files."
        >
          <Show
            when={(profiles()?.length ?? 0) > 0}
            fallback={
              <Text variant="caption" tone="muted">
                {profiles() === undefined
                  ? 'Looking for shells…'
                  : 'Shells show here when ADEA Desktop is running.'}
              </Text>
            }
          >
            <NativeSelect
              aria-label="Default shell"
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
          </Show>
        </SettingsRow>
        <SettingsRow
          label="Terminal view"
          help="ADEA shows command blocks, an input with suggestions, and the bottom toolbar, like a coding agent's CLI. Shell (PS1) is a plain terminal with your own prompt and line editor. New terminals use it."
        >
          <NativeSelect
            aria-label="Terminal view"
            value={preferences().view}
            options={VIEW_OPTIONS.map((option) => ({ ...option }))}
            onChange={(event) => {
              const value = event.currentTarget.value as TerminalView
              updateToolbarPreferences((saved) => setTerminalView(saved, value))
            }}
          />
        </SettingsRow>
      </SettingsSection>
      <SettingsSection title="Appearance">
        <SettingsRow
          label="Font"
          help="Any installed monospace font. Empty uses the app's code font."
        >
          <Input
            aria-label="Terminal font"
            size="sm"
            class="w-56"
            placeholder="App code font"
            value={appearance().fontFamily ?? APP_FONT}
            onChange={(event) => {
              const value = event.currentTarget.value.trim()
              updateToolbarPreferences((saved) =>
                setTerminalAppearance(saved, { fontFamily: value === APP_FONT ? undefined : value })
              )
            }}
          />
        </SettingsRow>
        <SettingsRow label="Font size">
          <NativeSelect
            aria-label="Terminal font size"
            value={appearance().fontSize === undefined ? APP_FONT : String(appearance().fontSize)}
            options={[
              { value: APP_FONT, label: 'App default' },
              ...FONT_SIZES.map((size) => ({ value: String(size), label: `${size} px` })),
            ]}
            onChange={(event) => {
              const value = event.currentTarget.value
              updateToolbarPreferences((saved) =>
                setTerminalAppearance(saved, {
                  fontSize: value === APP_FONT ? undefined : Number(value),
                })
              )
            }}
          />
        </SettingsRow>
        <SettingsRow label="Line height">
          <NativeSelect
            aria-label="Terminal line height"
            value={String(appearance().lineHeight)}
            options={LINE_HEIGHTS.map((height) => ({
              value: String(height),
              label: height.toFixed(1),
            }))}
            onChange={(event) => {
              const value = Number(event.currentTarget.value)
              updateToolbarPreferences((saved) =>
                setTerminalAppearance(saved, { lineHeight: value })
              )
            }}
          />
        </SettingsRow>
        <SettingsRow label="Cursor">
          <div class="flex items-center gap-3">
            <NativeSelect
              aria-label="Cursor style"
              value={appearance().cursorStyle}
              options={CURSOR_OPTIONS.map((option) => ({ ...option }))}
              onChange={(event) => {
                const value = event.currentTarget.value as TerminalCursorStyle
                updateToolbarPreferences((saved) =>
                  setTerminalAppearance(saved, { cursorStyle: value })
                )
              }}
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
        </SettingsRow>
        <SettingsRow label="Block style" help="How the ADEA view marks where each command starts.">
          <NativeSelect
            aria-label="Block style"
            value={appearance().blockDensity}
            options={DENSITY_OPTIONS.map((option) => ({ ...option }))}
            onChange={(event) => {
              const value = event.currentTarget.value as BlockDensity
              updateToolbarPreferences((saved) =>
                setTerminalAppearance(saved, { blockDensity: value })
              )
            }}
          />
        </SettingsRow>
      </SettingsSection>
      <AgentToolbarSettings />
    </>
  )
}

const SIDE_LABELS: Readonly<Record<AgentToolbarSide, string>> = {
  left: 'Left side',
  right: 'Right side',
}

/**
 * The toolbar under every terminal: which chips, in what order, on which side. The default is the
 * running agent's logo (or the shell's), Attach and Voice on the left, and the working directory,
 * branch and settings on the right.
 */
function AgentToolbarSettings() {
  const preferences = toolbarPreferences
  const hidden = () =>
    AGENT_TOOLBAR_ITEMS.filter((item) => !preferences().agentToolbar.includes(item))
  return (
    <SettingsSection title="Bottom toolbar">
      <For each={['left', 'right'] as const}>
        {(side) => (
          <SettingsRow label={SIDE_LABELS[side]}>
            <ul class="flex flex-col gap-1" aria-label={`Bottom toolbar, ${SIDE_LABELS[side]}`}>
              <For each={agentToolbarSide(preferences(), side)}>
                {(item: AgentToolbarItem, index) => (
                  <li class="flex items-center gap-1">
                    <Text class="min-w-40">{AGENT_TOOLBAR_LABELS[item]}</Text>
                    <ActionButton
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      tooltip="Move earlier"
                      aria-label={`Move ${AGENT_TOOLBAR_LABELS[item]} earlier`}
                      disabled={index() === 0}
                      onClick={() =>
                        updateToolbarPreferences((saved) => moveAgentToolbarItem(saved, item, -1))
                      }
                    >
                      <ArrowUp aria-hidden="true" />
                    </ActionButton>
                    <ActionButton
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      tooltip="Move later"
                      aria-label={`Move ${AGENT_TOOLBAR_LABELS[item]} later`}
                      disabled={index() === agentToolbarSide(preferences(), side).length - 1}
                      onClick={() =>
                        updateToolbarPreferences((saved) => moveAgentToolbarItem(saved, item, 1))
                      }
                    >
                      <ArrowDown aria-hidden="true" />
                    </ActionButton>
                    <ActionButton
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      tooltip={side === 'left' ? 'Move to the right side' : 'Move to the left side'}
                      aria-label={`Move ${AGENT_TOOLBAR_LABELS[item]} to the ${side === 'left' ? 'right' : 'left'} side`}
                      onClick={() =>
                        updateToolbarPreferences((saved) =>
                          setAgentToolbarSide(saved, item, side === 'left' ? 'right' : 'left')
                        )
                      }
                    >
                      <ArrowLeftRight aria-hidden="true" />
                    </ActionButton>
                    <ActionButton
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      tooltip="Remove"
                      aria-label={`Remove ${AGENT_TOOLBAR_LABELS[item]}`}
                      onClick={() =>
                        updateToolbarPreferences((saved) => setAgentToolbarItem(saved, item, false))
                      }
                    >
                      <X aria-hidden="true" />
                    </ActionButton>
                  </li>
                )}
              </For>
            </ul>
          </SettingsRow>
        )}
      </For>
      <SettingsRow label="Add a chip" help="Added chips go on the left; move them from there.">
        <Show
          when={hidden().length > 0}
          fallback={
            <Text variant="caption" tone="muted">
              Every chip is shown.
            </Text>
          }
        >
          <NativeSelect
            aria-label="Add a chip to the bottom toolbar"
            value=""
            options={[
              { value: '', label: 'Choose a chip' },
              ...hidden().map((item) => ({ value: item, label: AGENT_TOOLBAR_LABELS[item] })),
            ]}
            onChange={(event) => {
              const value = event.currentTarget.value as AgentToolbarItem | ''
              event.currentTarget.value = ''
              if (value !== '')
                updateToolbarPreferences((saved) => setAgentToolbarItem(saved, value, true))
            }}
          />
        </Show>
      </SettingsRow>
      <SettingsRow
        label="Restore default"
        help="Agent or shell logo, Attach and Voice on the left; folder, branch and settings on the right."
      >
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={isDefaultAgentToolbar(preferences())}
          onClick={() => updateToolbarPreferences(resetAgentToolbar)}
        >
          Restore default
        </Button>
      </SettingsRow>
    </SettingsSection>
  )
}
