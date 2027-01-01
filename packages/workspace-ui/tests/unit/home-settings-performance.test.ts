/**
 * Warm timings and deterministic work counts for Home's local settings at scale: one record with
 * the most widgets Home keeps, three columns, many usage gauges and reminder rows. Load, unchanged
 * read/save, update/validation, layout projection, gauges and reminder labels stay bounded and do
 * not re-parse or re-normalize unchanged records.
 */
import { expect, test } from 'bun:test'
import {
  balanceHomeLayout,
  defaultHomeLayout,
  defaultHomeLayout3,
  defaultHomeSettings,
  formatHomeClock,
  homeDisplayColumns,
  homeGaugeLabel,
  homeLayoutFor,
  homeReminderDueLabel,
  homeUsageSections,
  mergeHomeSettings,
  normalizeHomeSettings,
  placeHomeWidgets,
  readHomeSettings,
  resolveHomeBackground,
  writeHomeSettings,
  type HomeLayout,
  type HomeLayout3,
  type HomeWidgetPlacement,
} from '../../src/home-settings'

const BUILT_INS = [...new Set(defaultHomeLayout.flat())]
const CUSTOM_WIDGETS = Array.from(
  { length: 64 - BUILT_INS.length },
  (_, index) => `dev-app-widget-${index}`
)
const WIDGET_IDS = [...BUILT_INS, ...CUSTOM_WIDGETS]
expect(WIDGET_IDS).toHaveLength(64)

const splitColumns = <L extends readonly (readonly string[])[]>(
  columns: number,
  ids: readonly string[]
): L => {
  const result: string[][] = Array.from({ length: columns }, () => [])
  ids.forEach((id, index) => result[index % columns]!.push(id))
  return result as unknown as L
}

function fixtureRecord() {
  const widgets: Record<string, boolean> = {}
  WIDGET_IDS.forEach((id, index) => {
    widgets[id] = index % 3 !== 0
  })
  return {
    version: 1,
    background: 'catalog',
    backgroundChosen: true,
    imageMode: 'catalog',
    catalog: { dark: 'moonlit-harbor', light: 'seaside-balcony' },
    color: 'theme',
    rotation: 'daily',
    dim: 35,
    widgets,
    layout: splitColumns<HomeLayout>(2, WIDGET_IDS),
    layout3: splitColumns<HomeLayout3>(3, WIDGET_IDS),
    layout3Arranged: true,
    usageView: 'gauges',
    clock: '24h',
    greeting: true,
    focus: true,
    openOnLaunch: false,
  }
}

const fixtureRaw = JSON.stringify(fixtureRecord())
const fixtureSettings = normalizeHomeSettings(JSON.parse(fixtureRaw))
const parsedFixture = JSON.parse(fixtureRaw) as Record<string, unknown>
const shownWidget = (id: string) => !id.endsWith('-0')

function memoryStorage(initial: string) {
  const values = new Map<string, string>([['adea:home-settings:v1', initial]])
  const counts = { reads: 0, writes: 0 }
  const storage = {
    getItem(key: string) {
      counts.reads += 1
      return values.get(key) ?? null
    },
    setItem(key: string, value: string) {
      counts.writes += 1
      values.set(key, value)
    },
  }
  return { values, counts, storage }
}

const timing = (samples: number[]) => {
  const sorted = samples.toSorted((left, right) => left - right)
  const median = sorted[Math.floor(sorted.length / 2)]!
  const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!
  return { median, p95 }
}

function bench(label: string, iterations: number, body: () => void) {
  for (let index = 0; index < 5; index += 1) body()
  const samples: number[] = []
  for (let index = 0; index < iterations; index += 1) {
    const started = performance.now()
    body()
    samples.push(performance.now() - started)
  }
  const { median, p95 } = timing(samples)
  console.log(`${label}: median=${median.toFixed(3)}ms p95=${p95.toFixed(3)}ms`)
  return { median, p95 }
}

