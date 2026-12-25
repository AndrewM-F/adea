/**
 * Home's own widgets: what needs the person, what runs, their reminders, recent sessions and
 * tasks. Each is an `AppWidget` body like any app's: Home draws the card, the body its rows.
 */
import { useService } from '@adea-ai/app-sdk/host'
import { useWidgetFrame } from '@adea-ai/app-sdk/shell'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { ListRow } from '@adea-ai/ui/components/composites/list-row'
import { Button } from '@adea-ai/ui/components/ui/button'
import { CalendarSurface } from '@adea-ai/ui/components/ui/calendar'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import { Input } from '@adea-ai/ui/components/ui/input'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Popover, PopoverContent, PopoverTrigger } from '@adea-ai/ui/components/ui/popover'
import {
  formatHomeClock,
  homeReminderAt,
  homeReminderDue,
  homeReminderDueLabel,
  homeReminderTime,
  HOME_REMINDER_TIMES,
  type HomeClock,
} from '@adea-ai/workspace-ui/home-settings'
import {
  DoneRing,
  Empty,
  hiddenItems,
  RowList,
  Rows,
  ToneBar,
  toneSummary,
  useHomeSettings,
  useNow,
} from '@adea-ai/workspace-ui/home-widget-kit'
import { CalendarClock, Check, ChevronRight, CircleCheck, X } from '@lucide/solid'
import { createEffect, createSignal, flush, For, Show } from 'solid-js'

import '../services'

const reminderTimeOptions = (clock: HomeClock) => [
  { value: '', label: 'Time', disabled: true },
  ...HOME_REMINDER_TIMES.map((time) => ({
    value: time,
    label: clock === '12h' ? formatHomeClock(new Date(`2026-01-01T${time}:00`), clock) : time,
  })),
]

const REMINDERS_KEY = 'adea:home-reminders:v1'
const remindersKey = (scope?: string) => (scope ? `${REMINDERS_KEY}:${scope}` : REMINDERS_KEY)
type Reminder = { id: string; text: string; done: boolean; due?: string }

const storage = () => (typeof window === 'undefined' ? undefined : window.localStorage)

function readReminders(key: string): Reminder[] {
  try {
    const raw = JSON.parse(storage()?.getItem(key) ?? '[]') as unknown
    return Array.isArray(raw)
      ? raw.filter(
          (r): r is Reminder =>
            typeof r?.id === 'string' &&
            typeof r?.text === 'string' &&
            typeof r?.done === 'boolean' &&
            (r.due === undefined || typeof r.due === 'string')
        )
      : []
  } catch {
    return []
  }
}

function save(key: string, value: string) {
  try {
    storage()?.setItem(key, value)
  } catch {
    // Storage can be full or blocked; the value lasts for this session.
  }
}

/**
 * Runs an action that takes the row it was pressed in off the list, then puts keyboard focus on the
 * row that slides into its place, else on `fallback`. A pointer press keeps
 * focus where the browser puts it.
 */
function takeRow(
  event: MouseEvent & { currentTarget: HTMLElement },
  action: () => void,
  fallback: (card: HTMLElement | null) => HTMLElement | null | undefined
) {
  const row = event.currentTarget.closest<HTMLElement>('[data-home-row]')
  const card = event.currentTarget.closest<HTMLElement>('[data-home-widget]')
  const list = row?.parentElement
  const index = row && list ? [...list.children].indexOf(row) : -1
  action()
  if (event.detail !== 0) return
  flush()
  const next = list?.isConnected
    ? list.children[Math.min(index, list.children.length - 1)]
    : undefined
  const control = next?.querySelector<HTMLElement>('button')
  control?.focus()
  if (!control || document.activeElement !== control) fallback(card)?.focus()
}

function useHome() {
  const home = useService('home')
  if (!home) throw new Error('Home widgets need the home service')
  return home
}

