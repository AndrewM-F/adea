// Settings › Sync, the Cloud sync part (adea-ai/adea#1867). On the desktop app it shows and controls
// what this device sends, through the shell's `deviceSync` service; on the web, which sends nothing,
// it says where sync runs. The copy stays plain: no key, cipher or keyring vocabulary.
//
// Turning a kind on sends an encrypted copy of it to ADEA's servers, so it always asks first and
// says so in those words.
import { keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { createNoticeToast, notifyInfo } from '@adea-ai/app-ui/lib/notify'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Progress } from '@adea-ai/ui/components/ui/progress'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { createSignal, For, onCleanup, onSettled, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { visibleInterval } from '@adea-ai/state/visible-interval'

import { formatSyncBytes, lastSyncedPhrase } from './device-sync-format'
import type {
  DeviceSyncKind,
  DeviceSyncService,
  DeviceSyncStatus,
  WorkspacePlatformServices,
} from './platform'
import { createStandingToast, type StandingToast } from './standing-toast'

export { formatSyncBytes, lastSyncedPhrase } from './device-sync-format'

/** How often an open panel re-reads the shell's sync status. */
const DEVICE_SYNC_REFRESH_MS = 10_000

type BadgeVariant = 'success' | 'warning' | 'destructive' | 'info' | 'secondary'

/** The badge on the status row: one word or two for where sync stands. */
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
      return status.refused
        ? { label: 'Not all synced', variant: 'warning' }
        : { label: 'Up to date', variant: 'success' }
  }
}

/** What a person can turn on, each on its own; `copyOf` names it in the question that comes first. */
const syncKinds: ReadonlyArray<
  Readonly<{ kind: DeviceSyncKind; label: string; description: string; copyOf: string }>
> = [
  {
    kind: 'chats',
    label: 'Octy chats',
    description: "This workspace's chats with Octy on this computer.",
    copyOf: 'your Octy chats',
  },
  {
    kind: 'agents',
    label: 'Coding agents',
    description: "This workspace's sessions with Claude Code, Codex and others on this computer.",
    copyOf: "your coding agents' sessions",
  },
  {
    kind: 'artifacts',
    label: 'Artifacts',
    description: 'Every file in ~/Adea/Artifacts.',
    copyOf: 'every file in ~/Adea/Artifacts',
  },
]

const storageNote = "Turned-on items are stored encrypted on ADEA's servers. Off by default."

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
          <SettingsSection title="Cloud sync" help={storageNote}>
            <SettingsRow label="Sync a computer" help="Turn on Cloud sync in ADEA Desktop.">
              <span class="text-sm text-muted-foreground">Runs in ADEA Desktop</span>
            </SettingsRow>
            <SettingsRow label="Privacy" help="ADEA can't open the copy it stores.">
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
  // The kind whose question is open; the switch stays off until it is answered.
  const [asking, setAsking] = createSignal<(typeof syncKinds)[number] | undefined>()
  // The question about the copy: before the last switch goes off, or before it is deleted.
  const [ending, setEnding] = createSignal<DeviceSyncKind | 'delete' | undefined>()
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
    failure: string | ((error: unknown) => string)
  ): Promise<void> => {
    if (busy()) return
    setBusy(true)
    setActionError(null)
    changes += 1
    try {
      const next = await run()
      changes += 1
      if (!disposed && next) setStatus(next)
    } catch (error) {
      changes += 1
      if (!disposed) setActionError(typeof failure === 'string' ? failure : failure(error))
      // The choice may have been saved before it failed: show what is true now.
      void refresh()
    } finally {
      if (!disposed) setBusy(false)
    }
  }

  const turnOn = (kind: DeviceSyncKind) =>
    act(() => props.service.setKind(kind, true), "Couldn't turn on sync. Try again.")
  const turnOff = (kind: DeviceSyncKind) =>
    act(async () => {
      const next = await props.service.setKind(kind, false)
      notifyInfo('Turned off. What was already synced stays encrypted on ADEA’s servers.')
      return next
    }, "Couldn't turn off sync. Try again.")
  const deleteCopy = () =>
    act(async () => {
      const next = await props.service.deleteCopy?.()
      notifyInfo("Deleted the synced copy from ADEA's servers.")
      return next
    }, deleteFailure)
  /** The last switch asks what happens to the copy; the others leave it as it is. */
  const askOrTurnOff = (current: DeviceSyncStatus, kind: DeviceSyncKind) => {
    const others = syncKinds.some((entry) => entry.kind !== kind && current.kinds[entry.kind])
    if (props.service.deleteCopy && !others) setEnding(kind)
    else void turnOff(kind)
  }
  const retry = () => act(() => props.service.syncNow?.(), "Couldn't sync right now.")

  /** Deleting needs an account; where the host does not know who is signed in it may still try. */
  const canDelete = () =>
    props.service.deleteCopy !== undefined && props.account?.authenticated !== false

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
  // sections keep their place. Its buttons are shortcuts: both sit on the status row too.
  createStandingToast(() => {
    const current = status()
    if (current?.copyDeleted && !current.enabled)
      return {
        tone: 'info',
        title: 'The synced copy was deleted on another computer, so sync is off here too.',
      }
    return current?.enabled
      ? deviceSyncStateToast(current, {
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
        return (
          <div class="flex flex-col gap-4" data-slot="device-sync" data-state={current().state}>
            <SettingsSection title="Cloud sync" help={storageNote}>
              <For each={syncKinds}>
                {(entry) => (
                  <SettingsRow label={entry.label} description={entry.description}>
                    <Switch
                      checked={current().kinds[entry.kind]}
                      disabled={busy()}
                      onChange={(checked: boolean) =>
                        checked ? setAsking(entry) : askOrTurnOff(current(), entry.kind)
                      }
                      aria-label={entry.label}
                      children={false}
                    />
                  </SettingsRow>
                )}
              </For>
              <Show when={current().enabled}>
                <SettingsRow
                  label="Status"
                  description={lastSyncedPhrase(current().lastSyncedAt, now()) || undefined}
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
                  </div>
                </SettingsRow>
              </Show>
            </SettingsSection>
            {/* With neither row the section drew an empty box. */}
            <Show when={current().usage || canDelete()}>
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
                <Show when={canDelete()}>
                  <SettingsRow
                    label="Synced copy"
                    description="Everything this workspace has on ADEA's servers."
                  >
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy()}
                      onClick={() => setEnding('delete')}
                    >
                      Delete…
                    </Button>
                  </SettingsRow>
                </Show>
              </SettingsSection>
            </Show>
            <TurnOnDialog
              copyOf={asking()?.copyOf}
              onCancel={() => setAsking(undefined)}
              onConfirm={() => {
                const entry = asking()
                setAsking(undefined)
                if (entry) void turnOn(entry.kind)
              }}
            />
            <EndDialog
              ending={ending()}
              onCancel={() => setEnding(undefined)}
              onKeep={(kind) => {
                setEnding(undefined)
                void turnOff(kind)
              }}
              onDelete={() => {
                setEnding(undefined)
                void deleteCopy()
              }}
            />
          </div>
        )
      }}
    </Show>
  )
}

