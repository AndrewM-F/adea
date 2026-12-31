// An Agent's Notifications, in its Customize dialog (adea#439): which of its updates interrupt the
// person, and the quiet hours every update waits behind except approvals and input requests. Saved
// with this computer's preferences, which the desktop shell reads at each event, so a choice holds
// across restarts. Unchanged results and quiet checks never notify; they stay in history.
import { keepFocus } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import {
  agentNotificationChoices,
  QUIET_HOUR_OPTIONS,
  type AgentNotificationEvent,
  type QuietHours,
} from '@adea-ai/types/notification-preferences'
import type { AgentSummary } from '@adea-ai/types'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ItemGroup, ItemGroupEntry } from '@adea-ai/ui/components/ui/item'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@adea-ai/ui/components/ui/select'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { createMemo, createSignal, For, onCleanup, onSettled, Show } from 'solid-js'

import { defaultTimeZoneOptions, timeZoneLabel } from './agent-sections-projection'
import type {
  WorkspacePreferences,
  WorkspacePreferencesChange,
  WorkspaceSettingsProvider,
} from './platform'
import { createPreferenceSaver } from './preference-saver'
import { changeWorkspacePreferences } from './preferences'

export { timeZoneLabel }

type Option = Readonly<{ value: string; label: string }>

const QUIET_HOUR_OPTION_BY_VALUE: ReadonlyMap<string, Option> = new Map(
  QUIET_HOUR_OPTIONS.map((option: Option): [string, Option] => [option.value, option])
)

export const AGENT_NOTIFICATION_ROWS: readonly Readonly<{
  key: AgentNotificationEvent
  label: string
  detail: string
}>[] = Object.freeze([
  {
    key: 'needsDecision',
    label: 'A task needs input or approval',
    detail: 'Always, even in quiet hours',
  },
  {
    key: 'readyForReview',
    label: 'A task is ready for review',
    detail: 'In-app and on this computer',
  },
  { key: 'finished', label: 'A task finishes', detail: 'Only when you started it' },
])

const SAVE_FAILED = 'Couldn’t save notifications. Try again.'
const LOAD_FAILED = 'Couldn’t load notifications. Try again.'

