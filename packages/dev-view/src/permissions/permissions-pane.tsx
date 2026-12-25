/*
 * macOS permissions pane (issue #471). Status pane + actions pattern
 * translated from Orca's DeveloperPermissionsPane.tsx (MIT, revision
 * 403b62a8) to Solid, Adea's token layer, and the typed capability contract:
 * statuses arrive only from the injected probe service (real host probes in
 * the desktop lane, typed-unavailable everywhere else — never fixtures), a
 * re-check reflects System Settings changes within one interaction (donor
 * focus-refresh semantics, single-flight, no polling), and every denied or
 * unprobed row degrades honestly with its exact System Settings deep link.
 * See NOTICE and docs/research/dev-view-donor-audit.md.
 */
import { keepFocus } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { RefreshCw } from '@lucide/solid'
import { For, Show, createMemo, createSignal, onCleanup, onSettled } from 'solid-js'

import type { MacPermissionId, MacPermissionReport } from '@adea-ai/types/desktop-permissions'

import {
  PERMISSION_GROUPS,
  actionsFor,
  notificationRowAfterTest,
  notificationTestOutcome,
  presentPermission,
  type NotificationTestOutcome,
  rowMeta,
  snapshotSummary,
  stateChangeAnnouncement,
} from './model'
import { createUnavailableMacPermissionsService, type MacPermissionsPageService } from './service'
import './permissions-pane.css'

/** The probe presentation's tone drawn with the published status rung:
 *  granted is success, denied is danger, not-requested is warning, and an
 *  unprobed permission stays honestly unknown. */
/** How long macOS gets to answer the prompt a first test may show before the row reads it again. */
const AFTER_TEST_REREAD_MS = 1_500

const PERMISSION_CHIP_TONE: Record<'ready' | 'blocked' | 'attention' | 'unknown', StatusTone> = {
  ready: 'success',
  blocked: 'danger',
  attention: 'warning',
  unknown: 'unknown',
}

