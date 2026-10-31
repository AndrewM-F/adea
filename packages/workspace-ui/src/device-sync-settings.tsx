// Settings › Device sync (adea-ai/adea#1867). On the desktop app it shows and
// controls this device's encrypted synced folder through the shell's
// `deviceSync` service; on the web, which has no local folder, it says where
// sync runs. The copy stays plain: no key, cipher or keyring vocabulary.
import { Alert, AlertAction, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Progress } from '@adea-ai/ui/components/ui/progress'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { Folder, LockKeyhole, Monitor } from 'lucide-solid'
import { createSignal, For, onCleanup, onMount, Show, type JSX } from 'solid-js'

import type { DeviceSyncService, DeviceSyncStatus } from './platform'

/** How often an open panel re-reads the shell's sync status. */
export const DEVICE_SYNC_REFRESH_MS = 10_000

type BadgeVariant = 'success' | 'warning' | 'destructive' | 'info' | 'secondary'

/** "2.4 GB": decimal units, as Finder counts them, with one decimal below ten. */
export function formatSyncBytes(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB']
  let value = Math.max(0, bytes)
  let unit = 0
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000
    unit += 1
  }
  if (unit === 0) return `${Math.round(value)} ${value === 1 ? 'byte' : 'bytes'}`
  const shown = value < 10 ? Math.round(value * 10) / 10 : Math.round(value)
  return `${shown} ${units[unit]}`
}

/** "Last synced 2 minutes ago." or nothing when this device has not finished a round yet. */
export function lastSyncedPhrase(iso: string | undefined, now = Date.now()): string {
  if (!iso) return ''
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return ''
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  if (seconds < 60) return 'Last synced just now.'
  const format = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `Last synced ${format.format(-minutes, 'minute')}.`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `Last synced ${format.format(-hours, 'hour')}.`
  return `Last synced ${format.format(-Math.round(hours / 24), 'day')}.`
}

/** The badge beside the switch: one word or two for where sync stands. */
export function deviceSyncBadge(
  status: DeviceSyncStatus
): Readonly<{ label: string; variant: BadgeVariant }> {
  switch (status.state) {
    case 'off':
      return { label: 'Off', variant: 'secondary' }
    case 'unavailable':
      return { label: 'Not running', variant: 'secondary' }
    case 'starting':
    case 'syncing':
      return { label: 'Syncing…', variant: 'info' }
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
    description: 'On whenever this device syncs.',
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

const privacyNote =
  "Adea stores only encrypted copies. It never sees file names, contents or history, and can't open them."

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
          <Alert role="note" icon={<Monitor aria-hidden="true" />}>
            <AlertDescription>
              Device sync runs in the Adea desktop app. Turn it on there to keep a folder in step
              across your computers, and reach its files here even when they are off.
            </AlertDescription>
          </Alert>
          <PrivacyNote />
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

  onMount(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), DEVICE_SYNC_REFRESH_MS)
    onCleanup(() => clearInterval(timer))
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
          fallback={
            <Text tone="muted" role="status">
              Checking sync on this device…
            </Text>
          }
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
            <div class="divide-y divide-border">
              <SettingsRow
                label="Sync this device"
                description="Changes are encrypted here before they leave. Only your approved devices can open them."
              >
                <div class="flex items-center gap-2">
                  <Badge variant={badge().variant} data-slot="device-sync-badge">
                    {badge().label}
                  </Badge>
                  <Switch
                    checked={on()}
                    disabled={busy()}
                    onChange={(checked: boolean) => void setEnabled(checked)}
                    aria-label="Sync this device"
                    children={false}
                  />
                </div>
              </SettingsRow>
              <SettingsRow
                label="Synced folder"
                description={[
                  'Anything you put here appears on your other devices.',
                  on() ? lastSyncedPhrase(current().lastSyncedAt, now()) : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              >
                <div class="flex min-w-0 flex-wrap items-center gap-2">
                  <span class="flex min-w-0 items-center gap-1.5" data-slot="device-sync-folder">
                    <Folder class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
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
              <SettingsRow
                label="What syncs"
                description="Each kind is encrypted the same way."
                orientation="vertical"
              >
                <div class="divide-y divide-border rounded-xl border border-border">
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
                </div>
              </SettingsRow>
              <SettingsRow
                label="Storage"
                description="Older versions are kept for 30 days, then removed."
                orientation="vertical"
              >
                <Show when={current().usage}>
                  {(usage) => (
                    <Progress
                      aria-label="Sync storage used"
                      value={Math.min(usage().usedBytes, usage().quotaBytes)}
                      maxValue={Math.max(usage().quotaBytes, 1)}
                      getValueLabel={() =>
                        `${formatSyncBytes(usage().usedBytes)} of ${formatSyncBytes(usage().quotaBytes)} used`
                      }
                    />
                  )}
                </Show>
              </SettingsRow>
            </div>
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
          <AlertDescription>
            Sync starts once you're signed in and this workspace is set up on this device.
          </AlertDescription>
        </Alert>
      </Show>
      <Show when={props.status.state === 'waiting_for_key'}>
        <Alert role="note" variant="warning">
          <AlertDescription>
            Your primary device hasn't shared the newest key with this one yet. Open Adea on that
            device and sync continues on its own.
          </AlertDescription>
        </Alert>
      </Show>
      <Show when={props.status.state === 'waiting_for_approval'}>
        <Alert role="note" variant="warning">
          <AlertDescription>
            Approve this device on your primary device to start syncing. Open Adea there and check
            that the request shows <strong>{props.status.approval?.fingerprint}</strong>.
          </AlertDescription>
        </Alert>
      </Show>
      <Show when={props.status.state === 'synced' && props.status.conflicts > 0}>
        <Alert role="note">
          <AlertDescription>
            {props.status.conflicts === 1
              ? 'A file was changed on two devices at the same time. Both copies are kept next to each other, and the second one has “conflict” in its name.'
              : 'Some files were changed on two devices at the same time. Both copies of each are kept next to each other, and the second one has “conflict” in its name.'}
          </AlertDescription>
          {props.revealAction()}
        </Alert>
      </Show>
      <Show when={props.status.state === 'storage_full'}>
        <Alert role="note" variant="destructive">
          <AlertDescription>
            Sync storage is full, so new changes stay on this device for now. Remove files from the
            synced folder, or wait for older versions to expire after 30 days.
          </AlertDescription>
          {props.revealAction()}
        </Alert>
      </Show>
      <Show when={props.status.state === 'offline'}>
        <Alert role="note">
          <AlertDescription>
            Can't reach Adea. Changes are kept on this device and sync when you're back online.
          </AlertDescription>
          {props.retryAction()}
        </Alert>
      </Show>
      <Show when={props.status.state === 'failed'}>
        <Alert role="note" variant="destructive">
          <AlertDescription>
            Sync stopped because of a problem on this device. Your files are untouched, and sync
            tries again on its own.
          </AlertDescription>
          {props.retryAction()}
        </Alert>
      </Show>
    </>
  )
}
