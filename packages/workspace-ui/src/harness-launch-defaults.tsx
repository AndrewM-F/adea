// Settings › Harnesses › Launch defaults: what every agent launch adds without the person typing
// it, from a button anywhere in the app or a harness name typed in the ADEA terminal view.
// Skip permission prompts adds each harness's own flag (`--dangerously-skip-permissions`, `--yolo`
// and so on), Full screen its fullscreen switch, and each installed harness can carry extra flags.
// The host keeps the choices and resolves the flags (`dev.harness.launchDefaults`).
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { toast } from '@adea-ai/ui/components/ui/toast'
import { For, Show, createSignal, onSettled } from 'solid-js'

import type { HarnessLaunchDefaultsService, HarnessLaunchDefaultsState } from './platform'

type Row = Readonly<{ harnessId: string; displayName: string }>

function failure(what: string, error: unknown): string {
  const message =
    typeof error === 'object' && error !== null && 'message' in error
      ? String((error as { message: unknown }).message)
      : ''
  return message ? `${what}: ${message}` : `${what} failed`
}

export function HarnessLaunchDefaults(props: {
  service: HarnessLaunchDefaultsService
  /** The harnesses installed here, each with its own extra flags field. */
  rows: readonly Row[]
}) {
  const [state, setState] = createSignal<HarnessLaunchDefaultsState>()

  const load = async () => {
    try {
      setState(await props.service.read())
    } catch (error) {
      toast.error(failure('Loading launch defaults', error))
    }
  }
  onSettled(() => void load())

  type Patch = Readonly<{
    skipPermissions?: boolean
    fullscreen?: boolean
    extraFlags?: Readonly<{ family: string; flags: string }>
  }>
  // One save at a time, each with the version the last one left. The controls stay enabled while
  // one runs: disabling them drops the focus of whoever just pressed one or tabbed to the next.
  let saves = Promise.resolve()
  const update = (patch: Patch) => {
    saves = saves.then(() => save(patch))
  }
  const save = async (patch: Patch) => {
    const current = state()
    if (!current) return
    try {
      setState(await props.service.update({ ...patch, expectedVersion: current.version }))
    } catch (error) {
      toast.error(failure('Saving launch defaults', error))
      // Re-read the stored state; never keep a guessed outcome.
      await load()
    }
  }

  const flagsFor = (family: string) =>
    state()?.extraFlags.find((entry) => entry.family === family)?.flags ?? ''

  const saveFlags = (family: string, text: string) => {
    if (text.trim() === flagsFor(family)) return
    update({ extraFlags: { family, flags: text } })
  }

  return (
    <SettingsSection
      title="Launch defaults"
      help="Added each time an agent starts: from any button, or its name typed in a terminal."
    >
      <Show when={state()}>
        {(current) => (
          <>
            <SettingsRow
              label="Skip permission prompts"
              help="Agents run tools and commands without asking. Uses each harness's own flag, such as --dangerously-skip-permissions or --yolo."
            >
              <Switch
                checked={current().skipPermissions}
                onChange={(checked: boolean) => update({ skipPermissions: checked })}
                aria-label="Skip permission prompts"
                children={false}
              />
            </SettingsRow>
            <SettingsRow
              label="Full screen"
              help="Agents open in their full-screen view, where the harness has one."
            >
              <Switch
                checked={current().fullscreen}
                onChange={(checked: boolean) => update({ fullscreen: checked })}
                aria-label="Full screen"
                children={false}
              />
            </SettingsRow>
            <For each={props.rows}>
              {(row) => (
                <SettingsRow
                  label={`${row.displayName} flags`}
                  help={`Extra flags added when ${row.displayName} starts.`}
                >
                  <Input
                    class="w-64"
                    aria-label={`Extra flags for ${row.displayName}`}
                    placeholder="None"
                    spellcheck={false}
                    autocomplete="off"
                    value={flagsFor(row.harnessId)}
                    onBlur={(event) => saveFlags(row.harnessId, event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        saveFlags(row.harnessId, event.currentTarget.value)
                      }
                    }}
                  />
                </SettingsRow>
              )}
            </For>
          </>
        )}
      </Show>
    </SettingsSection>
  )
}
