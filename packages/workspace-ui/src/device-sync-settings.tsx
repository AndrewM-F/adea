// Settings › Device sync (adea-ai/adea#1867). On the desktop app it shows and
// controls this device's encrypted synced folder through the shell's
// `deviceSync` service; on the web, which has no local folder, it says where
// sync runs. The copy stays plain: no key, cipher or keyring vocabulary.
import { keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Progress } from '@adea-ai/ui/components/ui/progress'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Folder, LockKeyhole } from '@lucide/solid'
import { createSignal, For, onCleanup, onSettled, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { shortcutPlatform } from '@adea-ai/dev-view/shortcuts'
import { visibleInterval } from '@adea-ai/state/visible-interval'

import { formatSyncBytes, lastSyncedPhrase } from './device-sync-format'
import type { DeviceSyncService, DeviceSyncStatus, WorkspacePlatformServices } from './platform'
import { createStandingToast, type StandingToast } from './standing-toast'

export { formatSyncBytes, lastSyncedPhrase } from './device-sync-format'

/** How often an open panel re-reads the shell's sync status. */
const DEVICE_SYNC_REFRESH_MS = 10_000

type BadgeVariant = 'success' | 'warning' | 'destructive' | 'info' | 'secondary'

/** The badge beside the switch: one word or two for where sync stands. */
function deviceSyncBadge(
  status: DeviceSyncStatus
): Readonly<{ label: string; variant: BadgeVariant; busy?: boolean }> {
  switch (status.state) {
    case 'off':
      return { label: 'Off', variant: 'secondary' }
    case 'unavailable':
      return { label: 'Not running', variant: 'secondary' }
    case 'starting':
    case 'syncing':
      return { label: 'Syncing', variant: 'info', busy: true }
    case 'waiting_for_key':
      return { label: 'Paused', variant: 'warning' }
    case 'waiting_for_approval':
      return { label: 'Needs approval', variant: 'warning' }
    case 'storage_full':
      return {
        label: status.usage
          ? `${formatSyncBytes(status.usage.usedBytes)} of ${formatSyncBytes(status.usage.quotaBytes)}`
          : 'Storage full',
        variant: 'destructive',
      }
    case 'folder_missing':
      return { label: 'Paused', variant: 'warning' }
    case 'offline':
      return { label: 'Offline', variant: 'secondary' }
    case 'failed':
      return { label: 'Not synced', variant: 'destructive' }
    case 'synced':
      if (status.refused) return { label: 'Not all synced', variant: 'warning' }
      return status.conflicts > 0
        ? {
            label: status.conflicts === 1 ? '1 conflict' : `${status.conflicts} conflicts`,
            variant: 'warning',
          }
        : { label: 'Up to date', variant: 'success' }
  }
}

/** What a syncing device sends (pi-device/sync/index.ts). One switch turns on all three. */
const syncKinds = [
  {
    label: 'Files in the synced folder',
    description: 'On whenever this computer syncs.',
  },
  {
    label: 'Session history',
    description: "This workspace's conversations with Octy and your other agents on this computer.",
  },
  {
    label: 'Artifacts',
    description: 'Every file in ~/Adea/Artifacts.',
  },
] as const

const privacyNote = "End-to-end encrypted. ADEA can't read it."

function PrivacyNote() {
  return (
    <p class="flex items-center gap-2 px-5 text-sm text-muted-foreground">
      <LockKeyhole class="size-4 shrink-0" aria-hidden="true" />
      {privacyNote}
    </p>
  )
}

/** The folder button, as Dev's own folder menus name the system's file manager. */
const revealLabels = {
  mac: 'Show in Finder',
  windows: 'Show in Explorer',
  linux: 'Open in file manager',
}
const revealLabel = () => revealLabels[shortcutPlatform()]
/** Sync needs an account: signed out, the panel offers the sign-in it waits for. */
type DeviceSyncAccount = Pick<
  NonNullable<WorkspacePlatformServices['account']>,
  'authenticated' | 'busy' | 'onSignIn'
>

/** The panel. Without a service (the web app) it is a read-only note. */
export function DeviceSyncSettings(props: {
  service?: DeviceSyncService
  /** Who is signed in; absent where the host does not know (the start surface). */
  account?: DeviceSyncAccount | undefined
}) {
  return (
    <Show
      when={props.service}
      fallback={
        <div class="flex flex-col gap-4" data-slot="device-sync-web">
          <SettingsSection title="Sync">
            <SettingsRow label="Sync this computer" help="Turn on Sync in ADEA Desktop.">
              <span class="text-sm text-muted-foreground">Runs in ADEA Desktop</span>
            </SettingsRow>
            <SettingsRow label="Privacy" help={privacyNote}>
              <span class="text-sm text-muted-foreground">Encrypted on your machines</span>
            </SettingsRow>
          </SettingsSection>
        </div>
      }
    >
      {(service) => <DeviceSyncControls service={service()} account={props.account} />}
    </Show>
  )
}

function DeviceSyncControls(props: {
  service: DeviceSyncService
  account?: DeviceSyncAccount | undefined
}) {
  const [status, setStatus] = createSignal<DeviceSyncStatus | undefined>()
  const [loadFailed, setLoadFailed] = createSignal(false)
  const [busy, markBusy] = createSignal(false)
  const setBusy = keepFocusWhile(markBusy)
  const [actionError, setActionError] = createSignal<string | null>(null)
  createNoticeToast(actionError, { key: 'device-sync-action-error' })
  const [now, setNow] = createSignal(Date.now())
  let disposed = false
  // Moves on when a change starts and ends: a status read from before then is out of date.
  let changes = 0

  const refresh = async () => {
    const at = changes
    try {
      const next = await props.service.status()
      if (disposed || at !== changes) return
      setStatus(next)
      setLoadFailed(false)
      setNow(Date.now())
    } catch {
      if (!disposed && !status()) setLoadFailed(true)
    }
  }

  onSettled(() => {
    void refresh()
    return visibleInterval(refresh, DEVICE_SYNC_REFRESH_MS)
  })
  onCleanup(() => {
    disposed = true
  })

  /** Runs one shell action; a status it returns replaces the shown one. */
  const act = async (
    run: () => Promise<DeviceSyncStatus | void> | undefined,
    failure: string
  ): Promise<void> => {
    if (busy()) return
    setBusy(true)
    setActionError(null)
    changes += 1
    try {
      const next = await run()
      changes += 1
      if (!disposed && next) setStatus(next)
    } catch {
      changes += 1
      if (!disposed) setActionError(failure)
      // The choice may have been saved before it failed: show what is true now.
      void refresh()
    } finally {
      if (!disposed) setBusy(false)
    }
  }

  const setEnabled = (enabled: boolean) =>
    act(
      () => props.service.setEnabled(enabled),
      enabled ? "Couldn't turn on sync. Try again." : "Couldn't turn off sync. Try again."
    )
  const reveal = () => act(() => props.service.revealFolder?.(), "Couldn't open the synced folder.")
  const retry = () => act(() => props.service.syncNow?.(), "Couldn't sync right now.")

  const revealButton = (): JSX.Element => (
    <Button type="button" variant="outline" size="xs" disabled={busy()} onClick={reveal}>
      {revealLabel()}
    </Button>
  )
  const retryButton = (): JSX.Element => (
    <Button type="button" variant="outline" size="xs" disabled={busy()} onClick={retry}>
      Try again
    </Button>
  )
  const signInButton = (size: 'xs' | 'sm') => (
    <Button
      type="button"
      variant="outline"
      size={size}
      disabled={props.account?.busy}
      onClick={() => props.account?.onSignIn?.()}
    >
      Sign in
    </Button>
  )
  /** Sync is on and waits only for the person to sign in. */
  const needsSignIn = (current: DeviceSyncStatus) =>
    current.state === 'unavailable' && props.account?.authenticated === false
  // The one state that needs the person's attention is a toast for as long as it lasts, so the
  // sections keep their place. Its buttons are shortcuts: the folder button sits on its row,
  // Try again and Sign in on the switch's row.
  createStandingToast(() => {
    const current = status()
    return current?.enabled
      ? deviceSyncStateToast(current, {
          ...(props.service.revealFolder ? { revealAction: revealButton } : {}),
          ...(props.service.syncNow ? { retryAction: retryButton } : {}),
          ...(needsSignIn(current) ? { signInAction: () => signInButton('xs') } : {}),
          signedIn: props.account?.authenticated === true,
        })
      : undefined
  })

  return (
    <Show
      when={status()}
      fallback={
        <Show when={loadFailed()} fallback={<LoadingBar label="Checking sync on this computer" />}>
          <EmptyState
            title="Sync status isn't available right now."
            detail="It's read again on its own."
            announceAs="alert"
          />
        </Show>
      }
    >
      {(current) => {
        const badge = () => deviceSyncBadge(current())
        const on = () => current().enabled
        return (
          <div class="flex flex-col gap-4" data-slot="device-sync" data-state={current().state}>
            <SettingsSection title="Sync">
              <SettingsRow
                label="Sync this computer"
                help="Encrypted before it leaves. Only your machines can read it."
              >
                <div class="flex items-center gap-2">
                  <Badge variant={badge().variant} data-slot="device-sync-badge">
                    <Show when={badge().busy}>
                      <Spinner size="inline" label={false} />
                    </Show>
                    {badge().label}
                  </Badge>
                  <Show when={props.service.syncNow && retryable(current())}>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy()}
                      onClick={() => void retry()}
                    >
                      Try again
                    </Button>
                  </Show>
                  <Show when={needsSignIn(current())}>{signInButton('sm')}</Show>
                  <Switch
                    checked={on()}
                    disabled={busy()}
                    onChange={(checked: boolean) => void setEnabled(checked)}
                    aria-label="Sync this computer"
                    children={false}
                  />
                </div>
              </SettingsRow>
              <SettingsRow
                label="Synced folder"
                help="Anything you put here appears on your other devices."
                description={on() ? lastSyncedPhrase(current().lastSyncedAt, now()) : undefined}
              >
                <div class="flex min-w-0 flex-wrap items-center gap-2">
                  <span class="flex min-w-0 items-center gap-1.5" data-slot="device-sync-folder">
                    <Folder class="size-4 shrink-0 text-primary" aria-hidden="true" />
                    <span class="min-w-0 truncate">
                      <Text variant="code">{current().folder}</Text>
                    </span>
                  </span>
                  <Show when={props.service.chooseFolder}>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy()}
                      aria-label="Change synced folder"
                      onClick={() =>
                        void act(
                          () => props.service.chooseFolder?.(),
                          "Couldn't use that folder. Pick another one."
                        )
                      }
                    >
                      Change…
                    </Button>
                  </Show>
                  <Show when={props.service.revealFolder}>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy()}
                      onClick={() => void reveal()}
                    >
                      {revealLabel()}
                    </Button>
                  </Show>
                </div>
              </SettingsRow>
            </SettingsSection>
            <SettingsSection title="What syncs" help="Each kind is encrypted the same way.">
              <For each={syncKinds}>
                {(kind) => (
                  <SettingsRow label={kind.label} description={kind.description}>
                    <Switch checked={on()} disabled aria-label={kind.label} children={false} />
                  </SettingsRow>
                )}
              </For>
            </SettingsSection>
            {/* Until the device knows its usage there is no row, and the section drew an empty box. */}
            <Show when={current().usage}>
              {(usage) => (
                <SettingsSection
                  title="Storage"
                  help="Older versions are kept for 30 days, then removed."
                >
                  <SettingsRow label="Used" orientation="vertical">
                    <Progress
                      aria-label="Sync storage used"
                      value={Math.min(usage().usedBytes, usage().quotaBytes)}
                      maxValue={Math.max(usage().quotaBytes, 1)}
                      getValueLabel={() =>
                        `${formatSyncBytes(usage().usedBytes)} of ${formatSyncBytes(usage().quotaBytes)} used`
                      }
                    />
                  </SettingsRow>
                </SettingsSection>
              )}
            </Show>
            <PrivacyNote />
          </div>
        )
      }}
    </Show>
  )
}

