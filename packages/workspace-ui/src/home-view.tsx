import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { exclusiveSideSheet } from '@adea-ai/app-ui/lib/side-sheet'
import { shortcutAria } from '@adea-ai/dev-view/shortcut-tooltip'
import { matchShortcut } from '@adea-ai/dev-view/shortcuts'
import { browserStorage } from '@adea-ai/state/persisted-storage'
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
  flush,
  For,
  Loading,
  onCleanup,
  onSettled,
  Show,
  untrack,
  type Accessor,
} from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import { Dynamic, type JSX } from '@solidjs/web'
import {
  balanceHomeLayout,
  formatHomeClock,
  HOME_COLORS,
  HOME_SETTINGS_STORAGE_KEY,
  homeColumnCount,
  homeDisplayColumns,
  homeLayoutColumns,
  homeGreeting,
  homeWidgetShown,
  isDarkHomeColor,
  moveHomeWidget,
  placeHomeWidgets,
  stepHomeWidget,
  mergeHomeSettings,
  readHomeSettings,
  resolveHomeBackground,
  writeHomeSettings,
  type HomeColumns,
  type HomeSettingsV1,
  type HomeWidgetId,
} from './home-settings'
import { storeHome } from './home-storage'
import {
  HomeSettingsProvider,
  useNow,
  WidgetPlaceholder,
  type HomeWidgetEntry,
} from './home-widget-kit'
import { homeCatalog } from './home-catalog'
import { accountStorageClaimed } from './account-storage'
import { onHomeUploadChanged, readHomeUpload } from './home-upload-store'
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
  /** What still has to be set up, below the widgets; draws nothing when there is nothing to do. */
  setup?: () => JSX.Element
}

const storage = browserStorage
const FOCUS_KEY = 'adea:home-focus:v1'
/** Written after the uploaded image was replaced or removed, so Home in another window reads it again. */
const UPLOAD_CHANGED_KEY = 'adea:home-upload-changed:v1'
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

/** The focus stored under `day` (a `focusKey`); none where storage is blocked. */
function readFocus(day: string): string {
  try {
    return storage()?.getItem(day) ?? ''
  } catch {
    return ''
  }
}

/** Saves the focus under the day it is now, which Home's last tick can be behind after a sleep. */
const saveFocus = (value: string) =>
  storeHome(() => storage()?.setItem(focusKey(new Date()), value))