export function AgentNotificationsSection(props: {
  agent: AgentSummary
  settings: WorkspaceSettingsProvider
}) {
  const [preferences, setPreferences] = createSignal<WorkspacePreferences>()
  let alive = true
  onCleanup(() => (alive = false))
  const [loadFailed, setLoadFailed] = createSignal(false)
  let section: HTMLElement | undefined
  const load = (retried = false) => {
    // Try again leaves when it is pressed: the first setting, or the next Try again, has focus after.
    const restoreFocus = keepFocus(() =>
      section?.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled)')
    )
    setLoadFailed(false)
    void props.settings
      .load()
      .then((loaded) => {
        if (alive) setPreferences(loaded)
      })
      .catch(() => {
        if (!alive) return
        setLoadFailed(true)
        notifyError(LOAD_FAILED, { key: 'agent-notifications' })
      })
      .finally(() => {
        if (retried) restoreFocus()
      })
  }
  onSettled(() => load())

  let latestChange: WorkspacePreferencesChange = {}
  let unsure = false
  const saver = createPreferenceSaver<WorkspacePreferences>({
    read: () => preferences()!,
    write: (next) => {
      if (alive) setPreferences(next)
    },
    persist: (next) =>
      props.settings.update ? props.settings.update(latestChange) : props.settings.save(next),
    state: (next) => (unsure = next === 'unknown'),
  })
  // Saves one change on top of what is shown; a failed save puts the stored value back.
  const save = (change: WorkspacePreferencesChange) => {
    if (!preferences()) return
    latestChange = change
    void saver
      .saveOrRevert((current) => changeWorkspacePreferences(current, change))
      .then((saved) => {
        if (saved || !alive) return
        notifyError(SAVE_FAILED, { key: 'agent-notifications' })
        // It may have been stored after all: show what is.
        if (unsure) void saver.reconcile(() => props.settings.load())
      })
  }

  const choices = createMemo(() => {
    const current = preferences()
    return current ? agentNotificationChoices(current, props.agent.id) : undefined
  })
  const toggle = (key: AgentNotificationEvent) => {
    const now = choices()
    if (!now) return
    save({ agentNotifications: { [props.agent.id]: { [key]: !now[key] } } })
  }
  const setQuiet = (quietHours: Partial<QuietHours>) => save({ quietHours })
  const selectedZone = createMemo(() => preferences()?.quietHours.timeZone ?? '')
  // Even if the selection is unchanged, a preference refresh may follow a local zone change.
  // The shared cache still returns the identical choices when that context is unchanged.
  const zones = createMemo(() =>
    defaultTimeZoneOptions.options(preferences()?.quietHours.timeZone ?? '')
  )
  const zoneValue = createMemo(() => zones().find((option) => option.value === selectedZone()))
  const clockValue = (key: 'from' | 'to') =>
    createMemo(() => {
      const current = preferences()
      return current ? QUIET_HOUR_OPTION_BY_VALUE.get(current.quietHours[key]) : undefined
    })
  const fromValue = clockValue('from')
  const toValue = clockValue('to')

  const clockSelect = (label: string, key: 'from' | 'to', value: () => Option | undefined) => (
    <Select<Option>
      options={QUIET_HOUR_OPTIONS}
      value={value()}
      onChange={(option) => {
        if (option) setQuiet({ [key]: option.value })
      }}
      disabled={!preferences()?.quietHours.enabled}
      optionValue="value"
      optionTextValue="label"
      itemComponent={(item) => <SelectItem item={item.item}>{item.item.rawValue.label}</SelectItem>}
    >
      <SelectTrigger class="w-full" aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent />
    </Select>
  )

  return (
    <section
      ref={(element) => (section = element)}
      class="flex min-w-0 flex-col gap-4"
      aria-label={`${props.agent.name}'s notifications`}
      data-slot="agent-notifications"
    >
      <Show
        when={preferences()}
        fallback={
          <Show
            when={loadFailed()}
            fallback={<LoadingSkeleton label="Loading notifications" shape="lines" count={2} />}
          >
            <Button size="sm" variant="outline" class="self-center" onClick={() => load(true)}>
              Try again
            </Button>
          </Show>
        }
      >
        {(current) => (
          <>
            <div class="flex min-w-0 flex-col gap-2">
              <h3 class="text-sm font-medium">Notify me when</h3>
              <ItemGroup>
                <For each={AGENT_NOTIFICATION_ROWS}>
                  {(row) => (
                    <ItemGroupEntry
                      trailing={
                        <Switch
                          checked={choices()?.[row.key] ?? false}
                          onChange={() => toggle(row.key)}
                          aria-label={row.label}
                          children={false}
                        />
                      }
                    >
                      <span class="flex min-w-0 flex-col">
                        <span class="truncate text-sm font-medium">{row.label}</span>
                        <span class="text-xs text-muted-foreground">{row.detail}</span>
                      </span>
                    </ItemGroupEntry>
                  )}
                </For>
              </ItemGroup>
            </div>
            <div class="flex min-w-0 flex-col gap-2">
              <div class="flex items-center justify-between gap-3">
                <h3 class="truncate text-sm font-medium">Quiet hours</h3>
                <Switch
                  checked={current().quietHours.enabled}
                  onChange={() => setQuiet({ enabled: !current().quietHours.enabled })}
                  aria-label="Quiet hours"
                  children={false}
                />
              </div>
              <div class="flex flex-wrap gap-3">
                <div class="flex min-w-32 flex-1 flex-col gap-1 text-xs text-muted-foreground">
                  <span aria-hidden="true">From</span>
                  {clockSelect('Quiet hours from', 'from', fromValue)}
                </div>
                <div class="flex min-w-32 flex-1 flex-col gap-1 text-xs text-muted-foreground">
                  <span aria-hidden="true">To</span>
                  {clockSelect('Quiet hours to', 'to', toValue)}
                </div>
                <div class="flex min-w-32 flex-1 flex-col gap-1 text-xs text-muted-foreground">
                  <span aria-hidden="true">Time zone</span>
                  <Select<Option>
                    options={zones()}
                    value={zoneValue()}
                    onChange={(option) => {
                      if (option) setQuiet({ timeZone: option.value })
                    }}
                    disabled={!current().quietHours.enabled}
                    optionValue="value"
                    optionTextValue="label"
                    itemComponent={(item) => (
                      <SelectItem item={item.item}>{item.item.rawValue.label}</SelectItem>
                    )}
                  >
                    <SelectTrigger class="w-full" aria-label="Quiet hours time zone">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent />
                  </Select>
                </div>
              </div>
            </div>
          </>
        )}
      </Show>
    </section>
  )
}
