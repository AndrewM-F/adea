/**
 * Warm timings and deterministic work counts for Agent view's Synced surface with 1,000 items:
 * grouping and selection lookup, unchanged refreshes, sync updates, author labels, device
 * projections, row DOM retention and date/relative-time formatting.
 */
import { afterAll, afterEach, expect, setSystemTime, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RelayMachine } from '@adea-ai/api-client/relay-machines'
import type { SyncedItem, SyncedLibrary, SyncedSnapshot } from '@adea-ai/api-client/synced-library'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { SyncedSurface } = await import('../../src/synced-surface')

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
  setSystemTime()
})

const BASE_TIME = new Date(2026, 0, 15, 12, 30, 0, 0)
const BASE_MS = BASE_TIME.getTime()
const ITEM_COUNT = 1_000
const FILE_COUNT = 800
const ARTIFACT_COUNT = 100
const SESSION_COUNT = 100
const MACHINE_COUNT = 24

type Fixture = Readonly<{
  items: SyncedItem[]
  snapshot: SyncedSnapshot
  machines: RelayMachine[]
}>

type Counts = {
  itemGets: number
  itemOwnKeys: number
  itemIterations: number
  itemIndexReads: number
  itemSearchCalls: number
  itemProps: Record<string, number>
  machineGets: number
  machineScans: number
  machineOwnKeys: number
  machineProps: Record<string, number>
}

const resetCounts = (counts: Counts) => {
  counts.itemGets = 0
  counts.itemOwnKeys = 0
  counts.itemIterations = 0
  counts.itemIndexReads = 0
  counts.itemSearchCalls = 0
  counts.itemProps = {}
  counts.machineGets = 0
  counts.machineScans = 0
  counts.machineOwnKeys = 0
  counts.machineProps = {}
}

const makeCounts = (): Counts => {
  const counts = {} as Counts
  resetCounts(counts)
  return counts
}

const bump = (record: Record<string, number>, key: string) => {
  record[key] = (record[key] ?? 0) + 1
}

const trackedItem = (item: SyncedItem, counts: Counts): SyncedItem =>
  new Proxy(item, {
    get(target, prop, receiver) {
      if (typeof prop === 'string') {
        counts.itemGets += 1
        bump(counts.itemProps, prop)
      }
      return Reflect.get(target, prop, receiver)
    },
    ownKeys(target) {
      counts.itemOwnKeys += 1
      return Reflect.ownKeys(target)
    },
  })

const trackedItems = (items: SyncedItem[], counts: Counts): SyncedItem[] =>
  new Proxy(items, {
    get(target, prop, receiver) {
      if (prop === Symbol.iterator) counts.itemIterations += 1
      else if (
        prop === 'find' ||
        prop === 'filter' ||
        prop === 'some' ||
        prop === 'every' ||
        prop === 'map' ||
        prop === 'forEach'
      )
        counts.itemSearchCalls += 1
      else if (typeof prop === 'string' && /^(0|[1-9]\d*)$/.test(prop)) counts.itemIndexReads += 1
      return Reflect.get(target, prop, receiver)
    },
  })

const trackedMachine = (machine: RelayMachine, counts: Counts): RelayMachine =>
  new Proxy(machine, {
    get(target, prop, receiver) {
      if (typeof prop === 'string') {
        counts.machineGets += 1
        bump(counts.machineProps, prop)
      }
      return Reflect.get(target, prop, receiver)
    },
    ownKeys(target) {
      counts.machineOwnKeys += 1
      return Reflect.ownKeys(target)
    },
  })

const trackedMachines = (machines: RelayMachine[], counts: Counts): RelayMachine[] =>
  new Proxy(machines, {
    get(target, prop, receiver) {
      if (
        prop === Symbol.iterator ||
        prop === 'filter' ||
        prop === 'map' ||
        prop === 'find' ||
        prop === 'some' ||
        prop === 'every'
      )
        counts.machineScans += 1
      return Reflect.get(target, prop, receiver)
    },
  })