/** Deletes the focuses of days before `today` (a `focusKey`): nothing shows them again. */
function pruneFocuses(today: string) {
  try {
    const store = storage()
    if (!store) return
    const keys = Array.from({ length: store.length }, (_, index) => store.key(index))
    for (const key of keys)
      if (key?.startsWith(`${FOCUS_KEY}:`) && key < today) store.removeItem(key)
  } catch {
    // Storage that refuses keeps them.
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

/**
 * The window's width, which sets how many columns Home draws (`homeColumnCount`): one on narrow
 * windows, up to three on wide ones. Drag and drop works from two columns up.
 */
const windowWidth = () => (typeof window === 'undefined' ? 1440 : window.innerWidth)

function useWindowWidth() {
  const [width, setWidth] = createSignal(windowWidth())
  const change = () => setWidth(windowWidth())
  onSettled(() => {
    if (typeof window === 'undefined') return
    window.addEventListener('resize', change)
    return () => window.removeEventListener('resize', change)
  })
  return width
}

const prefersReducedMotion = () =>
  typeof window !== 'undefined' &&
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true

/** Pictures whose failure was already told (scenes by `src`, and `upload`), so Home says it once. */
const toldScenes = new Set<string>()

/** The first frame of a picture, drawn once: an uploaded GIF or clip loops for as long as Home shows. */
function StillPicture(props: { src: string }) {
  const image = new Image()
  image.src = untrack(() => props.src)
  return (
    <canvas
      class="size-full object-cover"
      ref={(canvas) => {
        image.addEventListener(
          'load',
          () => {
            canvas.width = image.naturalWidth
            canvas.height = image.naturalHeight
            canvas.getContext('2d')?.drawImage(image, 0, 0)
          },
          { once: true }
        )
      }}
    />
  )
}

/**
 * Home's picture: an upload, or a catalog scene. The desktop app downloads a scene's loop the
 * first time it shows it, so its still (always in the app) sits under the loop until then, and
 * stays when the download fails. The loop is asked for again once the device is back online. A
 * stored upload that no longer draws has no still: Home goes back to its plain color.
 */
function HomePicture(props: { src: string; picking: boolean; onUploadLost: () => void }) {
  // The loads so far, or `undefined` while the last one failed.
  const [load, setLoad] = createSignal<number | undefined>(1)
  let loads = 1
  // Drawn once per scene: Home keys it by `src`.
  const src = untrack(() => props.src)
  const scene = homeCatalog.find((entry) => entry.src === src)
  // A scene's loop never ends, so with reduced motion its still is the whole picture.
  const reduced = prefersReducedMotion()
  const still = scene !== undefined && reduced
  const retry = () => {
    if (untrack(load) === undefined) setLoad((loads += 1))
  }
  onSettled(() => {
    window.addEventListener('online', retry)
    return () => window.removeEventListener('online', retry)
  })
  const fail = (event: Event) => {
    // A picture already taken off the page has nothing to say.
    if (!(event.currentTarget as HTMLElement).isConnected) return
    if (!scene) {
      props.onUploadLost()
      return
    }
    setLoad(undefined)
    if (toldScenes.has(src) && !props.picking) return
    toldScenes.add(src)
    notifyError(
      `Couldn’t download ${scene.name}. Check your connection. Home shows a still picture until then.`,
      { key: 'home-scene' }
    )
  }
  if (!scene && reduced) return <StillPicture src={src} />
  return (
    <>
      <Show keyed when={load()}>
        <img alt="" class="size-full object-cover" onError={fail} src={still ? scene.still : src} />
      </Show>
      <Show when={!still && scene}>
        <img alt="" class="absolute inset-0 -z-10 size-full object-cover" src={scene?.still} />
      </Show>
    </>
  )
}

const launchSeed = Math.floor(Math.random() * 1_000_000)

/** How a card takes part in drag and drop; absent when the card cannot move. */
type WidgetDrag = {
  draggable: boolean
  dragging: boolean
  /** The card is taken out of its column while its drop place (the same size) stands in for it. */
  lifted: boolean
  onDragStart: (event: DragEvent, card: HTMLElement | undefined) => void
  onDragEnd: () => void
  onDragOver: (event: DragEvent) => void
  onDrop: (event: DragEvent) => void
  onKeyDown: (event: KeyboardEvent) => void
}

/**
 * The card that follows the pointer while a widget moves, as a pane does in the Dev view: a copy
 * of the card at its own size, lifted with a shadow, off screen until the browser takes it as the
 * drag image. The copy is inert and carries none of the card's ids or measured markers.
 */
function createDragPreview(card: HTMLElement): HTMLElement {
  const preview = card.cloneNode(true) as HTMLElement
  for (const element of [preview, ...preview.querySelectorAll<HTMLElement>('*')]) {
    for (const name of ['id', 'data-home-widget', 'data-home-list', 'data-home-row', 'draggable'])
      element.removeAttribute(name)
  }
  preview.className = cn(
    card.className,
    'pointer-events-none fixed -left-full top-0 z-(--z-dialog) opacity-100 shadow-xl ring-1 ring-primary/40'
  )
  preview.style.width = `${card.offsetWidth}px`
  preview.style.height = `${card.offsetHeight}px`
  preview.setAttribute('data-home-drag-preview', '')
  preview.setAttribute('aria-hidden', 'true')
  preview.inert = true
  document.body.append(preview)
  return preview
}

/** The drop place's key among a column's widget ids while a card moves. */
const HOME_DROP_PLACE = '\u0000home-drop-place'

const dropSide = (event: DragEvent) => {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  return event.clientY < rect.top + rect.height / 2 ? ('before' as const) : ('after' as const)
}

/** Rows per widget before Home has measured, and always on narrow windows. */
const DEFAULT_ROWS = 3

/** How a widget moves, with the keys the person has (Settings › Keyboard shortcuts). */
function moveHint(): string {
  // The four directions share their modifiers.
  const keys = shortcutAria('focus.home-widget-move-up')?.replace('+ArrowUp', '')
  return keys ? `Drag to move, or press ${keys} with an arrow key.` : 'Drag to move.'
}

/**
 * One widget's card: its icon and title, what its body says in the header (a count, the items it
 * had no room for, an action), the drag handle, and the body. While the body says its data is on
 * its way, the card draws placeholder rows and keeps the body mounted out of sight, so its title
 * still opens its view.
 */
function WidgetCard(props: {
  entry: HomeWidgetEntry
  rows: Accessor<number>
  drag: WidgetDrag
  onScene: boolean
  /** Solid, for a color behind it that the theme's text cannot be read on. */
  solid: boolean
}) {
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
  let card: HTMLElement | undefined
  return (
    <section
      ref={(element) => (card = element)}
      aria-label={props.entry.title}
      data-home-widget={props.entry.id}
      data-drag-source={props.drag.dragging ? '' : undefined}
      aria-busy={current().pending ? 'true' : undefined}
      class={cn(
        'group/widget relative flex min-h-0 min-w-0 shrink-0 flex-col gap-1 overflow-hidden rounded-2xl border border-foreground/10 px-2.5 pt-2.5 pb-2 text-card-foreground shadow-lg backdrop-blur-xl backdrop-saturate-150',
        props.solid ? 'bg-card' : props.onScene ? 'bg-card/85' : 'bg-card/60',
        { hidden: props.drag.lifted }
      )}
      onDragOver={(event) => props.drag.onDragOver(event)}
      onDrop={(event) => props.drag.onDrop(event)}
    >
      <header
        class={cn('flex min-h-7 min-w-0 items-center gap-1.5 rounded-sm', {
          'cursor-grab active:cursor-grabbing': props.drag.draggable,
        })}
        draggable={props.drag.draggable ? 'true' : 'false'}
        onDragStart={(event) => props.drag.onDragStart(event, card)}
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
              class="max-w-full min-w-0 shrink justify-start"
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
            aria-description={moveHint()}
            tooltip={moveHint()}
            onKeyDown={(event: KeyboardEvent) => props.drag.onKeyDown(event)}
          >
            <GripVertical aria-hidden="true" />
          </ActionButton>
        </span>
      </header>
      <Show when={current().pending}>
        <WidgetPlaceholder label={`Loading ${props.entry.title}`} />
      </Show>
      <div class={current().pending ? 'hidden' : 'contents'}>
        <AppWidgetFrameProvider frame={frame}>{props.entry.body()}</AppWidgetFrameProvider>
      </div>
    </section>
  )
}

/**
 * Home: a plain color or a full-bleed looping background with a dark veil on the left, and the
 * day's essentials laid over it (clock, greeting, focus, and a grid of widgets: three columns on a
 * color, two over a scene so it shows on the right, fewer on narrower windows). The widgets are
 * the apps' own (`AppWidget`): Home lays out their cards and each body draws its content.
 */
export function HomeView(props: HomeViewProps) {
  const [settings, setSettings] = createSignal<HomeSettingsV1>(readHomeSettings(storage))
  let settingsSaved = true
  const update = (next: HomeSettingsV1) => {
    const merged = settingsSaved
      ? mergeHomeSettings(readHomeSettings(storage), settings(), next)
      : next
    setSettings(merged)
    settingsSaved = writeHomeSettings(storage, merged)
  }
  // Each change saves the whole record, so another window's change is taken in first.
  const onStorage = (event: StorageEvent) => {
    if (event.key === HOME_SETTINGS_STORAGE_KEY) setSettings(readHomeSettings(storage))
  }
  onSettled(() => {
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  })
  const [customizing, setCustomizing] = createSignal(false)
  // Customize Home is a side sheet like Appearance and Runtime resources: one open at a time.
  exclusiveSideSheet(customizing, () => setCustomizing(false))
  const [focusMode, setFocusMode] = createSignal(false)
  const [uploadUrl, setUploadUrl] = createSignal<string>()
  // Until the stored upload is read, Home keeps the layout of a picture and paints none.
  const [uploadRead, setUploadRead] = createSignal(false)
  const theme = useDocumentTheme()
  const now = useNow()
  const today = createMemo(() => focusKey(now()))
  // A set focus reads as text in the accent color; the field returns to change or clear it.
  const [editingFocus, setEditingFocus] = createSignal(false)
  // A new day clears the field: each day's focus is stored under that day. Text still being typed
  // at midnight stays, and is saved for the new day.
  const [focusText, setFocusText] = createSignal<string>((typed) => {
    const saved = readFocus(today())
    return untrack(editingFocus) ? typed || saved : saved
  })
  createEffect(today, pruneFocuses)
  const focusSet = () => !editingFocus() && Boolean(focusText().trim())
  let focusInput: HTMLInputElement | undefined
  let focusEdit: HTMLButtonElement | undefined
  const commitFocus = () => {
    const text = focusText().trim()
    setFocusText(text)
    saveFocus(text)
    setEditingFocus(false)
  }
  const editFocus = () => {
    setEditingFocus(true)
    requestAnimationFrame(() => focusInput?.focus())
  }
  const clearFocus = () => {
    setFocusText('')
    saveFocus('')
    editFocus()
  }

  let gone = false
  const loadUpload = async () => {
    await accountStorageClaimed()
    const blob = await readHomeUpload()
    // Nothing would release a URL made after Home was left.
    if (gone) return
    setUploadRead(true)
    setUploadUrl((previous) => {
      if (previous) URL.revokeObjectURL(previous)
      return blob ? URL.createObjectURL(blob) : undefined
    })
  }
  onSettled(() => {
    void loadUpload()
    // Replacing the upload changes no setting, so the windows tell each other.
    return onHomeUploadChanged(() => void loadUpload())
  })
  const loseUpload = () => {
    const url = uploadUrl()
    if (url) URL.revokeObjectURL(url)
    setUploadUrl(undefined)
    if (toldScenes.has('upload')) return
    toldScenes.add('upload')
    notifyError('Couldn’t show your image. Upload it again.', { key: 'home-upload' })
  }
  // Every write stores the whole record, so a Home in another window has to be followed: a change
  // here would otherwise put back what this window read when it opened.
  const follow = (event: StorageEvent) => {
    if (event.key === HOME_SETTINGS_STORAGE_KEY || event.key === null) {
      setSettings(readHomeSettings(storage))
    }
    if (event.key === UPLOAD_CHANGED_KEY) void loadUpload()
    if ((event.key === today() || event.key === null) && !editingFocus())
      setFocusText(readFocus(today()))
  }
  onSettled(() => {
    window.addEventListener('storage', follow)
    return () => window.removeEventListener('storage', follow)
  })
  onCleanup(() => {
    gone = true
    const url = uploadUrl()
    if (url) URL.revokeObjectURL(url)
  })
  const background = createMemo(() =>
    resolveHomeBackground(settings(), {
      theme: theme(),
      now: now(),
      launchSeed,
      hasUpload: !uploadRead() || Boolean(uploadUrl()),
    })
  )
  const imageSrc = () => {
    const bg = background()
    return bg.kind === 'image' ? bg.src : bg.kind === 'upload' ? uploadUrl() : undefined
  }
  /**
   * The color Home paints, as a CSS value: a theme ground's variable or the custom `#rrggbb`.
   * It reaches CSS as `--home-ground`, so the window layers (Appearance › Window Opacity) can
   * paint it at their level instead of solid (globals.css § Window layers).
   */
  const ground = () => {
    const bg = background()
    if (bg.kind !== 'color') return undefined
    if (bg.custom) return bg.custom
    const color = HOME_COLORS.find((candidate) => candidate.swatch === bg.swatch) ?? HOME_COLORS[0]
    return `var(${color.token})`
  }
  /** `theme` when Home shows the theme's own background, which the window's base already paints. */
  const groundKind = () => {
    const bg = background()
    if (bg.kind !== 'color') return undefined
    return !bg.custom && bg.swatch === 'bg-background' ? 'theme' : 'color'
  }
  const [homeRoot, setHomeRoot] = createSignal<HTMLElement>()
  createEffect(
    () => ({ element: homeRoot(), color: ground() }),
    ({ element, color }) => {
      if (!element) return
      if (color) element.style.setProperty('--home-ground', color)
      else element.style.removeProperty('--home-ground')
    }
  )
  // A custom color the theme's text cannot be read on is drawn over like a scene: any in the dark
  // theme, and one darker than the card in the light theme.
  const onScene = () => {
    const bg = background()
    if (bg.kind !== 'color') return true
    return bg.custom !== undefined && (theme() === 'dark' || isDarkHomeColor(bg.custom))
  }
  /** The cards over such a color are solid: muted and tinted text read only on the card itself. */
  const onCustomColor = () => background().kind === 'color' && onScene()
  const entry = (id: HomeWidgetId) => props.widgets.find((widget) => widget.id === id)
  const titleOf = (id: HomeWidgetId) => entry(id)?.title ?? id
  const shown = (id: HomeWidgetId) => {
    const widget = entry(id)
    return widget !== undefined && homeWidgetShown(settings(), widget)
  }
  const width = useWindowWidth()
  const backgroundKind = () => (background().kind === 'color' ? 'color' : 'image')
  /** How many columns Home draws: the background's, capped by the window's width. */
  const count = createMemo(() => homeColumnCount(backgroundKind(), width()))
  /**
   * Which layout Home draws: the three-column one in three columns, the two-column one in two (a
   * window too narrow for three wraps into the two-column arrangement), and in one column the
   * layout the background uses, stacked.
   */
  const threeColumns = () =>
    count() === 3 || (count() === 1 && homeLayoutColumns(backgroundKind()) === 3)
  /** Home's layout, with every widget it offers now; `shown` leaves out the ones it does not. */
  const placed = createMemo((): HomeColumns =>
    threeColumns()
      ? placeHomeWidgets(settings().layout3, props.widgets)
      : placeHomeWidgets(settings().layout, props.widgets)
  )
  const wide = () => count() > 1
  const [dragging, setDragging] = createSignal<HomeWidgetId>()
  /**
   * Where the moving card would land: a column, before a card (or at its end). While it is set,
   * the card leaves its column and its drop place, the card's own size, stands where it would go,
   * so the other cards shift around it as they will after the drop.
   */
  const [dropAt, setDropAt] = createSignal<{ column: number; before?: HomeWidgetId }>()
  /** The moving card's height, which its drop place takes. */
  const [dragHeight, setDragHeight] = createSignal(0)
  /** The shown widgets of a drawn column, the moving card left out. */
  const shownIn = (column: number) =>
    (homeDisplayColumns(placed(), count())[column] ?? []).filter(
      (candidate) => shown(candidate) && candidate !== dragging()
    )
  /**
   * Shown widgets per drawn column, keeping each column's index, with the drop place
   * (`HOME_DROP_PLACE`) where the moving card would land. Empty columns drop out, except while a
   * card moves: then every column shows, so an empty one is a place to drop it.
   */
  const columns = createMemo(() => {
    const moving = dragging()
    const at = dropAt()
    return homeDisplayColumns(placed(), count())
      .map((ids, index) => {
        const list: string[] = ids.filter(shown)
        if (moving && at?.column === index) {
          const before = at.before ? list.indexOf(at.before) : -1
          list.splice(before < 0 ? list.length : before, 0, HOME_DROP_PLACE)
        }
        return { index, ids: list }
      })
      .filter((column) => column.ids.length || (moving && wide()))
  })
  /**
   * Whether the setup card takes two of three columns. In two columns or one it takes the whole
   * width; with fewer than two columns drawn, the window's own count decides.
   */
  const setupInThree = () => (columns().length > 1 ? columns().length : count()) >= 3
  /** The shown widgets of each column `layout` would draw: a column without any is left out. */
  const drawnIn = (layout: HomeColumns) =>
    homeDisplayColumns(layout, count())
      .map((ids) => ids.filter(shown))
      .filter((ids) => ids.length)
  const dropHere = (event: DragEvent) => {
    const moving = dragging()
    const at = dropAt()
    if (!moving) return
    event.preventDefault()
    event.stopPropagation()
    if (at) setLayout(moveHomeWidget(placed(), moving, at.column, at.before, count() === 1))
    endDrag()
  }
  const [announcement, setAnnouncement] = createSignal('')
  /** Where a moved card is now. The place also makes each move a new message: a repeated one is silent. */
  const moveAnnouncement = (id: HomeWidgetId, layout: HomeColumns) => {
    const drawn = drawnIn(layout)
    const column = drawn.findIndex((ids) => ids.includes(id))
    const ids = drawn[column] ?? []
    const place = `position ${ids.indexOf(id) + 1} of ${ids.length}`
    return drawn.length > 1
      ? `${titleOf(id)} moved to column ${column + 1} of ${drawn.length}, ${place}.`
      : `${titleOf(id)} moved to ${place}.`
  }
  const setLayout = (layout: HomeColumns) =>
    update(
      layout.length === 3
        ? {
            ...settings(),
            layout3: layout,
            // Stacked in one column, a move says nothing about the third column: still unfilled.
            layout3Arranged: settings().layout3Arranged || count() === 3,
          }
        : { ...settings(), layout }
    )
  // A two-column layout arranged before Home had three columns fills its third column once, the
  // first time Home draws three.
  createEffect(
    () => ({ current: settings(), layout: placed(), columns: count() }),
    ({ current, layout, columns: drawn }) => {
      if (current.layout3Arranged || drawn !== 3 || layout.length !== 3) return
      setLayout(balanceHomeLayout(layout, shown))
    }
  )
  let preview: HTMLElement | undefined
  const endDrag = () => {
    setDragging(undefined)
    setDropAt(undefined)
    flush()
    preview?.remove()
    preview = undefined
  }
  onCleanup(() => preview?.remove())

  const dragFor = (id: HomeWidgetId, column: number): WidgetDrag => ({
    get draggable() {
      return wide()
    },
    get dragging() {
      return dragging() === id
    },
    get lifted() {
      return dragging() === id && dropAt() !== undefined
    },
    // Drag events run outside any flush, as in the Dev view's split layout: each handler flushes
    // what it writes, so the next event of the gesture reads it and the marks paint at once.
    onDragStart: (event, card) => {
      setDragging(id)
      setDragHeight(card?.offsetHeight ?? 0)
      flush()
      // The drop place takes the card's spot once the browser has its drag image: lifting the
      // card out of the layout during dragstart itself would cancel the drag.
      setTimeout(() => {
        if (dragging() !== id || dropAt()) return
        const own = homeDisplayColumns(placed(), count())[column] ?? []
        const after = own.slice(own.indexOf(id) + 1).find(shown)
        setDropAt({ column, before: after })
        flush()
      })
      const transfer = event.dataTransfer
      if (!transfer) return
      transfer.setData('text/plain', titleOf(id))
      transfer.effectAllowed = 'move'
      // The card itself follows the pointer, held where it was picked up.
      if (card && typeof transfer.setDragImage === 'function') {
        preview?.remove()
        preview = createDragPreview(card)
        const frame = card.getBoundingClientRect()
        transfer.setDragImage(
          preview,
          Math.max(0, Math.round(event.clientX - frame.left)),
          Math.max(0, Math.round(event.clientY - frame.top))
        )
      }
    },
    onDragEnd: endDrag,
    onDragOver: (event) => {
      const moving = dragging()
      if (!moving || moving === id) return
      event.preventDefault()
      event.stopPropagation()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
      const ids = shownIn(column)
      const before = dropSide(event) === 'before' ? id : ids[ids.indexOf(id) + 1]
      const at = dropAt()
      if (at?.column === column && at.before === before) return
      setDropAt({ column, before })
      flush()
    },
    onDrop: dropHere,
    onKeyDown: (event) => {
      const direction = (['up', 'down', 'left', 'right'] as const).find((candidate) =>
        matchShortcut(event, `focus.home-widget-move-${candidate}`)
      )
      if (!direction) return
      event.preventDefault()
      const step = (layout: HomeColumns) =>
        stepHomeWidget(layout, id, direction, shown, count() === 1)
      // A column with no cards is not drawn, so a step into one can leave Home as it was: go on to
      // the next column, or stay when there is none.
      const before = JSON.stringify(drawnIn(placed()))
      let from = placed()
      let next = step(from)
      while (next !== from && JSON.stringify(drawnIn(next)) === before) {
        from = next
        next = step(from)
      }
      if (next === from) return
      setLayout(next)
      setAnnouncement(moveAnnouncement(id, next))
      // By id: two apps' widgets can share a title.
      requestAnimationFrame(() =>
        grid()
          ?.querySelector<HTMLElement>(
            `[data-home-widget="${id}"] > header button[aria-label^="Move "]`
          )
          ?.focus()
      )
    },
  })

  const [allocation, setAllocation] = createSignal<Partial<Record<HomeWidgetId, number>>>({})
  const [grid, setGrid] = createSignal<HTMLDivElement>()
  /** The geometries the last measure read, so unrelated DOM changes skip the full scan. */
  const measuredCards = new WeakMap<
    HTMLElement,
    Readonly<{ height: number; list: HTMLElement | undefined; listHeight: number }>
  >()
  const measuredRows = new WeakMap<HTMLElement, number>()
  /**
   * Measures each column and every card's chrome and rows, then water-fills
   * whole rows into the column height. Rows past a card's count are already
   * laid out (invisible, out of flow), so one pass reads real heights; the
   * result changes only card contents, never the column height, so it cannot loop.
   */
  const measure = () => {
    const root = grid()
    // While a card moves its drop place shifts the others; the rows settle once it lands.
    if (!root || !wide() || dragging()) return
    const next: Partial<Record<HomeWidgetId, number>> = {}
    for (const column of root.querySelectorAll<HTMLElement>('[data-home-column]')) {
      const cardGap = parseFloat(getComputedStyle(column).rowGap) || 0
      const cards = [...column.querySelectorAll<HTMLElement>(':scope > [data-home-widget]')]
      const widgets = cards.map((card) => {
        const list = card.querySelector<HTMLElement>('[data-home-list]')
        const rows = list ? [...list.querySelectorAll<HTMLElement>(':scope > [data-home-row]')] : []
        const gap = list ? parseFloat(getComputedStyle(list).rowGap) || 0 : 0
        const measuredList = list && rows.length ? list : undefined
        const cardHeight = card.offsetHeight
        const listHeight = measuredList ? measuredList.offsetHeight : 0
        const rowHeights = rows.map((row) => {
          const height = row.offsetHeight
          measuredRows.set(row, height)
          return height
        })
        measuredCards.set(card, { height: cardHeight, list: measuredList, listHeight })
        return {
          chrome: cardHeight - listHeight,
          rows: rowHeights.map((height, index) => height + (index ? gap : 0)),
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
  const LAYOUT_SELECTOR =
    '[data-home-column], [data-home-row], [data-home-list], [data-home-widget]'
  /** Whether an inserted or removed node is one measure lays out. */
  const isLayoutNode = (node: Node): boolean => {
    if (node.nodeType !== 1) return false
    const element = node as Element
    return element.matches(LAYOUT_SELECTOR) || element.querySelector(LAYOUT_SELECTOR) !== null
  }
  /**
   * Most widget updates only rewrite text inside a row whose height stays the same; measuring
   * every card then reads every row and style for an allocation that cannot move. Check only what
   * a mutation touched and report whether any measured geometry changed.
   */
  const mutationChangesMeasure = (records: readonly MutationRecord[]): boolean => {
    const cards = new Set<HTMLElement>()
    const rows = new Set<HTMLElement>()
    for (const record of records) {
      if (record.type === 'childList') {
        for (const node of record.addedNodes) if (isLayoutNode(node)) return true
        for (const node of record.removedNodes) if (isLayoutNode(node)) return true
      }
      const element =
        record.target.nodeType === 1 ? (record.target as Element) : record.target.parentElement
      if (!element) return true
      const card = element.closest<HTMLElement>('[data-home-widget]')
      if (!card) return true
      const row = element.closest<HTMLElement>('[data-home-row]')
      if (row) rows.add(row)
      else cards.add(card)
    }
    for (const row of rows) {
      const height = measuredRows.get(row)
      if (height === undefined || row.offsetHeight !== height) return true
    }
    for (const card of cards) {
      const measured = measuredCards.get(card)
      if (!measured) return true
      if (card.offsetHeight !== measured.height) return true
      if (measured.list && measured.list.offsetHeight !== measured.listHeight) return true
    }
    return false
  }
  // Re-measure when the columns change size or what a card shows changes (its data, its rows):
  // a measure only flips rows in and out of sight, so it settles after one more pass. Observing a
  // column again reports it once, after the frame's own layout and before it paints, so however
  // many widgets land their data in a frame, they share one measure and force no extra layout.
  // Updates that leave every measured height alone need no measure at all.
  createEffect(
    () => ({ root: grid(), wide: wide() }),
    ({ root, wide: isWide }) => {
      if (!root) return
      const resizes = new ResizeObserver(() => measure())
      const observe = () => {
        resizes.disconnect()
        for (const column of root.querySelectorAll<HTMLElement>('[data-home-column]'))
          resizes.observe(column)
      }
      const changes = new MutationObserver((records) => {
        if (!isWide) return
        if (mutationChangesMeasure(records)) observe()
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
      <main
        aria-label="Home"
        ref={setHomeRoot}
        data-home-ground={groundKind()}
        class={cn(
          'relative isolate flex size-full min-h-0 flex-col overflow-hidden',
          ground() ? 'bg-(--home-ground)' : 'bg-background'
        )}
      >
        <Show keyed when={imageSrc()}>
          {(src) => (
            <div aria-hidden="true" class="absolute inset-0 -z-10">
              <HomePicture src={src} picking={customizing()} onUploadLost={loseUpload} />
              <div class={cn('absolute inset-0 bg-scrim', DIM_CLASSES[settings().dim])} />
              <div class="absolute inset-0 bg-gradient-to-r from-scrim/70 via-scrim/30 to-transparent" />
            </div>
          )}
        </Show>

        {/* In one column the header takes the full width, so the actions sit above it; beside it, they stay on top
            of its card. */}
        <div
          class={cn(
            'me-4 mt-4 flex shrink-0 items-center gap-1 self-end min-[900px]:absolute min-[900px]:end-4 min-[900px]:top-4 min-[900px]:z-10 min-[900px]:m-0',
            { 'rounded-lg bg-card/85 text-card-foreground backdrop-blur-xl': onScene() }
          )}
        >
          <ActionButton
            variant="ghost"
            size="icon-sm"
            // One name for both states: `aria-pressed` says whether it is on.
            aria-label="Focus"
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
          data-on-scene={onScene() ? '' : undefined}
          data-home-columns={count()}
          class="flex min-h-0 w-full flex-1 flex-col overflow-y-auto ps-14 pe-6 pt-2 pb-6 min-[900px]:overflow-hidden min-[900px]:pt-6"
        >
          {/* On a scene the header sits on the widgets' frosted card, a little more opaque, so the
            clock, greeting and focus read over any art, light or dark. */}
          <header
            data-home-header
            class={cn(
              'flex min-w-0 flex-col gap-3 min-[900px]:flex-row min-[900px]:items-center min-[900px]:gap-0',
              {
                'rounded-2xl border border-foreground/10 px-5 py-4 text-card-foreground shadow-lg backdrop-blur-xl backdrop-saturate-150':
                  onScene(),
                'bg-card': onCustomColor(),
                'bg-card/85': onScene() && !onCustomColor(),
                // In three columns the page is the window's width: the card stops at the actions.
                'min-[900px]:me-16': onScene() && count() === 3,
              }
            )}
          >
            <Show when={settings().clock !== 'off'}>
              <p class="shrink-0 text-5xl leading-none font-light tracking-tight whitespace-nowrap tabular-nums sm:text-7xl min-[900px]:pe-7">
                {formatHomeClock(now(), settings().clock)}
              </p>
            </Show>
            <div
              class={cn('flex min-w-0 flex-1 flex-col gap-2 min-[900px]:max-w-3xl', {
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
                <div class="flex min-h-9 min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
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
                        class="min-w-40 flex-1"
                        placeholder="One thing for today"
                        enterkeyhint="done"
                        value={focusText()}
                        onInput={(event: InputEvent & { currentTarget: HTMLInputElement }) => {
                          setEditingFocus(true)
                          setFocusText(event.currentTarget.value)
                          saveFocus(event.currentTarget.value)
                        }}
                        onKeyDown={(event: KeyboardEvent) => {
                          if (event.key === 'Enter' && !event.isComposing) {
                            event.preventDefault()
                            commitFocus()
                            // The text takes the field's place, so keyboard focus moves to its Edit.
                            requestAnimationFrame(() => {
                              if (focusSet()) focusEdit?.focus()
                            })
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
                      class="group/focus flex min-w-40 flex-1 items-center gap-1 transition-all duration-300 ease-out motion-reduce:transition-none starting:scale-95 starting:opacity-0"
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
                          ref={(element: HTMLButtonElement) => (focusEdit = element)}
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
            fallback={
              <p
                class={cn('mt-6 text-sm', {
                  'w-fit rounded-lg bg-card/85 px-3 py-1.5 text-card-foreground': onScene(),
                })}
              >
                Approvals still notify you.
              </p>
            }
          >
            <div
              ref={setGrid}
              data-home-grid
              class={cn(
                'mt-5 grid shrink-0 grid-cols-1 gap-3.5 min-[900px]:min-h-0 min-[900px]:flex-1 min-[900px]:shrink',
                {
                  'min-[900px]:grid-cols-2': columns().length === 2,
                  'min-[900px]:grid-cols-3': columns().length >= 3,
                }
              )}
            >
              {/* Keyed by column index, not by the row objects the memo rebuilds each time the drop
                place moves: a remounted column would take the moving card, the drag's source, off
                the page, and the browser ends the drag. */}
              <For each={columns()} keyed={(column) => column.index}>
                {(column) => (
                  // The column scrolls, which clips: it reaches over the gap on each side so its
                  // cards keep their shadows.
                  <div
                    data-home-column
                    class="flex min-w-0 flex-col gap-3.5 min-[900px]:-mx-3.5 min-[900px]:h-full min-[900px]:px-3.5 min-[900px]:min-h-0 min-[900px]:overflow-x-hidden min-[900px]:overflow-y-auto"
                    onDragOver={(event) => {
                      if (!dragging()) return
                      event.preventDefault()
                      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
                      // Over the column's free space, below its last card: the card goes last.
                      const at = dropAt()
                      if (at?.column === column().index && at.before === undefined) return
                      setDropAt({ column: column().index })
                      flush()
                    }}
                    onDrop={dropHere}
                  >
                    <For each={column().ids}>
                      {(id) => (
                        <Show
                          when={id !== HOME_DROP_PLACE}
                          fallback={
                            // Where the moving card lands, at its own size: a card-shaped place
                            // the pointer can stay over (it keeps the place) and drop on.
                            <div
                              aria-hidden="true"
                              data-home-drop-place
                              class="h-(--home-drop-height) shrink-0 rounded-2xl border-2 border-dashed border-primary bg-primary/10"
                              ref={(element) =>
                                element.style.setProperty(
                                  '--home-drop-height',
                                  `${untrack(dragHeight)}px`
                                )
                              }
                              onDragOver={(event) => {
                                event.preventDefault()
                                event.stopPropagation()
                                if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
                              }}
                              onDrop={dropHere}
                            />
                          }
                        >
                          <Show when={entry(id)} keyed>
                            {(widget) => (
                              <WidgetCard
                                entry={widget}
                                rows={() => visible(id)}
                                solid={onCustomColor()}
                                drag={dragFor(id, column().index)}
                                onScene={onScene()}
                              />
                            )}
                          </Show>
                        </Show>
                      )}
                    </For>
                  </div>
                )}
              </For>
            </div>
          </Show>
          {/* Not a widget, so it stays out of the columns: at the bottom of the page, as wide as two of
            them. */}
          <Show when={!focusMode() && props.setup}>
            {(setup) => (
              <div
                data-home-setup
                class={cn('mt-auto grid shrink-0 pt-3.5 empty:hidden', {
                  'grid-cols-3 gap-3.5 *:col-span-2': setupInThree(),
                })}
              >
                <Loading fallback={null}>{setup()()}</Loading>
              </div>
            )}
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
              onUploaded={() => {
                try {
                  storage()?.setItem(UPLOAD_CHANGED_KEY, crypto.randomUUID())
                } catch {
                  // The image itself is kept elsewhere; other windows show it when they open Home again.
                }
                void loadUpload()
              }}
            />
          </Loading>
        </Show>
      </main>
    </HomeSettingsProvider>
  )
}
