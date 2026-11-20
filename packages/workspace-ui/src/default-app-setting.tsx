import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createSignal, onSettled, Show } from 'solid-js'

import { ExternalAppIcon } from './external-app-icon'
import type { DefaultEditorService, DefaultTerminalService } from './platform'

const NONE = ''

type InstalledApps = Readonly<{
  installed: readonly Readonly<{ id: string; label: string; icon?: string }>[]
  selected: string | null
}>

/**
 * The app "Open in <app>" uses on a worktree. The shell lists the apps of this kind it finds on
 * this computer; with none found the row says so instead of offering an empty list.
 */
function DefaultAppSetting(props: {
  service: Readonly<{
    get(): Promise<InstalledApps>
    set(id: string | null): Promise<InstalledApps>
  }>
  label: string
  help: string
  none: string
}) {
  const [state, setState] = createSignal<InstalledApps | undefined>()
  const [busy, setBusy] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  onSettled(() => {
    void props.service.get().then(setState, () => setState(undefined))
  })
  const choose = async (select: HTMLSelectElement) => {
    const value = select.value
    setBusy(true)
    setFailed(false)
    try {
      setState(await props.service.set(value === NONE ? null : value))
    } catch {
      setFailed(true)
      // The list shows what the person picked; put it back on what is saved.
      select.value = state()?.selected ?? NONE
    } finally {
      setBusy(false)
    }
  }
  return (
    <Show when={state()}>
      {(current) => (
        <SettingsRow label={props.label} help={props.help}>
          <Show
            when={current().installed.length > 0}
            fallback={
              <Text variant="caption" tone="muted">
                {props.none}
              </Text>
            }
          >
            <div class="flex items-center gap-3">
              <Show when={failed()}>
                <Text variant="caption" tone="muted" role="status">
                  Could not change this.
                </Text>
              </Show>
              <ExternalAppIcon
                app={current().installed.find((editor) => editor.id === current().selected)}
              />
              <NativeSelect
                aria-label={props.label}
                value={current().selected ?? NONE}
                disabled={busy()}
                options={[
                  { value: NONE, label: 'None' },
                  ...current().installed.map((app) => ({ value: app.id, label: app.label })),
                ]}
                onChange={(event) => void choose(event.currentTarget)}
              />
            </div>
          </Show>
        </SettingsRow>
      )}
    </Show>
  )
}

/** The code editor "Open in editor" uses on a worktree. */
export function DefaultEditorSetting(props: { service: DefaultEditorService }) {
  return (
    <DefaultAppSetting
      service={props.service}
      label="Default editor"
      help="Used by Open in editor."
      none="No supported editor found."
    />
  )
}

/** The terminal app "Open in terminal" uses on a worktree. */
export function DefaultTerminalSetting(props: { service: DefaultTerminalService }) {
  return (
    <DefaultAppSetting
      service={props.service}
      label="Default terminal app"
      help="Used by Open in terminal."
      none="No supported terminal app found."
    />
  )
}
