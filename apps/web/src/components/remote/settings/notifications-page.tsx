import { createSignal, For, Match, Show, Switch } from 'solid-js'
import { Bell, BellOff } from '@lucide/solid'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { QUIET_HOUR_OPTIONS } from '@adea-ai/types/notification-preferences'
import {
  changePushPreferences,
  type PushPreferences,
  type PushPreferencesChange,
} from '@adea-ai/types/push'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import {
  ItemDescription,
  ItemGroup,
  ItemGroupEntry,
  ItemTitle,
} from '@adea-ai/ui/components/ui/item'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@adea-ai/ui/components/ui/select'
import { Switch as Toggle } from '@adea-ai/ui/components/ui/switch'

import { createAsyncResource } from '@adea-ai/state/async-resource'
import { glanceSupported, progressHere, setProgressHere } from '../../../lib/native/glance'
import { nativeShell } from '../../../lib/native/shell'
import { confirmOfflineAccount } from '../../../lib/offline/account'
import { onReconnect } from '../../../lib/offline/refetch'
import {
  enablePush,
  forgetPushDevice,
  readPushState,
  savePushPreferences,
  type PushState,
} from '../../../lib/push/client'
import { RemotePage, RemoteSection } from '../shell/remote-page'

type Choice = Exclude<keyof PushPreferences, 'quietHours'>

const ROWS: readonly Readonly<{ key: Choice; label: string; detail: string }>[] = [
  { key: 'approvals', label: 'Approvals', detail: 'Even in quiet hours' },
  { key: 'input', label: 'Questions from agents', detail: 'Even in quiet hours' },
  { key: 'finished', label: 'Task finished', detail: 'Done or ready for review' },
  { key: 'errors', label: 'Failures', detail: 'A task hit an error' },
  { key: 'replies', label: 'Replies', detail: 'An answer arrived in a conversation' },
]
/** In the app only: a browser has no notification that stays. */
const PROGRESS_ROW = {
  key: 'progress',
  label: 'Work in progress',
  detail: 'Stays on your lock screen while tasks run',
} as const satisfies (typeof ROWS)[number]

/** Without a push the app reads the counts itself, which iOS allows only while it is open. */
const PROGRESS_HERE_DETAIL = () =>
  /\bAndroid\b/.test(navigator.userAgent)
    ? 'On your lock screen while tasks run. Updates about every half hour.'
    : 'On your lock screen while tasks run. Updates while Octy is open.'

const place = () => (nativeShell() ? 'this phone' : 'this browser')

/** Work in progress on a phone without notifications: the app shows it with no help from a push. */
function ProgressHere() {
  const [read, { refetch }] = createAsyncResource(progressHere)
  const [chosen, setChosen] = createSignal<boolean>()

  async function choose(enabled: boolean) {
    setChosen(enabled)
    try {
      if (await setProgressHere(enabled)) return
      notifyError("Allow notifications for Octy in your phone's settings", { key: 'push-settings' })
    } catch {
      notifyError("Couldn't save that", { key: 'push-settings' })
    }
    setChosen(undefined)
    refetch()
  }

  return (
    <RemoteSection title={`On ${place()}`}>
      <ItemGroup listLabel="Lock screen">
        <ItemGroupEntry
          size="lg"
          trailing={
            <Toggle
              checked={chosen() ?? read.latest ?? false}
              onChange={(enabled: boolean) => void choose(enabled)}
              aria-label={PROGRESS_ROW.label}
              children={false}
            />
          }
        >
          <ItemTitle>{PROGRESS_ROW.label}</ItemTitle>
          <ItemDescription>{PROGRESS_HERE_DETAIL()}</ItemDescription>
        </ItemGroupEntry>
      </ItemGroup>
    </RemoteSection>
  )
}

/**
 * Notifications on this phone or browser (adea#431): off until turned on here, then one switch per
 * kind and quiet hours. Each device keeps its own choices.
 */
