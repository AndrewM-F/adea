import { isWorkspaceAccent, type WorkspaceSummary, type WorkspaceUpdate } from '@adea-ai/types'
import { WorkspaceIdentityMark } from '@adea-ai/app-ui/components/workspace-identity-mark'
import { AccentPicker } from '@adea-ai/ui/components/composites/accent-picker'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { IconPickerDropdown, isShellIconKey } from '@adea-ai/ui/components/composites/icon-picker'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createEffect, createSignal } from 'solid-js'
/** The color the picker starts on before a custom accent is chosen. */
const EXAMPLE_ACCENT_DIGITS = '7c3aed'

type SaveState = 'idle' | 'saving' | 'saved' | 'conflict' | 'error'

/**
 * The workspace's own identity: name, mark, accent and Virtual world. Each
 * change saves immediately against the summary's version; a stale version is
 * reported rather than overwritten, and the host's refetch brings the latest.
 */
export function WorkspaceIdentitySettings(props: {
  onUpdate?: (update: WorkspaceUpdate & Readonly<{ expectedVersion: number }>) => Promise<void>
  workspace: WorkspaceSummary
}) {
  const [name, setName] = createSignal(props.workspace.name)
  const [state, setState] = createSignal<SaveState>('idle')
  createEffect(() => setName(props.workspace.name))

  // A custom accent is stored as lowercase `#rrggbb` beside the six presets. The
  // preset swatches check nothing while one is set; the Custom button shows it and
  // opens the native colour selector to take a new one.
  let colorPicker: HTMLInputElement | undefined
  const openColorPicker = () => {
    if (!colorPicker) return
    if (typeof colorPicker.showPicker === 'function') colorPicker.showPicker()
    else colorPicker.click()
  }
  const customAccent = () => {
    const accent = props.workspace.accent
    return accent?.startsWith('#') ? accent : undefined
  }
  const commitCustom = (raw: string) => {
    const value = raw.trim().toLowerCase()
    // The native color field only yields `#rrggbb`; anything else is ignored rather than saved.
    if (!value.startsWith('#') || !isWorkspaceAccent(value)) return
    if (value !== customAccent()) void save({ accent: value })
  }

  const defaultIcon = () => (props.workspace.isPersonal ? ('home' as const) : ('box' as const))
  // The picker shows the stored icon key; an unrecognised key (or an emoji set
  // before the dropdown existed) checks nothing rather than a wrong glyph.
  const pickedIconKey = () => {
    const logo = props.workspace.logo
    if (logo.kind === 'icon') return isShellIconKey(logo.value) ? logo.value : undefined
    if (logo.kind === 'home' || logo.kind === 'box') return logo.kind
    return undefined
  }
  const editable = () => Boolean(props.onUpdate)
  const save = async (update: WorkspaceUpdate) => {
    if (!props.onUpdate) return
    setState('saving')
    try {
      await props.onUpdate({ ...update, expectedVersion: props.workspace.version })
      setState('saved')
    } catch (error) {
      setState(
        error instanceof Error && /version conflict/i.test(error.message) ? 'conflict' : 'error'
      )
    }
  }
  const commitName = () => {
    const next = name().trim()
    if (!next) {
      setName(props.workspace.name)
      return
    }
    if (next !== props.workspace.name) void save({ name: next })
  }

  const status = () =>
    ({
      idle: editable() ? 'Changes save as you make them.' : '',
      saving: 'Saving…',
      saved: 'Saved.',
      conflict: 'This workspace changed elsewhere. The latest settings are shown; try again.',
      error: 'Could not save.',
    })[state()]

  return (
    <SettingsSection
      title="Identity"
      action={
        <Text
          variant="caption"
          tone="muted"
          role="status"
          aria-label="Workspace identity save status"
          aria-live="polite"
        >
          {status()}
        </Text>
      }
    >
      <SettingsRow label="Name" help="Shown in the sidebar and the top bar.">
        <Input
          aria-label="Workspace name"
          value={name()}
          maxLength={80}
          disabled={!editable()}
          onInput={(event) => setName(event.currentTarget.value)}
          onBlur={commitName}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur()
            if (event.key === 'Escape') {
              setName(props.workspace.name)
              event.currentTarget.blur()
            }
          }}
        />
      </SettingsRow>
      <SettingsRow label="Icon">
        <IconPickerDropdown
          label="Workspace icon"
          value={pickedIconKey()}
          defaultKey={defaultIcon()}
          disabled={!editable()}
          trigger={
            <WorkspaceIdentityMark
              accent={props.workspace.accent}
              logo={props.workspace.logo}
              name={props.workspace.name}
              size="md"
            />
          }
          onValueChange={(key) =>
            void save({
              logo: key === defaultIcon() ? { kind: defaultIcon() } : { kind: 'icon', value: key },
            })
          }
          image={props.workspace.logo.kind === 'image' ? props.workspace.logo.value : undefined}
          onImageChange={(image) =>
            void save({
              logo: image ? { kind: 'image', value: image } : { kind: defaultIcon() },
            })
          }
        />
      </SettingsRow>
      <SettingsRow label="Accent" help="Colours the app while this workspace is active.">
        <div class="flex flex-col gap-3">
          <AccentPicker
            label="Workspace accent"
            inheritLabel="Inherit (default)"
            value={props.workspace.accent ?? null}
            disabled={!editable()}
            onValueChange={(value) =>
              void save({ accent: value && isWorkspaceAccent(value) ? value : null })
            }
          />
          <div class="flex items-center gap-2" data-slot="workspace-custom-accent">
            <Button
              type="button"
              variant={customAccent() ? 'secondary' : 'outline'}
              size="sm"
              disabled={!editable()}
              aria-pressed={customAccent() !== undefined}
              onClick={openColorPicker}
            >
              Custom
            </Button>
            <Input
              ref={(element) => {
                colorPicker = element
              }}
              type="color"
              // `w-px` beats the Input's own `w-full` so the hidden field never sizes the panel.
              class="sr-only w-px"
              tabIndex={-1}
              aria-label="Custom accent color"
              value={customAccent() ?? `#${EXAMPLE_ACCENT_DIGITS}`}
              disabled={!editable()}
              onChange={(event) => commitCustom(event.currentTarget.value)}
            />
          </div>
        </div>
      </SettingsRow>
      <SettingsRow label="Virtual world" help="The world the Virtual view opens in.">
        <ToggleGroup
          aria-label="Virtual world"
          value={props.workspace.scene}
          disabled={!editable()}
          onChange={(value: string | null) => {
            if (value === 'home' || value === 'work') void save({ scene: value })
          }}
        >
          <ToggleGroupItem value="home">Home</ToggleGroupItem>
          <ToggleGroupItem value="work">Work</ToggleGroupItem>
        </ToggleGroup>
      </SettingsRow>
    </SettingsSection>
  )
}
