/**
 * Reference equivalence for Home's layout, usage, gauge-label and settings helpers across randomized
 * operands, plus the security-sensitive normalization edges (bounded widget counts, prototype
 * keys) and the reminder picker's local-time path.
 */
import { expect, test } from 'bun:test'
import {
  balanceHomeLayout,
  defaultHomeLayout,
  defaultHomeLayout3,
  homeDisplayColumns,
  homeGaugeLabel,
  homeLayoutFor,
  homeReminderAt,
  homeUsageSections,
  moveHomeWidget,
  normalizeHomeSettings,
  placeHomeWidgets,
  stepHomeWidget,
  type HomeColumns,
  type HomeLayout3,
  type HomeWidgetId,
  type HomeWidgetPlacement,
} from '../../src/home-settings'

type Random = () => number
function randomSource(seed: number): Random {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100_0000_0000
  }
}

const pick = <T>(random: Random, values: readonly T[]): T =>
  values[Math.floor(random() * values.length)]!

const shownForLayout = (id: HomeWidgetId) => id.charCodeAt(id.length - 1) % 3 !== 0
const shownExceptC = (id: string) => id !== 'c'
const referenceGaugeColumns = (count: number) => (count <= 2 ? 2 : count === 3 ? 3 : 4)
const referenceGaugeRows = <T>(list: readonly T[]): T[][] => {
  const columns = referenceGaugeColumns(list.length)
  const rows: T[][] = []
  for (let index = 0; index < list.length; index += columns)
    rows.push(list.slice(index, index + columns))
  return rows
}
const fitsReferenceGauge = (text: string) => text.length <= 10

const referencePlaceHomeWidgets = <L extends HomeColumns>(
  layout: L,
  widgets: readonly HomeWidgetPlacement[]
): L => {
  const columns = layout.map((column) => [...column])
  const placed = new Set(columns.flat())
  for (const widget of widgets)
    if (!placed.has(widget.id))
      columns[Math.min(widget.defaultColumn ?? 1, columns.length - 1)]!.push(widget.id)
  return Object.freeze(columns.map((column) => Object.freeze([...column]))) as unknown as L
}

const referenceHomeLayoutFor = <L extends HomeColumns>(
  layout: L,
  widgets: readonly HomeWidgetPlacement[]
): L => {
  const offered = new Set(widgets.map((widget) => widget.id))
  return Object.freeze(
    referencePlaceHomeWidgets(layout, widgets)
      .map((column) => column.filter((id) => offered.has(id)))
      .map((column) => Object.freeze([...column]))
  ) as unknown as L
}

const referenceMoveHomeWidget = <L extends HomeColumns>(
  layout: L,
  id: HomeWidgetId,
  column: number,
  before?: HomeWidgetId,
  single = false
): L => {
  const display = (single ? [layout.flat()] : layout.map((ids) => [...ids])).map((ids) =>
    ids.filter((candidate) => candidate !== id)
  )
  const into = display[Math.min(Math.max(column, 0), display.length - 1)]!
  const at = before && before !== id ? into.indexOf(before) : -1
  into.splice(at < 0 ? into.length : at, 0, id)
  if (!single) return Object.freeze(display.map((ids) => Object.freeze([...ids]))) as unknown as L
  const order = into
  const index = order.indexOf(id)
  const neighbour = order[index + 1] ?? order[index - 1]
  const target = neighbour === undefined ? 0 : layout.findIndex((ids) => ids.includes(neighbour))
  const next = layout.map((ids) => ids.filter((candidate) => candidate !== id))
  const ids = next[target]!
  const position = order[index + 1] === undefined ? ids.length : ids.indexOf(order[index + 1]!)
  ids.splice(position, 0, id)
  return Object.freeze(next.map((nextIds) => Object.freeze([...nextIds]))) as unknown as L
}

