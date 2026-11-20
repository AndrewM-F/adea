import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createSignal, onSettled, Show } from 'solid-js'

import type { LoginItemService, LoginItemStatus } from './platform'

/**
 * "Open at login" for the desktop app. The shell registers the login item; this row shows its
 * state and flips it. It renders nothing where the shell cannot register one (a development build).
 */
export function LoginItemSetting(props: { service: LoginItemService }) {
  const [status, setStatus] = createSignal<LoginItemStatus | undefined>()
  const [busy, setBusy] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  onSettled(() => {
    void props.service.status().then(setStatus, () => setStatus(undefined))
  })
  const change = async (enabled: boolean) => {
    setBusy(true)
    setFailed(false)
    try {
      setStatus(await props.service.setEnabled(enabled))
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Show when={status()?.supported}>
      <SettingsRow label="Open at login" help="Starts ADEA when you log in to this computer.">
        <div class="flex items-center gap-3">
          <Show when={failed()}>
            <Text variant="caption" tone="muted" role="status">
              Could not change this.
            </Text>
          </Show>
          <Switch
            checked={status()?.enabled === true}
            disabled={busy()}
            onChange={(checked: boolean) => void change(checked)}
            aria-label="Open ADEA at login"
            children={false}
          />
        </div>
      </SettingsRow>
    </Show>
  )
}
