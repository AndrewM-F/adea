import { cn } from '@adea-ai/app-ui/lib/utils'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { ListRow } from '@adea-ai/ui/components/composites/list-row'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Label } from '@adea-ai/ui/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@adea-ai/ui/components/ui/popover'
import { Progress } from '@adea-ai/ui/components/ui/progress'
import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'
import {
  CalendarClock,
  ChartBar,
  Eye,
  EyeOff,
  Gauge,
  GripVertical,
  SlidersHorizontal,
  X,
} from 'lucide-solid'
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  lazy,
  on,
  onCleanup,
  onMount,
  Show,
  Suspense,
  type JSX,
} from 'solid-js'
import {
  formatHomeClock,
  homeGaugeColumns,
  homeGaugeArc,
  homeGaugeLabel,
  homeGaugeRows,
  homeUsageShown,
  HOME_WIDGETS,
  homeGreeting,
  homeReminderDue,
  homeReminderDueLabel,
  moveHomeWidget,
  stepHomeWidget,
  readHomeSettings,
  resolveHomeBackground,
  writeHomeSettings,
  type HomeLayout,
  type HomeSettingsV1,
  type HomeWidgetId,
} from './home-settings'
import { readHomeUpload } from './home-upload-store'
import { allocateHomeRows } from './home-allocate'

const HomeCustomizeSheet = lazy(() =>
  import('./home-customize').then((module) => ({ default: module.HomeCustomizeSheet }))
)

/** One pending ask from an agent: a decision, a permission or a question. */
export type HomeApproval = Readonly<{
  id: string
  who: string
  title: string
  detail?: string
  choices: readonly Readonly<{ id: string; label: string; primary?: boolean }>[]
}>

export type HomeRow = Readonly<{ id: string; title: string; detail?: string; status?: string }>

export type HomeUsage = Readonly<{
  id: string
  label: string
  percentLeft: number
  resets?: string
}>

/**
 * What Home shows. A host fills what it knows; a missing list draws that
 * widget's empty state, and `usage: undefined` draws its "Set up" state.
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
export type HomeDestination = 'inbox' | 'sessions' | 'source-control' | 'usage' | 'kanban'

export type HomeViewProps = {
  data?: HomeData
  loading?: boolean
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
  onMount(() => {
    const observer = new MutationObserver(() => setTheme(documentTheme()))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    onCleanup(() => observer.disconnect())
  })
  return theme
}

function useNow() {
  const [now, setNow] = createSignal(new Date())
  onMount(() => {
    const timer = setInterval(() => setNow(new Date()), 15_000)
    onCleanup(() => clearInterval(timer))
  })
  return now
}

/** Wide windows lay Home out in two columns; drag and drop only works there. */
function useWide() {
  const query = '(min-width: 900px)'
  const [wide, setWide] = createSignal(
    typeof matchMedia === 'undefined' ? true : matchMedia(query).matches
  )
  onMount(() => {
    if (typeof matchMedia === 'undefined') return
    const list = matchMedia(query)
    const change = () => setWide(list.matches)
    list.addEventListener('change', change)
    window.addEventListener('resize', change)
    onCleanup(() => {
      list.removeEventListener('change', change)
      window.removeEventListener('resize', change)
    })
  })
  return wide
}

const launchSeed = Math.floor(Math.random() * 1_000_000)

const GAUGE_GRID = { 2: 'grid-cols-2', 3: 'grid-cols-3', 4: 'grid-cols-4' } as const

/**
 * One subscription as a semicircle: the track, the arc filled to what is left,
 * the percentage under the arc's opening and the short name below.
 */