const referenceStepHomeWidget = <L extends HomeColumns>(
  layout: L,
  id: HomeWidgetId,
  direction: 'up' | 'down' | 'left' | 'right',
  shown: (id: HomeWidgetId) => boolean,
  single = false
): L => {
  const display = single ? [layout.flat()] : layout
  const from = display.findIndex((ids) => ids.includes(id))
  if (from < 0) return layout
  const visible = (column: number) =>
    (display[column] ?? []).filter((candidate) => shown(candidate) || candidate === id)
  const own = visible(from)
  const index = own.indexOf(id)
  if (direction === 'up')
    return index > 0 ? referenceMoveHomeWidget(layout, id, from, own[index - 1], single) : layout
  if (direction === 'down')
    return index < own.length - 1
      ? referenceMoveHomeWidget(layout, id, from, own[index + 2], single)
      : layout
  const to = from + (direction === 'left' ? -1 : 1)
  if (to < 0 || to >= display.length) return layout
  return referenceMoveHomeWidget(layout, id, to, visible(to)[index], single)
}

const referenceBalanceHomeLayout = (
  layout: HomeLayout3,
  shown: (id: HomeWidgetId) => boolean
): HomeLayout3 => {
  const columns = layout.map((ids) => [...ids])
  const count = (column: number) => columns[column]!.filter(shown).length
  const total = count(0) + count(1) + count(2)
  if (total < 3) return layout
  let moved = false
  while (count(2) < Math.floor(total / 3)) {
    const from = count(0) >= count(1) ? 0 : 1
    const last = columns[from]!.findLast(shown)
    if (last === undefined) break
    columns[from] = columns[from]!.filter((candidate) => candidate !== last)
    columns[2]!.unshift(last)
    moved = true
  }
  return moved
    ? (Object.freeze(columns.map((ids) => Object.freeze([...ids]))) as unknown as HomeLayout3)
    : layout
}

test('layout placement, moves, keyboard steps and balancing match the reference for randomized inputs', () => {
  const random = randomSource(0x51a7)
  const ids = Array.from({ length: 12 }, (_, index) => `w-${index}`)
  const widgetIds = [...ids, 'unoffered-extra']
  const columns = (width: 2 | 3): HomeWidgetId[][] =>
    Array.from({ length: width }, () => {
      const length = Math.floor(random() * 7)
      return Array.from({ length }, () => pick(random, widgetIds))
    })
  const shown = shownForLayout

  for (let attempt = 0; attempt < 200; attempt += 1) {
    const width = pick(random, [2, 3] as const)
    const layout = columns(width) as HomeColumns
    const placements: HomeWidgetPlacement[] = widgetIds
      .filter(() => random() < 0.7)
      .map((id) => ({
        id,
        defaultColumn: pick(random, [undefined, 0, 1, 2] as const),
      }))
    if (random() < 0.2) placements.push({ ...placements[0]! })

    expect(placeHomeWidgets(layout, placements)).toEqual(
      referencePlaceHomeWidgets(layout, placements)
    )
    expect(homeLayoutFor(layout, placements)).toEqual(referenceHomeLayoutFor(layout, placements))
    const displayCount = pick(random, [1, 2, 3] as const)
    expect(homeDisplayColumns(layout, displayCount)).toEqual(
      displayCount === 1 ? [layout.flat()] : layout.map((column) => [...column])
    )

    const id = pick(random, [...ids, 'absent-id'])
    const before = pick(random, [undefined, ...ids])
    const single = random() < 0.35
    const column = Math.floor(random() * 5) - 1
    expect(moveHomeWidget(layout, id, column, before, single)).toEqual(
      referenceMoveHomeWidget(layout, id, column, before, single)
    )

    const direction = pick(random, ['up', 'down', 'left', 'right'] as const)
    expect(stepHomeWidget(layout, id, direction, shown, single)).toEqual(
      referenceStepHomeWidget(layout, id, direction, shown, single)
    )

    const layout3 = columns(3) as HomeLayout3
    expect(balanceHomeLayout(layout3, shown)).toEqual(referenceBalanceHomeLayout(layout3, shown))
  }
})

test('balancing a sparse third column keeps the reference order', () => {
  const layout: HomeLayout3 = [['a', 'b', 'c', 'd', 'e'], ['f', 'g', 'h', 'i'], []]
  expect(balanceHomeLayout(layout, shownExceptC)).toEqual(
    referenceBalanceHomeLayout(layout, shownExceptC)
  )
  expect(balanceHomeLayout(defaultHomeLayout3, () => true)).toBe(defaultHomeLayout3)
  expect(defaultHomeLayout).toEqual([
    ['running', 'pull-requests', 'usage', 'tasks'],
    ['needs-you', 'reminders', 'recent'],
  ])
})