export function PermissionsPane(props: { service?: MacPermissionsPageService }) {
  // The unavailable service keeps the web-only dev mode truthful: every row
  // renders typed `capability_unavailable`, never a guessed status.
  const unavailable = createUnavailableMacPermissionsService()
  const service = () => props.service ?? unavailable
  const [snapshot, setSnapshot] = createSignal<readonly MacPermissionReport[]>()
  const [hostPlatform, setHostPlatform] = createSignal<'macos' | 'other' | 'unknown'>('unknown')
  const [busy, setBusy] = createSignal(true)
  const [pending, setPending] = createSignal<string>()
  const [bridgeReachable, setBridgeReachable] = createSignal(true)
  const [announcement, setAnnouncement] = createSignal('')
  /** What the last Send test answered, shown on the notifications row until the next one. */
  const [testResult, setTestResult] = createSignal<NotificationTestOutcome | 'failed'>()
  /** The re-read after a test, once macOS has had a moment to answer its prompt. */
  let afterTestTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(afterTestTimer))

  // Donor refresh-sequence semantics: only the latest probe may paint or
  // announce, so a slow earlier probe can never overwrite a newer answer.
  let refreshSequence = 0
  let pane: HTMLElement | undefined
  let previousStates = new Map<MacPermissionId, MacPermissionReport>()

  const announceStateDifferences = (reports: readonly MacPermissionReport[]) => {
    for (const report of reports) {
      const message = stateChangeAnnouncement(previousStates.get(report.id), report)
      if (message) {
        setAnnouncement(message)
        break
      }
    }
  }

  const refresh = async (options?: Readonly<{ force?: boolean }>) => {
    const token = ++refreshSequence
    setBusy(true)
    try {
      const next = await service().snapshot({ force: options?.force ?? false })
      if (token !== refreshSequence) return
      announceStateDifferences(next.permissions)
      previousStates = new Map(next.permissions.map((report) => [report.id, report]))
      setSnapshot(next.permissions)
      setHostPlatform(next.hostPlatform)
      setBridgeReachable(true)
    } catch {
      if (token !== refreshSequence) return
      // A failed re-check over an existing snapshot keeps the last real
      // answer (each row carries its probe time); an empty pane renders the
      // typed-unavailable fallback and says the shell did not answer.
      setBridgeReachable(false)
      if (!snapshot()) {
        const fallback = await unavailable.snapshot()
        if (token !== refreshSequence) return
        setSnapshot(fallback.permissions)
      }
      setAnnouncement('Couldn’t re-check permissions.')
    } finally {
      if (token === refreshSequence) setBusy(false)
    }
  }

  /** The first action a permission's row still offers, else Check again. */
  const nextAction = (id: MacPermissionId) =>
    pane?.querySelector<HTMLElement>(`[data-permission="${id}"] [data-permission-action]`) ??
    pane?.querySelector<HTMLElement>('.dev-permissions__header button')

  const request = (meta: { id: MacPermissionId; title: string }) => {
    // Once macOS has answered, the row no longer offers Request.
    const restoreFocus = keepFocus(() => nextAction(meta.id))
    setPending(meta.id)
    setAnnouncement(`Requesting ${meta.title}; macOS may show a consent prompt.`)
    // A service that can ask (the desktop shell) shows the prompt from the app itself; otherwise
    // the probe in the re-check is what surfaces it.
    const asked =
      service()
        .request?.(meta.id)
        .catch(() => undefined) ?? Promise.resolve()
    void asked
      .then(() => refresh({ force: true }))
      .finally(() => {
        if (pending() === meta.id) setPending(undefined)
        restoreFocus()
      })
  }

  /** An action that failed changes nothing on its row, so it is said on screen too. */
  const failed = (text: string) => {
    setAnnouncement(text)
    notifyError(text, { key: 'permission-action' })
  }

  const relaunch = async (meta: { id: MacPermissionId; title: string }) => {
    setPending(meta.id)
    try {
      await service().relaunch?.()
      setAnnouncement('Relaunching ADEA.')
    } catch {
      failed('Could not relaunch ADEA. Quit and reopen it.')
      if (pending() === meta.id) setPending(undefined)
    }
  }

  const sendTest = async (meta: { id: MacPermissionId; title: string }) => {
    const send = service().sendTestNotification
    if (!send) return
    setPending(meta.id)
    setTestResult(undefined)
    let result: NotificationTestOutcome | 'failed'
    try {
      result = await send()
    } catch {
      result = 'failed'
    }
    setTestResult(result)
    setAnnouncement(notificationTestOutcome(result).text)
    // A first test may have made macOS ask: read the answer back into the row now, and again once
    // the prompt has had a moment to be answered.
    await refresh({ force: true })
    clearTimeout(afterTestTimer)
    afterTestTimer = setTimeout(() => void refresh({ force: true }), AFTER_TEST_REREAD_MS)
    if (pending() === meta.id) setPending(undefined)
  }

  const openSettings = async (meta: { id: MacPermissionId; title: string }) => {
    setPending(meta.id)
    try {
      await service().openSettings(meta.id)
      setAnnouncement(`System Settings opened for ${meta.title}.`)
    } catch {
      failed(`Could not open System Settings for ${meta.title}.`)
    } finally {
      if (pending() === meta.id) setPending(undefined)
    }
  }

  // Donor window-focus refresh: flipping a permission in System Settings and
  // switching back updates the pane within one interaction. Tied to focus,
  // never a polling interval, so the pane does not nag or spin while idle.
  onSettled(() => {
    void refresh()
    const onFocus = () => void refresh()
    // Coming back from System Settings may only make the page visible again, without a focus.
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisible)
    }
  })

  // Rows are keyed by permission id, not by report object: a re-check (every window focus) brings
  // fresh reports, and re-creating the rows would drop keyboard focus from the action just used.
  const reports = createMemo(
    () => new Map((snapshot() ?? []).map((report) => [report.id, report] as const))
  )

  const summaryText = () =>
    snapshotSummary({
      hostPlatform: hostPlatform(),
      permissions: snapshot() ?? [],
      probedAt: '',
    })

  return (
    <section
      ref={(element: HTMLElement) => (pane = element)}
      class="dev-permissions"
      aria-label="macOS permissions"
      aria-busy={busy() ? 'true' : 'false'}
    >
      {/* The polite live region carries every status change and action
          outcome; it is visually hidden because the pane's chips and hints
          carry the same information on screen. */}
      <p class="visually-hidden" role="status" aria-live="polite">
        {announcement()}
      </p>
      <div class="dev-permissions__header">
        <p class="dev-permissions__summary">{summaryText()}</p>
        {/* aria-disabled rather than disabled: the button keeps keyboard
            focus while a re-check runs (WCAG focus-management), and the
            handler guards re-entry. */}
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-disabled={busy() ? 'true' : 'false'}
          onClick={() => {
            if (!busy()) void refresh({ force: true })
          }}
        >
          <Show when={busy()} fallback={<RefreshCw aria-hidden="true" />}>
            <Spinner size="inline" label={false} />
          </Show>
          Check again
        </Button>
      </div>
      <Show when={!bridgeReachable()}>
        <p class="dev-permissions__notice" role="note">
          Open ADEA Desktop to check permissions.
        </p>
      </Show>
      <For each={PERMISSION_GROUPS}>
        {(group) => (
          <SettingsSection title={group.heading} role="group" aria-label={group.heading}>
            <For each={group.permissionIds}>
              {(id) => (
                <Show when={reports().get(id)}>
                  {(report) => {
                    const meta = rowMeta(id)
                    const presentation = () =>
                      id === 'notifications'
                        ? notificationRowAfterTest(report(), testResult(), hostPlatform())
                        : presentPermission(report(), hostPlatform())
                    const degraded = () =>
                      report().state === 'denied' || report().state === 'not_determined'
                    const actions = createMemo(() =>
                      actionsFor(
                        // Asked and not allowed: the row offers System Settings as a denial does.
                        id === 'notifications' &&
                          notificationRowAfterTest(report(), testResult(), hostPlatform())
                            .askedSettings
                          ? { ...report(), state: 'denied' }
                          : report(),
                        hostPlatform()
                      ).filter(
                        (action) =>
                          (action.kind !== 'relaunch' || !!service().relaunch) &&
                          (action.kind !== 'send-test' || !!service().sendTestNotification)
                      )
                    )
                    return (
                      <SettingsRow
                        label={meta.title}
                        help={`${meta.purpose} ${degraded() ? 'Without it: ' : 'If denied: '}${meta.consequence}`}
                        description={presentation().hint}
                        data-permission={meta.id}
                      >
                        <div class="dev-permissions__actions">
                          <StatusChip
                            data-permissions-status=""
                            tone={PERMISSION_CHIP_TONE[presentation().tone]}
                            label={presentation().label}
                          />
                          <For each={actions().map((action) => action.kind)}>
                            {(kind) => (
                              <Button
                                type="button"
                                variant={
                                  kind === 'open-settings' || kind === 'send-test'
                                    ? 'outline'
                                    : 'default'
                                }
                                size="sm"
                                data-permission-action={kind}
                                aria-label={`${actions().find((action) => action.kind === kind)?.label}: ${meta.title}`}
                                aria-disabled={pending() !== undefined ? 'true' : 'false'}
                                onClick={() => {
                                  if (pending() !== undefined) return
                                  if (kind === 'request') request(meta)
                                  else if (kind === 'relaunch') void relaunch(meta)
                                  else if (kind === 'send-test') void sendTest(meta)
                                  else void openSettings(meta)
                                }}
                              >
                                <Show when={kind === 'send-test' && pending() === meta.id}>
                                  <Spinner size="inline" label={false} />
                                </Show>
                                {actions().find((action) => action.kind === kind)?.label}
                              </Button>
                            )}
                          </For>
                        </div>
                      </SettingsRow>
                    )
                  }}
                </Show>
              )}
            </For>
          </SettingsSection>
        )}
      </For>
    </section>
  )
}