function UsageGauge(props: { usage: HomeUsage }) {
  const value = () => Math.round(Math.max(0, Math.min(100, props.usage.percentLeft)))
  return (
    <div
      role="meter"
      aria-label={`${props.usage.label} left`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value()}
      aria-valuetext={`${value()}% left`}
      title={[props.usage.label, props.usage.resets].filter(Boolean).join(' · ')}
      class="flex min-w-0 flex-col items-center"
    >
      <svg viewBox="0 0 100 56" class="w-full max-w-28" aria-hidden="true">
        <path
          d="M 8 50 A 42 42 0 0 1 92 50"
          fill="none"
          stroke-width="8"
          stroke-linecap="round"
          class="stroke-muted"
        />
        <path
          d="M 8 50 A 42 42 0 0 1 92 50"
          fill="none"
          stroke-width="8"
          stroke-linecap="round"
          pathLength="100"
          stroke-dasharray={`${homeGaugeArc(props.usage.percentLeft)} 100`}
          class={cn('stroke-primary', { invisible: value() === 0 })}
        />
        <text
          x="50"
          y="50"
          text-anchor="middle"
          class="fill-current text-xl font-medium tabular-nums"
        >
          {value()}%
        </text>
      </svg>
      <span class="w-full truncate text-center text-xs text-muted-foreground">
        {homeGaugeLabel(props.usage.label)}
      </span>
    </div>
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
  action?: JSX.Element
  drag?: WidgetDrag
  children: JSX.Element
}) {
  return (
    <section
      aria-label={props.title}
      data-home-widget={props.id}
      class={cn(
        'flex min-h-0 min-w-0 shrink-0 flex-col gap-2 overflow-hidden rounded-xl border border-border bg-card/80 px-3.5 pt-3 pb-2 text-card-foreground backdrop-blur-md transition-opacity',
        {
          'opacity-60 shadow-lg': props.drag?.dragging,
          'border-t-2 border-t-primary': props.drag?.drop === 'before',
          'border-b-2 border-b-primary': props.drag?.drop === 'after',
        }
      )}
      onDragOver={(event) => props.drag?.onDragOver(event)}
      onDrop={(event) => props.drag?.onDrop(event)}
    >
      <header
        class={cn('flex min-h-6 min-w-0 items-center gap-2 rounded-sm', {
          'cursor-grab active:cursor-grabbing': props.drag?.draggable,
        })}
        draggable={props.drag?.draggable}
        onDragStart={(event) => props.drag?.onDragStart(event)}
        onDragEnd={() => props.drag?.onDragEnd()}
      >
        <Show when={props.drag}>
          {(drag) => (
            <ActionButton
              variant="ghost"
              size="icon-2xs"
              aria-label={`Move ${props.title}`}
              aria-description={MOVE_HINT}
              tooltip={MOVE_HINT}
              onKeyDown={(event: KeyboardEvent) => drag().onKeyDown(event)}
            >
              <GripVertical aria-hidden="true" />
            </ActionButton>
          )}
        </Show>
        <h2 class="truncate text-sm font-medium">{props.title}</h2>
        <Show when={props.count}>
          <Badge>{props.count}</Badge>
        </Show>
        <span class="ms-auto flex items-center">{props.action}</span>
      </header>
      {props.children}
    </section>
  )
}