const cloneAuthors = (authors: SyncedSnapshot['authors']): SyncedSnapshot['authors'] =>
  Object.fromEntries(Object.entries(authors).map(([key, author]) => [key, { ...author }]))

const cloneSnapshot = (snapshot: SyncedSnapshot): SyncedSnapshot => ({
  ...snapshot,
  authors: cloneAuthors(snapshot.authors),
  lastWrite: { ...snapshot.lastWrite },
  ...(snapshot.usage ? { usage: { ...snapshot.usage } } : {}),
})

function makeBaseItems(): SyncedItem[] {
  return Array.from({ length: ITEM_COUNT }, (_, index) => {
    const id = `item-${index}`
    const kind = index % 10 === 8 ? 'artifacts' : index % 10 === 4 ? 'sessions' : 'files'
    const name =
      kind === 'files'
        ? `file-${index}.md`
        : kind === 'artifacts'
          ? `artifact-${index}.html`
          : `part-${index}.json`
    const folder =
      kind === 'sessions'
        ? `${index % 3 === 0 ? 'Octy lead' : 'Claude Code'} ${String(1 + (index % 15)).padStart(2, '0')}-01 2026 ${String(10 + (index % 10))}00Z ${String(index).padStart(6, '0')}${
            index % 2 === 0 ? '/part' : ''
          }`
        : index % 3 === 0
          ? `Projects/Project ${index % 17}`
          : undefined
    const contentType =
      index % 4 === 0 ? 'text/markdown' : index % 4 === 1 ? 'image/png' : undefined
    const authorKeyId =
      index % 97 === 0
        ? 'k-unknown'
        : index % 53 === 0
          ? 'k-self'
          : kind === 'sessions' && index % 2 === 0
            ? 'k-session'
            : `k-device-${index % 10}`
    return Object.freeze({
      id,
      kind,
      name,
      ...(folder === undefined ? {} : { folder }),
      size: index === 0 ? 0 : 100 + index * 98_765,
      ...(contentType === undefined ? {} : { contentType }),
      modifiedAt: new Date(BASE_MS - index * 5 * 3_600_000).toISOString(),
      authorKeyId,
      conflict: index % 41 === 0,
    })
  })
}

function makeMachines(counts?: Counts): RelayMachine[] {
  return Array.from({ length: MACHINE_COUNT }, (_, index) => {
    const machine: RelayMachine = Object.freeze({
      runtimeNodeId: `node-${index}`,
      deviceId: `device-${index}`,
      name: `Machine ${index}`,
      manager: index === 3,
      state: index >= MACHINE_COUNT - 2 ? 'revoked' : index % 3 === 0 ? 'offline' : 'online',
      lastSeenAt: null,
    })
    return counts ? trackedMachine(machine, counts) : machine
  })
}

function makeSnapshot(items: SyncedItem[], over: Partial<SyncedSnapshot> = {}): SyncedSnapshot {
  const authors: Record<string, SyncedSnapshot['authors'][string]> = {}
  const lastWrite: Record<string, string> = {}
  for (let index = 0; index < 10; index += 1) {
    authors[`k-device-${index}`] = { kind: 'device', deviceId: `device-${index}` }
    lastWrite[`k-device-${index}`] = new Date(BASE_MS - index * 60_000).toISOString()
  }
  authors['k-session'] = { kind: 'session' }
  lastWrite['k-session'] = new Date(BASE_MS - 30 * 60_000).toISOString()
  return {
    items,
    waitingForKey: false,
    rejected: 0,
    lastWrite,
    authors,
    selfKeyId: 'k-self',
    usage: { usedBytes: 2_400_000_000, quotaBytes: 10_000_000_000 },
    ...over,
  }
}

function makeFixture(): Fixture {
  const items = makeBaseItems()
  const machines = makeMachines()
  return { items, snapshot: makeSnapshot(items), machines }
}

function trackedFixture(counts: Counts): Fixture {
  const items = makeBaseItems().map((item) => trackedItem(item, counts))
  const machines = makeMachines(counts)
  return {
    items,
    snapshot: makeSnapshot(trackedItems(items, counts)),
    machines: trackedMachines(machines, counts),
  }
}

