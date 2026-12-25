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
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { onAccountStorageCleared } from '@adea-ai/workspace-ui/account-storage'
import {
  formatHomeReminderTime,
  homeReminderAt,
  homeReminderDue,
  homeReminderDueLabel,
  homeReminderTime,
  readHomeRecord,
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
import { createEffect, createMemo, createSignal, flush, For, onSettled, Show } from 'solid-js'

import '../services'

/** The time list: every half hour, and the chosen time when it falls between two ("Today" past five). */
const reminderTimeOptions = (chosen: string, clock: HomeClock) => [
  { value: '', label: 'Time', disabled: true },
  ...[...new Set(chosen ? [...HOME_REMINDER_TIMES, chosen] : HOME_REMINDER_TIMES)]
    .toSorted()
    .map((time) => ({
      value: time,
      label: formatHomeReminderTime(new Date(`2026-01-01T${time}:00`), clock),
    })),
]

const REMINDERS_KEY = 'adea:home-reminders:v1'
const remindersKey = (scope?: string) => (scope ? `${REMINDERS_KEY}:${scope}` : REMINDERS_KEY)
type Reminder = { id: string; text: string; done: boolean; due?: string }

/**
 * The reminder being typed, per workspace, for this session: Focus and a card moved to another
 * column draw the widget again.
 */
const drafts = new Map<string, Readonly<{ text: string; due?: string; dayPicked: boolean }>>()
/** Moves on when the account's state was cleared: a draft belongs to the account that typed it. */
const [draftsCleared, setDraftsCleared] = createSignal(0)
onAccountStorageCleared(() => {
  drafts.clear()
  setDraftsCleared((times) => times + 1)
})

const storage = () => (typeof window === 'undefined' ? undefined : window.localStorage)

const isReminder = (r: Partial<Reminder> | null): r is Reminder =>
  typeof r?.id === 'string' &&
  typeof r.text === 'string' &&
  typeof r.done === 'boolean' &&
  (r.due === undefined || typeof r.due === 'string')

/** Every saved row, also the ones this version cannot show. */
const savedRows = (key: string): readonly Partial<Reminder>[] =>
  readHomeRecord(storage, key, (raw) => (Array.isArray(raw) ? raw : undefined)) ?? []

/** The rows to show: none while they cannot be read. */
function readRows(key: string): readonly Partial<Reminder>[] {
  try {
    return savedRows(key)
  } catch {
    return []
  }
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
        <Show
          when={home.data?.needsYouUnavailable}
          fallback={
            <Empty icon={<CircleCheck class="text-success" aria-hidden="true" />}>All clear</Empty>
          }
        >
          <Empty>Couldn’t load what needs you</Empty>
        </Show>
      }
    >
      <RowList items={pending()} visible={frame.rows()} rowKey={(approval) => approval.id}>
        {(approval) => {
          /** The same answer stands beside every ask, so its name says which one it answers. */
          const answerName = (label: string) => `${label}: ${approval().title}`
          // The next item moves up under the pointer, so the second click of a double click would
          // answer that one. The keyboard presses with detail 0.
          const answer = (event: MouseEvent, choiceId: string) => {
            if (event.detail > 1) return
            const pressed = event.currentTarget as HTMLElement
            const card = pressed.closest('[data-home-widget]')
            const items = () => [
              ...(card?.querySelectorAll('[data-home-row]:not([aria-hidden="true"])') ?? []),
            ]
            const at = items().findIndex((row) => row.contains(pressed))
            const id = approval().id
            setAnswered((all) => new Set([...all, id]))
            home.answer(id, choiceId)
            // Answered with the keyboard (detail 0), focus was on the row that went: the item that
            // took its place gets it (not its Approve), else the card's own button.
            if (event.detail !== 0) return
            flush()
            const left = items()
            const next = left[Math.min(at, left.length - 1)] ?? card?.querySelector('header')
            next?.querySelector<HTMLElement>('button')?.focus()
          }
          /** Approve and deny draw as a check and a cross; any other set keeps its words. */
          const pair = () => {
            const yes = approval().choices.find((choice) => choice.primary)
            const no = approval().choices.find((choice) => !choice.primary)
            return approval().choices.length === 2 && yes && no ? { yes, no } : undefined
          }
          return (
            // Worded choices take a line of their own where the title would have no room left.
            <div
              class="flex min-w-0 flex-wrap items-center gap-1"
              onKeyDown={(event) => {
                // A key held down after an answer would press the item focus moved to.
                if (event.repeat && event.key === 'Enter') event.preventDefault()
              }}
            >
              <ListRow
                as="button"
                type="button"
                class={cn('min-w-0 flex-1 text-start', {
                  'min-w-1/2': approval().choices.length > 0 && !pair(),
                })}
                dense
                tooltip={[approval().who, approval().detail].filter(Boolean).join(' · ')}
                leading={
                  <span
                    aria-hidden="true"
                    class="flex size-5 items-center justify-center rounded-md bg-primary/15 text-xs font-semibold text-primary"
                  >
                    {approval().who.slice(0, 1).toUpperCase()}
                  </span>
                }
                trailing={
                  approval().choices.length ? undefined : <ChevronRight aria-hidden="true" />
                }
                onClick={() => home.openApproval(approval().id)}
              >
                <span class="font-medium">{approval().title}</span>
              </ListRow>
              <Show
                when={pair()}
                fallback={
                  <Show when={approval().choices.length}>
                    <span class="ms-auto flex max-w-full min-w-0 flex-wrap justify-end gap-1">
                      <For each={approval().choices}>
                        {(choice) => (
                          <Button
                            size="xs"
                            class="max-w-full min-w-0"
                            variant={choice.primary ? 'default' : 'outline'}
                            aria-label={answerName(choice.label)}
                            onClick={(event: MouseEvent) => answer(event, choice.id)}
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
                {(both) => (
                  <>
                    <ActionButton
                      variant="default"
                      size="icon-xs"
                      aria-label={answerName(both().yes.label)}
                      tooltip={both().yes.label}
                      onClick={(event: MouseEvent) => answer(event, both().yes.id)}
                    >
                      <Check aria-hidden="true" />
                    </ActionButton>
                    <ActionButton
                      variant="outline"
                      size="icon-xs"
                      aria-label={answerName(both().no.label)}
                      tooltip={both().no.label}
                      onClick={(event: MouseEvent) => answer(event, both().no.id)}
                    >
                      <X aria-hidden="true" />
                    </ActionButton>
                  </>
                )}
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
      empty={home.data?.sessionsUnavailable ? 'Couldn’t load sessions' : 'Nothing running'}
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
      empty={home.data?.sessionsUnavailable ? 'Couldn’t load sessions' : 'No recent sessions'}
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
        empty={home.data?.tasksUnavailable ? 'Couldn’t load tasks' : 'No open tasks'}
        onOpen={(row) => home.openRow('tasks', row)}
      />
    </>
  )
}

/** One reminder: its checkbox, when it is due, and Remove. */
function ReminderRow(props: {
  reminder: Reminder
  now: Date
  onTick: (done: boolean) => void
  onRemove: (event: MouseEvent) => void
  clock: HomeClock
}) {
  return (
    <div class="group/reminder flex h-7 min-w-0 shrink-0 items-center gap-2.5 px-2">
      <Checkbox
        class="min-w-0 flex-1 items-center [&>div]:min-w-0"
        labelClass="min-w-0"
        label={
          <span class="block truncate" title={props.reminder.text}>
            {props.reminder.text}
          </span>
        }
        checked={props.reminder.done}
        onChange={(done: boolean) => props.onTick(done)}
      />
      <Show when={homeReminderDueLabel(props.reminder.due ?? '', props.now, props.clock)}>
        {(due) => (
          <span
            title={due().label}
            class={cn('shrink-0 text-xs text-muted-foreground tabular-nums', {
              'text-warning': due().overdue && !props.reminder.done,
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
          aria-label={`Remove ${props.reminder.text}`}
          tooltip="Remove"
          data-reminder-remove
          onClick={(event: MouseEvent) => props.onRemove(event)}
        >
          <X aria-hidden="true" />
        </ActionButton>
      </span>
    </div>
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
  const savedKey = () => remindersKey(home.storageScope)
  // A workspace switch reads that workspace's reminders; edits save to the current one.
  const [rows, setRows] = createSignal(() => readRows(savedKey()))
  const reminders = createMemo(() => rows().filter(isReminder))
  /** The key whose last save was refused: its rows are only here until one lands. */
  let unsaved: string | undefined
  /** Changes the rows as saved now, so another window's reminders stay. */
  const edit = (change: (rows: readonly Partial<Reminder>[]) => readonly Partial<Reminder>[]) => {
    const at = savedKey()
    let before = rows()
    let next: typeof before | undefined
    try {
      // Throws while a list that cannot be read has no copy yet: it is not saved over.
      const saved = savedRows(at)
      if (unsaved !== at) before = saved
      next = change(before)
      setRows(next)
      storage()?.setItem(at, JSON.stringify(next))
      unsaved = undefined
    } catch {
      if (!next) setRows(change(before))
      unsaved = at
      notifyError('Reminders not saved', {
        key: 'home-reminders',
        description: 'They stay until you close ADEA.',
      })
    }
  }
  const onStorage = (event: StorageEvent) => {
    // No key: everything was cleared.
    if ((event.key === savedKey() || event.key === null) && unsaved !== savedKey())
      setRows(readRows(savedKey()))
  }
  onSettled(() => {
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  })
  const savedDraft = () => {
    draftsCleared()
    return drafts.get(remindersKey(home.storageScope))
  }
  const [draft, setDraft] = createSignal<string>(() => savedDraft()?.text ?? '')
  const [draftDue, setDraftDue] = createSignal<string | undefined>(() => savedDraft()?.due)
  /** Whether the due day was picked, not worked out from a time picked alone. */
  const [dayPicked, setDayPicked] = createSignal<boolean>(() => savedDraft()?.dayPicked ?? false)
  const pickDay = (due: string | undefined) => {
    setDayPicked(due !== undefined)
    setDraftDue(due)
  }
  createEffect(
    () => ({
      key: remindersKey(home.storageScope),
      text: draft(),
      due: draftDue(),
      dayPicked: dayPicked(),
    }),
    ({ key, ...typed }) => {
      if (typed.text || typed.due) drafts.set(key, typed)
      else drafts.delete(key)
    }
  )
  const draftTime = createMemo(() => (draftDue() ? homeReminderTime(draftDue()!) : ''))
  const openReminders = () => reminders().filter((r) => !r.done).length
  const dueName = () =>
    draftDue() ? `Due ${homeReminderDueLabel(draftDue()!, now(), clock())?.label ?? ''}` : 'Due'
  let reminderInput: HTMLInputElement | undefined
  const tick = (id: string, done: boolean) =>
    edit((list) => list.map((r) => (r.id === id ? { ...r, done } : r)))
  const [showingAll, setShowingAll] = createSignal(false)
  const remove = (id: string, event: MouseEvent) => {
    const pressed = event.currentTarget as HTMLElement
    const list = pressed.closest('[data-home-list], [data-reminder-list]')
    const buttons = () =>
      [...(list?.querySelectorAll<HTMLElement>('[data-reminder-remove]') ?? [])].filter(
        (button) => button.isConnected && !button.closest('[aria-hidden="true"]')
      )
    const at = buttons().indexOf(pressed)
    if (reminders().length <= 1) setShowingAll(false)
    edit((all) => all.filter((r) => r.id !== id))
    // Pressed with the keyboard (detail 0), focus was on the row that went: the one that took its
    // place gets it, else the field.
    if (event.detail !== 0) return
    flush()
    const left = buttons()
    ;(left[Math.min(at, left.length - 1)] ?? reminderInput)?.focus()
  }
  const hidden = () => Math.max(0, reminders().length - frame.rows())
  const addReminder = () => {
    const text = draft().trim()
    if (!text) return
    const due = draftDue()
    edit((list) => [
      ...list,
      { id: crypto.randomUUID(), text, done: false, ...(due ? { due } : {}) },
    ])
    pickDay(undefined)
    setDraft('')
  }
  // Made once: the header is read again on every count, and a new popover would close.
  const action = (
    <>
      <Show when={reminders().length}>
        <DoneRing done={reminders().length - openReminders()} total={reminders().length} />
      </Show>
      {/* The card shows what fits; the rest, however long the list, is one press away. */}
      <Show when={hidden() || showingAll()}>
        <Popover open={showingAll()} onOpenChange={setShowingAll}>
          <PopoverTrigger
            as={ActionButton}
            variant="ghost"
            size="2xs"
            aria-label="All reminders"
            tooltip="All reminders"
          >
            {hidden() ? `+${hidden()}` : 'All'}
          </PopoverTrigger>
          <PopoverContent class="w-72" aria-label="All reminders">
            <div data-reminder-list class="flex max-h-80 flex-col gap-1 overflow-y-auto">
              <For each={reminders().toReversed()} keyed={(reminder) => reminder.id}>
                {(reminder) => (
                  <ReminderRow
                    reminder={reminder()}
                    now={now()}
                    clock={clock()}
                    onTick={(done) => tick(reminder().id, done)}
                    onRemove={(event) => remove(reminder().id, event)}
                  />
                )}
              </For>
            </div>
          </PopoverContent>
        </Popover>
      </Show>
    </>
  )
  frame.header(() => ({
    count: openReminders(),
    opens: 'Add a reminder',
    onOpen: () => reminderInput?.focus(),
    action,
  }))
  return (
    <>
      <Show when={reminders().length}>
        <RowList
          items={reminders().toReversed()}
          visible={frame.rows()}
          gap="tight"
          rowKey={(reminder) => reminder.id}
        >
          {(reminder) => (
            <ReminderRow
              reminder={reminder()}
              now={now()}
              clock={clock()}
              onTick={(done) => tick(reminder().id, done)}
              onRemove={(event) => remove(reminder().id, event)}
            />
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
                  onClick={() => pickDay(homeReminderDue('today', now()))}
                >
                  Today
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => pickDay(homeReminderDue('tomorrow', now()))}
                >
                  Tomorrow
                </Button>
                <Show when={draftDue()}>
                  <Button size="xs" variant="ghost" onClick={() => pickDay(undefined)}>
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
                  if (day) pickDay(homeReminderAt(draftDue(), now(), { day }))
                }}
              />
              <NativeSelect
                size="sm"
                aria-label="Time"
                value={draftTime()}
                options={reminderTimeOptions(draftTime(), clock())}
                onChange={(event) =>
                  setDraftDue(
                    homeReminderAt(dayPicked() ? draftDue() : undefined, now(), {
                      time: event.currentTarget.value,
                    })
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
