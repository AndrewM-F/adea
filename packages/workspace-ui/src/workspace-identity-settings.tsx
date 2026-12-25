import { isWorkspaceAccent, type WorkspaceSummary, type WorkspaceUpdate } from '@adea-ai/types'
import { WorkspaceIdentityMark } from '@adea-ai/app-ui/components/workspace-identity-mark'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { AccentPicker } from '@adea-ai/ui/components/composites/accent-picker'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { IconPickerDropdown, isShellIconKey } from '@adea-ai/ui/components/composites/icon-picker'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createEffect, createSignal, Show } from 'solid-js'
/** The color the picker starts on before a custom accent is chosen. */
const EXAMPLE_ACCENT_DIGITS = '7c3aed'

type SaveState = 'idle' | 'saving' | 'saved' | 'failed'

/**
 * The workspace's own identity: name, mark, accent and Virtual world. Each
 * change saves immediately against the summary's version; a stale version is
 * reported rather than overwritten, and the host's refetch brings the latest.
 */
export function WorkspaceIdentitySettings(props: {
  /** Saves a change to `workspaceId`, which may no longer be the workspace the app shows. */
  onUpdate?: (
    update: WorkspaceUpdate & Readonly<{ expectedVersion: number }>,
    workspaceId: string
  ) => Promise<void>
  workspace: WorkspaceSummary
}) {
  // What was typed and is not the stored name yet; a refresh of the workspace never replaces it.
  const [draft, setDraft] = createSignal<string>()
  let typing = false
  // The newest name on its way to the store: what a later edit is compared with and Escape restores.
  let savingName: string | undefined
  createEffect(
    () => props.workspace.name,
    () => {
      if (!typing && savingName === undefined) setDraft(undefined)
    }
  )
  const [state, setState] = createSignal<SaveState>('idle')

  const defaultIcon = () => (props.workspace.isPersonal ? ('home' as const) : ('box' as const))
  // An accessor, not a conditional prop: the picker reads it from its change handler.
  const logoImage = () =>
    props.workspace.logo.kind === 'image' ? props.workspace.logo.value : undefined
  // The picker shows the stored icon key; an unrecognised key (or an emoji set
  // before the dropdown existed) checks nothing rather than a wrong glyph.
  const pickedIconKey = () => {
    const logo = props.workspace.logo
    if (logo.kind === 'icon') return isShellIconKey(logo.value) ? logo.value : undefined
    if (logo.kind === 'home' || logo.kind === 'box') return logo.kind
    return undefined
  }
  // The server refuses a member's change, so their fields show the workspace and take no edits.
  const editable = () => Boolean(props.onUpdate) && props.workspace.canEdit !== false
  // Saves run one at a time, each on the version the one before it left: two quick changes used to
  // carry the same version, and the second was refused.
  let version = 0
  let queue = Promise.resolve()
  let queued = 0
  const save = (update: WorkspaceUpdate) => {
    const { onUpdate } = props
    if (!onUpdate || !editable()) return
    const workspaceId = props.workspace.id
    const readVersion = () => {
      const { id, version: stored } = props.workspace
      if (id === workspaceId) version = Math.max(version, stored)
      return version
    }
    readVersion()
    const order = ++queued
    setState('saving')
    queue = queue.then(async () => {
      let outcome: SaveState = 'saved'
      try {
        await onUpdate({ ...update, expectedVersion: readVersion() }, workspaceId)
        version += 1
      } catch (error) {
        outcome = 'failed'
        // A toast, so it is still said when Settings moved on while this was saving.
        notifyError(
          error instanceof Error && /version conflict/i.test(error.message)
            ? 'This workspace changed elsewhere. Try again.'
            : 'Could not save the workspace.',
          { key: 'workspace-identity' }
        )
      }
      if (savingName === update.name) savingName = undefined
      if (order === queued) setState(outcome)
    })
  }
  const commitName = (typed: string) => {
    typing = false
    const next = typed.trim()
    if (next && next !== (savingName ?? props.workspace.name)) {
      savingName = next
      save({ name: next })
    } else setDraft(savingName)
  }

  const status = () =>
    ({
      idle: editable() ? 'Changes save as you make them.' : '',
      saving: '',
      saved: 'Saved.',
      failed: '',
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
          <Show when={state() === 'saving'} fallback={status()}>
            <Spinner size="inline" label="Saving" />
          </Show>
        </Text>
      }
    >
      <SettingsRow label="Name" help="Shown in the sidebar and the top bar.">
        <Input
          aria-label="Workspace name"
          value={draft() ?? props.workspace.name}
          maxlength={80}
          disabled={!editable()}
          onInput={(event) => {
            typing = true
            setDraft(event.currentTarget.value)
          }}
          onBlur={(event) => commitName(event.currentTarget.value)}
          onKeyDown={(event) => {
            // Saves and stays in the field: a blur would drop the keyboard's focus on the page.
            if (event.key === 'Enter' && !event.isComposing) commitName(event.currentTarget.value)
            if (event.key === 'Escape') {
              // The field itself: blur commits what it holds, before the signal's write lands.
              event.currentTarget.value = savingName ?? props.workspace.name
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
            save({
              logo: key === defaultIcon() ? { kind: defaultIcon() } : { kind: 'icon', value: key },
            })
          }
          image={logoImage()}
          onImageChange={(image) =>
            save({
              logo: image ? { kind: 'image', value: image } : { kind: defaultIcon() },
            })
          }
        />
      </SettingsRow>
      <SettingsRow label="Accent" help="Colours the app while this workspace is active.">
        {/* The shared accent picker: presets, a custom colour from the picker
            anchored under Custom (stored as lowercase `#rrggbb`), or inherit
            the app accent. */}
        <AccentPicker
          label="Workspace accent"
          inheritLabel="Inherit the app accent"
          value={props.workspace.accent ?? null}
          customSeed={`#${EXAMPLE_ACCENT_DIGITS}`}
          disabled={!editable()}
          onValueChange={(value) =>
            save({ accent: value && isWorkspaceAccent(value) ? value : null })
          }
        />
      </SettingsRow>
      <SettingsRow label="Virtual world" help="The world the Virtual view opens in.">
        <ToggleGroup
          aria-label="Virtual world"
          value={props.workspace.scene}
          disabled={!editable()}
          onChange={(value: string | null) => {
            if (value === 'home' || value === 'work') save({ scene: value })
          }}
        >
          <ToggleGroupItem value="home">Home</ToggleGroupItem>
          <ToggleGroupItem value="work">Work</ToggleGroupItem>
        </ToggleGroup>
      </SettingsRow>
    </SettingsSection>
  )
}