function updateSnapshot(
  current: SyncedSnapshot,
  mode: 'unchanged' | 'update',
  nextItems: SyncedItem[],
  changedIndex?: number
): SyncedSnapshot {
  const next = cloneSnapshot(current)
  if (mode === 'unchanged') return next
  const changed = nextItems[changedIndex!]!
  return {
    ...next,
    items: nextItems,
    lastWrite: {
      ...next.lastWrite,
      [changed.authorKeyId]: new Date(BASE_MS + 60_000 + changedIndex!).toISOString(),
    },
  }
}

type FakeLibrary = Readonly<{
  library: SyncedLibrary
  setNext: (snapshot: SyncedSnapshot) => void
  refreshes: () => number
}>

function fakeLibrary(initial: SyncedSnapshot): FakeLibrary {
  let next = initial
  let refreshes = 0
  const library = {
    async refresh() {
      refreshes += 1
      return next
    },
    async open(opened: SyncedItem) {
      return { kind: 'text' as const, text: `preview:${opened.id}`, truncated: false }
    },
    async download() {
      return new Uint8Array([1])
    },
  } as unknown as SyncedLibrary
  return { library, setNext: (snapshot) => (next = snapshot), refreshes: () => refreshes }
}

const until = async (check: () => boolean, what: string, withinMs = 10_000): Promise<void> => {
  const deadline = performance.now() + withinMs
  let spins = 0
  for (;;) {
    flush()
    if (check()) return
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Promise.resolve()
    spins += 1
    if (spins % 64 === 0) await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

const text = () => document.body.textContent ?? ''
const previewText = () => document.querySelector('[role="region"]')?.textContent ?? ''
const allButtons = () => [...document.querySelectorAll('button')]
const buttonWith = (label: string) =>
  allButtons().find((button) => button.textContent?.includes(label))
const rowElements = () => [...document.querySelectorAll('tbody tr')]
const deviceElements = () => [...document.querySelectorAll('ul > li')]
const sameElements = (left: readonly Element[], right: readonly Element[]) =>
  left.length === right.length && left.every((element, index) => element === right[index])

const timing = (samples: number[]) => {
  const sorted = samples.toSorted((left, right) => left - right)
  const median = sorted[Math.floor(sorted.length / 2)]!
  const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!
  return { median, p95 }
}

const report = (label: string, samples: number[]) => {
  const { median, p95 } = timing(samples)
  console.log(`${label}: median=${median.toFixed(2)}ms p95=${p95.toFixed(2)}ms`)
  return { median, p95 }
}

const intlCounts = { date: 0, relative: 0 }

const countIntlFormats = <T,>(body: () => Promise<T>) => {
  const dateDescriptor = Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype, 'format')!
  const relativeDescriptor = Object.getOwnPropertyDescriptor(
    Intl.RelativeTimeFormat.prototype,
    'format'
  )!
  Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', {
    configurable: true,
    get() {
      const bound = dateDescriptor.get!.call(this) as (date: Date) => string
      return (date: Date) => {
        intlCounts.date += 1
        return bound(date)
      }
    },
  })
  const relativeFormat = Intl.RelativeTimeFormat.prototype.format
  Object.defineProperty(Intl.RelativeTimeFormat.prototype, 'format', {
    configurable: true,
    writable: true,
    value(this: Intl.RelativeTimeFormat, ...args: unknown[]) {
      intlCounts.relative += 1
      return relativeFormat.apply(this, args)
    },
  })
  return body().finally(() => {
    Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', dateDescriptor)
    Object.defineProperty(Intl.RelativeTimeFormat.prototype, 'format', relativeDescriptor)
  })
}

type Mounted = Readonly<{
  fixture: Fixture
  fake: FakeLibrary
  host: HTMLDivElement
  refreshButton: HTMLButtonElement
  dispose: () => void
}>