/** What leaves this computer, who can open it, and what can be lost: asked before anything is sent. */
function TurnOnDialog(props: {
  /** What would be copied; the dialog is open while it is set. */
  copyOf: string | undefined
  onCancel: () => void
  onConfirm: () => void
}) {
  return (
    <AlertDialog
      open={props.copyOf !== undefined}
      onOpenChange={(open: boolean) => !open && props.onCancel()}
    >
      <Show when={props.copyOf}>
        {(copyOf) => (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Turn on cloud sync?</AlertDialogTitle>
              <AlertDialogDescription as="div">
                <div class="flex flex-col gap-3">
                  <p>
                    An encrypted copy of {copyOf()} will be stored on ADEA's servers, so your other
                    devices can open it.
                  </p>
                  <p>
                    ADEA can't open the copy. Only devices approved in this workspace can. ADEA can
                    see its size, when it changed and which device sent it.
                  </p>
                  <p>
                    If you lose every approved device and your recovery code, nobody can open it.
                  </p>
                </div>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel as={Button} type="button" variant="outline">
                Cancel
              </AlertDialogCancel>
              <Button type="button" onClick={() => props.onConfirm()}>
                Turn on
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </Show>
    </AlertDialog>
  )
}

/** What happens to the copy: asked before the last switch goes off, and before it is deleted. */
function EndDialog(props: {
  /** The switch going off, or `delete` for the copy alone; the dialog is open while it is set. */
  ending: DeviceSyncKind | 'delete' | undefined
  onCancel: () => void
  onKeep: (kind: DeviceSyncKind) => void
  onDelete: () => void
}) {
  /** The switch going off, when the question is about one. */
  const kind = () => (props.ending === 'delete' ? undefined : props.ending)
  return (
    <AlertDialog
      open={props.ending !== undefined}
      onOpenChange={(open: boolean) => !open && props.onCancel()}
    >
      <Show when={props.ending}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {kind() ? 'Turn off cloud sync?' : 'Delete the synced copy?'}
            </AlertDialogTitle>
            <AlertDialogDescription as="div">
              <div class="flex flex-col gap-3">
                <p>Everything on your devices stays.</p>
                <p>
                  Deleting the copy removes everything this workspace has synced and turns sync off
                  on every computer in it. Encrypted backups are gone within 30 days.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel as={Button} type="button" variant="outline">
              Cancel
            </AlertDialogCancel>
            <Button type="button" variant="destructive" onClick={() => props.onDelete()}>
              {kind() ? 'Turn off and delete' : 'Delete'}
            </Button>
            <Show when={kind()}>
              {(off) => (
                <Button type="button" onClick={() => props.onKeep(off())}>
                  Turn off and keep
                </Button>
              )}
            </Show>
          </AlertDialogFooter>
        </AlertDialogContent>
      </Show>
    </AlertDialog>
  )
}

/** Why the copy is still there; sync is off by then either way. */
const deleteFailure = (error: unknown) =>
  error instanceof Error && error.message.includes('device_sync_not_manager')
    ? 'Only a computer that manages this workspace can delete the copy. Sync is off here.'
    : "Couldn't delete the copy. Sync is off here. Try again later."

/** A device whose sync is stopped by the network or a problem, which Try again can restart. */
const retryable = (current: DeviceSyncStatus) =>
  current.enabled && (current.state === 'offline' || current.state === 'failed')

const withAction = (toast: StandingToast, action: (() => JSX.Element) | undefined) =>
  action ? { ...toast, action } : toast

/** The one state that needs the person's attention, if any, as a standing toast. */
function deviceSyncStateToast(
  status: DeviceSyncStatus,
  actions: Readonly<{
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
      return status.refused
        ? { tone: 'warning', title: 'Some changes could not sync to your other machines.' }
        : undefined
    case 'storage_full':
      return {
        tone: 'error',
        title: 'Storage full. New items stay on this computer until space frees up.',
      }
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
