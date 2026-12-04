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

/**
 * The row's one-word status, or undefined where the OS gives no answer to show. After a test
 * macOS refused, a read that still says "not asked" is older than that answer: the status says
 * what the test line says, so the two never disagree.
 */
export function notificationStatusText(
  status: NotificationPermissionStatus | undefined,
  test?: NotificationTestResult | 'failed'
): string | undefined {
  if (!status) return undefined
  const refused = test !== undefined && test !== 'failed' && !test.sent
  if (
    refused &&
    (test.reason === 'denied' || test.reason === 'not_allowed') &&
    status.state === 'not_determined'
  )
    return 'Not allowed'
  if (test !== undefined && test !== 'failed' && test.sent && status.state !== 'granted')
    return 'Allowed'
  return STATUS_TEXT[status.state]
}

/** What Send test says after it ran. */
export function notificationTestText(result: NotificationTestResult | 'failed'): string {
  if (result === 'failed' || (!result.sent && result.reason === 'unavailable'))
    return 'Could not send.'
  if (result.sent) return 'Sent.'
  if (result.reason === 'no_notifier') return 'Not sent: notify-send is not installed.'
  if (result.reason === 'no_service') return 'Not sent: no notification service is running.'
  return result.reason === 'not_allowed'
    ? 'Not shown: macOS has not allowed ADEA yet.'
    : 'Not sent: notifications are off.'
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
  /** The last test's answer, which the status follows until a read catches up with it. */
  const [tested, setTested] = createSignal<NotificationTestResult | 'failed'>()
  // A test macOS neither showed nor asked about: System Settings is the one place left to allow it.
  const [asked, setAsked] = createSignal(false)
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
    setTested(outcome)
    setResult(notificationTestText(outcome))
    setAsked(outcome !== 'failed' && !outcome.sent && outcome.reason === 'not_allowed')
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
        <Show when={notificationStatusText(status(), tested())}>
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
        <Show
          when={
            status()?.canOpenSettings &&
            (status()?.state === 'denied' || (status()?.state === 'not_determined' && asked()))
          }
        >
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