async function mountFixture(
  fixture: Fixture,
  fake: FakeLibrary = fakeLibrary(fixture.snapshot)
): Promise<Mounted> {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <SyncedSurface library={fake.library} machines={fixture.machines} refreshMs={3_600_000} />
    ),
    host
  )
  const mountedDispose = () => {
    dispose()
    host.remove()
  }
  disposers.push(mountedDispose)
  await until(() => rowElements().length === FILE_COUNT, 'the file rows')
  const refreshButton = buttonWith('Refresh') as HTMLButtonElement
  expect(refreshButton).toBeDefined()
  return {
    fixture,
    fake,
    host,
    refreshButton,
    dispose: () => {
      const index = disposers.indexOf(mountedDispose)
      if (index >= 0) disposers.splice(index, 1)
      mountedDispose()
    },
  }
}

const clickRefresh = async (mounted: Mounted, expected: number) => {
  mounted.refreshButton.click()
  await until(
    () => mounted.fake.refreshes() >= expected && mounted.refreshButton.disabled === false,
    'a refresh'
  )
}

const selectedPreview = async (button: HTMLButtonElement, id: string) => {
  button.click()
  await until(
    () => button.getAttribute('aria-pressed') === 'true' && previewText().includes(`preview:${id}`),
    `preview ${id}`
  )
}