const countJsonParse = (body: () => void) => {
  const original = JSON.parse
  let calls = 0
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    calls += 1
    return original(...args)
  }) as typeof JSON.parse
  try {
    body()
  } finally {
    JSON.parse = original
  }
  return calls
}

type OperandCounts = {
  indexReads: number
  propertyReads: number
  lengthReads: number
  iterations: number
  keys: number
}
const emptyCounts = (): OperandCounts => ({
  indexReads: 0,
  propertyReads: 0,
  lengthReads: 0,
  iterations: 0,
  keys: 0,
})

/** Counts deterministic array/object operand reads and iteration/ownKeys traversals. */
function tracked<T>(value: T, counts: OperandCounts): T {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    const proxied = value.map((entry) => tracked(entry, counts))
    return new Proxy(proxied, {
      get(target, prop, receiver) {
        if (prop === Symbol.iterator) counts.iterations += 1
        else if (prop === 'length') counts.lengthReads += 1
        else if (typeof prop === 'string') {
          if (/^\d+$/.test(prop)) counts.indexReads += 1
          else counts.propertyReads += 1
        }
        return Reflect.get(target, prop, receiver)
      },
    }) as T
  }
  const proxied: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) proxied[key] = tracked(entry, counts)
  return new Proxy(proxied, {
    get(target, prop, receiver) {
      if (typeof prop === 'string') counts.propertyReads += 1
      else if (prop === Symbol.iterator) counts.iterations += 1
      return Reflect.get(target, prop, receiver)
    },
    ownKeys(target) {
      counts.keys += 1
      return Reflect.ownKeys(target)
    },
  }) as T
}

