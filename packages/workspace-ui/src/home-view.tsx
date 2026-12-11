import { exclusiveSideSheet } from '@adea-ai/app-ui/lib/side-sheet'
import { matchShortcut } from '@adea-ai/dev-view/shortcuts'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { ListRow } from '@adea-ai/ui/components/composites/list-row'
import { DotBadge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { CalendarSurface } from '@adea-ai/ui/components/ui/calendar'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Label } from '@adea-ai/ui/components/ui/label'
import { Meter } from '@adea-ai/ui/components/ui/meter'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Popover, PopoverContent, PopoverTrigger } from '@adea-ai/ui/components/ui/popover'
import { Progress } from '@adea-ai/ui/components/ui/progress'
import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'
import {
  CalendarClock,
  ChartBar,
  Check,
  ChevronRight,
  CircleCheck,
  Eye,
  EyeOff,
  Gauge,
  GripVertical,
  Pencil,
  SlidersHorizontal,
  X,
} from '@lucide/solid'
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  lazy,
  Loading,
  onCleanup,
  onSettled,
  Show,
} from 'solid-js'
import { Dynamic, type JSX } from '@solidjs/web'
import {
  formatHomeClock,
  homeGaugeLabel,
  homeUsageSections,
  homeUsageShown,
  HOME_WIDGETS,
  homeGreeting,
  homeReminderAt,
  homeReminderDue,
  homeReminderTime,
  HOME_REMINDER_TIMES,
  homeReminderDueLabel,
  isDarkHomeColor,
  moveHomeWidget,
  stepHomeWidget,
  readHomeSettings,
  resolveHomeBackground,
  writeHomeSettings,
  type HomeLayout,
  type HomeSettingsV1,
  type HomeWidgetId,
} from './home-settings'
import { HOME_WIDGET_ICONS } from './home-widget-icons'
import { keyedRows } from './keyed-rows'
import { readHomeUpload } from './home-upload-store'
import { allocateHomeRows } from './home-allocate'

const HomeCustomizeSheet = lazy(() =>
  import('./home-customize').then((module) => ({ default: module.HomeCustomizeSheet }))
)

const HOME_REMINDER_TIME_OPTIONS = [
  { value: '', label: 'Time', disabled: true },
  ...HOME_REMINDER_TIMES.map((time) => ({ value: time, label: time })),
]

/** One pending ask from an agent: a decision, a permission or a question. */
export type HomeApproval = Readonly<{
  id: string
  who: string
  title: string
  detail?: string
  /** What it waits for, in a word or two ("Approval", "Reply"); the notifications panel tags it. */
  need?: string
  /** When it started waiting (ISO), when known; the notifications panel shows how long ago. */
  since?: string
  choices: readonly Readonly<{ id: string; label: string; primary?: boolean }>[]
}>

/** What a status dot, ring or bar segment says, as a color. */
export type HomeTone = 'accent' | 'success' | 'warning' | 'danger' | 'info' | 'neutral'

export type HomeRow = Readonly<{
  id: string
  title: string
  /** Muted context beside the title. */
  detail?: string
  /** The state in words: the row's tooltip. */
  status?: string
  tone?: HomeTone
  /** The dot pulses: work is happening now. */
  live?: boolean
  /** A short reference before the title, such as `!412`. */
  reference?: string
  /** A short figure at the row's end, such as elapsed time. */
  meta?: string
  /** The viewer was asked to review this one. */
  review?: boolean
}>

export type HomeUsage = Readonly<{
  id: string
  label: string
  /** Subscription quota vs API credit balance (defaults to `'subscription'`). */
  kind?: 'subscription' | 'api_credits'
  /** Provider family key used to align subscription and API columns on Home. */
  family?: string
  /** 0–100 remaining when the provider has a percentage window or credit limit. */
  percentLeft?: number
  /** Formatted credit/cash balance when the provider reports a balance (e.g. `"$14.20"`). */
  balanceLabel?: string
  resets?: string
}>

/**
 * What Home shows. A host fills what it knows; a missing list draws that
 * widget's empty state, and `usage: undefined` draws its "Connect" state.
 */
export type HomeData = Readonly<{
  approvals?: readonly HomeApproval[]
  running?: readonly HomeRow[]
  pullRequests?: readonly HomeRow[]
  usage?: readonly HomeUsage[]
  recent?: readonly HomeRow[]
  tasks?: readonly HomeRow[]
  /** No forge account is connected: Pull requests offers Connect instead of rows. */
  pullRequestsDisconnected?: boolean
}>

/** Where a widget's header link goes; the host maps each to its surface. */
export type HomeDestination =
  | 'inbox'
  | 'sessions'
  | 'source-control'
  | 'usage'
  | 'kanban'
  /** Settings › Providers, where the subscriptions behind Usage left are connected. */
  | 'providers'

export type HomeViewProps = {
  data?: HomeData
  /** Nothing is read yet: every widget draws its card and title with a placeholder body. */
  loading?: boolean
  /**
   * Widgets whose own data is still on its way. Each card and title draws at once; only the
   * listed widgets' bodies wait, so one slow source (a forge, a usage read) holds up no other.
   */
  pending?: readonly HomeWidgetId[]
  userName?: string
  /** Keeps reminders apart per workspace; omitted, they are shared on this device. */
  storageScope?: string
  onAnswer?: (approvalId: string, choiceId: string) => void
  onOpenApproval?: (approvalId: string) => void
  onOpenRow?: (widget: HomeWidgetId, rowId: string) => void
  onOpenApp?: (destination: HomeDestination) => void
}