type UsageItem = { id: string; kind?: 'subscription' | 'api_credits'; family?: string }

const referenceUsageSections = (items: readonly UsageItem[]) => {
  const subs: UsageItem[] = []
  const apis: UsageItem[] = []
  items.forEach((item) => {
    if (item.kind === 'api_credits') apis.push(item)
    else subs.push(item)
  })
  if (subs.length === 0)
    return {
      subscriptions: [],
      apiCredits: referenceGaugeRows(apis),
      columns: referenceGaugeColumns(apis.length),
    }
  if (apis.length === 0)
    return {
      subscriptions: referenceGaugeRows(subs),
      apiCredits: [],
      columns: referenceGaugeColumns(subs.length),
    }
  const subCols: (UsageItem | undefined)[] = subs
  const apiCols: (UsageItem | undefined)[] = subs.map(() => undefined)
  const slots = new Map<string, number[]>()
  for (let index = subs.length - 1; index >= 0; index--) {
    const family = subs[index]!.family
    if (family === undefined) continue
    const indices = slots.get(family)
    if (indices) indices.push(index)
    else slots.set(family, [index])
  }
  const unmatched: UsageItem[] = []
  for (const api of apis) {
    const matchIndex = api.family === undefined ? undefined : slots.get(api.family)?.pop()
    if (matchIndex !== undefined) apiCols[matchIndex] = api
    else unmatched.push(api)
  }
  let slot = 0
  for (const api of unmatched) {
    while (slot < apiCols.length && apiCols[slot] !== undefined) slot += 1
    if (slot < apiCols.length) apiCols[slot] = api
    else {
      subCols.push(undefined)
      apiCols.push(api)
    }
  }
  const columns = referenceGaugeColumns(subCols.length)
  const chunk = (list: readonly (UsageItem | undefined)[]) => {
    const rows: (UsageItem | undefined)[][] = []
    for (let index = 0; index < list.length; index += columns) {
      const slice = list.slice(index, index + columns)
      if (slice.some((entry) => entry !== undefined)) rows.push(slice)
    }
    return rows
  }
  return { subscriptions: chunk(subCols), apiCredits: chunk(apiCols), columns }
}

test('usage sections keep exact alignment, padding and overflow for randomized lists', () => {
  const random = randomSource(0x0a11)
  const families = [undefined, '', 'a', 'b', 'c', 'd']
  const kinds = ['subscription', 'api_credits', undefined] as const
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const count = Math.floor(random() * 26)
    const items: UsageItem[] = Array.from({ length: count }, (_, index) => ({
      id: `u-${index}`,
      kind: pick(random, kinds),
      family: pick(random, families),
    }))
    expect(homeUsageSections(items)).toEqual(referenceUsageSections(items))
  }
})

const referenceGaugeLabel = (label: string): string => {
  const GAUGE_PLANS = new Set(['max', 'pro', 'team', 'ultra'])
  const GAUGE_WINDOWS: readonly [RegExp, string, string][] = [
    [/^(\d+)[- ]?h(ou)?rs?$/i, '$1h', '$1h'],
    [/^(hourly|hour)$/i, 'hour', 'h'],
    [/^(daily|day|today)$/i, 'day', 'd'],
    [/^(weekly|week|7[- ]?day)$/i, 'week', 'wk'],
    [/^(monthly|month|30[- ]?day)$/i, 'month', 'mo'],
  ]
  const [product = '', windowName = ''] = label.split('·').map((part) => part.trim())
  const words = product.split(/\s+/).filter(Boolean)
  const last = words.at(-1) ?? ''
  const name = words.length > 1 && GAUGE_PLANS.has(last.toLowerCase()) ? last : (words[0] ?? '')
  const match = GAUGE_WINDOWS.find(([pattern]) => pattern.test(windowName))
  const fits = fitsReferenceGauge
  if (match) {
    const [pattern, long, short] = match
    for (const form of [long, short]) {
      const candidate = `${name} ${windowName.replace(pattern, form)}`
      if (fits(candidate)) return candidate
    }
  }
  return fits(name) ? name : name.slice(0, 10)
}