test('1,000-item synced surface stays fast and keeps row/device DOM across refresh, update and selection', async () => {
  setSystemTime(BASE_TIME)
  await countIntlFormats(async () => {
    // One unmetered warm-up mount, then three measured mounts.
    const warm = makeFixture()
    const warmMounted = await mountFixture(warm)
    warmMounted.dispose()

    const mountSamples: number[] = []
    let mounted: Mounted | undefined
    for (let sample = 0; sample < 3; sample += 1) {
      mounted?.dispose()
      const fixture = makeFixture()
      const fake = fakeLibrary(fixture.snapshot)
      const start = performance.now()
      mounted = await mountFixture(fixture, fake)
      mountSamples.push(performance.now() - start)
    }
    const active = mounted!
    const { fake } = active
    let current = { ...active.fixture.snapshot }

    const tabs = [...document.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)
    expect(tabs).toEqual([
      `Files${FILE_COUNT}`,
      `Artifacts${ARTIFACT_COUNT}`,
      `Session history${SESSION_COUNT}`,
    ])
    const row2 = buttonWith('file-2.md')!.closest('tr')!
    const row53 = buttonWith('file-53.md')!.closest('tr')!
    const row990 = buttonWith('file-990.md')!.closest('tr')!
    expect(row2.textContent).toContain('Machine 2')
    expect(row53.textContent).toContain('This browser')
    expect(row990.textContent).toContain('Machine 0')
    // Session row labels (not visible in the Files tab yet, checked after switching later).

    const rowsBefore = rowElements()
    const devicesBefore = deviceElements()
    expect(rowsBefore).toHaveLength(FILE_COUNT)
    expect(devicesBefore).toHaveLength(MACHINE_COUNT - 2 + 1)
    const focusButton = buttonWith('file-10.md') as HTMLButtonElement
    focusButton.focus()
    expect(document.activeElement).toBe(focusButton)
    const changedRow = focusButton.closest('tr')!
    const changedButton = focusButton

    // Unchanged refresh: fresh snapshot/records, same items and machines references.
    const unchangedSamples: number[] = []
    intlCounts.date = 0
    intlCounts.relative = 0
    for (let sample = 0; sample < 9; sample += 1) {
      current = cloneSnapshot(current)
      fake.setNext(current)
      const start = performance.now()
      await clickRefresh(active, sample + 2)
      unchangedSamples.push(performance.now() - start)
    }
    const unchangedFormats = { ...intlCounts }
    const unchangedRowsSame = sameElements(rowElements(), rowsBefore)
    const unchangedDevicesSame = sameElements(deviceElements(), devicesBefore)
    const unchangedFocusKept = document.activeElement === focusButton
    const unchangedRowKept = changedButton.closest('tr') === changedRow

    // Sync update: one file item replaced, same ids and order, one author last write raised.
    const syncSamples: number[] = []
    const updateIndices = [11, 21, 31, 41, 51]
    const changedButtons: HTMLButtonElement[] = []
    intlCounts.date = 0
    intlCounts.relative = 0
    for (let sample = 0; sample < updateIndices.length; sample += 1) {
      const index = updateIndices[sample]!
      const oldItem = current.items[index]!
      const oldButton = buttonWith(oldItem.name!) as HTMLButtonElement
      changedButtons.push(oldButton)
      const nextName = `${oldItem.name!.replace(/\.md$/, '')}-sync-${sample}.md`
      const nextItems = [...current.items]
      nextItems[index] = Object.freeze({
        ...oldItem,
        name: nextName,
        size: oldItem.size + 1_024,
      })
      current = updateSnapshot(current, 'update', nextItems, index)
      fake.setNext(current)
      const start = performance.now()
      active.refreshButton.click()
      await until(
        () =>
          oldButton.textContent?.includes(nextName) === true &&
          active.refreshButton.disabled === false,
        `renamed ${nextName}`
      )
      syncSamples.push(performance.now() - start)
    }
    const syncFormats = { ...intlCounts }
    const syncRowsSame = sameElements(rowElements(), rowsBefore)
    const syncDevicesSame = sameElements(deviceElements(), devicesBefore)
    const syncRowsKept = changedButtons.every((button) =>
      rowsBefore.includes(button.closest('tr')!)
    )
    const syncFocusKept = document.activeElement === focusButton

    // Selection: warm pair, then alternate between a near and a far Files row.
    const selectA = buttonWith('file-2.md') as HTMLButtonElement
    const selectB = buttonWith('file-990.md') as HTMLButtonElement
    await selectedPreview(selectA, 'item-2')
    await selectedPreview(selectB, 'item-990')
    const selectionSamples: number[] = []
    const order = [selectA, selectB, selectA, selectB, selectA, selectB, selectA, selectB, selectA]
    const ids = ['item-2', 'item-990']
    for (let sample = 0; sample < order.length; sample += 1) {
      const button = order[sample]!
      const id = ids[sample % 2]!
      const start = performance.now()
      await selectedPreview(button, id)
      selectionSamples.push(performance.now() - start)
    }
    const selectionRowsSame = sameElements(rowElements(), rowsBefore)
    const selectionDevicesSame = sameElements(deviceElements(), devicesBefore)
    const selectionAria = {
      aPressed: selectA.getAttribute('aria-pressed'),
      aSelected: selectA.closest('tr')?.getAttribute('aria-selected'),
      bPressed: selectB.getAttribute('aria-pressed'),
      bSelected: selectB.closest('tr')?.getAttribute('aria-selected'),
    }
    const selectionPreviewOk = previewText().includes('preview:item-2')
    const selectionFormats = { ...intlCounts }

    // Session tab still renders its harness/Octy labels and folder-derived owner badges.
    const sessionsTab = [...document.querySelectorAll('[role="tab"]')].find((tab) =>
      tab.textContent?.startsWith('Session history')
    ) as HTMLElement
    sessionsTab.click()
    await until(() => buttonWith('part-4.json') !== undefined, 'the session rows')
    const sessionRow = buttonWith('part-4.json')!.closest('tr')!
    expect(sessionRow.textContent).toContain('Another browser')
    expect(buttonWith('part-24.json')!.closest('tr')!.textContent).toContain('Octy lead')

    const mount = report('synced mount', mountSamples)
    const unchanged = report('synced unchanged refresh', unchangedSamples)
    const sync = report('synced sync update', syncSamples)
    const selection = report('synced selection', selectionSamples)
    console.log(
      `synced formats: unchanged=${unchangedFormats.date}/${unchangedFormats.relative} sync=${syncFormats.date}/${syncFormats.relative} selection=${selectionFormats.date}/${selectionFormats.relative} sessions=${intlCounts.date}/${intlCounts.relative}`
    )
    console.log(
      `synced dom: unchangedRows=${unchangedRowsSame} unchangedDevices=${unchangedDevicesSame} unchangedFocus=${unchangedFocusKept} unchangedRow=${unchangedRowKept} syncRows=${syncRowsSame} syncDevices=${syncDevicesSame} syncRowsKept=${syncRowsKept} syncFocus=${syncFocusKept} selectionRows=${selectionRowsSame} selectionDevices=${selectionDevicesSame} selectionPreview=${selectionPreviewOk}`
    )
    expect(mount.p95).toBeLessThan(4_000)
    expect(unchanged.p95).toBeLessThan(100)
    expect(sync.p95).toBeLessThan(500)
    expect(selection.p95).toBeLessThan(100)
    expect(unchangedFormats).toEqual({ date: 0, relative: 0 })
    expect(unchangedRowsSame).toBe(true)
    expect(unchangedDevicesSame).toBe(true)
    expect(unchangedFocusKept).toBe(true)
    expect(unchangedRowKept).toBe(true)
    expect(syncFormats.date).toBeLessThanOrEqual(updateIndices.length)
    expect(syncFormats.relative).toBeLessThanOrEqual(updateIndices.length)
    expect(syncRowsSame).toBe(true)
    expect(syncDevicesSame).toBe(true)
    expect(syncRowsKept).toBe(true)
    expect(syncFocusKept).toBe(true)
    expect(selectionRowsSame).toBe(true)
    expect(selectionDevicesSame).toBe(true)
    expect(selectionAria).toEqual({
      aPressed: 'true',
      aSelected: 'true',
      bPressed: 'false',
      bSelected: 'false',
    })
    expect(selectionPreviewOk).toBe(true)
  })
})