export function NeedsYouWidget() {
  const home = useHome()
  const frame = useWidgetFrame()
  const [answered, setAnswered] = createSignal<ReadonlySet<string>>(new Set())
  const approvals = () => home.data?.approvals ?? []
  const pending = () => approvals().filter((approval) => !answered().has(approval.id))
  // The host drops an answered item, and puts it back when the answer failed: show it again then.
  createEffect(
    () => approvals().map((approval) => approval.id),
    (ids) => {
      setAnswered((all) => {
        const kept = [...all].filter((id) => ids.includes(id))
        return kept.length === all.size ? all : new Set(kept)
      })
    }
  )
  frame.header(() => ({
    count: pending().length,
    urgent: true,
    hidden: hiddenItems(pending().length, frame.rows()),
    opens: 'Inbox',
    onOpen: () => home.open('inbox'),
    pending: home.pending.includes('needs-you'),
  }))
  return (
    <Show
      when={pending().length}
      fallback={
        <Empty icon={<CircleCheck class="text-success" aria-hidden="true" />}>All clear</Empty>
      }
    >
      <RowList items={pending()} visible={frame.rows()}>
        {(approval) => {
          const answer = (choiceId: string, event: MouseEvent & { currentTarget: HTMLElement }) =>
            takeRow(
              event,
              () => {
                setAnswered((all) => new Set([...all, approval.id]))
                home.answer(approval.id, choiceId)
              },
              (card) => card?.querySelector<HTMLElement>('h2 button')
            )
          /** The same answer stands beside every ask, so its name says which one it answers. */
          const answerName = (label: string) => `${label}: ${approval.title}`
          const yes = () => approval.choices.find((choice) => choice.primary)
          const no = () => approval.choices.find((choice) => !choice.primary)
          /** Approve and deny draw as a check and a cross; any other set keeps its words. */
          const pair = () => approval.choices.length === 2 && yes() && no()
          return (
            // Worded choices take a line of their own where the title would have no room left.
            <div class="flex min-w-0 flex-wrap items-center gap-1">
              <ListRow
                as="button"
                type="button"
                class={cn('min-w-0 flex-1 text-start', {
                  'min-w-1/2': approval.choices.length > 0 && !pair(),
                })}
                dense
                tooltip={[approval.who, approval.detail].filter(Boolean).join(' · ')}
                leading={
                  <span
                    aria-hidden="true"
                    class="flex size-5 items-center justify-center rounded-md bg-primary/15 text-xs font-semibold text-primary"
                  >
                    {approval.who.slice(0, 1).toUpperCase()}
                  </span>
                }
                trailing={approval.choices.length ? undefined : <ChevronRight aria-hidden="true" />}
                onClick={() => home.openApproval(approval.id)}
              >
                <span class="font-medium">{approval.title}</span>
              </ListRow>
              <Show
                when={pair()}
                fallback={
                  <Show when={approval.choices.length}>
                    <span class="ms-auto flex max-w-full min-w-0 flex-wrap justify-end gap-1">
                      <For each={approval.choices}>
                        {(choice) => (
                          <Button
                            size="xs"
                            class="max-w-full min-w-0"
                            variant={choice.primary ? 'default' : 'outline'}
                            aria-label={answerName(choice.label)}
                            onClick={(event) => answer(choice.id, event)}
                          >
                            <span class="truncate" title={choice.label}>
                              {choice.label}
                            </span>
                          </Button>
                        )}
                      </For>
                    </span>
                  </Show>
                }
              >
                <ActionButton
                  variant="default"
                  size="icon-xs"
                  aria-label={answerName(yes()!.label)}
                  tooltip={yes()!.label}
                  onClick={(event) => answer(yes()!.id, event)}
                >
                  <Check aria-hidden="true" />
                </ActionButton>
                <ActionButton
                  variant="outline"
                  size="icon-xs"
                  aria-label={answerName(no()!.label)}
                  tooltip={no()!.label}
                  onClick={(event) => answer(no()!.id, event)}
                >
                  <X aria-hidden="true" />
                </ActionButton>
              </Show>
            </div>
          )
        }}
      </RowList>
    </Show>
  )
}

