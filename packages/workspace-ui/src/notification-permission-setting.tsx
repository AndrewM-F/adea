import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createSignal, onSettled, Show } from 'solid-js'

import type {
  NotificationPermissionService,
  NotificationPermissionState,
  NotificationPermissionStatus,
  NotificationTestResult,
} from './platform'

const STATUS_TEXT: Readonly<Record<NotificationPermissionState, string | undefined>> =
  Object.freeze({
    granted: 'Allowed',
    denied: 'Not allowed',
    not_determined: 'Not asked yet',
    unknown: undefined,
  })

/** The row's one-word status, or undefined where the OS gives no answer to show. */
export function notificationStatusText(
  status: NotificationPermissionStatus | undefined
): string | undefined {
  return status ? STATUS_TEXT[status.state] : undefined
}

/** What Send test says after it ran. */
export function notificationTestText(result: NotificationTestResult | 'failed'): string {
  if (result === 'failed' || (!result.sent && result.reason === 'unavailable'))
    return 'Could not send.'
  return result.sent ? 'Sent.' : 'Not sent: notifications are off.'
}

/** A first test may show the OS prompt; read the answer again once it has had a moment. */
const AFTER_TEST_MS = 1_500

/**
 * The first row of Settings › Notifications on the desktop app: whether the OS lets ADEA's
 * notifications through, the system pane when it does not, and a test notification. The status
 * is read when the row opens and again whenever the window comes back to the front, which is
 * how someone returns from System Settings.
 */
export function NotificationPermissionSetting(props: { service: NotificationPermissionService }) {
  const [status, setStatus] = createSignal<NotificationPermissionStatus | undefined>()
  const [sending, setSending] = createSignal(false)
  const [result, setResult] = createSignal<string | undefined>()
  let disposed = false
  let rereadTimer: ReturnType<typeof setTimeout> | undefined

  const refresh = () =>
    void props.service.status().then(
      (next) => {
        if (!disposed) setStatus(next)
      },
      () => {
        if (!disposed) setStatus(undefined)
      }
    )

  onSettled(() => {
    refresh()
    const onFocus = () => refresh()
    // Coming back from System Settings may only make the page visible again, without a focus.
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      disposed = true
      clearTimeout(rereadTimer)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisible)
    }
  })

  const sendTest = async () => {
    setSending(true)
    setResult(undefined)
    let outcome: NotificationTestResult | 'failed'
    try {
      outcome = await props.service.sendTest()
    } catch {
      outcome = 'failed'
    }
    if (disposed) return
    setSending(false)
    setResult(notificationTestText(outcome))
    refresh()
    clearTimeout(rereadTimer)
    rereadTimer = setTimeout(refresh, AFTER_TEST_MS)
  }

  const openSettings = () => {
    setResult(undefined)
    void Promise.resolve()
      .then(() => props.service.openSettings())
      .catch(() => {
        if (!disposed) setResult('Could not open System Settings.')
      })
  }

  return (
    <SettingsRow label="Permission" data-notification-permission>
      <div class="flex min-w-0 items-center gap-3">
        <Show when={notificationStatusText(status())}>
          {(text) => (
            <span data-notification-permission-status={status()?.state}>
              <Text variant="caption" tone="muted">
                {text()}
              </Text>
            </span>
          )}
        </Show>
        <Show when={result()}>
          {(text) => (
            <span class="min-w-0 truncate">
              <Text variant="caption" tone="muted" role="status">
                {text()}
              </Text>
            </span>
          )}
        </Show>
        <Show when={status()?.state === 'denied' && status()?.canOpenSettings}>
          <Button type="button" variant="outline" size="sm" onClick={openSettings}>
            Open System Settings
          </Button>
        </Show>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={sending()}
          onClick={() => void sendTest()}
        >
          Send test
        </Button>
      </div>
    </SettingsRow>
  )
}
