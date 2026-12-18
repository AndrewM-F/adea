import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { notify } from '@adea-ai/app-ui/lib/notify'
import { createSignal, onSettled, Show } from 'solid-js'

import type { LoginItemService, LoginItemStatus } from './platform'

/**
 * "Open at login" for the desktop app. The shell registers the login item; this row shows its
 * state and flips it. It renders nothing where the shell cannot register one (a development build).
 */
export function LoginItemSetting(props: { service: LoginItemService }) {
  const [status, setStatus] = createSignal<LoginItemStatus | undefined>()
  const [busy, setBusy] = createSignal(false)
  onSettled(() => {
    void props.service.status().then(setStatus, () => setStatus(undefined))
  })
  const change = async (enabled: boolean) => {
    setBusy(true)
    try {
      setStatus(await props.service.setEnabled(enabled))
    } catch {
      notify('error', 'Could not change this.', { key: 'login-item' })
    } finally {
      setBusy(false)
    }
  }
  return (
    <Show when={status()?.supported}>
      <SettingsRow label="Open at login" help="Starts ADEA when you log in to this computer.">
        <Switch
          checked={status()?.enabled === true}
          disabled={busy()}
          onChange={(checked: boolean) => void change(checked)}
          aria-label="Open ADEA at login"
          children={false}
        />
      </SettingsRow>
    </Show>
  )
}