export function RunningWidget() {
  const home = useHome()
  const frame = useWidgetFrame()
  const rows = () => home.data?.running
  frame.header(() => ({
    count: rows()?.length,
    hidden: hiddenItems(rows()?.length ?? 0, frame.rows()),
    opens: 'Sessions',
    onOpen: () => home.open('sessions'),
    pending: home.pending.includes('running'),
  }))
  return (
    <Rows
      rows={rows()}
      visible={frame.rows()}
      empty="Nothing running"
      onOpen={(row) => home.openRow('running', row)}
    />
  )
}

export function RecentWidget() {
  const home = useHome()
  const frame = useWidgetFrame()
  const rows = () => home.data?.recent
  frame.header(() => ({
    hidden: hiddenItems(rows()?.length ?? 0, frame.rows()),
    opens: 'Sessions',
    onOpen: () => home.open('sessions'),
    pending: home.pending.includes('recent'),
  }))
  return (
    <Rows
      rows={rows()}
      visible={frame.rows()}
      empty="No recent sessions"
      onOpen={(row) => home.openRow('recent', row)}
    />
  )
}

export function TasksWidget() {
  const home = useHome()
  const frame = useWidgetFrame()
  const rows = () => home.data?.tasks
  frame.header(() => ({
    count: rows()?.length,
    hidden: hiddenItems(rows()?.length ?? 0, frame.rows()),
    opens: 'Board',
    onOpen: () => home.open('kanban'),
    pending: home.pending.includes('tasks'),
  }))
  return (
    <>
      <Show when={rows()?.length}>
        <ToneBar rows={rows()!} label={toneSummary(rows()!)} />
      </Show>
      <Rows
        rows={rows()}
        visible={frame.rows()}
        empty="No open tasks"
        onOpen={(row) => home.openRow('tasks', row)}
      />
    </>
  )
}