test('1,000-item synced surface deterministic props/scan/format counts stay bounded', async () => {
  setSystemTime(BASE_TIME)
  const counts = makeCounts()
  await countIntlFormats(async () => {
    const fixture = trackedFixture(counts)
    const fake = fakeLibrary(fixture.snapshot)
    let current = fixture.snapshot
    const host = document.createElement('div')
    document.body.append(host)
    resetCounts(counts)
    intlCounts.date = 0
    intlCounts.relative = 0
    const dispose = render(
      () => (
        <SyncedSurface library={fake.library} machines={fixture.machines} refreshMs={3_600_000} />
      ),
      host
    )
    disposers.push(() => {
      dispose()
      host.remove()
    })
    await until(() => rowElements().length === FILE_COUNT, 'the tracked file rows')
    const refreshButton = buttonWith('Refresh') as HTMLButtonElement
    const mountCounts = structuredClone(counts)
    const mountFormats = { ...intlCounts }
    console.log(
      `synced counts mount: items=${mountCounts.itemGets} ownKeys=${mountCounts.itemOwnKeys} iterations=${mountCounts.itemIterations} indexReads=${mountCounts.itemIndexReads} searches=${mountCounts.itemSearchCalls} machines=${mountCounts.machineGets}/${mountCounts.machineScans} formats=${mountFormats.date}/${mountFormats.relative}`
    )
    // Unchanged refresh: fresh snapshot/author/lastWrite/usage records, same items + machines.
    current = cloneSnapshot(current)
    fake.setNext(current)
    resetCounts(counts)
    intlCounts.date = 0
    intlCounts.relative = 0
    refreshButton.click()
    await until(
      () => fake.refreshes() >= 2 && refreshButton.disabled === false,
      'the tracked unchanged refresh'
    )
    const unchangedCounts = structuredClone(counts)
    const unchangedFormats = { ...intlCounts }
    console.log(
      `synced counts unchanged: items=${unchangedCounts.itemGets} ownKeys=${unchangedCounts.itemOwnKeys} iterations=${unchangedCounts.itemIterations} indexReads=${unchangedCounts.itemIndexReads} searches=${unchangedCounts.itemSearchCalls} machines=${unchangedCounts.machineGets}/${unchangedCounts.machineScans} formats=${unchangedFormats.date}/${unchangedFormats.relative}`
    )
    // Sync update: one item replaced in a new list, one author last write raised.
    const updateIndex = 10
    const targetButton = buttonWith('file-10.md') as HTMLButtonElement
    const targetRow = targetButton.closest('tr')!
    const oldItem = current.items[updateIndex]!
    const nextName = 'file-10-sync.md'
    const nextItems = [...current.items]
    nextItems[updateIndex] = trackedItem(
      Object.freeze({ ...oldItem, name: nextName, size: oldItem.size + 1_024 }),
      counts
    )
    current = updateSnapshot(current, 'update', trackedItems(nextItems, counts), updateIndex)
    fake.setNext(current)
    resetCounts(counts)
    intlCounts.date = 0
    intlCounts.relative = 0
    refreshButton.click()
    await until(
      () =>
        targetButton.textContent?.includes(nextName) === true && refreshButton.disabled === false,
      'the tracked sync update'
    )
    const updateCounts = structuredClone(counts)
    const updateFormats = { ...intlCounts }
    console.log(
      `synced counts update: items=${updateCounts.itemGets} ownKeys=${updateCounts.itemOwnKeys} iterations=${updateCounts.itemIterations} indexReads=${updateCounts.itemIndexReads} searches=${updateCounts.itemSearchCalls} id=${updateCounts.itemProps.id ?? 0} name=${updateCounts.itemProps.name ?? 0} kind=${updateCounts.itemProps.kind ?? 0} machines=${updateCounts.machineGets}/${updateCounts.machineScans} formats=${updateFormats.date}/${updateFormats.relative}`
    )
    const updateRowKept = targetButton.closest('tr') === targetRow

    // Warm selection pair, then four alternating selection changes between near and far rows.
    const selectA = buttonWith('file-2.md') as HTMLButtonElement
    const selectB = buttonWith('file-990.md') as HTMLButtonElement
    await selectedPreview(selectA, 'item-2')
    await selectedPreview(selectB, 'item-990')
    const rowsBeforeSelection = rowElements()
    resetCounts(counts)
    intlCounts.date = 0
    intlCounts.relative = 0
    const sequence: Array<[HTMLButtonElement, string]> = [
      [selectA, 'item-2'],
      [selectB, 'item-990'],
      [selectA, 'item-2'],
      [selectB, 'item-990'],
    ]
    for (const [button, id] of sequence) await selectedPreview(button, id)
    const selectionCounts = structuredClone(counts)
    const selectionFormats = { ...intlCounts }
    console.log(
      `synced counts selection(4): items=${selectionCounts.itemGets} ownKeys=${selectionCounts.itemOwnKeys} iterations=${selectionCounts.itemIterations} indexReads=${selectionCounts.itemIndexReads} searches=${selectionCounts.itemSearchCalls} id=${selectionCounts.itemProps.id ?? 0} formats=${selectionFormats.date}/${selectionFormats.relative}`
    )
    console.log(
      `synced dom counts: updateRow=${updateRowKept} selectionRows=${sameElements(rowElements(), rowsBeforeSelection)}`
    )
    expect(mountCounts.itemIterations).toBe(1)
    expect(mountCounts.itemSearchCalls).toBe(0)
    expect(mountCounts.itemOwnKeys).toBe(0)
    expect(unchangedCounts).toEqual(makeCounts())
    expect(unchangedFormats).toEqual({ date: 0, relative: 0 })
    expect(updateRowKept).toBe(true)
    expect(updateCounts.itemOwnKeys).toBe(0)
    expect(updateCounts.itemIterations).toBe(1)
    expect(updateCounts.itemSearchCalls).toBe(0)
    expect(updateCounts.itemProps.kind ?? 0).toBeGreaterThanOrEqual(ITEM_COUNT)
    expect(updateCounts.itemProps.kind ?? 0).toBeLessThanOrEqual(ITEM_COUNT + 10)
    expect(updateCounts.itemProps.name ?? 0).toBeLessThanOrEqual(20)
    expect(updateCounts.itemProps.id ?? 0).toBeLessThanOrEqual(FILE_COUNT + 20)
    expect(updateFormats.date).toBeLessThanOrEqual(2)
    expect(updateFormats.relative).toBeLessThanOrEqual(2)
    expect(sameElements(rowElements(), rowsBeforeSelection)).toBe(true)
    expect(selectionCounts.itemOwnKeys).toBe(0)
    expect(selectionCounts.itemIterations).toBe(0)
    expect(selectionCounts.itemIndexReads).toBe(0)
    expect(selectionCounts.itemSearchCalls).toBe(0)
    expect(selectionCounts.itemProps.id ?? 0).toBeLessThanOrEqual(64)
  })
})

