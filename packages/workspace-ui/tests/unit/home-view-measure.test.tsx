import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { HomeView } = await import('../../src/home-view')
const { useWidgetFrame } = await import('@adea-ai/app-sdk/shell')
const { Inbox } = await import('@lucide/solid')
const { Rows } = await import('../../src/home-widget-kit')
type HomeRow = import('../../src/home-widget-kit').HomeRow

// Home measures a card's rendered rows with offsetHeight and computed gaps. Happy DOM does not
// lay out sizes or implement ResizeObserver, so this harness gives both deterministic geometry
// and the browser's initial-observe notification, and counts every geometry read.
const counters = {
  getComputedStyle: 0,
  offsetHeight: 0,
  clientHeight: 0,
  roObserve: 0,
  roCallbacks: 0,
}
const resetCounters = () => {
  for (const key of Object.keys(counters) as (keyof typeof counters)[]) counters[key] = 0
}
let columnHeight = 600
let rowHeights = new WeakMap<Element, number>()

const realGetComputedStyle = globalThis.getComputedStyle
const realOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')
const realClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
const RealResizeObserver = globalThis.ResizeObserver

globalThis.getComputedStyle = ((element: Element) => {
  counters.getComputedStyle += 1
  const base = realGetComputedStyle(element)
  const rowGap = element.hasAttribute('data-home-column') ? '14px' : '4px'
  return new Proxy(base, {
    get(target, property) {
      if (property === 'rowGap') return rowGap
      return Reflect.get(target, property)
    },
  })
}) as typeof getComputedStyle

Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
  configurable: true,
  get(this: HTMLElement) {
    counters.offsetHeight += 1
    if (this.hasAttribute('data-home-row')) return rowHeights.get(this) ?? 36
    if (this.hasAttribute('data-home-list')) {
      let visible = 0
      let total = 0
      for (const row of this.querySelectorAll<HTMLElement>(':scope > [data-home-row]')) {
        if (row.getAttribute('aria-hidden') === 'true') continue
        visible += 1
        total += row.offsetHeight
      }
      return visible ? total + (visible - 1) * 4 : 0
    }
    if (this.hasAttribute('data-home-widget')) {
      const list = this.querySelector<HTMLElement>('[data-home-list]')
      return 64 + (list ? list.offsetHeight : 0)
    }
    return 0
  },
})
Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
  configurable: true,
  get(this: HTMLElement) {
    counters.clientHeight += 1
    return this.hasAttribute('data-home-column') ? columnHeight : 0
  },
})

type ROEntry = { target: Element; contentRect: { height: number } }
class FakeResizeObserver {
  static instances = new Set<FakeResizeObserver>()
  targets = new Set<Element>()
  scheduled = false
  constructor(readonly callback: ResizeObserverCallback) {
    FakeResizeObserver.instances.add(this)
  }
  observe(element: Element) {
    counters.roObserve += 1
    if (this.targets.has(element)) return
    this.targets.add(element)
    if (this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      if (!this.targets.size) return
      counters.roCallbacks += 1
      const entries: ROEntry[] = [...this.targets].map((target) => ({
        target,
        contentRect: { height: target.clientHeight },
      }))
      this.callback(entries as unknown as ResizeObserverEntry[], this as unknown as ResizeObserver)
    })
  }
  unobserve(element: Element) {
    this.targets.delete(element)
  }
  disconnect() {
    this.targets.clear()
  }
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver

let dispose: (() => void) | undefined
beforeEach(() => {
  localStorage.clear()
  document.documentElement.classList.add('dark')
  window.happyDOM?.setViewport?.({ width: 1440, height: 900 })
  columnHeight = 600
  rowHeights = new WeakMap()
  resetCounters()
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  globalThis.getComputedStyle = realGetComputedStyle
  if (realOffsetHeight)
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', realOffsetHeight)
  else Reflect.deleteProperty(HTMLElement.prototype, 'offsetHeight')
  if (realClientHeight)
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', realClientHeight)
  else Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
  globalThis.ResizeObserver = RealResizeObserver
  FakeResizeObserver.instances.clear()
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let turn = 0; turn < 8; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const makeRows = (prefix: string, count: number): HomeRow[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index}`,
    title: `${prefix} row ${index}`,
    detail: `project ${index % 7}`,
    status: index % 2 ? 'Working' : 'Open',
    tone: index % 3 === 0 ? 'success' : index % 3 === 1 ? 'info' : 'warning',
    meta: `${index}m`,
  }))

type WidgetId = 'tasks' | 'needs-you' | 'recent' | 'usage'
type Lists = Record<WidgetId, readonly HomeRow[]>
const fixture = (): Lists => ({
  tasks: makeRows('task', 240),
  'needs-you': makeRows('approval', 240),
  recent: makeRows('recent', 240),
  usage: makeRows('usage', 240),
})

function RowBody(props: { rows: () => readonly HomeRow[] }) {
  const frame = useWidgetFrame()
  const rows = () => props.rows()
  frame.header(() => ({
    count: rows().length,
    hidden: Math.max(0, rows().length - frame.rows()),
    pending: false,
  }))
  return <Rows rows={rows()} visible={frame.rows()} empty="Nothing here" />
}

function mountHome() {
  const [lists, setLists] = createSignal<Lists>(fixture())
  const titles: Record<WidgetId, string> = {
    tasks: 'Tasks',
    'needs-you': 'Needs you',
    recent: 'Recent sessions',
    usage: 'Usage left',
  }
  const widgets = (Object.keys(titles) as WidgetId[]).map((id) => ({
    id,
    title: titles[id],
    icon: Inbox,
    defaultShown: true,
    body: () => <RowBody rows={() => lists()[id]} />,
  }))
  dispose = render(() => <HomeView widgets={widgets} />, document.body)
  return {
    lists,
    update: (change: Partial<Lists>) => setLists((previous) => ({ ...previous, ...change })),
  }
}

const card = (id: WidgetId) => document.querySelector<HTMLElement>(`[data-home-widget="${id}"]`)!
const rowsOf = (id: WidgetId) => [...card(id).querySelectorAll<HTMLElement>('[data-home-row]')]
const visibleRows = (id: WidgetId) =>
  rowsOf(id).filter((row) => row.getAttribute('aria-hidden') !== 'true')
const layout = () =>
  (['tasks', 'needs-you', 'recent', 'usage'] as WidgetId[]).map((id) => ({
    id,
    visible: visibleRows(id).length,
    hidden: rowsOf(id).length - visibleRows(id).length,
    header: card(id).querySelector('header')?.textContent?.trim(),
  }))

test('text-only status updates skip layout rescans and keep every row node and allocation', async () => {
  const home = mountHome()
  await settle()
  // Large lists render 24 rows each; the allocator fills three columns from the 600px height.
  expect(rowsOf('tasks')).toHaveLength(24)
  expect(visibleRows('tasks')).toHaveLength(13)
  expect(visibleRows('needs-you')).toHaveLength(6)
  expect(visibleRows('recent')).toHaveLength(5)
  expect(visibleRows('usage')).toHaveLength(13)
  const beforeLayout = layout()
  const beforeRows = new Map(
    (['tasks', 'needs-you', 'recent', 'usage'] as WidgetId[]).map((id) => [id, rowsOf(id)[0]])
  )

  resetCounters()
  const current = home.lists()
  home.update({
    tasks: current.tasks.map((row, index) =>
      index === 0 ? { ...row, title: 'task row 0 updated', meta: '9m' } : row
    ),
    'needs-you': current['needs-you'].map((row, index) =>
      index === 0 ? { ...row, title: 'approval row 0 updated' } : row
    ),
    recent: current.recent.map((row, index) =>
      index === 0 ? { ...row, detail: 'project 9', meta: '9h' } : row
    ),
    usage: current.usage.map((row, index) =>
      index === 0 ? { ...row, title: 'usage row 0 updated' } : row
    ),
  })
  await settle()

  // Four rows changed text; only their heights needed reading. No full-grid measure ran.
  expect(document.querySelector('[data-home-widget="tasks"]')?.textContent).toContain(
    'task row 0 updated'
  )
  expect(counters.getComputedStyle).toBe(0)
  expect(counters.clientHeight).toBe(0)
  expect(counters.roObserve).toBe(0)
  expect(counters.roCallbacks).toBe(0)
  expect(counters.offsetHeight).toBeLessThanOrEqual(4)
  expect(layout()).toEqual(beforeLayout)
  for (const id of ['tasks', 'needs-you', 'recent', 'usage'] as WidgetId[])
    expect(rowsOf(id)[0]).toBe(beforeRows.get(id))
})

test('a changed row height triggers a measure and reallocates the column', async () => {
  const home = mountHome()
  await settle()
  expect(visibleRows('tasks')).toHaveLength(13)
  const firstRow = rowsOf('tasks')[0]!
  rowHeights.set(firstRow, 60)
  resetCounters()
  const current = home.lists()
  home.update({
    tasks: current.tasks.map((row, index) =>
      index === 0 ? { ...row, title: 'task row 0 wrapped taller' } : row
    ),
  })
  await settle()

  expect(counters.getComputedStyle).toBeGreaterThan(0)
  expect(counters.roCallbacks).toBeGreaterThan(0)
  expect(rowsOf('tasks')[0]).toBe(firstRow)
  expect(visibleRows('tasks')).toHaveLength(12)
})

test('added or removed rows trigger a measure and resize the card list', async () => {
  const home = mountHome()
  await settle()
  const current = home.lists()
  home.update({ tasks: current.tasks.slice(0, 1) })
  await settle()
  expect(rowsOf('tasks')).toHaveLength(1)
  expect(visibleRows('tasks')).toHaveLength(1)
  expect(layout().find((entry) => entry.id === 'tasks')?.header).toContain('1')

  resetCounters()
  home.update({ tasks: makeRows('task', 240) })
  await settle()
  expect(counters.getComputedStyle).toBeGreaterThan(0)
  expect(rowsOf('tasks')).toHaveLength(24)
  expect(visibleRows('tasks')).toHaveLength(13)
})

test('a column resize still runs a full measure through ResizeObserver', async () => {
  mountHome()
  await settle()
  const column = document.querySelector<HTMLElement>('[data-home-column]')!
  expect(visibleRows('tasks')).toHaveLength(13)
  resetCounters()
  columnHeight = 360
  for (const observer of FakeResizeObserver.instances) {
    if (!observer.targets.has(column)) continue
    counters.roCallbacks += 1
    observer.callback(
      [{ target: column } as ResizeObserverEntry],
      observer as unknown as ResizeObserver
    )
  }
  await settle()
  expect(counters.getComputedStyle).toBeGreaterThan(0)
  expect(visibleRows('tasks').length).toBeLessThan(13)
  expect(visibleRows('tasks').length).toBeGreaterThan(0)
})