function Empty(props: { children: JSX.Element }) {
  return <p class="truncate py-1 text-sm text-muted-foreground">{props.children}</p>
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
  return (
    <div
      data-home-list
      class={cn('relative flex min-w-0 flex-col', {
        'gap-1': props.gap === 'tight',
        'gap-2': props.gap === 'loose',
      })}
    >
      <For each={props.items.slice(0, MAX_ROWS)}>
        {(item, index) => (
          <div
            data-home-row
            class={cn('flex min-w-0 flex-col', {
              'invisible absolute inset-x-0 top-0': index() >= props.visible,
            })}
            aria-hidden={index() >= props.visible || undefined}
          >
            {props.children(item)}
          </div>
        )}
      </For>
    </div>
  )
}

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
            description={row.detail}
            truncateDescription
            stackTrailing={false}
            trailing={
              row.status ? (
                <span class="text-xs text-muted-foreground">{row.status}</span>
              ) : undefined
            }
            onClick={() => props.onOpen?.(row.id)}
          >
            {row.title}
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
  const [focusMode, setFocusMode] = createSignal(false)
  const [reminders, setReminders] = createSignal<Reminder[]>(
    readReminders(remindersKey(props.storageScope))
  )
  const [draft, setDraft] = createSignal('')
  const [uploadUrl, setUploadUrl] = createSignal<string>()
  const [answered, setAnswered] = createSignal<Record<string, string>>({})
  const theme = useDocumentTheme()
  const now = useNow()
  const today = createMemo(() => focusKey(now()))
  const [focusText, setFocusText] = createSignal(storage()?.getItem(today()) ?? '')
  // A new day clears the field: each day's focus is stored under that day.
  createEffect(on(today, (key) => setFocusText(storage()?.getItem(key) ?? ''), { defer: true }))

  const loadUpload = async () => {
    const blob = await readHomeUpload()
    setUploadUrl((previous) => {
      if (previous) URL.revokeObjectURL(previous)
      return blob ? URL.createObjectURL(blob) : undefined
    })
  }
  onMount(() => void loadUpload())
  onCleanup(() => {
    const url = uploadUrl()
    if (url) URL.revokeObjectURL(url)
  })
  // A workspace switch reads that workspace's reminders; edits save to the current one.
  let remindersScope = props.storageScope
  createEffect(() => {
    const scope = props.storageScope
    if (scope === remindersScope) return
    remindersScope = scope
    setReminders(readReminders(remindersKey(scope)))
  })
  createEffect(() => save(remindersKey(remindersScope), JSON.stringify(reminders())))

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
  const onScene = () => background().kind !== 'color'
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
      if (!event.altKey) return
      const direction = (
        { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' } as const
      )[event.key as 'ArrowUp']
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
  onMount(() => {
    const observer = new ResizeObserver(() => measure())
    createEffect(() => {
      // Re-measure when what Home shows changes: data, widgets, layout, Focus, width.
      void [props.data, props.loading, settings(), focusMode(), wide(), reminders(), answered()]
      observer.disconnect()
      const root = grid()
      queueMicrotask(() => {
        if (!root) return
        for (const column of root.querySelectorAll('[data-home-column]')) observer.observe(column)
        measure()
      })
    })
    onCleanup(() => observer.disconnect())
  })

  const visible = (id: HomeWidgetId) => (wide() ? (allocation()[id] ?? DEFAULT_ROWS) : DEFAULT_ROWS)
  /** A header link names its surface, plus how many items Home could not show. */
  /** How many items a widget shows: one per row, except gauges, which pack a row. */
  const shownItems = (id: HomeWidgetId) => {
    if (id !== 'usage') return visible(id)
    return homeUsageShown(settings().usageView, props.data?.usage?.length ?? 0, visible(id))
  }
  const link = (label: string, id: HomeWidgetId, total: number, open: () => void) => {
    const hidden =
      Math.max(0, Math.min(total, MAX_ROWS) - shownItems(id)) + Math.max(0, total - MAX_ROWS)
    return (
      <Button variant="ghost" size="2xs" onClick={open}>
        {hidden ? `${label} +${hidden}` : label}
      </Button>
    )
  }

  const widget = (id: HomeWidgetId, drag: WidgetDrag): JSX.Element => {
    switch (id) {
      case 'needs-you':
        return (
          <Widget
            id={id}
            title="Needs you"
            count={pending().length}
            drag={drag}
            action={link('Inbox', id, pending().length, () => props.onOpenApp?.('inbox'))}
          >
            <Show when={pending().length} fallback={<Empty>All clear</Empty>}>
              <RowList items={pending()} visible={visible(id)} gap="loose">
                {(approval) => (
                  <div class="flex min-w-0 flex-col gap-1">
                    <ListRow
                      as="button"
                      type="button"
                      class="text-start"
                      dense
                      description={approval.detail}
                      truncateDescription
                      stackTrailing={false}
                      trailing={<span class="text-xs text-muted-foreground">{approval.who}</span>}
                      onClick={() => props.onOpenApproval?.(approval.id)}
                    >
                      {approval.title}
                    </ListRow>
                    <Show when={approval.choices.length}>
                      <div class="flex flex-wrap gap-1.5">
                        <For each={approval.choices}>
                          {(choice) => (
                            <Button
                              size="xs"
                              variant={choice.primary ? 'default' : 'outline'}
                              onClick={() => {
                                setAnswered((all) => ({ ...all, [approval.id]: choice.id }))
                                props.onAnswer?.(approval.id, choice.id)
                              }}
                            >
                              {choice.label}
                            </Button>
                          )}
                        </For>
                      </div>
                    </Show>
                  </div>
                )}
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
            drag={drag}
            action={link('Sessions', id, props.data?.running?.length ?? 0, () =>
              props.onOpenApp?.('sessions')
            )}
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
            drag={drag}
            action={link('All', id, props.data?.pullRequests?.length ?? 0, () =>
              props.onOpenApp?.('source-control')
            )}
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
            drag={drag}
            action={
              <span class="flex items-center gap-0.5">
                <Show when={props.data?.usage?.length}>
                  <ActionButton
                    variant="ghost"
                    size="icon-2xs"
                    aria-label="Bars"
                    aria-pressed={settings().usageView === 'bars'}
                    tooltip="Bars"
                    onClick={() => update({ ...settings(), usageView: 'bars' })}
                  >
                    <ChartBar aria-hidden="true" />
                  </ActionButton>
                  <ActionButton
                    variant="ghost"
                    size="icon-2xs"
                    aria-label="Gauges"
                    aria-pressed={settings().usageView === 'gauges'}
                    tooltip="Gauges"
                    onClick={() => update({ ...settings(), usageView: 'gauges' })}
                  >
                    <Gauge aria-hidden="true" />
                  </ActionButton>
                </Show>
                {link('Usage', id, props.data?.usage?.length ?? 0, () =>
                  props.onOpenApp?.('usage')
                )}
              </span>
            }
          >
            <Show
              when={props.data?.usage}
              fallback={
                <div class="flex min-w-0 items-center gap-2">
                  <Empty>Not set up</Empty>
                  <Button
                    class="ms-auto"
                    size="xs"
                    variant="outline"
                    onClick={() => props.onOpenApp?.('usage')}
                  >
                    Set up
                  </Button>
                </div>
              }
            >
              {(usage) => (
                <Show
                  when={settings().usageView === 'gauges'}
                  fallback={
                    <RowList items={usage()} visible={visible(id)} gap="loose">
                      {(row) => (
                        <div class="flex min-w-0 flex-col gap-1 pb-1" title={row.resets}>
                          <span class="flex min-w-0 items-baseline gap-2 text-sm">
                            <span class="truncate">{row.label}</span>
                            <span class="ms-auto tabular-nums">{Math.round(row.percentLeft)}%</span>
                          </span>
                          <Progress
                            aria-label={`${row.label} left`}
                            hideValue
                            value={Math.max(0, Math.min(100, row.percentLeft))}
                          />
                        </div>
                      )}
                    </RowList>
                  }
                >
                  <RowList items={homeGaugeRows(usage())} visible={visible(id)} gap="loose">
                    {(row) => (
                      <div
                        class={cn('grid gap-3 pb-1', GAUGE_GRID[homeGaugeColumns(usage().length)])}
                      >
                        <For each={row}>{(gauge) => <UsageGauge usage={gauge} />}</For>
                      </div>
                    )}
                  </RowList>
                </Show>
              )}
            </Show>
          </Widget>
        )
      case 'reminders':
        return (
          <Widget
            id={id}
            title="Reminders"
            count={openReminders()}
            drag={drag}
            action={
              <Show when={reminders().length > visible(id)}>
                <span class="text-xs text-muted-foreground">
                  +{reminders().length - visible(id)}
                </span>
              </Show>
            }
          >
            <Show when={reminders().length}>
              <RowList items={reminders().toReversed()} visible={visible(id)} gap="tight">
                {(reminder) => (
                  <div class="flex min-w-0 items-center gap-2">
                    <Checkbox
                      class="min-w-0 flex-1"
                      label={reminder.text}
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
                          class={cn('shrink-0 text-xs text-muted-foreground tabular-nums', {
                            'text-warning': due().overdue && !reminder.done,
                          })}
                        >
                          {due().label}
                        </span>
                      )}
                    </Show>
                    <ActionButton
                      variant="ghost"
                      size="icon-2xs"
                      aria-label={`Remove ${reminder.text}`}
                      tooltip="Remove"
                      onClick={() =>
                        setReminders((list) => list.filter((r) => r.id !== reminder.id))
                      }
                    >
                      <X aria-hidden="true" />
                    </ActionButton>
                  </div>
                )}
              </RowList>
            </Show>
            <form
              class="flex min-w-0 items-center gap-1"
              onSubmit={(event) => {
                event.preventDefault()
                addReminder()
              }}
            >
              <Input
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
                    <Input
                      type="datetime-local"
                      aria-label="Pick date and time"
                      onChange={(event: Event & { currentTarget: HTMLInputElement }) => {
                        const picked = new Date(event.currentTarget.value)
                        if (!Number.isNaN(picked.getTime())) setDraftDue(picked.toISOString())
                      }}
                    />
                  </div>
                </PopoverContent>
              </Popover>
            </form>
          </Widget>
        )
      case 'recent':
        return (
          <Widget id={id} title="Recent sessions" drag={drag}>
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
            drag={drag}
            action={link('Board', id, props.data?.tasks?.length ?? 0, () =>
              props.onOpenApp?.('kanban')
            )}
          >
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
    <div class={cn('relative isolate size-full min-h-0 overflow-hidden', colorClass())}>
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
          aria-pressed={focusMode()}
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

      <div class="flex h-full max-w-3xl flex-col overflow-y-auto ps-14 pe-6 pt-6 pb-6 min-[900px]:overflow-hidden">
        <header
          class={cn(
            'flex min-w-0 flex-col gap-3 min-[900px]:flex-row min-[900px]:items-center min-[900px]:gap-0',
            { 'text-scrim-foreground': onScene() }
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
              <div class="flex min-w-0 items-center gap-3">
                <Label for="home-focus" class="shrink-0">
                  Today’s focus
                </Label>
                <Input
                  id="home-focus"
                  class="min-w-0 flex-1"
                  placeholder="One thing for today"
                  value={focusText()}
                  onInput={(event: InputEvent & { currentTarget: HTMLInputElement }) => {
                    setFocusText(event.currentTarget.value)
                    save(today(), event.currentTarget.value)
                  }}
                />
              </div>
            </Show>
          </div>
        </header>

        <Show
          when={!focusMode()}
          fallback={<p class="mt-6 text-sm opacity-80">Approvals still notify you.</p>}
        >
          <Show
            when={!props.loading}
            fallback={
              <div
                class="mt-5 grid shrink-0 grid-cols-1 gap-4 min-[900px]:max-h-160 min-[900px]:min-h-0 min-[900px]:flex-1 min-[900px]:shrink min-[900px]:grid-cols-2"
                aria-busy="true"
              >
                <For each={[0, 1]}>
                  {() => (
                    <div class="flex flex-col gap-4">
                      <Skeleton class="h-40" />
                      <Skeleton class="h-28" />
                    </div>
                  )}
                </For>
              </div>
            }
          >
            <div
              ref={setGrid}
              class={cn(
                'mt-5 grid shrink-0 grid-cols-1 gap-4 min-[900px]:max-h-160 min-[900px]:min-h-0 min-[900px]:flex-1 min-[900px]:shrink',
                {
                  'min-[900px]:grid-cols-2': columns().length > 1,
                }
              )}
            >
              <For each={columns()}>
                {(column) => (
                  <div
                    data-home-column
                    class="flex min-w-0 flex-col gap-4 min-[900px]:h-full min-[900px]:min-h-0 min-[900px]:overflow-hidden"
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
        </Show>
        <p class="sr-only" role="status" aria-live="polite">
          {announcement()}
        </p>
      </div>

      <Show when={customizing()}>
        <Suspense>
          <HomeCustomizeSheet
            open={customizing()}
            onOpenChange={setCustomizing}
            settings={settings()}
            theme={theme()}
            onChange={update}
            hasUpload={Boolean(uploadUrl())}
            onUploaded={() => void loadUpload()}
          />
        </Suspense>
      </Show>
    </div>
  )
}