test('gauge labels match the reference on edge and randomized inputs and cache safely', () => {
  const labels = [
    '',
    '   ',
    '·',
    'A·B',
    'A·B·C',
    '  Claude   Max  ·  5-hour  ',
    'Claude Max · 5-HOURS',
    'Claude Max · 5 hours',
    'ChatGPT Plus · 7-day',
    'ChatGPT Plus · 7 day',
    'OpenCode Go · month',
    'Codex · weekly',
    'A B Max · hourly',
    'A B Ultra · monthly',
    'A B Pro · daily',
    'A B Team · today',
    'A B Max · week',
    'A B Max · 30-day',
    'LongProviderName Max · 5-hour',
    'LongProviderName · weekly',
    'Supercalifragilistic',
    'Pi credits',
  ]
  const products = ['Claude Max', 'ChatGPT Plus', 'OpenCode Go', 'Codex', 'A B Pro', 'Single', '']
  const windows = [
    '',
    '5-hour',
    'hourly',
    'daily',
    'weekly',
    '30-day',
    'month',
    'nonsense',
    '7 day',
  ]
  const random = randomSource(0x1abe1)
  for (let attempt = 0; attempt < 700; attempt += 1) {
    const product = pick(random, products)
    const windowName = pick(random, windows)
    labels.push(`${product}${random() < 0.9 ? ' · ' : ''}${windowName}`)
  }
  for (const label of labels) expect(homeGaugeLabel(label)).toBe(referenceGaugeLabel(label))

  // Cached hits parse nothing: a split spy sees no work for the warmed labels.
  const subset = labels.slice(0, 60)
  const expected = subset.map(referenceGaugeLabel)
  subset.forEach((label) => homeGaugeLabel(label))
  const originalSplit = String.prototype.split
  let splits = 0
  // oxlint-disable-next-line no-extend-native
  String.prototype.split = function (...args: Parameters<string['split']>) {
    splits += 1
    return originalSplit.apply(this, args)
  } as typeof String.prototype.split
  try {
    for (let round = 0; round < 5; round += 1)
      for (let index = 0; index < subset.length; index += 1)
        expect(homeGaugeLabel(subset[index]!)).toBe(expected[index])
  } finally {
    // oxlint-disable-next-line no-extend-native
    String.prototype.split = originalSplit
  }
  expect(splits).toBe(0)
})

test('normalization keeps prototype-named widget keys as own frozen data and caps stored operands', () => {
  const parsed = JSON.parse(
    '{"version":1,"widgets":{"__proto__":true,"constructor":false,"tasks":true}}'
  ) as Record<string, unknown>
  const settings = normalizeHomeSettings(parsed)
  expect(Object.hasOwn(settings.widgets, '__proto__')).toBe(true)
  expect(Object.hasOwn(settings.widgets, 'constructor')).toBe(true)
  expect(settings.widgets.__proto__).toBe(true)
  expect(settings.widgets.constructor).toBe(false)
  expect(Object.getPrototypeOf(settings.widgets)).toBe(Object.prototype)
  expect(Object.isFrozen(settings.widgets)).toBe(true)
  expect(settings.layout).toEqual(defaultHomeLayout)
  expect(settings.layout3).toEqual(defaultHomeLayout3)
})

test('reminder picker does not round-trip the current due through ISO text', () => {
  const now = new Date(2026, 11, 5, 14, 12)
  const current = new Date(2026, 11, 6, 17, 30).toISOString()
  const original = Date.prototype.toISOString
  let calls = 0
  // oxlint-disable-next-line no-extend-native
  Date.prototype.toISOString = function countedToISOString(this: Date) {
    calls += 1
    return original.call(this)
  }
  try {
    const moved = new Date(homeReminderAt(current, now, { day: new Date(2026, 11, 9) }))
    expect([moved.getFullYear(), moved.getMonth(), moved.getDate()]).toEqual([2026, 11, 9])
    expect([moved.getHours(), moved.getMinutes()]).toEqual([17, 30])
  } finally {
    // oxlint-disable-next-line no-extend-native
    Date.prototype.toISOString = original
  }
  expect(calls).toBe(1)
})