export function NotificationsPage() {
  const [owner, { refetch: askOwner }] = createAsyncResource(confirmOfflineAccount)
  const [read, { refetch: readState }] = createAsyncResource(readPushState)
  const refetch = () => {
    if (!owner()) askOwner()
    readState()
  }
  onReconnect(refetch)
  const [changed, setChanged] = createSignal<PushState>()
  const [busy, setBusy] = createSignal(false)
  const state = () => changed() ?? read.latest

  async function run(work: () => Promise<PushState>, failure: string) {
    if (busy()) return
    setBusy(true)
    try {
      const next = await work()
      setChanged(() => next)
    } catch {
      notifyError(failure, { key: 'push-settings' })
    } finally {
      setBusy(false)
    }
  }

  // Nothing is asked for between the tap and the permission prompt: the browser would refuse it.
  const turnOn = () => {
    const account = owner()
    if (!account) notifyError("Couldn't turn on notifications", { key: 'push-settings' })
    else void run(() => enablePush(account), "Couldn't turn on notifications")
  }
  const turnOff = () =>
    run(async () => {
      await forgetPushDevice()
      return { state: 'off' }
    }, "Couldn't turn off notifications")

  let saving: Promise<unknown> = Promise.resolve()
  let newest = 0
  /** Whether a save failed since: the next one then sends every choice, not only its own. */
  let missed = false
  function save(current: Extract<PushState, { state: 'on' }>, change: PushPreferencesChange) {
    const preferences = changePushPreferences(current.device.preferences, change)
    const choice = ++newest
    // Shown at once; the newest choice is the last one sent.
    const shown: PushState = { state: 'on', device: { ...current.device, preferences } }
    setChanged(shown)
    saving = saving
      .then(() => savePushPreferences(preferences, missed ? undefined : change))
      .then((device) => {
        missed = false
        // The answer also has what another page changed; a newer choice here waits for its own.
        setChanged((latest) => (latest === shown ? { state: 'on', device } : latest))
      })
      .catch(() => {
        // A later choice carries this one too, and says itself how it went.
        missed = choice !== newest
        if (missed) return
        setChanged(undefined)
        refetch()
        notifyError("Couldn't save that", { key: 'push-settings' })
      })
  }

  return (
    <RemotePage title="Notifications" back="/settings">
      <Show when={glanceSupported() && state() && state()?.state !== 'on'}>
        <ProgressHere />
      </Show>
      <Switch>
        <Match when={!state() && read.error}>
          <EmptyState
            announceAs="alert"
            title="Can't load notifications"
            detail="Check your connection and try again."
            actionLabel="Try again"
            action={refetch}
          />
        </Match>
        <Match when={!state()}>
          <LoadingSkeleton label="Loading notifications" count={3} />
        </Match>
        <Match when={state()?.state === 'unavailable' && state()}>
          {(current) => (
            <EmptyState
              icon={<BellOff aria-hidden="true" />}
              title={
                (current() as Extract<PushState, { state: 'unavailable' }>).reason ===
                'install-first'
                  ? 'Add Octy to your home screen'
                  : 'No notifications here'
              }
              detail={
                (current() as Extract<PushState, { state: 'unavailable' }>).reason ===
                'install-first'
                  ? 'Tap Share, then Add to Home Screen. Notifications work from there.'
                  : "Octy can't send notifications to this device yet."
              }
            />
          )}
        </Match>
        <Match when={state()?.state === 'blocked'}>
          <EmptyState
            icon={<BellOff aria-hidden="true" />}
            title="Notifications are blocked"
            detail={`Allow Octy in your ${nativeShell() ? "phone's" : "browser's"} settings, then come back.`}
            actionLabel="Check again"
            action={() => {
              setChanged(undefined)
              refetch()
            }}
          />
        </Match>
        <Match when={state()?.state === 'off'}>
          <EmptyState
            icon={<Bell aria-hidden="true" />}
            title="Know when Octy needs you"
            detail="Approvals, questions and results. Never what they say."
            actionLabel="Turn on"
            action={turnOn}
          />
        </Match>
        <Match when={state()?.state === 'on' && (state() as Extract<PushState, { state: 'on' }>)}>
          {(current) => {
            const preferences = () => current().device.preferences
            const quiet = () => preferences().quietHours
            const hour = (label: string, key: 'from' | 'to') => (
              <Select
                options={[...QUIET_HOUR_OPTIONS]}
                value={QUIET_HOUR_OPTIONS.find((option) => option.value === quiet()[key])}
                onChange={(option) => {
                  if (option) save(current(), { quietHours: { [key]: option.value } })
                }}
                optionValue="value"
                optionTextValue="label"
                itemComponent={(item) => (
                  <SelectItem item={item.item}>{item.item.rawValue.label}</SelectItem>
                )}
              >
                <SelectTrigger class="min-h-11 w-full" aria-label={label}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent />
              </Select>
            )
            return (
              <>
                <RemoteSection title={`On ${place()}`}>
                  <ItemGroup listLabel="Notifications">
                    <For each={glanceSupported() ? [...ROWS, PROGRESS_ROW] : ROWS}>
                      {(row) => (
                        <ItemGroupEntry
                          size="lg"
                          trailing={
                            <Toggle
                              checked={preferences()[row.key]}
                              onChange={(checked: boolean) =>
                                save(current(), { [row.key]: checked })
                              }
                              aria-label={row.label}
                              children={false}
                            />
                          }
                        >
                          <ItemTitle>{row.label}</ItemTitle>
                          <ItemDescription>{row.detail}</ItemDescription>
                        </ItemGroupEntry>
                      )}
                    </For>
                    <ItemGroupEntry
                      size="lg"
                      trailing={
                        <Toggle
                          checked={quiet().enabled}
                          onChange={(enabled: boolean) =>
                            save(current(), { quietHours: { enabled } })
                          }
                          aria-label="Quiet hours"
                          children={false}
                        />
                      }
                    >
                      <ItemTitle>Quiet hours</ItemTitle>
                      <ItemDescription>Approvals and questions still come through</ItemDescription>
                    </ItemGroupEntry>
                  </ItemGroup>
                  <Show when={quiet().enabled}>
                    <div class="grid grid-cols-2 gap-3">
                      {hour('Quiet hours from', 'from')}
                      {hour('Quiet hours to', 'to')}
                    </div>
                  </Show>
                </RemoteSection>
                <Button
                  variant="outline"
                  class="w-full md:w-auto"
                  disabled={busy()}
                  onClick={() => void turnOff()}
                >
                  Turn off on {place()}
                </Button>
              </>
            )
          }}
        </Match>
      </Switch>
    </RemotePage>
  )
}