test('author labels and device rows follow refreshed authors, self key, machine name and state', async () => {
  setSystemTime(BASE_TIME)
  const item = (id: string, authorKeyId: string): SyncedItem =>
    Object.freeze({
      id,
      kind: 'files' as const,
      name: `${id}.md`,
      size: 10,
      modifiedAt: BASE_TIME.toISOString(),
      authorKeyId,
      conflict: false,
    })
  const machines = [
    {
      runtimeNodeId: 'n1',
      deviceId: 'device-1',
      name: 'Original machine',
      manager: false,
      state: 'online' as const,
      lastSeenAt: null,
    },
  ]
  const snapshot = (authors: SyncedSnapshot['authors'], selfKeyId?: string) =>
    makeSnapshot([item('one', 'k-one'), item('two', 'k-two')], {
      authors,
      selfKeyId,
      lastWrite: { 'k-one': BASE_TIME.toISOString(), 'k-two': BASE_TIME.toISOString() },
    })
  const fake = fakeLibrary(
    snapshot({ 'k-one': { kind: 'device', deviceId: 'device-1' }, 'k-two': { kind: 'session' } })
  )
  const [machineList, setMachineList] = createSignal<readonly RelayMachine[]>(machines)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => <SyncedSurface library={fake.library} machines={machineList()} refreshMs={3_600_000} />,
    host
  )
  disposers.push(() => {
    dispose()
    host.remove()
  })
  await until(() => buttonWith('one.md') !== undefined, 'the label rows')
  const row = (name: string) => buttonWith(name)!.closest('tr')!
  expect(row('one.md').textContent).toContain('Original machine')
  expect(row('two.md').textContent).toContain('Another browser')
  expect(text()).toContain('Online')

  // Author mapping changes kind on refresh; the device row DOM stays put.
  const deviceBefore = deviceElements()
  fake.setNext(
    snapshot({
      'k-one': { kind: 'session' },
      'k-two': { kind: 'device', deviceId: 'device-1' },
    })
  )
  const refreshButton = buttonWith('Refresh') as HTMLButtonElement
  refreshButton.click()
  await until(() => fake.refreshes() >= 2 && refreshButton.disabled === false, 'the author refresh')
  await until(
    () => row('one.md').textContent?.includes('Another browser') === true,
    'session label'
  )
  expect(row('two.md').textContent).toContain('Original machine')
  expect(sameElements(deviceElements(), deviceBefore)).toBe(true)

  // Self key wins over the author mapping, and a machine rename follows the relay list.
  fake.setNext(
    snapshot(
      { 'k-one': { kind: 'session' }, 'k-two': { kind: 'device', deviceId: 'device-1' } },
      'k-one'
    )
  )
  refreshButton.click()
  await until(() => fake.refreshes() >= 3 && refreshButton.disabled === false, 'the self refresh')
  await until(() => row('one.md').textContent?.includes('This browser') === true, 'self label')
  setMachineList([{ ...machines[0]!, name: 'Renamed machine', state: 'offline' }])
  await until(
    () => row('two.md').textContent?.includes('Renamed machine') === true,
    'renamed label'
  )
  expect(text()).toContain('Offline')
  expect(sameElements(deviceElements(), deviceBefore)).toBe(true)
})