/** A device whose sync is stopped by the network or a problem, which Try again can restart. */
const retryable = (current: DeviceSyncStatus) =>
  current.enabled &&
  (current.state === 'offline' || current.state === 'failed' || current.state === 'folder_missing')

const withAction = (toast: StandingToast, action: (() => JSX.Element) | undefined) =>
  action ? { ...toast, action } : toast

/** The one state that needs the person's attention, if any, as a standing toast. */
function deviceSyncStateToast(
  status: DeviceSyncStatus,
  actions: Readonly<{
    revealAction?: () => JSX.Element
    retryAction?: () => JSX.Element
    signInAction?: () => JSX.Element
    signedIn: boolean
  }>
): StandingToast | undefined {
  switch (status.state) {
    case 'unavailable':
      // Signed in, sync runs with this computer's Octy, which may still be starting or be off.
      return actions.signedIn
        ? { tone: 'info', title: 'Sync starts when Octy runs on this computer.' }
        : withAction({ tone: 'info', title: 'Sign in to start syncing.' }, actions.signInAction)
    case 'waiting_for_key':
      return {
        tone: 'warning',
        title: 'Waiting for the newest key. Open ADEA on a machine that manages this workspace.',
      }
    case 'waiting_for_approval':
      return {
        tone: 'warning',
        title: `Approve this computer on another of your machines to start syncing. Open ADEA there and check that the request shows ${status.approval?.fingerprint ?? ''}.`,
      }
    case 'synced':
      if (status.refused)
        return withAction(
          {
            tone: 'warning',
            title: 'Some changes could not sync to your other machines.',
          },
          actions.revealAction
        )
      return status.conflicts > 0
        ? withAction(
            {
              tone: 'info',
              title:
                status.conflicts === 1
                  ? 'Edited on two devices. Both copies kept (“conflict”).'
                  : 'Some files were edited on two devices. Both copies kept (“conflict”).',
            },
            actions.revealAction
          )
        : undefined
    case 'storage_full':
      return withAction(
        { tone: 'error', title: 'Storage full. Changes stay local until space frees up.' },
        actions.revealAction
      )
    case 'folder_missing':
      return withAction(
        {
          tone: 'warning',
          title: "The synced folder isn't there. Connect its drive, or choose the folder again.",
        },
        actions.retryAction
      )
    case 'offline':
      return withAction(
        { tone: 'info', title: "Offline. Changes sync when you're back." },
        actions.retryAction
      )
    case 'failed':
      return withAction(
        { tone: 'error', title: 'Sync hit a problem. It retries on its own.' },
        actions.retryAction
      )
    default:
      return undefined
  }
}