test('settings load, validation, refresh and save stay bounded and avoid reparsing unchanged records', () => {
  // Normalizing a realistic large record reads each stored field once.
  const operand = emptyCounts()
  const loaded = normalizeHomeSettings(tracked(fixtureRecord(), operand))
  expect(loaded.layout).toEqual(fixtureSettings.layout)
  expect(loaded.layout3).toEqual(fixtureSettings.layout3)
  expect(loaded.widgets).toEqual(fixtureSettings.widgets)
  expect(operand.iterations).toBe(0)
  expect(operand.keys).toBe(1)
  expect(operand.indexReads).toBeLessThanOrEqual(2 * WIDGET_IDS.length + 8)
  expect(operand.propertyReads).toBeLessThanOrEqual(WIDGET_IDS.length + 64)
  console.log('normalize operands', JSON.stringify(operand), 'bytes', fixtureRaw.length)

  // Oversized stored records stop reading after Home's widget cap instead of scanning all entries.
  const oversized = fixtureRecord()
  const oversizedWidgets: Record<string, boolean> = {}
  const oversizedColumn: string[] = []
  for (let index = 0; index < 500; index += 1) {
    const id = `dev-app-widget-${index}`
    oversizedWidgets[id] = index % 2 === 0
    oversizedColumn.push(id)
  }
  oversized.widgets = oversizedWidgets
  oversized.layout = [oversizedColumn, [...oversizedColumn]]
  oversized.layout3 = [oversizedColumn, [...oversizedColumn], [...oversizedColumn]]
  const oversizedCounts = emptyCounts()
  const capped = normalizeHomeSettings(tracked(oversized, oversizedCounts))
  expect(Object.keys(capped.widgets)).toHaveLength(64)
  expect(capped.layout[0].slice(0, 64)).toEqual(oversizedColumn.slice(0, 64))
  expect(oversizedCounts.iterations).toBe(0)
  expect(oversizedCounts.keys).toBe(1)
  expect(oversizedCounts.indexReads).toBeLessThanOrEqual(2 * (64 + 4))
  expect(oversizedCounts.propertyReads).toBeLessThanOrEqual(64 + 48)
  console.log('oversized normalize operands', JSON.stringify(oversizedCounts))

  const normalizeLoad = bench('load/normalize parsed record', 400, () =>
    normalizeHomeSettings(parsedFixture)
  )
  expect(normalizeLoad.p95).toBeLessThan(200)
  bench('load/JSON.parse+normalize record', 200, () =>
    normalizeHomeSettings(JSON.parse(fixtureRaw))
  )

  // Unchanged refresh: a cache hit returns the same frozen settings without parsing again.
  const unchangedRaw = JSON.stringify({ ...fixtureRecord(), unused: 'refresh-cache-fixture' })
  const unchanged = memoryStorage(unchangedRaw)
  const firstRead = readHomeSettings(() => unchanged.storage)
  expect(firstRead).toEqual(fixtureSettings)
  expect(Object.isFrozen(firstRead)).toBe(true)
  const readParses = countJsonParse(() => {
    for (let index = 0; index < 100; index += 1)
      expect(readHomeSettings(() => unchanged.storage)).toBe(firstRead)
  })
  expect(readParses).toBe(0)
  expect(unchanged.counts.reads).toBe(100 + 1)
  const readBench = bench('unchanged read x100', 50, () => {
    for (let index = 0; index < 100; index += 1) readHomeSettings(() => unchanged.storage)
  })
  expect(readBench.p95).toBeLessThan(100)

  // A changed record misses the cache; an unusable record is still quarantined every read.
  unchanged.storage.setItem(
    'adea:home-settings:v1',
    JSON.stringify({ ...fixtureRecord(), dim: 40 })
  )
  expect(readHomeSettings(() => unchanged.storage).dim).toBe(40)
  const updatedParses = countJsonParse(() =>
    expect(readHomeSettings(() => unchanged.storage).dim).toBe(40)
  )
  expect(updatedParses).toBe(0)
  unchanged.values.set('adea:home-settings:v1', '{not json')
  const badParses = countJsonParse(() => {
    for (let index = 0; index < 2; index += 1)
      expect(readHomeSettings(() => unchanged.storage)).toBe(defaultHomeSettings)
  })
  expect(badParses).toBe(2)
  expect(unchanged.values.get('adea:home-settings:v1:quarantine:v1')).toBe('{not json')

  // The read cache is bounded: more unique records than it keeps re-parse after eviction.
  for (let index = 0; index < 10; index += 1) {
    const raw = JSON.stringify({ ...fixtureRecord(), unused: `evict-${index}` })
    expect(readHomeSettings(() => memoryStorage(raw).storage).dim).toBe(35)
  }
  const evictedRaw = JSON.stringify({ ...fixtureRecord(), unused: 'evict-0' })
  const evictedStorage = memoryStorage(evictedRaw)
  const evictedParses = countJsonParse(() => {
    expect(readHomeSettings(() => evictedStorage.storage).dim).toBe(35)
    expect(readHomeSettings(() => evictedStorage.storage).dim).toBe(35)
  })
  expect(evictedParses).toBe(1)

  // Unchanged save: equal stored text needs no parse and still writes the same serialized record.
  const serialized = JSON.stringify(fixtureSettings)
  const saveStorage = memoryStorage(serialized)
  const saveParses = countJsonParse(() => {
    for (let index = 0; index < 100; index += 1)
      expect(writeHomeSettings(() => saveStorage.storage, fixtureSettings)).toBe(true)
  })
  expect(saveParses).toBe(0)
  expect(saveStorage.counts.writes).toBe(100)
  expect(saveStorage.values.get('adea:home-settings:v1')).toBe(serialized)
  const saveBench = bench('unchanged save x100', 50, () => {
    for (let index = 0; index < 100; index += 1)
      writeHomeSettings(() => saveStorage.storage, fixtureSettings)
  })
  expect(saveBench.p95).toBeLessThan(500)

  // A changed record still validates the saved record once, and damaged ones are quarantined.
  const changed = { ...fixtureSettings, dim: 40 }
  const changedStorage = memoryStorage(serialized)
  const changedParses = countJsonParse(() => {
    expect(writeHomeSettings(() => changedStorage.storage, changed)).toBe(true)
    expect(writeHomeSettings(() => changedStorage.storage, changed)).toBe(true)
  })
  expect(changedParses).toBe(1)
  expect(changedStorage.values.has('adea:home-settings:v1:quarantine:v1')).toBe(false)
  const brokenStorage = memoryStorage('{not json')
  const brokenParses = countJsonParse(() => {
    expect(writeHomeSettings(() => brokenStorage.storage, fixtureSettings)).toBe(true)
  })
  expect(brokenParses).toBe(1)
  expect(brokenStorage.values.get('adea:home-settings:v1:quarantine:v1')).toBe('{not json')
  expect(brokenStorage.values.get('adea:home-settings:v1')).toBe(serialized)

  // Updates merge another window's saved fields with this window's changes.
  let updateParses = 0
  const updateBench = bench('update read+merge+save x20', 50, () => {
    const store = memoryStorage(serialized)
    updateParses = countJsonParse(() => {
      for (let index = 0; index < 20; index += 1) {
        const next = { ...fixtureSettings, dim: 40 }
        const merged = mergeHomeSettings(
          readHomeSettings(() => store.storage),
          fixtureSettings,
          next
        )
        writeHomeSettings(() => store.storage, merged)
      }
    })
  })
  expect(updateParses).toBe(1)
  expect(updateBench.p95).toBeLessThan(200)
})

