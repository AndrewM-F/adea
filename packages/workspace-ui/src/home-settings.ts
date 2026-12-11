import { zonedDateFormat } from '@adea-ai/workspace-nav/model'

import { homeCatalog, homeCatalogFor, type HomeTheme } from './home-catalog'

/**
 * Home's local settings: the background, the widgets and the header. They are
 * per device, so they live in local storage and never reach a workspace.
 */

export type HomeBackgroundMode = 'catalog' | 'color' | 'rotate' | 'upload'
export type HomeRotation = 'hourly' | 'daily' | 'launch'
export type HomeClock = '12h' | '24h' | 'off'
export type HomeUsageView = 'bars' | 'gauges'

/**
 * A widget's key on Home: a built-in app's widget id (`usage`), an installed app's id and widget id
 * joined by dashes (`contributionKey` in `@adea-ai/app-sdk/registry`).
 */
export type HomeWidgetId = string

/** Where a widget goes the first time Home shows it. */
export type HomeWidgetPlacement = Readonly<{
  id: HomeWidgetId
  /** Shown until the person hides it in Customize. */
  defaultShown?: boolean
  /** The column it joins at the end of; the second by default. */
  defaultColumn?: 0 | 1
}>

/** Home's two columns, each top to bottom, holding every widget (shown or hidden). */
export type HomeLayout = readonly [readonly HomeWidgetId[], readonly HomeWidgetId[]]

/**
 * Where the built-in widgets start on a fresh profile. Any other widget joins its default column's
 * end the first time Home shows it.
 */
export const defaultHomeLayout: HomeLayout = Object.freeze([
  Object.freeze(['running', 'pull-requests', 'usage', 'tasks']),
  Object.freeze(['needs-you', 'reminders', 'recent']),
]) as HomeLayout

/**
 * Plain colors: the theme's own background first, then a few muted theme grounds. `token` is the
 * CSS variable the swatch in Customize paints, so it shows the color in the current theme.
 */
export const HOME_COLORS = [
  { id: 'theme', label: 'Theme', swatch: 'bg-background', token: '--background' },
  { id: 'muted', label: 'Muted', swatch: 'bg-muted', token: '--muted' },
  { id: 'card', label: 'Card', swatch: 'bg-card', token: '--card' },
  { id: 'secondary', label: 'Secondary', swatch: 'bg-secondary', token: '--secondary' },
  { id: 'accent', label: 'Accent', swatch: 'bg-accent', token: '--accent' },
] as const

export type HomeThemeColorId = (typeof HOME_COLORS)[number]['id']
/** A theme ground by id, or a custom color as a lowercase `#rrggbb`. */
export type HomeColorId = HomeThemeColorId | `#${string}`

const HEX_COLOR = /^#[0-9a-f]{6}$/i

/** Whether a stored Home color is a custom `#rrggbb` rather than one of the theme grounds. */
export function isCustomHomeColor(color: string): color is `#${string}` {
  return HEX_COLOR.test(color)
}

/**
 * Whether a custom color is dark enough that Home's header reads in the light scrim foreground,
 * as it does over a scene. Relative luminance under 0.18 sits past the midpoint between black
 * and white text contrast.
 */
export function isDarkHomeColor(color: `#${string}`): boolean {
  const channel = (offset: number) => {
    const value = Number.parseInt(color.slice(offset, offset + 2), 16) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5) < 0.18
}

function normalizeHomeColor(value: unknown, fallback: HomeColorId): HomeColorId {
  if (typeof value !== 'string') return fallback
  if (isCustomHomeColor(value)) return value.toLowerCase() as `#${string}`
  return HOME_COLORS.some((color) => color.id === value) ? (value as HomeThemeColorId) : fallback
}

export type HomeSettingsV1 = Readonly<{
  version: 1
  background: HomeBackgroundMode
  /**
   * Whether the person picked the background in Customize. Every settings write stores the whole
   * record, so a stored mode alone cannot tell a choice from the default of the day it was saved.
   */
  backgroundChosen: boolean
  /** The catalog scene picked for each theme. */
  catalog: Readonly<Record<HomeTheme, string>>
  color: HomeColorId
  rotate: readonly string[]
  rotation: HomeRotation
  /** 0 to 80, in percent, in steps of 5. */
  dim: number
  /** The person's show or hide choice per widget; a widget with none uses its default. */
  widgets: Readonly<Record<HomeWidgetId, boolean>>
  layout: HomeLayout
  usageView: HomeUsageView
  clock: HomeClock
  greeting: boolean
  focus: boolean
  openOnLaunch: boolean
}>