/** Reminders live on this device and are never waited on. */
export function RemindersWidget() {
  // Times read as Home's clock does.
  const settings = useHomeSettings()
  const clock = () => settings?.settings().clock ?? 'off'
  const home = useHome()
  const frame = useWidgetFrame()
  const now = useNow()
  // A workspace switch reads that workspace's reminders; edits save to the current one.
  const [reminders, setReminders] = createSignal<Reminder[]>(() =>
    readReminders(remindersKey(home.storageScope))
  )
  createEffect(
    () => ({ key: remindersKey(home.storageScope), value: JSON.stringify(reminders()) }),
    ({ key, value }) => {
      save(key, value)
    }
  )
  const [draft, setDraft] = createSignal('')
  const [draftDue, setDraftDue] = createSignal<string>()
  const openReminders = () => reminders().filter((r) => !r.done).length
  const dueName = () =>
    draftDue() ? `Due ${homeReminderDueLabel(draftDue()!, now(), clock())?.label ?? ''}` : 'Due'
  let reminderInput: HTMLInputElement | undefined
  const addReminder = () => {
    const text = draft().trim()
    if (!text) return
    const due = draftDue()
    setReminders((list) => [
      ...list,
      { id: crypto.randomUUID(), text, done: false, ...(due ? { due } : {}) },
    ])
    setDraftDue(undefined)
    setDraft('')
  }
  frame.header(() => ({
    count: openReminders(),
    hidden: Math.max(0, reminders().length - frame.rows()),
    opens: 'Add a reminder',
    onOpen: () => reminderInput?.focus(),
    action: (
      <Show when={reminders().length}>
        <DoneRing done={reminders().length - openReminders()} total={reminders().length} />
      </Show>
    ),
  }))
  return (
    <>
      <Show when={reminders().length}>
        {/* Rows by id, not by content: ticking one leaves its checkbox, and the focus on it, alone. */}
        <RowList
          items={reminders()
            .map((r) => r.id)
            .toReversed()}
          visible={frame.rows()}
          gap="tight"
        >
          {(id) => (
            <Show when={reminders().find((r) => r.id === id)}>
              {(reminder) => (
                <div class="group/reminder flex h-7 min-w-0 items-center gap-2.5 px-2">
                  <Checkbox
                    class="min-w-0 flex-1 items-center [&>div]:min-w-0"
                    labelClass="min-w-0"
                    label={
                      <span class="block truncate" title={reminder().text}>
                        {reminder().text}
                      </span>
                    }
                    checked={reminder().done}
                    onChange={(done: boolean) =>
                      setReminders((list) => list.map((r) => (r.id === id ? { ...r, done } : r)))
                    }
                  />
                  <Show
                    when={
                      reminder().due
                        ? homeReminderDueLabel(reminder().due!, now(), clock())
                        : undefined
                    }
                  >
                    {(due) => (
                      <span
                        title={due().label}
                        class={cn('shrink-0 text-xs text-muted-foreground tabular-nums', {
                          'text-warning': due().overdue && !reminder().done,
                        })}
                      >
                        {due().short}
                      </span>
                    )}
                  </Show>
                  <span class="opacity-0 transition-opacity group-hover/reminder:opacity-100 focus-within:opacity-100">
                    <ActionButton
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Remove ${reminder().text}`}
                      tooltip="Remove"
                      onClick={(event) =>
                        takeRow(
                          event,
                          () => setReminders((list) => list.filter((r) => r.id !== id)),
                          () => reminderInput
                        )
                      }
                    >
                      <X aria-hidden="true" />
                    </ActionButton>
                  </span>
                </div>
              )}
            </Show>
          )}
        </RowList>
      </Show>
      <form
        class="mt-1 flex min-w-0 items-center gap-1 px-1"
        onSubmit={(event) => {
          event.preventDefault()
          addReminder()
        }}
      >
        <Input
          ref={(element: HTMLInputElement) => {
            reminderInput = element
          }}
          class="min-w-0 flex-1"
          aria-label="Add a reminder"
          placeholder="Add a reminder"
          value={draft()}
          onInput={(event: InputEvent & { currentTarget: HTMLInputElement }) =>
            setDraft(event.currentTarget.value)
          }
        />
        <Popover>
          <PopoverTrigger
            as={ActionButton}
            variant={draftDue() ? 'secondary' : 'ghost'}
            size="icon-xs"
            aria-label={dueName()}
            tooltip={dueName()}
          >
            <CalendarClock aria-hidden="true" />
          </PopoverTrigger>
          {/* Without the caret the panel scrolls inside the room beside its button. */}
          <PopoverContent hideArrow class="w-fit">
            <div class="flex flex-col gap-2">
              <div class="flex gap-1">
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => setDraftDue(homeReminderDue('today', now()))}
                >
                  Today
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => setDraftDue(homeReminderDue('tomorrow', now()))}
                >
                  Tomorrow
                </Button>
                <Show when={draftDue()}>
                  <Button size="xs" variant="ghost" onClick={() => setDraftDue(undefined)}>
                    Clear
                  </Button>
                </Show>
              </div>
              {/* The kit's calendar and time list, not a datetime-local field:
that one opens a picker the engine and OS draw, so it
looked different on macOS, Windows and Linux. */}
              <CalendarSurface
                mode="single"
                value={draftDue() ? new Date(draftDue()!) : null}
                onValueChange={(day: Date | null) => {
                  if (day) setDraftDue(homeReminderAt(draftDue(), now(), { day }))
                }}
              />
              <NativeSelect
                size="sm"
                aria-label="Time"
                value={draftDue() ? homeReminderTime(draftDue()!) : ''}
                options={reminderTimeOptions(clock())}
                onChange={(event) =>
                  setDraftDue(
                    homeReminderAt(draftDue(), now(), { time: event.currentTarget.value })
                  )
                }
              />
            </div>
          </PopoverContent>
        </Popover>
      </form>
    </>
  )
}