const storage = () => (typeof window === 'undefined' ? undefined : window.localStorage)
const REMINDERS_KEY = 'adea:home-reminders:v1'
const FOCUS_KEY = 'adea:home-focus:v1'
/** Today's focus belongs to today: each local day starts empty. */
const focusKey = (now: Date) =>
  `${FOCUS_KEY}:${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
const remindersKey = (scope?: string) => (scope ? `${REMINDERS_KEY}:${scope}` : REMINDERS_KEY)
type Reminder = { id: string; text: string; done: boolean; due?: string }

/** The dim layer's opacity, one static class per 5% step so the classes stay lintable. */
const DIM_CLASSES: Record<number, string> = {
  0: 'opacity-0',
  5: 'opacity-5',
  10: 'opacity-10',
  15: 'opacity-15',
  20: 'opacity-20',
  25: 'opacity-25',
  30: 'opacity-30',
  35: 'opacity-35',
  40: 'opacity-40',
  45: 'opacity-45',
  50: 'opacity-50',
  55: 'opacity-55',
  60: 'opacity-60',
  65: 'opacity-65',
  70: 'opacity-70',
  75: 'opacity-75',
  80: 'opacity-80',
}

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

const documentTheme = () =>
  typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
    ? ('dark' as const)
    : ('light' as const)

function useDocumentTheme() {
  const [theme, setTheme] = createSignal(documentTheme())
  onSettled(() => {
    const observer = new MutationObserver(() => setTheme(documentTheme()))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    return () => observer.disconnect()
  })
  return theme
}

function useNow() {
  const [now, setNow] = createSignal(new Date())
  onSettled(() => {
    const timer = setInterval(() => setNow(new Date()), 15_000)
    return () => clearInterval(timer)
  })
  return now
}

/** Wide windows lay Home out in two columns; drag and drop only works there. */
function useWide() {
  const query = '(min-width: 900px)'
  const [wide, setWide] = createSignal(
    typeof matchMedia === 'undefined' ? true : matchMedia(query).matches
  )
  onSettled(() => {
    if (typeof matchMedia === 'undefined') return
    const list = matchMedia(query)
    const change = () => setWide(list.matches)
    list.addEventListener('change', change)
    window.addEventListener('resize', change)
    return () => {
      list.removeEventListener('change', change)
      window.removeEventListener('resize', change)
    }
  })
  return wide
}

const launchSeed = Math.floor(Math.random() * 1_000_000)

const GAUGE_GRID = { 2: 'grid-cols-2', 3: 'grid-cols-3', 4: 'grid-cols-4' } as const

const TONE_FILL: Record<HomeTone, string> = {
  accent: 'bg-primary',
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-destructive',
  info: 'bg-info',
  neutral: 'bg-muted-foreground',
}
/** Bar segments run good to bad, so the bar reads left to right like a grade. */
const TONE_ORDER: readonly HomeTone[] = [
  'success',
  'accent',
  'info',
  'warning',
  'danger',
  'neutral',
]

/** A row's state as a dot; a live one pulses. */
function Dot(props: { tone?: HomeTone; live?: boolean }) {
  return (
    <span aria-hidden="true" class="relative flex size-2 shrink-0">
      <Show when={props.live}>
        <span
          class={cn(
            'absolute inline-flex size-full animate-ping rounded-full opacity-50 motion-reduce:animate-none',
            TONE_FILL[props.tone ?? 'neutral']
          )}
        />
      </Show>
      <span
        class={cn('relative inline-flex size-2 rounded-full', TONE_FILL[props.tone ?? 'neutral'])}
      />
    </span>
  )
}

/** A widget's rows at a glance: one segment per row, colored by its state, good to bad. */
function ToneBar(props: { rows: readonly HomeRow[]; label: string }) {
  const tones = () =>
    props.rows
      .map((row) => row.tone ?? 'neutral')
      .toSorted((a, b) => TONE_ORDER.indexOf(a) - TONE_ORDER.indexOf(b))
  return (
    <div role="img" aria-label={props.label} class="flex h-1 gap-0.5 px-2">
      <For each={tones()}>
        {(tone) => <span class={cn('min-w-1 flex-1 rounded-full', TONE_FILL[tone])} />}
      </For>
    </div>
  )
}

/** One state per tone, counted, for a bar's accessible name: "2 Checks passed, 1 Checks failing". */
const toneSummary = (rows: readonly HomeRow[]) => {
  const counts = new Map<string, number>()
  for (const row of rows) {
    const name = row.status?.split(' · ').at(-1) ?? 'Open'
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return [...counts].map(([name, count]) => `${count} ${name}`).join(', ')
}

function UsageBarRow(row: HomeUsage) {
  return (
    <div class="flex min-w-0 flex-col gap-1 px-2 pb-1" title={row.resets}>
      <span class="flex min-w-0 items-baseline gap-2 text-sm">
        <span class="truncate">{row.label}</span>
        <span class="ms-auto font-semibold tabular-nums">
          {row.balanceLabel ??
            (row.percentLeft !== undefined ? `${Math.round(row.percentLeft)}%` : '—')}
        </span>
      </span>
      <Show when={row.percentLeft !== undefined}>
        <Progress
          aria-label={`${row.label} left`}
          hideValue
          value={Math.max(0, Math.min(100, row.percentLeft ?? 0))}
        />
      </Show>
    </div>
  )
}

/**
 * One subscription or API credit account as a compact semicircle (or balance tile when there is
 * no percentage denominator) with its short name.
 */
function UsageGauge(props: { usage: HomeUsage; onOpen?: () => void }) {
  const hasPercent = () => props.usage.percentLeft !== undefined
  const value = () => Math.round(Math.max(0, Math.min(100, props.usage.percentLeft ?? 0)))
  const shortLabel = () => homeGaugeLabel(props.usage.label)
  const tooltip = () => [props.usage.label, props.usage.resets].filter(Boolean).join(' · ')
  // Accent while a quarter is left, warning under it, danger under a tenth.
  return (
    <Button
      variant="ghost"
      size="2xs"
      class="h-auto w-full min-w-0 flex-col"
      onClick={props.onOpen}
    >
      <Show
        when={hasPercent()}
        fallback={
          <div
            class="my-1.5 flex w-full min-w-0 flex-col items-center justify-center gap-0.5 py-1 *:max-w-full"
            title={tooltip()}
          >
            <span class="truncate text-sm font-semibold tabular-nums text-foreground">
              {props.usage.balanceLabel ?? '—'}
            </span>
            <span class="truncate text-2xs text-muted-foreground">{shortLabel()}</span>
          </div>
        }
      >
        <Meter
          shape="semicircle"
          value={value()}
          low={10}
          high={24}
          optimum={100}
          label={shortLabel()}
          aria-valuetext={
            props.usage.balanceLabel
              ? `${props.usage.balanceLabel} left (${value()}%)`
              : `${value()}% left`
          }
          title={tooltip()}
          class="my-1.5 w-full"
        />
      </Show>
    </Button>
  )
}

/** How much of a list is done, as a small ring beside its count. */
function DoneRing(props: { done: number; total: number }) {
  return (
    <svg
      viewBox="0 0 18 18"
      class="size-4 shrink-0"
      role="img"
      aria-label={`${props.done} of ${props.total} done`}
    >
      <circle cx="9" cy="9" r="7" fill="none" stroke-width="3" class="stroke-foreground/15" />
      <circle
        cx="9"
        cy="9"
        r="7"
        fill="none"
        stroke-width="3"
        stroke-linecap="round"
        pathLength="100"
        stroke-dasharray={`${props.total ? (props.done / props.total) * 100 : 0} 100`}
        transform="rotate(-90 9 9)"
        class={cn('stroke-primary', { invisible: props.done === 0 })}
      />
    </svg>
  )
}

/** How a card takes part in drag and drop; absent when the card cannot move. */
type WidgetDrag = {
  draggable: boolean
  dragging: boolean
  drop?: 'before' | 'after'
  onDragStart: (event: DragEvent) => void
  onDragEnd: () => void
  onDragOver: (event: DragEvent) => void
  onDrop: (event: DragEvent) => void
  onKeyDown: (event: KeyboardEvent) => void
}

const dropSide = (event: DragEvent) => {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  return event.clientY < rect.top + rect.height / 2 ? ('before' as const) : ('after' as const)
}
const titleOf = (id: HomeWidgetId) => HOME_WIDGETS.find((widget) => widget.id === id)!.label

/** Items rendered per widget; more than any screen shows. */
const MAX_ROWS = 24
/** Rows per widget before Home has measured, and always on narrow windows. */
const DEFAULT_ROWS = 3

const MOVE_HINT = 'Drag to move, or press Alt with an arrow key.'

function Widget(props: {
  id: HomeWidgetId
  title: string
  count?: number
  /** The count is a call to act: drawn as the accent badge. */
  urgent?: boolean
  /** Items Home had no room for. */
  hidden?: number
  /** What the header opens, for its tooltip; the header is plain text without `onOpen`. */
  opens?: string
  onOpen?: () => void
  action?: JSX.Element
  drag?: WidgetDrag
  /** Its data is on its way: the body draws placeholder rows, the header stays. */
  pending?: boolean
  children: JSX.Element
}) {
  const heading = () => (
    <span class="flex min-w-0 items-center gap-2">
      <span class="flex size-6 shrink-0 items-center justify-center rounded-lg bg-primary/15 text-primary [&_svg]:size-3.5">
        <Dynamic component={HOME_WIDGET_ICONS[props.id]} aria-hidden="true" />
      </span>
      <span class="truncate text-sm font-semibold">{props.title}</span>
    </span>
  )
  return (
    <section
      aria-label={props.title}
      data-home-widget={props.id}
      aria-busy={props.pending ? 'true' : undefined}
      class={cn(
        'group/widget flex min-h-0 min-w-0 shrink-0 flex-col gap-1 overflow-hidden rounded-2xl border border-foreground/10 bg-card/60 px-2.5 pt-2.5 pb-2 text-card-foreground shadow-lg backdrop-blur-xl backdrop-saturate-150 transition-opacity',
        {
          'opacity-60': props.drag?.dragging,
          'border-t-2 border-t-primary': props.drag?.drop === 'before',
          'border-b-2 border-b-primary': props.drag?.drop === 'after',
        }
      )}
      onDragOver={(event) => props.drag?.onDragOver(event)}
      onDrop={(event) => props.drag?.onDrop(event)}
    >
      <header
        class={cn('flex min-h-7 min-w-0 items-center gap-1.5 rounded-sm', {
          'cursor-grab active:cursor-grabbing': props.drag?.draggable,
        })}
        draggable={
          props.drag?.draggable === undefined ? undefined : props.drag.draggable ? 'true' : 'false'
        }
        onDragStart={(event) => props.drag?.onDragStart(event)}
        onDragEnd={() => props.drag?.onDragEnd()}
      >
        <h2 class="flex min-w-0 flex-1">
          <Show when={props.onOpen} fallback={<span class="flex min-w-0 px-1">{heading()}</span>}>
            <ActionButton
              variant="ghost"
              size="sm"
              class="min-w-0 justify-start"
              tooltip={props.opens}
              onClick={() => props.onOpen?.()}
            >
              {heading()}
            </ActionButton>
          </Show>
        </h2>
        <span class="flex items-center">{props.pending ? undefined : props.action}</span>
        <Show when={!props.pending && props.hidden}>
          <span class="text-xs text-muted-foreground tabular-nums">+{props.hidden}</span>
        </Show>
        <Show when={!props.pending && props.count}>
          <span class="inline-flex items-center gap-1.5 px-1">
            <Show when={props.urgent}>
              <DotBadge />
            </Show>
            <span class="text-sm font-semibold tabular-nums">{props.count}</span>
          </span>
        </Show>
        <Show when={props.drag}>
          {(drag) => (
            <span class="opacity-0 transition-opacity group-hover/widget:opacity-100 focus-within:opacity-100">
              <ActionButton
                variant="ghost"
                size="icon-xs"
                aria-label={`Move ${props.title}`}
                aria-description={MOVE_HINT}
                tooltip={MOVE_HINT}
                onKeyDown={(event: KeyboardEvent) => drag().onKeyDown(event)}
              >
                <GripVertical aria-hidden="true" />
              </ActionButton>
            </span>
          )}
        </Show>
      </header>
      <Show when={!props.pending} fallback={<WidgetPlaceholder />}>
        {props.children}
      </Show>
    </section>
  )
}

/** A loading widget's body: two dim rows the height of real ones, so nothing jumps when data lands. */
function WidgetPlaceholder() {
  return (
    <div class="flex flex-col gap-1.5 px-2 py-1.5" aria-hidden="true">
      <Skeleton class="h-4 w-3/4" />
      <Skeleton class="h-4 w-1/2" />
    </div>
  )
}

function Empty(props: { icon?: JSX.Element; children: JSX.Element }) {
  return (
    <p class="flex min-w-0 items-center gap-2 px-2 py-1.5 text-sm text-muted-foreground [&_svg]:size-4 [&_svg]:shrink-0">
      {props.icon}
      <span class="truncate">{props.children}</span>
    </p>
  )
}

/**
 * A widget's list. Every item renders so its height can be measured; items
 * past `visible` sit out of the flow, invisible, until Home has room for them.
 */
function RowList<T>(props: {
  items: readonly T[]
  visible: number
  gap?: 'tight' | 'loose'
  children: (item: T) => JSX.Element
}) {
  // A row keeps its slot, and a slot is drawn again only when its item's content changes: a refresh
  // that changes one row leaves the others, and any focus in them, where they are. Items are plain
  // data, so equal JSON means nothing to redraw.
  const slots = keyedRows(
    () => props.items.slice(0, MAX_ROWS).map((item, slot) => ({ slot, item })),
    (entry) => entry.slot,
    (previous, next) => JSON.stringify(previous.item) === JSON.stringify(next.item)
  )
  return (
    <div
      data-home-list
      class={cn('relative flex min-w-0 flex-col', {
        'gap-1': props.gap === 'tight',
        'gap-2': props.gap === 'loose',
      })}
    >
      <For each={slots()}>
        {(row) => (
          <div
            data-home-row
            class={cn('flex min-w-0 flex-col', {
              'invisible absolute inset-x-0 top-0': row.item().slot >= props.visible,
            })}
            aria-hidden={row.item().slot >= props.visible ? 'true' : undefined}
          >
            {props.children(row.item().item)}
          </div>
        )}
      </For>
    </div>
  )
}

/** One line per row: state dot, reference, title, muted context, then a figure at the end. */
function Rows(props: {
  rows?: readonly HomeRow[]
  visible: number
  empty: string
  onOpen?: (id: string) => void
}) {
  return (
    <Show when={props.rows?.length} fallback={<Empty>{props.empty}</Empty>}>
      <RowList items={props.rows!} visible={props.visible}>
        {(row) => (
          <ListRow
            as="button"
            type="button"
            class="text-start"
            dense
            tooltip={row.status}
            leading={<Dot tone={row.tone} live={row.live} />}
            trailing={
              row.review || row.meta ? (
                <>
                  <Show when={row.review}>
                    <Eye class="size-3.5 text-primary" aria-label="Review requested" />
                  </Show>
                  <Show when={row.meta}>
                    <span class="font-mono text-xs tabular-nums">{row.meta}</span>
                  </Show>
                </>
              ) : undefined
            }
            onClick={() => props.onOpen?.(row.id)}
          >
            <span class="flex min-w-0 items-baseline gap-2">
              <Show when={row.reference}>
                <span class="shrink-0 font-mono text-xs text-muted-foreground">
                  {row.reference}
                </span>
              </Show>
              <span class="min-w-0 truncate font-medium">{row.title}</span>
              <Show when={row.detail}>
                <span class="min-w-0 flex-1 basis-0 truncate text-xs text-muted-foreground">
                  {row.detail}
                </span>
              </Show>
            </span>
          </ListRow>
        )}
      </RowList>
    </Show>
  )
}

/**
 * Home: a full-bleed looping background with a dark veil on the left, and the
 * day's essentials laid over it (clock, greeting, focus, and a two-column grid
 * of widgets) kept to the left so the scene shows on the right.
 */
export function HomeView(props: HomeViewProps) {
  const [settings, setSettings] = createSignal<HomeSettingsV1>(readHomeSettings(storage))
  const update = (next: HomeSettingsV1) => {
    setSettings(next)
    writeHomeSettings(storage, next)
  }
  const [customizing, setCustomizing] = createSignal(false)
  // Customize Home is a side sheet like Appearance and Runtime resources: one open at a time.
  exclusiveSideSheet(customizing, () => setCustomizing(false))
  const [focusMode, setFocusMode] = createSignal(false)
  // A workspace switch reads that workspace's reminders; edits save to the current one.
  const [reminders, setReminders] = createSignal<Reminder[]>(() =>
    readReminders(remindersKey(props.storageScope))
  )
  const [draft, setDraft] = createSignal('')
  const [uploadUrl, setUploadUrl] = createSignal<string>()
  const [answered, setAnswered] = createSignal<Record<string, string>>({})
  const theme = useDocumentTheme()
  const now = useNow()
  const today = createMemo(() => focusKey(now()))
  // A new day clears the field: each day's focus is stored under that day.
  const [focusText, setFocusText] = createSignal(() => storage()?.getItem(today()) ?? '')
  // A set focus reads as text in the accent color; the field returns to change or clear it.
  const [editingFocus, setEditingFocus] = createSignal(false)
  const focusSet = () => !editingFocus() && Boolean(focusText().trim())
  let focusInput: HTMLInputElement | undefined
  const commitFocus = () => {
    const text = focusText().trim()
    setFocusText(text)
    save(today(), text)
    setEditingFocus(false)
  }
  const editFocus = () => {
    setEditingFocus(true)
    requestAnimationFrame(() => focusInput?.focus())
  }
  const clearFocus = () => {
    setFocusText('')
    save(today(), '')
    editFocus()
  }

  const loadUpload = async () => {
    const blob = await readHomeUpload()
    setUploadUrl((previous) => {
      if (previous) URL.revokeObjectURL(previous)
      return blob ? URL.createObjectURL(blob) : undefined
    })
  }
  onSettled(() => void loadUpload())
  onCleanup(() => {
    const url = uploadUrl()
    if (url) URL.revokeObjectURL(url)
  })
  createEffect(
    () => ({ key: remindersKey(props.storageScope), value: JSON.stringify(reminders()) }),
    ({ key, value }) => {
      save(key, value)
    }
  )

  const background = createMemo(() =>
    resolveHomeBackground(settings(), {
      theme: theme(),
      now: now(),
      launchSeed,
      hasUpload: Boolean(uploadUrl()),
    })
  )
  const imageSrc = () => {
    const bg = background()
    return bg.kind === 'image' ? bg.src : bg.kind === 'upload' ? uploadUrl() : undefined
  }
  const colorClass = () => {
    const bg = background()
    return bg.kind === 'color' ? bg.swatch : 'bg-background'
  }
  /** A custom color paints inline; the theme grounds are classes. */
  const customColor = () => {
    const bg = background()
    return bg.kind === 'color' ? bg.custom : undefined
  }
  // The picked color is a runtime value, not a token, so it reaches CSS as a custom property.
  const [homeRoot, setHomeRoot] = createSignal<HTMLDivElement>()
  createEffect(
    () => ({ element: homeRoot(), color: customColor() }),
    ({ element, color }) => {
      if (!element) return
      if (color) element.style.setProperty('--home-custom-color', color)
      else element.style.removeProperty('--home-custom-color')
    }
  )
  // A dark custom color reads like a scene: the header switches to the light scrim foreground.
  const onScene = () => {
    const bg = background()
    if (bg.kind !== 'color') return true
    return bg.custom !== undefined && isDarkHomeColor(bg.custom)
  }
  const pending = () =>
    (props.data?.approvals ?? []).filter((approval) => !(approval.id in answered()))
  const openReminders = () => reminders().filter((r) => !r.done).length

  const [draftDue, setDraftDue] = createSignal<string>()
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

  const shown = (id: HomeWidgetId) => settings().widgets[id]
  /** Shown widgets per layout column, keeping each column's index; empty columns drop out. */
  const columns = createMemo(() =>
    settings()
      .layout.map((ids, index) => ({ index: index as 0 | 1, ids: ids.filter(shown) }))
      .filter((column) => column.ids.length)
  )
  const wide = useWide()
  const singleColumn = () => !wide() || columns().length < 2
  const [dragging, setDragging] = createSignal<HomeWidgetId>()
  const [dropAt, setDropAt] = createSignal<{ id: HomeWidgetId; side: 'before' | 'after' }>()
  const [announcement, setAnnouncement] = createSignal('')
  const setLayout = (layout: HomeLayout) => update({ ...settings(), layout })
  const endDrag = () => {
    setDragging(undefined)
    setDropAt(undefined)
  }

  const dragFor = (id: HomeWidgetId, column: 0 | 1): WidgetDrag => ({
    get draggable() {
      return wide()
    },
    get dragging() {
      return dragging() === id
    },
    get drop() {
      const at = dropAt()
      return at?.id === id ? at.side : undefined
    },
    onDragStart: (event) => {
      setDragging(id)
      event.dataTransfer?.setData('text/plain', titleOf(id))
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
    },
    onDragEnd: endDrag,
    onDragOver: (event) => {
      const moving = dragging()
      if (!moving || moving === id) return
      event.preventDefault()
      event.stopPropagation()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
      setDropAt({ id, side: dropSide(event) })
    },
    onDrop: (event) => {
      const moving = dragging()
      if (!moving || moving === id) return
      event.preventDefault()
      event.stopPropagation()
      const ids = settings().layout[column].filter((candidate) => candidate !== moving)
      const before = dropSide(event) === 'before' ? id : ids[ids.indexOf(id) + 1]
      setLayout(moveHomeWidget(settings().layout, moving, column, before))
      endDrag()
    },
    onKeyDown: (event) => {
      const direction = (['up', 'down', 'left', 'right'] as const).find((candidate) =>
        matchShortcut(event, `focus.home-widget-move-${candidate}`)
      )
      if (!direction) return
      event.preventDefault()
      const next = stepHomeWidget(settings().layout, id, direction, shown, singleColumn())
      if (next === settings().layout) return
      setLayout(next)
      setAnnouncement(`${titleOf(id)} moved.`)
      requestAnimationFrame(() =>
        document.querySelector<HTMLElement>(`button[aria-label="Move ${titleOf(id)}"]`)?.focus()
      )
    },
  })

  const [allocation, setAllocation] = createSignal<Partial<Record<HomeWidgetId, number>>>({})
  const [grid, setGrid] = createSignal<HTMLDivElement>()
  /**
   * Measures each column and every card's chrome and rows, then water-fills
   * whole rows into the column height. Rows past a card's count are already
   * laid out (invisible, out of flow), so one pass reads real heights; the
   * result changes only card contents, never the column height, so it cannot loop.
   */
  const measure = () => {
    const root = grid()
    if (!root || !wide()) return
    const next: Partial<Record<HomeWidgetId, number>> = {}
    for (const column of root.querySelectorAll<HTMLElement>('[data-home-column]')) {
      const cardGap = parseFloat(getComputedStyle(column).rowGap) || 0
      const cards = [...column.querySelectorAll<HTMLElement>(':scope > [data-home-widget]')]
      const widgets = cards.map((card) => {
        const list = card.querySelector<HTMLElement>('[data-home-list]')
        const rows = list ? [...list.querySelectorAll<HTMLElement>(':scope > [data-home-row]')] : []
        const gap = list ? parseFloat(getComputedStyle(list).rowGap) || 0 : 0
        return {
          chrome: card.offsetHeight - (list && rows.length ? list.offsetHeight : 0),
          rows: rows.map((row, index) => row.offsetHeight + (index ? gap : 0)),
        }
      })
      const counts = allocateHomeRows(column.clientHeight, cardGap, widgets)
      cards.forEach((card, index) => {
        next[card.dataset.homeWidget as HomeWidgetId] = counts[index]!
      })
    }
    const current = allocation()
    const keys = new Set([...Object.keys(current), ...Object.keys(next)]) as Set<HomeWidgetId>
    if ([...keys].some((key) => current[key] !== next[key])) setAllocation(next)
  }
  let observer: ResizeObserver | undefined
  onCleanup(() => observer?.disconnect())
  createEffect(
    () => {
      // Re-measure when what Home shows changes: data, widgets, layout, Focus, width.
      void [
        props.data,
        props.loading,
        props.pending,
        settings(),
        focusMode(),
        wide(),
        reminders(),
        answered(),
      ]
      return grid()
    },
    (root) => {
      const resizes = (observer ??= new ResizeObserver(() => measure()))
      resizes.disconnect()
      queueMicrotask(() => {
        if (!root) return
        for (const column of root.querySelectorAll('[data-home-column]')) resizes.observe(column)
        measure()
      })
    }
  )

  const visible = (id: HomeWidgetId) => (wide() ? (allocation()[id] ?? DEFAULT_ROWS) : DEFAULT_ROWS)
  /** A header link names its surface, plus how many items Home could not show. */
  /** How many items a widget shows: one per row, except gauges, which pack a row. */
  const shownItems = (id: HomeWidgetId) => {
    if (id !== 'usage') return visible(id)
    return homeUsageShown(settings().usageView, props.data?.usage?.length ?? 0, visible(id))
  }
  const hidden = (id: HomeWidgetId, total: number) =>
    Math.max(0, Math.min(total, MAX_ROWS) - shownItems(id)) + Math.max(0, total - MAX_ROWS)
  let reminderInput: HTMLInputElement | undefined

  // Reminders live on this device and are never waited on.
  const waiting = (id: HomeWidgetId) =>
    id !== 'reminders' && (Boolean(props.loading) || Boolean(props.pending?.includes(id)))
  const widget = (id: HomeWidgetId, drag: WidgetDrag): JSX.Element => {
    switch (id) {
      case 'needs-you':
        return (
          <Widget
            id={id}
            title="Needs you"
            count={pending().length}
            urgent
            hidden={hidden(id, pending().length)}
            opens="Inbox"
            onOpen={() => props.onOpenApp?.('inbox')}
            drag={drag}
            pending={waiting(id)}
          >
            <Show
              when={pending().length}
              fallback={
                <Empty icon={<CircleCheck class="text-success" aria-hidden="true" />}>
                  All clear
                </Empty>
              }
            >
              <RowList items={pending()} visible={visible(id)}>
                {(approval) => {
                  const answer = (choiceId: string) => {
                    setAnswered((all) => ({ ...all, [approval.id]: choiceId }))
                    props.onAnswer?.(approval.id, choiceId)
                  }
                  const yes = () => approval.choices.find((choice) => choice.primary)
                  const no = () => approval.choices.find((choice) => !choice.primary)
                  /** Approve and deny draw as a check and a cross; any other set keeps its words. */
                  const pair = () => approval.choices.length === 2 && yes() && no()
                  return (
                    <div class="flex min-w-0 items-center gap-1">
                      <ListRow
                        as="button"
                        type="button"
                        class="min-w-0 flex-1 text-start"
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
                        trailing={
                          approval.choices.length ? undefined : <ChevronRight aria-hidden="true" />
                        }
                        onClick={() => props.onOpenApproval?.(approval.id)}
                      >
                        <span class="font-medium">{approval.title}</span>
                      </ListRow>
                      <Show
                        when={pair()}
                        fallback={
                          <For each={approval.choices}>
                            {(choice) => (
                              <Button
                                size="xs"
                                variant={choice.primary ? 'default' : 'outline'}
                                onClick={() => answer(choice.id)}
                              >
                                {choice.label}
                              </Button>
                            )}
                          </For>
                        }
                      >
                        <ActionButton
                          variant="default"
                          size="icon-xs"
                          aria-label={yes()!.label}
                          tooltip={yes()!.label}
                          onClick={() => answer(yes()!.id)}
                        >
                          <Check aria-hidden="true" />
                        </ActionButton>
                        <ActionButton
                          variant="outline"
                          size="icon-xs"
                          aria-label={no()!.label}
                          tooltip={no()!.label}
                          onClick={() => answer(no()!.id)}
                        >
                          <X aria-hidden="true" />
                        </ActionButton>
                      </Show>
                    </div>
                  )
                }}
              </RowList>
            </Show>
          </Widget>
        )
      case 'running':
        return (
          <Widget
            id={id}
            title="Running now"
            count={props.data?.running?.length}
            hidden={hidden(id, props.data?.running?.length ?? 0)}
            opens="Sessions"
            onOpen={() => props.onOpenApp?.('sessions')}
            drag={drag}
            pending={waiting(id)}
          >
            <Rows
              rows={props.data?.running}
              visible={visible(id)}
              empty="Nothing running"
              onOpen={(row) => props.onOpenRow?.('running', row)}
            />
          </Widget>
        )
      case 'pull-requests':
        return (
          <Widget
            id={id}
            title="Pull requests"
            count={props.data?.pullRequests?.length}
            hidden={hidden(id, props.data?.pullRequests?.length ?? 0)}
            opens="Source control"
            onOpen={() => props.onOpenApp?.('source-control')}
            drag={drag}
            pending={waiting(id)}
          >
            <Show
              when={!props.data?.pullRequestsDisconnected}
              fallback={
                <div class="flex min-w-0 items-center gap-2">
                  <Empty>Not connected</Empty>
                  <Button
                    class="ms-auto"
                    size="xs"
                    variant="outline"
                    onClick={() => props.onOpenApp?.('source-control')}
                  >
                    Connect
                  </Button>
                </div>
              }
            >
              <Show when={props.data?.pullRequests?.length}>
                <ToneBar
                  rows={props.data!.pullRequests!}
                  label={toneSummary(props.data!.pullRequests!)}
                />
              </Show>
              <Rows
                rows={props.data?.pullRequests}
                visible={visible(id)}
                empty="No open pull requests"
                onOpen={(row) => props.onOpenRow?.('pull-requests', row)}
              />
            </Show>
          </Widget>
        )
      case 'usage':
        return (
          <Widget
            id={id}
            title="Usage left"
            hidden={hidden(id, props.data?.usage?.length ?? 0)}
            opens="Providers"
            onOpen={() => props.onOpenApp?.('providers')}
            drag={drag}
            pending={waiting(id)}
            action={
              <Show when={props.data?.usage?.length}>
                {/* One toggle, like a theme switch: the icon is the view a click turns to. */}
                <span class="flex items-center opacity-0 transition-opacity group-hover/widget:opacity-100 focus-within:opacity-100">
                  <ActionButton
                    variant="ghost"
                    size="icon-xs"
                    aria-label={
                      settings().usageView === 'gauges' ? 'Show as bars' : 'Show as rings'
                    }
                    tooltip={settings().usageView === 'gauges' ? 'Show as bars' : 'Show as rings'}
                    onClick={() =>
                      update({
                        ...settings(),
                        usageView: settings().usageView === 'gauges' ? 'bars' : 'gauges',
                      })
                    }
                  >
                    <Show
                      when={settings().usageView === 'gauges'}
                      fallback={<Gauge aria-hidden="true" />}
                    >
                      <ChartBar aria-hidden="true" />
                    </Show>
                  </ActionButton>
                </span>
              </Show>
            }
          >
            <Show
              when={props.data?.usage}
              fallback={
                <div class="flex min-w-0 items-center gap-2">
                  <Empty>No accounts connected</Empty>
                  <Button
                    class="ms-auto"
                    size="xs"
                    variant="outline"
                    onClick={() => props.onOpenApp?.('providers')}
                  >
                    Connect
                  </Button>
                </div>
              }
            >
              {(usage) => {
                const sections = createMemo(() => homeUsageSections(usage()))
                const hasBoth = () =>
                  sections().subscriptions.length > 0 && sections().apiCredits.length > 0
                const renderGaugeGrid = (rows: readonly (readonly (HomeUsage | undefined)[])[]) => (
                  <RowList items={rows} visible={visible(id)} gap="tight">
                    {(row) => (
                      <div class={cn('grid gap-2', GAUGE_GRID[sections().columns])}>
                        <For each={row}>
                          {(gauge) => (
                            <Show when={gauge} fallback={<span aria-hidden="true" />}>
                              {(item) => (
                                <UsageGauge
                                  usage={item()}
                                  onOpen={() => props.onOpenApp?.('providers')}
                                />
                              )}
                            </Show>
                          )}
                        </For>
                      </div>
                    )}
                  </RowList>
                )
                return (
                  <Show
                    when={settings().usageView === 'gauges'}
                    fallback={
                      <div class="flex flex-col gap-1">
                        <Show when={sections().subscriptions.length > 0}>
                          <RowList
                            items={usage().filter((item) => item.kind !== 'api_credits')}
                            visible={visible(id)}
                            gap="loose"
                          >
                            {UsageBarRow}
                          </RowList>
                        </Show>
                        <Show when={hasBoth()}>
                          <hr class="my-1 border-border/60" />
                        </Show>
                        <Show when={sections().apiCredits.length > 0}>
                          <RowList
                            items={usage().filter((item) => item.kind === 'api_credits')}
                            visible={visible(id)}
                            gap="loose"
                          >
                            {UsageBarRow}
                          </RowList>
                        </Show>
                      </div>
                    }
                  >
                    <div class="flex flex-col gap-1">
                      <Show when={sections().subscriptions.length > 0}>
                        {renderGaugeGrid(sections().subscriptions)}
                      </Show>
                      <Show when={hasBoth()}>
                        <hr class="my-1 border-border/60" />
                      </Show>
                      <Show when={sections().apiCredits.length > 0}>
                        {renderGaugeGrid(sections().apiCredits)}
                      </Show>
                    </div>
                  </Show>
                )
              }}
            </Show>
          </Widget>
        )
      case 'reminders':
        return (
          <Widget
            id={id}
            title="Reminders"
            count={openReminders()}
            hidden={Math.max(0, reminders().length - visible(id))}
            opens="Add a reminder"
            onOpen={() => reminderInput?.focus()}
            drag={drag}
            pending={waiting(id)}
            action={
              <Show when={reminders().length}>
                <DoneRing done={reminders().length - openReminders()} total={reminders().length} />
              </Show>
            }
          >
            <Show when={reminders().length}>
              <RowList items={reminders().toReversed()} visible={visible(id)} gap="tight">
                {(reminder) => (
                  <div class="group/reminder flex h-7 min-w-0 items-center gap-2.5 px-2">
                    <Checkbox
                      class="min-w-0 flex-1 items-center [&>div]:min-w-0"
                      label={<span class="block truncate">{reminder.text}</span>}
                      checked={reminder.done}
                      onChange={(done: boolean) =>
                        setReminders((list) =>
                          list.map((r) => (r.id === reminder.id ? { ...r, done } : r))
                        )
                      }
                    />
                    <Show
                      when={reminder.due ? homeReminderDueLabel(reminder.due, now()) : undefined}
                    >
                      {(due) => (
                        <span
                          title={due().label}
                          class={cn('shrink-0 text-xs text-muted-foreground tabular-nums', {
                            'text-warning': due().overdue && !reminder.done,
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
                        aria-label={`Remove ${reminder.text}`}
                        tooltip="Remove"
                        onClick={() =>
                          setReminders((list) => list.filter((r) => r.id !== reminder.id))
                        }
                      >
                        <X aria-hidden="true" />
                      </ActionButton>
                    </span>
                  </div>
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
                  aria-label="Due"
                  tooltip={
                    draftDue()
                      ? `Due ${homeReminderDueLabel(draftDue()!, now())?.label ?? ''}`
                      : 'Due'
                  }
                >
                  <CalendarClock aria-hidden="true" />
                </PopoverTrigger>
                <PopoverContent class="w-56">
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
                      options={HOME_REMINDER_TIME_OPTIONS}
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
          </Widget>
        )
      case 'recent':
        return (
          <Widget
            id={id}
            title="Recent sessions"
            hidden={hidden(id, props.data?.recent?.length ?? 0)}
            opens="Sessions"
            onOpen={() => props.onOpenApp?.('sessions')}
            drag={drag}
            pending={waiting(id)}
          >
            <Rows
              rows={props.data?.recent}
              visible={visible(id)}
              empty="No recent sessions"
              onOpen={(row) => props.onOpenRow?.('recent', row)}
            />
          </Widget>
        )
      case 'tasks':
        return (
          <Widget
            id={id}
            title="Tasks"
            count={props.data?.tasks?.length}
            hidden={hidden(id, props.data?.tasks?.length ?? 0)}
            opens="Board"
            onOpen={() => props.onOpenApp?.('kanban')}
            drag={drag}
            pending={waiting(id)}
          >
            <Show when={props.data?.tasks?.length}>
              <ToneBar rows={props.data!.tasks!} label={toneSummary(props.data!.tasks!)} />
            </Show>
            <Rows
              rows={props.data?.tasks}
              visible={visible(id)}
              empty="No open tasks"
              onOpen={(row) => props.onOpenRow?.('tasks', row)}
            />
          </Widget>
        )
    }
  }

  return (
    <div
      ref={setHomeRoot}
      class={cn(
        'relative isolate size-full min-h-0 overflow-hidden',
        customColor() ? 'bg-(--home-custom-color)' : colorClass()
      )}
    >
      <Show when={imageSrc()}>
        {(src) => (
          <div aria-hidden="true" class="absolute inset-0 -z-10">
            <img alt="" class="size-full object-cover" src={src()} />
            <div class={cn('absolute inset-0 bg-scrim', DIM_CLASSES[settings().dim])} />
            <div class="absolute inset-0 bg-gradient-to-r from-scrim/70 via-scrim/30 to-transparent" />
          </div>
        )}
      </Show>

      <div class="absolute end-4 top-4 flex items-center gap-1">
        <ActionButton
          variant="ghost"
          size="icon-sm"
          aria-label={focusMode() ? 'Show widgets' : 'Focus'}
          aria-pressed={focusMode() ? 'true' : 'false'}
          tooltip={focusMode() ? 'Show widgets' : 'Focus'}
          onClick={() => setFocusMode((value) => !value)}
        >
          <Show when={focusMode()} fallback={<Eye aria-hidden="true" />}>
            <EyeOff aria-hidden="true" />
          </Show>
        </ActionButton>
        <ActionButton
          variant="ghost"
          size="icon-sm"
          aria-label="Customize Home"
          tooltip="Customize"
          onClick={() => setCustomizing(true)}
        >
          <SlidersHorizontal aria-hidden="true" />
        </ActionButton>
      </div>

      {/* Wider on wide windows and with a larger UI font, so the widgets get room instead of
          truncating; the art keeps the rest. */}
      <div
        data-home-page
        class="flex h-full flex-col overflow-y-auto ps-14 pe-6 pt-6 pb-6 min-[900px]:overflow-hidden"
      >
        {/* On a scene the header sits on the widgets' frosted card, a little more opaque, so the
            clock, greeting and focus read over any art, light or dark. */}
        <header
          data-home-header
          class={cn(
            'flex min-w-0 flex-col gap-3 min-[900px]:flex-row min-[900px]:items-center min-[900px]:gap-0',
            {
              'rounded-2xl border border-foreground/10 bg-card/85 px-5 py-4 text-card-foreground shadow-lg backdrop-blur-xl backdrop-saturate-150':
                onScene(),
            }
          )}
        >
          <Show when={settings().clock !== 'off'}>
            <p class="shrink-0 text-7xl leading-none font-light tracking-tight tabular-nums min-[900px]:pe-7">
              {formatHomeClock(now(), settings().clock)}
            </p>
          </Show>
          <div
            class={cn('flex min-w-0 flex-1 flex-col gap-2', {
              'min-[900px]:border-s min-[900px]:border-foreground/20 min-[900px]:ps-7':
                settings().clock !== 'off',
            })}
          >
            <Show when={settings().greeting}>
              <h1 class="truncate text-lg font-medium">
                {homeGreeting(now())}
                {props.userName ? `, ${props.userName}` : ''}
              </h1>
            </Show>
            <Show when={settings().focus}>
              <div class="flex h-9 min-w-0 items-center gap-3">
                <Label for={focusSet() ? undefined : 'home-focus'} class="shrink-0">
                  Today’s focus
                </Label>
                <Show
                  when={focusSet()}
                  fallback={
                    <Input
                      ref={(element: HTMLInputElement) => {
                        focusInput = element
                      }}
                      id="home-focus"
                      class="min-w-0 flex-1"
                      placeholder="One thing for today"
                      enterkeyhint="done"
                      value={focusText()}
                      onInput={(event: InputEvent & { currentTarget: HTMLInputElement }) => {
                        setEditingFocus(true)
                        setFocusText(event.currentTarget.value)
                        save(today(), event.currentTarget.value)
                      }}
                      onKeyDown={(event: KeyboardEvent) => {
                        if (event.key === 'Enter' && !event.isComposing) {
                          event.preventDefault()
                          commitFocus()
                        }
                      }}
                      onBlur={() => {
                        if (focusText().trim()) commitFocus()
                      }}
                    />
                  }
                >
                  <span
                    data-home-focus
                    class="group/focus flex min-w-0 flex-1 items-center gap-1 transition-all duration-300 ease-out motion-reduce:transition-none starting:scale-95 starting:opacity-0"
                  >
                    {/* The accent, drawn 30% toward the card text: AA (4.5:1) on the header's card
                        for every accent in both themes, whatever the scene behind it. */}
                    <span
                      data-home-focus-text
                      class="min-w-0 truncate text-lg font-semibold"
                      title={focusText()}
                    >
                      {focusText()}
                    </span>
                    <span class="flex shrink-0 items-center opacity-60 transition-opacity group-hover/focus:opacity-100 focus-within:opacity-100">
                      <ActionButton
                        variant="ghost"
                        size="icon-xs"
                        aria-label="Edit focus"
                        tooltip="Edit"
                        onClick={editFocus}
                      >
                        <Pencil aria-hidden="true" />
                      </ActionButton>
                      <ActionButton
                        variant="ghost"
                        size="icon-xs"
                        aria-label="Clear focus"
                        tooltip="Clear"
                        onClick={clearFocus}
                      >
                        <X aria-hidden="true" />
                      </ActionButton>
                    </span>
                  </span>
                </Show>
              </div>
            </Show>
          </div>
        </header>

        <Show
          when={!focusMode()}
          fallback={<p class="mt-6 text-sm opacity-80">Approvals still notify you.</p>}
        >
          <div
            ref={setGrid}
            data-home-grid
            class={cn(
              'mt-5 grid shrink-0 grid-cols-1 gap-3.5 min-[900px]:min-h-0 min-[900px]:flex-1 min-[900px]:shrink',
              {
                'min-[900px]:grid-cols-2': columns().length > 1,
              }
            )}
          >
            <For each={columns()}>
              {(column) => (
                <div
                  data-home-column
                  class="flex min-w-0 flex-col gap-3.5 min-[900px]:h-full min-[900px]:min-h-0 min-[900px]:overflow-hidden"
                  onDragOver={(event) => {
                    if (!dragging()) return
                    event.preventDefault()
                    setDropAt(undefined)
                  }}
                  onDrop={(event) => {
                    const moving = dragging()
                    if (!moving) return
                    event.preventDefault()
                    setLayout(moveHomeWidget(settings().layout, moving, column.index))
                    endDrag()
                  }}
                >
                  <For each={column.ids}>{(id) => widget(id, dragFor(id, column.index))}</For>
                </div>
              )}
            </For>
          </div>
        </Show>
        <p class="sr-only" role="status" aria-live="polite">
          {announcement()}
        </p>
      </div>

      <Show when={customizing()}>
        <Loading>
          <HomeCustomizeSheet
            open={customizing()}
            onOpenChange={setCustomizing}
            settings={settings()}
            theme={theme()}
            onChange={update}
            hasUpload={Boolean(uploadUrl())}
            uploadUrl={uploadUrl()}
            onUploaded={() => void loadUpload()}
          />
        </Loading>
      </Show>
    </div>
  )
}