export const HOME_SETTINGS_STORAGE_KEY = 'adea:home-settings:v1'

export const defaultHomeSettings: HomeSettingsV1 = Object.freeze({
  version: 1,
  // Each theme's first scene until the person picks another scene, a color or an upload.
  background: 'catalog',
  backgroundChosen: false,
  catalog: Object.freeze({
    dark: homeCatalogFor('dark')[0]?.id ?? 'rainy-studio',
    light: homeCatalogFor('light')[0]?.id ?? 'koi-garden',
  }),
  color: 'theme',
  rotate: Object.freeze(homeCatalog.map((entry) => entry.id)),
  rotation: 'daily',
  dim: 20,
  widgets: Object.freeze({}),
  layout: defaultHomeLayout,
  usageView: 'gauges',
  clock: '24h',
  greeting: true,
  focus: true,
  openOnLaunch: false,
})

const MODES: readonly HomeBackgroundMode[] = ['catalog', 'color', 'rotate', 'upload']
const ROTATIONS: readonly HomeRotation[] = ['hourly', 'daily', 'launch']
const CLOCKS: readonly HomeClock[] = ['12h', '24h', 'off']
const USAGE_VIEWS: readonly HomeUsageView[] = ['bars', 'gauges']

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback
}

function flag(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

/** Reads a stored record field by field, so one bad value never resets the rest. */
export function normalizeHomeSettings(raw: unknown): HomeSettingsV1 {
  const d = defaultHomeSettings
  if (typeof raw !== 'object' || raw === null) return d
  const r = raw as Record<string, unknown>
  if (r.version !== 1) return d
  // Every stored choice is kept, also for a widget whose app is not loaded yet (an installed app).
  const widgetsRaw = (typeof r.widgets === 'object' && r.widgets) || {}
  const widgets = Object.fromEntries(
    Object.entries(widgetsRaw as Record<string, unknown>)
      .filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean')
      .slice(0, MAX_WIDGETS)
  ) as Record<HomeWidgetId, boolean>
  const catalogIds = homeCatalog.map((entry) => entry.id)
  const rotate = Array.isArray(r.rotate)
    ? r.rotate.filter((id): id is string => typeof id === 'string' && catalogIds.includes(id))
    : [...d.rotate]
  const dim = typeof r.dim === 'number' && Number.isFinite(r.dim) ? r.dim : d.dim
  const catalog = normalizeHomeCatalogPick(r)
  const background = normalizeHomeBackgroundChoice(r, catalog)
  return Object.freeze({
    version: 1,
    ...background,
    catalog,
    color: normalizeHomeColor(r.color, d.color),
    rotate: Object.freeze(rotate),
    rotation: pick(r.rotation, ROTATIONS, d.rotation),
    dim: Math.min(80, Math.max(0, Math.round(dim / 5) * 5)),
    widgets: Object.freeze(widgets),
    layout: normalizeHomeLayout(r.layout),
    usageView: pick(r.usageView, USAGE_VIEWS, d.usageView),
    clock: pick(r.clock, CLOCKS, d.clock),
    greeting: flag(r.greeting, d.greeting),
    focus: flag(r.focus, d.focus),
    openOnLaunch: flag(r.openOnLaunch, d.openOnLaunch),
  })
}

/**
 * The stored background mode and whether the person chose it. Records from before the flag
 * existed stored the default of their day (each theme's first scene) on any write, so that exact
 * record reads as never chosen and gets today's default; any other mode or scene was a pick.
 */
function normalizeHomeBackgroundChoice(
  r: Record<string, unknown>,
  catalog: HomeSettingsV1['catalog']
): Pick<HomeSettingsV1, 'background' | 'backgroundChosen'> {
  const d = defaultHomeSettings
  const mode = MODES.includes(r.background as HomeBackgroundMode)
    ? (r.background as HomeBackgroundMode)
    : undefined
  if (r.backgroundChosen === true && mode) return { background: mode, backgroundChosen: true }
  if (typeof r.backgroundChosen === 'boolean' || !mode)
    return { background: d.background, backgroundChosen: false }
  const oldDefault =
    mode === 'catalog' && catalog.dark === d.catalog.dark && catalog.light === d.catalog.light
  return oldDefault
    ? { background: d.background, backgroundChosen: false }
    : { background: mode, backgroundChosen: true }
}

/**
 * The stored scene per theme, each falling back to that theme's default. A
 * record from before scenes were per theme holds one `catalogId`, kept as the
 * dark pick.
 */
function normalizeHomeCatalogPick(r: Record<string, unknown>): HomeSettingsV1['catalog'] {
  const stored = (typeof r.catalog === 'object' && r.catalog) || { dark: r.catalogId }
  const pickFor = (theme: HomeTheme) => {
    const id = (stored as Record<string, unknown>)[theme]
    return homeCatalogFor(theme).some((entry) => entry.id === id)
      ? (id as string)
      : defaultHomeSettings.catalog[theme]
  }
  return Object.freeze({ dark: pickFor('dark'), light: pickFor('light') })
}

/** More widget ids than any Home holds; a stored record past it was not written by Home. */
const MAX_WIDGETS = 64
const WIDGET_ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/

/**
 * A stored layout with repeated and malformed ids dropped and the built-in widgets it lacks back in
 * their default column. Ids of widgets Home does not offer now are kept (an installed app's, whose
 * app registers later); `homeLayoutFor` places the widgets Home has.
 */
export function normalizeHomeLayout(raw: unknown): HomeLayout {
  if (!Array.isArray(raw) || raw.length !== 2) return defaultHomeLayout
  const seen = new Set<string>()
  const columns = raw.map((column) =>
    (Array.isArray(column) ? column : []).filter((id): id is HomeWidgetId => {
      if (typeof id !== 'string' || !WIDGET_ID.test(id) || seen.has(id)) return false
      if (seen.size >= MAX_WIDGETS) return false
      seen.add(id)
      return true
    })
  )
  defaultHomeLayout.forEach((column, index) => {
    for (const id of column) if (!seen.has(id)) columns[index]!.push(id)
  })
  return Object.freeze([Object.freeze(columns[0]!), Object.freeze(columns[1]!)]) as HomeLayout
}

/**
 * The layout of the widgets Home offers now: the stored order of the ones it has, then any it has
 * not placed yet at the end of their default column.
 */
export function homeLayoutFor(
  layout: HomeLayout,
  widgets: readonly HomeWidgetPlacement[]
): HomeLayout {
  const offered = new Set(widgets.map((widget) => widget.id))
  const columns = layout.map((column) => column.filter((id) => offered.has(id)))
  const placed = new Set(columns.flat())
  for (const widget of widgets)
    if (!placed.has(widget.id)) columns[widget.defaultColumn ?? 1]!.push(widget.id)
  return Object.freeze([Object.freeze(columns[0]!), Object.freeze(columns[1]!)]) as HomeLayout
}

/** Whether a widget is on Home: the person's choice, else the widget's default. */
export function homeWidgetShown(settings: HomeSettingsV1, widget: HomeWidgetPlacement): boolean {
  return settings.widgets[widget.id] ?? widget.defaultShown ?? false
}

/** The shown widgets per column, with empty columns removed. */
export function homeColumns(
  layout: HomeLayout,
  shown: (id: HomeWidgetId) => boolean
): HomeWidgetId[][] {
  return layout.map((column) => column.filter(shown)).filter((column) => column.length)
}

/**
 * Moves a widget into `column`, just before `before` (or to the end when
 * `before` is missing or is the widget itself).
 */
export function moveHomeWidget(
  layout: HomeLayout,
  id: HomeWidgetId,
  column: 0 | 1,
  before?: HomeWidgetId
): HomeLayout {
  const next = layout.map((ids) => ids.filter((candidate) => candidate !== id))
  const target = next[column]!
  const at = before && before !== id ? target.indexOf(before) : -1
  target.splice(at < 0 ? target.length : at, 0, id)
  return Object.freeze([Object.freeze(next[0]!), Object.freeze(next[1]!)]) as HomeLayout
}

/**
 * The keyboard move (Alt+Arrow) over shown widgets: Up and Down swap with the
 * neighbouring shown card; Left and Right carry the card to the other column at
 * the same visible position. In one column (narrow windows) only Up and Down move.
 */
export function stepHomeWidget(
  layout: HomeLayout,
  id: HomeWidgetId,
  direction: 'up' | 'down' | 'left' | 'right',
  shown: (id: HomeWidgetId) => boolean,
  singleColumn = false
): HomeLayout {
  const from = layout[0].includes(id) ? 0 : 1
  const visible = (column: 0 | 1) =>
    layout[column].filter((candidate) => shown(candidate) || candidate === id)
  const own = visible(from)
  const index = own.indexOf(id)
  if (direction === 'up') {
    if (index > 0) return moveHomeWidget(layout, id, from, own[index - 1])
    if (singleColumn && from === 1) return moveHomeWidget(layout, id, 0)
    return layout
  }
  if (direction === 'down') {
    if (index < own.length - 1) return moveHomeWidget(layout, id, from, own[index + 2])
    if (singleColumn && from === 0) return moveHomeWidget(layout, id, 1, visible(1)[0])
    return layout
  }
  if (singleColumn) return layout
  const to = direction === 'left' ? 0 : 1
  if (to === from) return layout
  return moveHomeWidget(layout, id, to, visible(to)[index])
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>

export function readHomeSettings(storage: () => StorageLike | undefined): HomeSettingsV1 {
  try {
    const raw = storage()?.getItem(HOME_SETTINGS_STORAGE_KEY)
    return raw ? normalizeHomeSettings(JSON.parse(raw)) : defaultHomeSettings
  } catch {
    return defaultHomeSettings
  }
}

export function writeHomeSettings(
  storage: () => StorageLike | undefined,
  settings: HomeSettingsV1
): void {
  try {
    storage()?.setItem(HOME_SETTINGS_STORAGE_KEY, JSON.stringify(settings))
  } catch {
    // Storage can be full or blocked; Home keeps working with the in-memory value.
  }
}

/** Whether the app should open on Home: read once at launch, before the first route settles. */
export function homeOpensOnLaunch(storage: () => StorageLike | undefined): boolean {
  return readHomeSettings(storage).openOnLaunch
}

export type HomeBackground =
  | Readonly<{ kind: 'image'; src: string; name: string }>
  | Readonly<{ kind: 'upload' }>
  | Readonly<{ kind: 'color'; swatch: string; custom?: `#${string}` }>

const themeColor = { kind: 'color', swatch: 'bg-background' } as const

/** The rotation slot for a moment: one image per hour, per day, or per launch. */
export function rotationSlot(rotation: HomeRotation, now: Date, launchSeed: number): number {
  if (rotation === 'launch') return launchSeed
  const day = Math.floor(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86_400_000)
  return rotation === 'daily' ? day : day * 24 + now.getHours()
}

/**
 * What Home paints behind its content: the theme's catalog scene (or one of
 * the theme's scenes picked by rotation), a plain color, or the upload.
 */
export function resolveHomeBackground(
  settings: HomeSettingsV1,
  context: { theme: HomeTheme; now: Date; launchSeed: number; hasUpload: boolean }
): HomeBackground {
  switch (settings.background) {
    case 'color': {
      if (isCustomHomeColor(settings.color))
        return { kind: 'color', swatch: 'bg-background', custom: settings.color }
      const color = HOME_COLORS.find((c) => c.id === settings.color) ?? HOME_COLORS[0]
      return { kind: 'color', swatch: color.swatch }
    }
    case 'upload':
      return context.hasUpload ? { kind: 'upload' } : themeColor
    case 'rotate': {
      const pool = homeCatalogFor(context.theme).filter((entry) =>
        settings.rotate.includes(entry.id)
      )
      if (pool.length === 0) return themeColor
      const slot = rotationSlot(settings.rotation, context.now, context.launchSeed)
      const entry = pool[Math.abs(slot) % pool.length]!
      return { kind: 'image', src: entry.src, name: entry.name }
    }
    case 'catalog': {
      const entry = homeCatalogFor(context.theme).find(
        (candidate) => candidate.id === settings.catalog[context.theme]
      )
      return entry ? { kind: 'image', src: entry.src, name: entry.name } : themeColor
    }
  }
}

/** The greeting for the hour: morning until noon, afternoon until six, then evening. */
export function homeGreeting(now: Date): string {
  const hour = now.getHours()
  if (hour < 12) return 'Good morning'
  if (hour < 18) return 'Good afternoon'
  return 'Good evening'
}

export function formatHomeClock(now: Date, clock: HomeClock): string {
  if (clock === 'off') return ''
  // Home re-renders on its own tick and on every data change, so the formatter is reused per zone.
  return clock === '12h'
    ? zonedDateFormat('home-clock-12h', undefined, {
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
      }).format(now)
    : zonedDateFormat('home-clock-24h', undefined, {
        hour: 'numeric',
        minute: '2-digit',
        hour12: false,
      }).format(now)
}

/** Gauges per row: two for one or two subscriptions, three for three, four from four up. */
export function homeGaugeColumns(count: number): 2 | 3 | 4 {
  return count <= 2 ? 2 : count === 3 ? 3 : 4
}

/** Splits subscriptions into gauge rows; Home's row allocator treats each as one row. */
export function homeGaugeRows<T>(items: readonly T[]): T[][] {
  const columns = homeGaugeColumns(items.length)
  const rows: T[][] = []
  for (let index = 0; index < items.length; index += columns)
    rows.push(items.slice(index, index + columns))
  return rows
}

type UsageAlignable = Readonly<{
  kind?: 'subscription' | 'api_credits'
  family?: string
}>

export type HomeUsageSections<T> = Readonly<{
  subscriptions: readonly (readonly (T | undefined)[])[]
  apiCredits: readonly (readonly (T | undefined)[])[]
  columns: ReturnType<typeof homeGaugeColumns>
}>

/**
 * Splits Home's Usage left items into subscriptions (top) and API credits (bottom). When both
 * exist, an API-credit account whose `family` matches a subscription is placed in the same column
 * directly underneath it; unmatched items fill open slots in order.
 */
export function homeUsageSections<T extends UsageAlignable>(
  items: readonly T[]
): HomeUsageSections<T> {
  const subs = items.filter((item) => item.kind !== 'api_credits')
  const apis = items.filter((item) => item.kind === 'api_credits')
  if (subs.length === 0) {
    return {
      subscriptions: [],
      apiCredits: homeGaugeRows(apis),
      columns: homeGaugeColumns(apis.length),
    }
  }
  if (apis.length === 0) {
    return {
      subscriptions: homeGaugeRows(subs),
      apiCredits: [],
      columns: homeGaugeColumns(subs.length),
    }
  }
  const subCols: (T | undefined)[] = [...subs]
  const apiCols: (T | undefined)[] = Array.from({ length: subs.length })
  const unmatched: T[] = []
  for (const api of apis) {
    const matchIndex =
      api.family !== undefined
        ? subCols.findIndex(
            (sub, index) => sub?.family === api.family && apiCols[index] === undefined
          )
        : -1
    if (matchIndex >= 0) apiCols[matchIndex] = api
    else unmatched.push(api)
  }
  let slot = 0
  for (const api of unmatched) {
    while (slot < apiCols.length && apiCols[slot] !== undefined) slot += 1
    if (slot < apiCols.length) {
      apiCols[slot] = api
    } else {
      subCols.push(undefined)
      apiCols.push(api)
    }
  }
  const columns = homeGaugeColumns(subCols.length)
  const chunk = (list: readonly (T | undefined)[]) => {
    const rows: (T | undefined)[][] = []
    for (let index = 0; index < list.length; index += columns) {
      const slice = list.slice(index, index + columns)
      if (slice.some((entry) => entry !== undefined)) rows.push(slice)
    }
    return rows
  }
  return {
    subscriptions: chunk(subCols),
    apiCredits: chunk(apiCols),
    columns,
  }
}

/**
 * How many subscriptions Usage left shows for `rows` visible rows: one per
 * bar, or a full row of gauges each. The header link counts the rest.
 */
export function homeUsageShown(view: HomeUsageView, count: number, rows: number): number {
  return view === 'gauges' ? Math.min(count, rows * homeGaugeColumns(count)) : Math.min(count, rows)
}

/** Plan names worth keeping over the provider in a gauge label ("Claude Max" → "Max"). */
const GAUGE_PLANS = new Set(['max', 'pro', 'team', 'ultra'])
/** Window names, long then short: the long form wins when it fits. */
const GAUGE_WINDOWS: readonly [RegExp, string, string][] = [
  [/^(\d+)[- ]?h(ou)?rs?$/i, '$1h', '$1h'],
  [/^(hourly|hour)$/i, 'hour', 'h'],
  [/^(daily|day|today)$/i, 'day', 'd'],
  [/^(weekly|week|7[- ]?day)$/i, 'week', 'wk'],
  [/^(monthly|month|30[- ]?day)$/i, 'month', 'mo'],
]
const GAUGE_LABEL_MAX = 10

/**
 * The short name under a usage gauge: the plan (or provider) plus its window,
 * e.g. "Claude Max · 5-hour" → "Max 5h", "ChatGPT Plus · weekly" → "ChatGPT wk",
 * "OpenCode Go · month" → "OpenCode". The window shortens, then drops, to keep
 * the label about nine characters; the full name stays in the tooltip.
 */
export function homeGaugeLabel(label: string): string {
  const [product = '', windowName = ''] = label.split('·').map((part) => part.trim())
  const words = product.split(/\s+/).filter(Boolean)
  const last = words.at(-1) ?? ''
  const name = words.length > 1 && GAUGE_PLANS.has(last.toLowerCase()) ? last : (words[0] ?? '')
  const match = GAUGE_WINDOWS.find(([pattern]) => pattern.test(windowName))
  const fits = (text: string) => text.length <= GAUGE_LABEL_MAX
  if (match) {
    const [pattern, long, short] = match
    for (const form of [long, short]) {
      const candidate = `${name} ${windowName.replace(pattern, form)}`
      if (fits(candidate)) return candidate
    }
  }
  return fits(name) ? name : name.slice(0, GAUGE_LABEL_MAX)
}

/** Quick due times for a reminder: later today (17:00, or in an hour once that has passed) or tomorrow 09:00. */
export function homeReminderDue(choice: 'today' | 'tomorrow', now: Date): string {
  const due = new Date(now)
  if (choice === 'tomorrow') {
    due.setDate(due.getDate() + 1)
    due.setHours(9, 0, 0, 0)
  } else {
    due.setHours(17, 0, 0, 0)
    if (due.getTime() <= now.getTime()) due.setTime(now.getTime() + 60 * 60 * 1000)
  }
  return due.toISOString()
}

/** The times a reminder can be set to from the picker, every half hour, as `HH:MM`. */
export const HOME_REMINDER_TIMES: readonly string[] = Array.from({ length: 48 }, (_, slot) => {
  const hours = String(Math.floor(slot / 2)).padStart(2, '0')
  return `${hours}:${slot % 2 ? '30' : '00'}`
})

/**
 * A reminder due on `day` at `time` (`HH:MM`, local), as an ISO string. Either
 * half may be missing: the day falls back to the current due's day, then today;
 * the time to the current due's time, then 09:00.
 */
export function homeReminderAt(
  current: string | undefined,
  now: Date,
  change: { day?: Date; time?: string }
): string {
  const base = current ? new Date(current) : undefined
  const valid = base && !Number.isNaN(base.getTime()) ? base : undefined
  const day = change.day ?? valid ?? now
  const [hours, minutes] = (
    change.time ?? (valid ? homeReminderTime(valid.toISOString()) : '09:00')
  )
    .split(':')
    .map(Number)
  const due = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hours ?? 9, minutes ?? 0)
  return due.toISOString()
}

/** A due's local time of day as `HH:MM`. */
export function homeReminderTime(due: string): string {
  const date = new Date(due)
  if (Number.isNaN(date.getTime())) return '09:00'
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate())

/**
 * A reminder's due label: "Today 15:00", "Tomorrow 09:00", a weekday within a
 * week, else a date; `short` is the part a row has room for ("15:00",
 * "Tomorrow"); `overdue` once the time has passed.
 */
export function homeReminderDueLabel(
  due: string,
  now: Date
): { label: string; short: string; overdue: boolean } | undefined {
  const date = new Date(due)
  if (Number.isNaN(date.getTime())) return undefined
  const days = Math.round((startOfDay(date).getTime() - startOfDay(now).getTime()) / 86_400_000)
  const time = zonedDateFormat('home-reminder-time', undefined, {
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
  const day =
    days === 0
      ? 'Today'
      : days === 1
        ? 'Tomorrow'
        : days === -1
          ? 'Yesterday'
          : days > 1 && days < 7
            ? zonedDateFormat('home-reminder-weekday', undefined, { weekday: 'short' }).format(date)
            : zonedDateFormat('home-reminder-month-day', undefined, {
                month: 'short',
                day: 'numeric',
              }).format(date)
  // One line per reminder: today shows its time, any other day its name.
  return {
    label: `${day} ${time}`,
    short: days === 0 ? time : day,
    overdue: date.getTime() < now.getTime(),
  }
}
