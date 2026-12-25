import { createSignal, For, Match, Show, Switch } from 'solid-js'
import { Bell, BellOff } from '@lucide/solid'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { QUIET_HOUR_OPTIONS } from '@adea-ai/types/notification-preferences'
import type { PushPreferences } from '@adea-ai/types/push'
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

const place = () => (nativeShell() ? 'this phone' : 'this browser')

/**
 * Notifications on this phone or browser (adea#431): off until turned on here, then one switch per
 * kind and quiet hours. Each device keeps its own choices.
 */
export function NotificationsPage() {
  const [owner] = createAsyncResource(confirmOfflineAccount)
  const [read, { refetch }] = createAsyncResource(readPushState)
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
  function save(current: Extract<PushState, { state: 'on' }>, patch: Partial<PushPreferences>) {
    const preferences = { ...current.device.preferences, ...patch }
    // Shown at once; the newest choice is the last one sent.
    setChanged({ state: 'on', device: { ...current.device, preferences } })
    saving = saving
      .then(() => savePushPreferences(preferences))
      .catch(() => {
        setChanged(undefined)
        refetch()
        notifyError("Couldn't save that", { key: 'push-settings' })
      })
  }

  return (
    <RemotePage title="Notifications" back="/settings">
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
                  if (option) save(current(), { quietHours: { ...quiet(), [key]: option.value } })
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
                    <For each={ROWS}>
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
                            save(current(), { quietHours: { ...quiet(), enabled } })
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
