import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createSignal, onMount, Show } from 'solid-js'

import { ExternalAppIcon } from './external-app-icon'
import type { DefaultTerminalService, DefaultTerminalState } from './platform'

const NONE = ''

/**
 * The terminal app "Open in <terminal>" uses on a worktree. The shell lists the terminals it finds
 * on this computer; with none found the row says so instead of offering an empty list.
 */
export function DefaultTerminalSetting(props: { service: DefaultTerminalService }) {
  const [state, setState] = createSignal<DefaultTerminalState | undefined>()
  const [busy, setBusy] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  onMount(() => {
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
        <SettingsRow label="Default terminal app" help="Used by Open in terminal.">
          <Show
            when={current().installed.length > 0}
            fallback={
              <Text variant="caption" tone="muted">
                No supported terminal app found.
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
                app={current().installed.find((terminal) => terminal.id === current().selected)}
              />
              <NativeSelect
                aria-label="Default terminal app"
                value={current().selected ?? NONE}
                disabled={busy()}
                options={[
                  { value: NONE, label: 'None' },
                  ...current().installed.map((terminal) => ({
                    value: terminal.id,
                    label: terminal.label,
                  })),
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
