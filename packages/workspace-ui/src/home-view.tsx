import { exclusiveSideSheet } from '@adea-ai/app-ui/lib/side-sheet'
import { matchShortcut } from '@adea-ai/dev-view/shortcuts'
import { cn } from '@adea-ai/app-ui/lib/utils'
import {
  AppWidgetFrameProvider,
  type AppWidgetFrame,
  type AppWidgetHeader,
} from '@adea-ai/app-sdk/shell'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { DotBadge } from '@adea-ai/ui/components/ui/badge'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Label } from '@adea-ai/ui/components/ui/label'
import { Eye, EyeOff, GripVertical, Pencil, SlidersHorizontal, X } from '@lucide/solid'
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
  type Accessor,
} from 'solid-js'
import { Dynamic } from '@solidjs/web'
import {
  formatHomeClock,
  homeGreeting,
  homeLayoutFor,
  homeWidgetShown,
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
import {
  HomeSettingsProvider,
  useNow,
  WidgetPlaceholder,
  type HomeWidgetEntry,
} from './home-widget-kit'
import { readHomeUpload } from './home-upload-store'
import { allocateHomeRows } from './home-allocate'

export type {
  HomeApproval,
  HomeData,
  HomeDestination,
  HomeRow,
  HomeTone,
  HomeUsage,
  HomeWidgetEntry,
} from './home-widget-kit'

const HomeCustomizeSheet = lazy(() =>
  import('./home-customize').then((module) => ({ default: module.HomeCustomizeSheet }))
)

export type HomeViewProps = {
  /** The widgets Home offers (the apps' `widgets`), in the order Customize lists new ones. */
  widgets: readonly HomeWidgetEntry[]
  userName?: string
}

const storage = () => (typeof window === 'undefined' ? undefined : window.localStorage)
const FOCUS_KEY = 'adea:home-focus:v1'
/** Today's focus belongs to today: each local day starts empty. */
const focusKey = (now: Date) =>
  `${FOCUS_KEY}:${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`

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

/** Rows per widget before Home has measured, and always on narrow windows. */
const DEFAULT_ROWS = 3

const MOVE_HINT = 'Drag to move, or press Alt with an arrow key.'

/**
 * One widget's card: its icon and title, what its body says in the header (a count, the items it
 * had no room for, an action), the drag handle, and the body. While the body says its data is on
 * its way, the card draws placeholder rows and keeps the body mounted out of sight, so its title
 * still opens its view.
 */
function WidgetCard(props: { entry: HomeWidgetEntry; rows: Accessor<number>; drag: WidgetDrag }) {
  // `ownedWrite`: the body sets its header while it renders (`useWidgetFrame().header(...)` in
  // the component body), which is inside the card's owned scope.
  const [header, setHeader] = createSignal<Accessor<AppWidgetHeader> | undefined>(undefined, {
    ownedWrite: true,
  })
  // One read per change, so an `action` the body builds is made once, not once per header part.
  const current = createMemo((): AppWidgetHeader => header()?.() ?? {})
  const frame: AppWidgetFrame = {
    rows: () => props.rows(),
    header: (next) => setHeader(() => next),
  }
  const heading = () => (
    <span class="flex min-w-0 items-center gap-2">
      <span class="flex size-6 shrink-0 items-center justify-center rounded-lg bg-primary/15 text-primary [&_svg]:size-3.5">
        <Dynamic component={props.entry.icon} aria-hidden="true" />
      </span>
      <span class="truncate text-sm font-semibold">{props.entry.title}</span>
    </span>
  )
  return (
    <section
      aria-label={props.entry.title}
      data-home-widget={props.entry.id}
      aria-busy={current().pending ? 'true' : undefined}
      class={cn(
        'group/widget flex min-h-0 min-w-0 shrink-0 flex-col gap-1 overflow-hidden rounded-2xl border border-foreground/10 bg-card/60 px-2.5 pt-2.5 pb-2 text-card-foreground shadow-lg backdrop-blur-xl backdrop-saturate-150 transition-opacity',
        {
          'opacity-60': props.drag.dragging,
          'border-t-2 border-t-primary': props.drag.drop === 'before',
          'border-b-2 border-b-primary': props.drag.drop === 'after',
        }
      )}
      onDragOver={(event) => props.drag.onDragOver(event)}
      onDrop={(event) => props.drag.onDrop(event)}
    >
      <header
        class={cn('flex min-h-7 min-w-0 items-center gap-1.5 rounded-sm', {
          'cursor-grab active:cursor-grabbing': props.drag.draggable,
        })}
        draggable={props.drag.draggable ? 'true' : 'false'}
        onDragStart={(event) => props.drag.onDragStart(event)}
        onDragEnd={() => props.drag.onDragEnd()}
      >
        <h2 class="flex min-w-0 flex-1">
          <Show
            when={current().onOpen}
            fallback={<span class="flex min-w-0 px-1">{heading()}</span>}
          >
            <ActionButton
              variant="ghost"
              size="sm"
              class="min-w-0 justify-start"
              tooltip={current().opens}
              onClick={() => current().onOpen?.()}
            >
              {heading()}
            </ActionButton>
          </Show>
        </h2>
        <span class="flex items-center">{current().pending ? undefined : current().action}</span>
        <Show when={!current().pending && current().hidden}>
          <span class="text-xs text-muted-foreground tabular-nums">+{current().hidden}</span>
        </Show>
        <Show when={!current().pending && current().count}>
          <span class="inline-flex items-center gap-1.5 px-1">
            <Show when={current().urgent}>
              <DotBadge />
            </Show>
            <span class="text-sm font-semibold tabular-nums">{current().count}</span>
          </span>
        </Show>
        <span class="opacity-0 transition-opacity group-hover/widget:opacity-100 focus-within:opacity-100">
          <ActionButton
            variant="ghost"
            size="icon-xs"
            aria-label={`Move ${props.entry.title}`}
            aria-description={MOVE_HINT}
            tooltip={MOVE_HINT}
            onKeyDown={(event: KeyboardEvent) => props.drag.onKeyDown(event)}
          >
            <GripVertical aria-hidden="true" />
          </ActionButton>
        </span>
      </header>
      <Show when={current().pending}>
        <WidgetPlaceholder />
      </Show>
      <div class={current().pending ? 'hidden' : 'contents'}>
        <AppWidgetFrameProvider frame={frame}>{props.entry.body()}</AppWidgetFrameProvider>
      </div>
    </section>
  )
}

/**
 * Home: a full-bleed looping background with a dark veil on the left, and the
 * day's essentials laid over it (clock, greeting, focus, and a two-column grid
 * of widgets) kept to the left so the scene shows on the right. The widgets are the apps' own
 * (`AppWidget`): Home lays out their cards and each body draws its content.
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
  const [uploadUrl, setUploadUrl] = createSignal<string>()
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
  const entry = (id: HomeWidgetId) => props.widgets.find((widget) => widget.id === id)
  const titleOf = (id: HomeWidgetId) => entry(id)?.title ?? id
  const shown = (id: HomeWidgetId) => {
    const widget = entry(id)
    return widget !== undefined && homeWidgetShown(settings(), widget)
  }
  /** Home's layout of the widgets it offers now. */
  const placed = createMemo(() => homeLayoutFor(settings().layout, props.widgets))
  /** Shown widgets per layout column, keeping each column's index; empty columns drop out. */
  const columns = createMemo(() =>
    placed()
      .map((ids, index) => ({ index: index as 0 | 1, ids: ids.filter(shown) }))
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
      const ids = placed()[column].filter((candidate) => candidate !== moving)
      const before = dropSide(event) === 'before' ? id : ids[ids.indexOf(id) + 1]
      setLayout(moveHomeWidget(placed(), moving, column, before))
      endDrag()
    },
    onKeyDown: (event) => {
      const direction = (['up', 'down', 'left', 'right'] as const).find((candidate) =>
        matchShortcut(event, `focus.home-widget-move-${candidate}`)
      )
      if (!direction) return
      event.preventDefault()
      const next = stepHomeWidget(placed(), id, direction, shown, singleColumn())
      if (next === placed()) return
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
  // Re-measure when the columns change size or what a card shows changes (its data, its rows):
  // a measure only flips rows in and out of sight, so it settles after one more pass.
  createEffect(
    () => ({ root: grid(), wide: wide() }),
    ({ root }) => {
      if (!root) return
      const resizes = new ResizeObserver(() => measure())
      const observe = () => {
        resizes.disconnect()
        for (const column of root.querySelectorAll('[data-home-column]')) resizes.observe(column)
        measure()
      }
      let queued = false
      const changes = new MutationObserver(() => {
        if (queued) return
        queued = true
        queueMicrotask(() => {
          queued = false
          observe()
        })
      })
      changes.observe(root, { childList: true, subtree: true, characterData: true })
      queueMicrotask(observe)
      return () => {
        resizes.disconnect()
        changes.disconnect()
      }
    }
  )

  const visible = (id: HomeWidgetId) => (wide() ? (allocation()[id] ?? DEFAULT_ROWS) : DEFAULT_ROWS)

  return (
    <HomeSettingsProvider value={{ settings, update }}>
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
                      setLayout(moveHomeWidget(placed(), moving, column.index))
                      endDrag()
                    }}
                  >
                    <For each={column.ids}>
                      {(id) => (
                        <Show when={entry(id)} keyed>
                          {(widget) => (
                            <WidgetCard
                              entry={widget}
                              rows={() => visible(id)}
                              drag={dragFor(id, column.index)}
                            />
                          )}
                        </Show>
                      )}
                    </For>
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
              widgets={props.widgets}
              theme={theme()}
              onChange={update}
              hasUpload={Boolean(uploadUrl())}
              uploadUrl={uploadUrl()}
              onUploaded={() => void loadUpload()}
            />
          </Loading>
        </Show>
      </div>
    </HomeSettingsProvider>
  )
}