test('layout projection, balancing, gauges and reminder formatting keep exact bounded work', () => {
  const placements: HomeWidgetPlacement[] = WIDGET_IDS.map((id, index) => ({
    id,
    defaultColumn: (index % 3) as 0 | 1 | 2,
  }))

  const layoutCounts = emptyCounts()
  homeLayoutFor(tracked(fixtureSettings.layout3, layoutCounts), placements)
  expect(layoutCounts.iterations).toBe(0)
  expect(layoutCounts.indexReads).toBe(WIDGET_IDS.length + fixtureSettings.layout3.length)
  const widgetCounts = emptyCounts()
  homeLayoutFor(fixtureSettings.layout3, tracked(placements, widgetCounts))
  expect(widgetCounts.iterations).toBe(0)
  expect(widgetCounts.indexReads).toBe(placements.length)
  expect(widgetCounts.propertyReads).toBe(placements.length)
  expect(widgetCounts.lengthReads).toBeLessThanOrEqual(4)
  console.log('homeLayoutFor operands', JSON.stringify({ layoutCounts, widgetCounts }))
  const layoutBench = bench('homeLayoutFor', 2000, () =>
    homeLayoutFor(fixtureSettings.layout3, placements)
  )
  expect(layoutBench.p95).toBeLessThan(100)
  bench('placeHomeWidgets', 2000, () => placeHomeWidgets(fixtureSettings.layout3, placements))
  bench('homeDisplayColumns', 2000, () => homeDisplayColumns(fixtureSettings.layout3, 3))

  // Balancing needs only one shown() call per card plus each card it moves.
  let shownCalls = 0
  const countedShown = (id: string) => {
    shownCalls += 1
    return shownWidget(id)
  }
  const balanced = balanceHomeLayout(fixtureSettings.layout3, countedShown)
  expect(shownCalls).toBe(WIDGET_IDS.length)
  expect(balanced).toEqual(fixtureSettings.layout3)
  const sparse: HomeLayout3 = [
    splitColumns<HomeLayout3>(3, WIDGET_IDS)[0],
    splitColumns<HomeLayout3>(3, WIDGET_IDS)[1],
    [],
  ]
  shownCalls = 0
  const sparseBalanced = balanceHomeLayout(sparse, countedShown)
  expect(sparseBalanced.flat()).toHaveLength(sparse.flat().length)
  expect(sparseBalanced[2]).toHaveLength(14)
  expect(shownCalls).toBeLessThanOrEqual(2 * WIDGET_IDS.length)
  console.log('balance shown calls', shownCalls)
  bench('balanceHomeLayout', 2000, () => balanceHomeLayout(fixtureSettings.layout3, shownWidget))

  // Usage grouping scans each item once and reads each family once.
  const usage = Array.from({ length: 240 }, (_, index) =>
    index % 2 === 0
      ? {
          id: `sub-${index}`,
          kind: 'subscription' as const,
          family: `family-${index % 37}`,
        }
      : {
          id: `api-${index}`,
          kind: 'api_credits' as const,
          family: `family-${index % 53}`,
        }
  )
  const usageCounts = emptyCounts()
  const sections = homeUsageSections(tracked(usage, usageCounts))
  expect(sections.columns).toBe(4)
  expect(usageCounts.iterations).toBe(0)
  expect(usageCounts.indexReads).toBe(usage.length)
  expect(usageCounts.propertyReads).toBe(usage.length * 2)
  console.log('usage operands', JSON.stringify(usageCounts))
  const usageBench = bench('homeUsageSections', 500, () => homeUsageSections(usage))
  expect(usageBench.p95).toBeLessThan(100)

  // Gauge labels parse once per distinct label; repeated renders parse nothing.
  const labels = Array.from({ length: 120 }, (_, index) => {
    const product = ['Claude Max', 'ChatGPT Plus', 'OpenCode Go', 'Codex'][index % 4]
    const windowName = ['5-hour', 'weekly', 'month', 'hourly'][index % 4]
    return `${product} · ${windowName}`
  })
  labels.forEach((label) => homeGaugeLabel(label))
  const originalSplit = String.prototype.split
  let splits = 0
  // oxlint-disable-next-line no-extend-native
  String.prototype.split = function (...args: Parameters<string['split']>) {
    splits += 1
    return originalSplit.apply(this, args)
  } as typeof String.prototype.split
  try {
    for (let round = 0; round < 10; round += 1) for (const label of labels) homeGaugeLabel(label)
  } finally {
    // oxlint-disable-next-line no-extend-native
    String.prototype.split = originalSplit
  }
  expect(splits).toBe(0)
  const gaugeBench = bench('homeGaugeLabel x120 cached', 300, () => {
    for (const label of labels) homeGaugeLabel(label)
  })
  expect(gaugeBench.p95).toBeLessThan(100)

  // Reminder labels/clock reuse each formatter's text for an unchanged instant and zone.
  const now = new Date(2026, 10, 13, 14, 20)
  const dueStrings = Array.from({ length: 120 }, (_, index) =>
    new Date(2026, 10, 13 + (index % 9), 8 + (index % 12), index % 60).toISOString()
  )
  dueStrings.forEach((due) => homeReminderDueLabel(due, now, '24h'))
  formatHomeClock(now, '24h')
  const descriptor = Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype, 'format')!
  let formats = 0
  Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', {
    configurable: true,
    get() {
      const bound = descriptor.get!.call(this) as (date: Date) => string
      return (date: Date) => {
        formats += 1
        return bound(date)
      }
    },
  })
  try {
    for (let round = 0; round < 10; round += 1) {
      for (const due of dueStrings) homeReminderDueLabel(due, now, '24h')
      formatHomeClock(now, '24h')
    }
  } finally {
    Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', descriptor)
  }
  expect(formats).toBe(0)
  const reminderBench = bench('homeReminderDueLabel x120 cached', 300, () => {
    for (const due of dueStrings) homeReminderDueLabel(due, now, '24h')
  })
  expect(reminderBench.p95).toBeLessThan(200)
  bench('formatHomeClock cached', 10000, () => formatHomeClock(now, '24h'))

  bench('resolveHomeBackground', 10000, () =>
    resolveHomeBackground(fixtureSettings, {
      theme: 'dark',
      now: new Date(2026, 10, 13, 14, 20),
      launchSeed: 7,
      hasUpload: false,
    })
  )
  expect(defaultHomeSettings.layout3).toBe(defaultHomeLayout3)
})
