// Settings › Device sync (adea-ai/adea#1867). On the desktop app it shows and
// controls this device's encrypted synced folder through the shell's
// `deviceSync` service; on the web, which has no local folder, it says where
// sync runs. The copy stays plain: no key, cipher or keyring vocabulary.
import { LoadingIndicator } from '@adea-ai/app-ui/components/loading-indicator'
import { Alert, AlertAction, AlertDescription } from '@adea-ai/ui/components/ui/alert'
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

import { visibleInterval } from '@adea-ai/state/visible-interval'

import { formatSyncBytes, lastSyncedPhrase } from './device-sync-format'
import type { DeviceSyncService, DeviceSyncStatus } from './platform'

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
    case 'offline':
      return { label: 'Offline', variant: 'secondary' }
    case 'failed':
      return { label: 'Not synced', variant: 'destructive' }
    case 'synced':
      return status.conflicts > 0
        ? {
            label: status.conflicts === 1 ? '1 conflict' : `${status.conflicts} conflicts`,
            variant: 'warning',
          }
        : { label: 'Up to date', variant: 'success' }
  }
}

/** The kinds of data a device can sync. Only the folder's files sync today. */
const syncKinds = [
  {
    label: 'Files in the synced folder',
    description: 'On whenever this computer syncs.',
    available: true,
  },
  {
    label: 'Session history',
    description: 'Agent conversations and their threads.',
    available: false,
  },
  {
    label: 'Artifacts',
    description: 'Documents, images and other outputs your agents made.',
    available: false,
  },
] as const

const privacyNote = "End-to-end encrypted. ADEA can't read it."

function PrivacyNote() {
  return (
    <Alert role="note" icon={<LockKeyhole aria-hidden="true" />}>
      <AlertDescription>{privacyNote}</AlertDescription>
    </Alert>
  )
}

/** The panel. Without a service (the web app) it is a read-only note. */
export function DeviceSyncSettings(props: { service?: DeviceSyncService }) {
  return (
    <Show
      when={props.service}
      fallback={
        <div class="flex flex-col gap-4" data-slot="device-sync-web">
          <SettingsSection title="Sync">
            <SettingsRow label="Sync this computer" help="Turn on Sync in Adea Desktop.">
              <span class="text-sm text-muted-foreground">Runs in Adea Desktop</span>
            </SettingsRow>
            <SettingsRow label="Privacy" help={privacyNote}>
              <span class="text-sm text-muted-foreground">Encrypted on your machines</span>
            </SettingsRow>
          </SettingsSection>
        </div>
      }
    >
      {(service) => <DeviceSyncControls service={service()} />}
    </Show>
  )
}

function DeviceSyncControls(props: { service: DeviceSyncService }) {
  const [status, setStatus] = createSignal<DeviceSyncStatus | undefined>()
  const [loadFailed, setLoadFailed] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [actionError, setActionError] = createSignal<string | null>(null)
  const [now, setNow] = createSignal(Date.now())
  let disposed = false

  const refresh = async () => {
    try {
      const next = await props.service.status()
      if (disposed) return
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
    try {
      const next = await run()
      if (!disposed && next) setStatus(next)
    } catch {
      if (!disposed) setActionError(failure)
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

  const revealAction = (): JSX.Element => (
    <Show when={props.service.revealFolder}>
      <AlertAction>
        <Button type="button" variant="outline" size="xs" disabled={busy()} onClick={reveal}>
          Show in Finder
        </Button>
      </AlertAction>
    </Show>
  )
  const retryAction = (): JSX.Element => (
    <Show when={props.service.syncNow}>
      <AlertAction>
        <Button type="button" variant="outline" size="xs" disabled={busy()} onClick={retry}>
          Try again
        </Button>
      </AlertAction>
    </Show>
  )

  return (
    <Show
      when={status()}
      fallback={
        <Show
          when={loadFailed()}
          fallback={<LoadingIndicator label="Checking sync on this computer" />}
        >
          <Alert variant="destructive">
            <AlertDescription>Sync status isn't available right now.</AlertDescription>
          </Alert>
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
                          "Couldn't change the synced folder."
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
                      Show in Finder
                    </Button>
                  </Show>
                </div>
              </SettingsRow>
            </SettingsSection>
            <SettingsSection title="What syncs" help="Each kind is encrypted the same way.">
              <For each={syncKinds}>
                {(kind) => (
                  <SettingsRow label={kind.label} description={kind.description}>
                    <div class="flex items-center gap-2">
                      <Show when={!kind.available}>
                        <Badge variant="secondary">Coming soon</Badge>
                      </Show>
                      <Switch
                        checked={kind.available && on()}
                        disabled
                        aria-label={kind.available ? kind.label : `${kind.label}, coming soon`}
                        children={false}
                      />
                    </div>
                  </SettingsRow>
                )}
              </For>
            </SettingsSection>
            <SettingsSection
              title="Storage"
              help="Older versions are kept for 30 days, then removed."
            >
              <Show when={current().usage}>
                {(usage) => (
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
                )}
              </Show>
            </SettingsSection>
            <Show when={on()}>
              <DeviceSyncStateAlert
                status={current()}
                revealAction={revealAction}
                retryAction={retryAction}
              />
            </Show>
            <Show when={actionError()}>
              {(message) => (
                <Alert variant="destructive">
                  <AlertDescription>{message()}</AlertDescription>
                </Alert>
              )}
            </Show>
            <PrivacyNote />
          </div>
        )
      }}
    </Show>
  )
}

/** The one state that needs the person's attention, if any. */
function DeviceSyncStateAlert(props: {
  status: DeviceSyncStatus
  revealAction: () => JSX.Element
  retryAction: () => JSX.Element
}) {
  return (
    <>
      <Show when={props.status.state === 'unavailable'}>
        <Alert role="note">
          <AlertDescription>Sign in to start syncing.</AlertDescription>
        </Alert>
      </Show>
      <Show when={props.status.state === 'waiting_for_key'}>
        <Alert role="note" variant="warning">
          <AlertDescription>
            Waiting for the newest key. Open ADEA on a machine that manages this workspace.
          </AlertDescription>
        </Alert>
      </Show>
      <Show when={props.status.state === 'waiting_for_approval'}>
        <Alert role="note" variant="warning">
          <AlertDescription>
            Approve this computer on another of your machines to start syncing. Open ADEA there and
            check that the request shows <strong>{props.status.approval?.fingerprint}</strong>.
          </AlertDescription>
        </Alert>
      </Show>
      <Show when={props.status.state === 'synced' && props.status.conflicts > 0}>
        <Alert role="note">
          <AlertDescription>
            {props.status.conflicts === 1
              ? 'Edited on two devices. Both copies kept (“conflict”).'
              : 'Some files were edited on two devices. Both copies kept (“conflict”).'}
          </AlertDescription>
          {props.revealAction()}
        </Alert>
      </Show>
      <Show when={props.status.state === 'storage_full'}>
        <Alert role="note" variant="destructive">
          <AlertDescription>
            Storage full. Changes stay local until space frees up.
          </AlertDescription>
          {props.revealAction()}
        </Alert>
      </Show>
      <Show when={props.status.state === 'offline'}>
        <Alert role="note">
          <AlertDescription>Offline. Changes sync when you're back.</AlertDescription>
          {props.retryAction()}
        </Alert>
      </Show>
      <Show when={props.status.state === 'failed'}>
        <Alert role="note" variant="destructive">
          <AlertDescription>Sync hit a problem. It retries on its own.</AlertDescription>
          {props.retryAction()}
        </Alert>
      </Show>
    </>
  )
}
