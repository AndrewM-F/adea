// Correctness, security and operation bounds for the Adea (Dev) renderer control bridge.
// The bridge is exercised through its real shell event contract with a hermetic fake DOM,
// so protocol replies, ordering, error messages, cleanup and each hot path stay pinned.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'

import { startDevControlBridge, stopDevControlBridge } from '../src/lib/dev-control-bridge'

type Reply = Readonly<{
  requestId: string
  ok: boolean
  result?: unknown
  error?: string
}>

type Counts = {
  rect: number
  style: number
  attr: number
  text: number
  value: number
  listLength: number
  listIndex: number
  listIter: number
  listIterCalls: number
  queryAll: number
  queryOne: number
  bodyText: number
  clicks: number
  events: number
  listenersAdded: number
  listenersRemoved: number
  listenCalls: number
  invokes: number
  replies: number
}

const counts = (): Counts => ({
  rect: 0,
  style: 0,
  attr: 0,
  text: 0,
  value: 0,
  listLength: 0,
  listIndex: 0,
  listIter: 0,
  listIterCalls: 0,
  queryAll: 0,
  queryOne: 0,
  bodyText: 0,
  clicks: 0,
  events: 0,
  listenersAdded: 0,
  listenersRemoved: 0,
  listenCalls: 0,
  invokes: 0,
  replies: 0,
})

const resetCounts = (m: Counts) => {
  for (const key of Object.keys(m) as (keyof Counts)[]) m[key] = 0
}

class TestEvent {
  type: string
  bubbles?: boolean
  cancelable?: boolean
  constructor(type: string, init: { bubbles?: boolean; cancelable?: boolean } = {}) {
    this.type = type
    this.bubbles = init.bubbles
    this.cancelable = init.cancelable
  }
}

class TestKeyboardEvent extends TestEvent {
  key: string
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  constructor(type: string, init: Record<string, unknown> = {}) {
    super(type, init)
    this.key = String(init.key ?? '')
    this.metaKey = Boolean(init.metaKey)
    this.ctrlKey = Boolean(init.ctrlKey)
    this.altKey = Boolean(init.altKey)
    this.shiftKey = Boolean(init.shiftKey)
  }
}

class TestPopStateEvent extends TestEvent {}

type Rect = {
  x: number
  y: number
  width: number
  height: number
  top: number
  right: number
  bottom: number
  left: number
}

type ElementOptions = {
  tag?: string
  id?: string
  text?: string | null
  attrs?: Record<string, string>
  rect?: Partial<Rect>
  style?: Partial<{ visibility: string; display: string; opacity: string }>
}

class FakeElement {
  tagName: string
  id = ''
  attributes = new Map<string, string>()
  textValue: string | null
  rect: Rect
  style: { visibility: string; display: string; opacity: string }
  isConnected = true
  isContentEditable = false
  storedValue = ''
  m: Counts
  events: TestEvent[] = []

  constructor(m: Counts, options: ElementOptions = {}) {
    this.m = m
    this.tagName = options.tag ?? 'BUTTON'
    this.id = options.id ?? ''
    this.textValue = options.text ?? ''
    for (const [key, value] of Object.entries(options.attrs ?? {})) this.attributes.set(key, value)
    this.isContentEditable = this.attributes.get('contenteditable') === 'true'
    const rect = options.rect ?? {}
    const x = rect.x ?? 10
    const y = rect.y ?? 20
    const width = rect.width ?? 120
    const height = rect.height ?? 32
    this.rect = {
      x,
      y,
      width,
      height,
      top: rect.top ?? y,
      left: rect.left ?? x,
      right: rect.right ?? x + width,
      bottom: rect.bottom ?? y + height,
    }
    this.style = {
      visibility: options.style?.visibility ?? 'visible',
      display: options.style?.display ?? 'block',
      opacity: options.style?.opacity ?? '1',
    }
  }

  getAttribute(name: string): string | null {
    this.m.attr += 1
    return this.attributes.get(name) ?? null
  }

  hasAttribute(name: string): boolean {
    this.m.attr += 1
    return this.attributes.has(name)
  }

  getBoundingClientRect(): Rect {
    this.m.rect += 1
    return this.rect
  }

  get textContent(): string | null {
    this.m.text += 1
    return this.textValue
  }

  set textContent(value: string | null) {
    this.m.text += 1
    this.textValue = value
  }

  scrollIntoView(): void {}

  click(): void {
    this.m.clicks += 1
  }

  focus(): void {}

  dispatchEvent(event: TestEvent): boolean {
    this.m.events += 1
    this.events.push(event)
    return true
  }
}

class FakeInput extends FakeElement {
  constructor(m: Counts, options: ElementOptions & { value?: string } = {}) {
    super(m, { tag: 'INPUT', ...options })
    this.storedValue = options.value ?? ''
  }
  get value(): string {
    this.m.value += 1
    return this.storedValue
  }
  set value(value: string) {
    this.m.value += 1
    this.storedValue = value
  }
}

class FakeTextArea extends FakeElement {
  constructor(m: Counts, options: ElementOptions & { value?: string } = {}) {
    super(m, { tag: 'TEXTAREA', ...options })
    this.storedValue = options.value ?? ''
  }
  get value(): string {
    this.m.value += 1
    return this.storedValue
  }
  set value(value: string) {
    this.m.value += 1
    this.storedValue = value
  }
}

class FakeSelect extends FakeElement {
  constructor(m: Counts, options: ElementOptions & { value?: string } = {}) {
    super(m, { tag: 'SELECT', ...options })
    this.storedValue = options.value ?? ''
  }
  get value(): string {
    this.m.value += 1
    return this.storedValue
  }
  set value(value: string) {
    this.m.value += 1
    this.storedValue = value
  }
}

function nodeList(items: FakeElement[], m: Counts) {
  const target = {
    get length() {
      m.listLength += 1
      return items.length
    },
    [Symbol.iterator]() {
      m.listIterCalls += 1
      let index = 0
      return {
        next() {
          if (index >= items.length) return { value: undefined, done: true as const }
          m.listIter += 1
          return { value: items[index++], done: false as const }
        },
      }
    },
  }
  return new Proxy(target, {
    get(t, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) {
        m.listIndex += 1
        return items[Number(prop)]
      }
      return Reflect.get(t, prop, receiver)
    },
  })
}

function makeFixture(options: { nodes?: FakeElement[]; count?: number } = {}) {
  const m = counts()
  const interactive =
    options.nodes ??
    Array.from(
      { length: options.count ?? 0 },
      (_, index) =>
        new FakeElement(m, {
          tag: 'BUTTON',
          text: `Button ${index}`,
          ...(index % 3 === 0 ? { attrs: { role: 'tab' } } : {}),
        })
    )
  if (options.nodes) for (const node of interactive) node.m = m
  const body = new FakeElement(m, { tag: 'BODY', text: '' })
  let bodyText = ''
  Object.defineProperty(body, 'innerText', {
    get() {
      m.bodyText += 1
      return bodyText
    },
  })
  const selectors = new Map<string, FakeElement>()
  const allSelectors = new Map<string, FakeElement[]>()
  const doc = {
    body,
    title: 'Fixture',
    visibilityState: 'visible',
    activeElement: body as FakeElement,
    querySelectorAll(selector: string) {
      m.queryAll += 1
      if (allSelectors.has(selector)) return nodeList(allSelectors.get(selector)!, m)
      return selector.includes('button') ? nodeList(interactive, m) : nodeList([], m)
    },
    querySelector(selector: string) {
      m.queryOne += 1
      return selectors.get(selector) ?? null
    },
  }
  const location = {
    href: 'http://localhost/work?a=1#h',
    pathname: '/work',
    search: '?a=1',
    hash: '#h',
    assign(_to: string) {},
    reload() {},
  }
  const listeners = new Map<string, Set<(event: TestEvent) => void>>()
  const dispatched: TestEvent[] = []
  const target: Record<string, unknown> = {
    innerWidth: 1280,
    innerHeight: 800,
    document: doc,
    location,
    history: {
      pushState(_state: unknown, _title: string, url: string) {
        const parsed = new URL(url, 'http://localhost')
        location.pathname = parsed.pathname
        location.search = parsed.search
        location.hash = parsed.hash
      },
    },
    addEventListener(type: string, listener: (event: TestEvent) => void) {
      m.listenersAdded += 1
      const set = listeners.get(type) ?? new Set()
      set.add(listener)
      listeners.set(type, set)
    },
    removeEventListener(type: string, listener: (event: TestEvent) => void) {
      m.listenersRemoved += 1
      listeners.get(type)?.delete(listener)
    },
    dispatchEvent(event: TestEvent) {
      m.events += 1
      dispatched.push(event)
      for (const listener of listeners.get(event.type) ?? []) listener(event)
      return true
    },
    getComputedStyle(node: FakeElement) {
      m.style += 1
      return node.style
    },
  }
  return {
    m,
    interactive,
    body,
    doc,
    target,
    location,
    selectors,
    allSelectors,
    dispatched,
    listeners,
    setBodyText(next: string) {
      bodyText = next
    },
    emit(type: string, event: unknown) {
      for (const listener of listeners.get(type) ?? []) listener(event as TestEvent)
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0
    },
  }
}

function installShell(target: Record<string, unknown>, m: Counts) {
  const replies: Reply[] = []
  const invokes: { cmd: string; args?: Record<string, unknown> }[] = []
  let handler: ((event: { payload: unknown }) => void) | undefined
  let unsubscribed = 0
  let failNextReply = false
  const shell = {
    invoke: async (cmd: string, args?: Record<string, unknown>) => {
      m.invokes += 1
      invokes.push({ cmd, args })
      if (cmd === 'desktop_dev_control_reply') {
        m.replies += 1
        if (failNextReply) {
          failNextReply = false
          throw new Error('reply transport failed')
        }
        replies.push(args as unknown as Reply)
      }
      return { accepted: true }
    },
    listen: async (_event: string, fn: (event: { payload: unknown }) => void) => {
      m.listenCalls += 1
      handler = fn
      return () => {
        unsubscribed += 1
      }
    },
  }
  target.__adeaDesktop = shell
  return {
    shell,
    invokes,
    replies,
    send(payload: unknown) {
      handler?.({ payload })
    },
    invokeHandler(payload: unknown) {
      handler?.({ payload })
    },
    unsubscribed: () => unsubscribed,
    failNextReply() {
      failNextReply = true
    },
  }
}

const original = {
  window: (globalThis as Record<string, unknown>).window,
  Event: (globalThis as Record<string, unknown>).Event,
  KeyboardEvent: (globalThis as Record<string, unknown>).KeyboardEvent,
  PopStateEvent: (globalThis as Record<string, unknown>).PopStateEvent,
  HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
  HTMLInputElement: (globalThis as Record<string, unknown>).HTMLInputElement,
  HTMLTextAreaElement: (globalThis as Record<string, unknown>).HTMLTextAreaElement,
  HTMLSelectElement: (globalThis as Record<string, unknown>).HTMLSelectElement,
  consoleError: console.error,
  consoleWarn: console.warn,
}

beforeAll(() => {
  const g = globalThis as Record<string, unknown>
  g.Event = TestEvent
  g.KeyboardEvent = TestKeyboardEvent
  g.PopStateEvent = TestPopStateEvent
  g.HTMLElement = FakeElement
  g.HTMLInputElement = FakeInput
  g.HTMLTextAreaElement = FakeTextArea
  g.HTMLSelectElement = FakeSelect
})

afterAll(() => {
  const g = globalThis as Record<string, unknown>
  for (const [key, value] of Object.entries({
    window: original.window,
    Event: original.Event,
    KeyboardEvent: original.KeyboardEvent,
    PopStateEvent: original.PopStateEvent,
    HTMLElement: original.HTMLElement,
    HTMLInputElement: original.HTMLInputElement,
    HTMLTextAreaElement: original.HTMLTextAreaElement,
    HTMLSelectElement: original.HTMLSelectElement,
  })) {
    if (value === undefined) delete g[key]
    else g[key] = value
  }
  console.error = original.consoleError
  console.warn = original.consoleWarn
})

let cleanup: (() => void) | undefined
afterEach(() => {
  cleanup?.()
  cleanup = undefined
  stopDevControlBridge()
})

async function drain() {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

function startBridge(
  options: { nodes?: FakeElement[]; count?: number } = {},
  configure?: (fixture: ReturnType<typeof makeFixture>) => void
) {
  const fixture = makeFixture(options)
  configure?.(fixture)
  const savedWindow = (globalThis as Record<string, unknown>).window
  const savedError = console.error
  const savedWarn = console.warn
  const errorCalls: unknown[][] = []
  const warnCalls: unknown[][] = []
  console.error = (...args: unknown[]) => {
    errorCalls.push(args)
  }
  console.warn = (...args: unknown[]) => {
    warnCalls.push(args)
  }
  ;(globalThis as Record<string, unknown>).window = fixture.target
  const shell = installShell(fixture.target, fixture.m)
  startDevControlBridge(fixture.target as unknown as Window)
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    stopDevControlBridge()
    ;(globalThis as Record<string, unknown>).window = savedWindow
    console.error = savedError
    console.warn = savedWarn
  }
  cleanup = stop
  return { fixture, shell, errorCalls, warnCalls, stop }
}

async function replyFor(shell: ReturnType<typeof installShell>, payload: unknown): Promise<Reply> {
  const before = shell.replies.length
  shell.send(payload)
  await drain()
  expect(shell.replies.length).toBe(before + 1)
  return shell.replies[before]!
}

async function invokeCommand(
  shell: ReturnType<typeof installShell>,
  method: string,
  params: Record<string, unknown> = {}
): Promise<Reply> {
  const reply = await replyFor(shell, {
    requestId: `${method}-${shell.replies.length}`,
    method,
    params,
  })
  expect(reply.ok).toBe(true)
  return reply
}

function patchArrayOps<T>(run: () => T) {
  const ops = { filter: 0, map: 0, slice: 0, from: 0, splice: 0, shift: 0 }
  const proto = Array.prototype as unknown as Record<string, (...args: unknown[]) => unknown>
  const originals: Record<string, Function> = {}
  for (const name of ['filter', 'map', 'slice', 'splice', 'shift'] as const) {
    const originalMethod = proto[name]!
    originals[name] = originalMethod
    proto[name] = function (this: unknown[], ...args: unknown[]) {
      ops[name] += 1
      return originalMethod.apply(this, args)
    }
  }
  const originalFrom = Array.from
  const arrayFrom = function (this: unknown, ...args: unknown[]) {
    ops.from += 1
    return (originalFrom as (...a: unknown[]) => unknown).apply(this, args)
  }
  ;(Array as unknown as { from: unknown }).from = arrayFrom
  try {
    return { value: run(), ops }
  } finally {
    for (const [name, originalMethod] of Object.entries(originals))
      proto[name] = originalMethod as (...args: unknown[]) => unknown
    ;(Array as unknown as { from: unknown }).from = originalFrom
  }
}

function element(
  m: Counts,
  options: ElementOptions & { value?: string; input?: 'input' | 'textarea' | 'select' } = {}
) {
  if (options.input === 'textarea') return new FakeTextArea(m, options)
  if (options.input === 'select') return new FakeSelect(m, options)
  if (options.input === 'input') return new FakeInput(m, options)
  return new FakeElement(m, options)
}

test('bridge starts once only on a desktop runtime and ignores malformed requests', async () => {
  const m = counts()
  const fixture = makeFixture()
  const savedWindow = (globalThis as Record<string, unknown>).window
  ;(globalThis as Record<string, unknown>).window = fixture.target
  try {
    startDevControlBridge(fixture.target as unknown as Window)
    expect(m.listenCalls).toBe(0)
    expect(m.listenersAdded).toBe(0)
  } finally {
    ;(globalThis as Record<string, unknown>).window = savedWindow
  }

  const bridge = startBridge()
  await drain()
  expect(bridge.fixture.m.listenCalls).toBe(1)
  expect(bridge.fixture.m.listenersAdded).toBe(2)
  fixture.target.__adeaDesktop = undefined
  startDevControlBridge(fixture.target as unknown as Window)
  expect(bridge.fixture.m.listenCalls).toBe(1)
  expect(bridge.fixture.m.listenersAdded).toBe(2)

  for (const payload of [
    null,
    undefined,
    {},
    { requestId: 7, method: 'ui.state' },
    { requestId: 'missing-method' },
    { method: 'ui.state' },
  ]) {
    bridge.shell.send(payload)
  }
  await drain()
  expect(bridge.shell.replies.length).toBe(0)

  const nullParams = await replyFor(bridge.shell, {
    requestId: 'bad-params',
    method: 'ui.state',
    params: null,
  })
  expect(nullParams).toMatchObject({
    requestId: 'bad-params',
    ok: true,
    result: { title: 'Fixture' },
  })

  const unknown = await replyFor(bridge.shell, {
    requestId: 'unknown',
    method: 'ui.missing',
    params: {},
  })
  expect(unknown).toEqual({
    requestId: 'unknown',
    ok: false,
    error: 'Unsupported UI control method: ui.missing',
  })

  const beforeConcurrent = bridge.shell.replies.length
  bridge.shell.send({ requestId: 'a', method: 'ui.state' })
  bridge.shell.send({ requestId: 'b', method: 'ui.missing' })
  await drain()
  expect(bridge.shell.replies.length).toBe(beforeConcurrent + 2)
  expect(bridge.shell.replies[beforeConcurrent]).toMatchObject({
    requestId: 'a',
    ok: true,
    result: { title: 'Fixture' },
  })
  expect(bridge.shell.replies[beforeConcurrent + 1]).toEqual({
    requestId: 'b',
    ok: false,
    error: 'Unsupported UI control method: ui.missing',
  })

  bridge.shell.failNextReply()
  bridge.shell.send({ requestId: 'reply-fails', method: 'ui.state' })
  await drain()
  expect(bridge.shell.replies.some((entry) => entry.requestId === 'reply-fails')).toBe(false)
})

test('console capture is bounded, ordered, level-filtered and tracks errors without rescanning', async () => {
  const bridge = startBridge()
  await drain()

  console.error('err', { at: 1 })
  console.warn('warn', undefined, 'tail')
  bridge.fixture.emit('error', { message: '' })
  bridge.fixture.emit('unhandledrejection', { reason: new Error('boom') })
  expect(bridge.errorCalls.length).toBe(1)
  expect(bridge.warnCalls.length).toBe(1)

  for (let index = 0; index < 150; index += 1) {
    if (index % 2 === 0) console.error('e', index)
    else console.warn('w', index)
  }
  const state = await invokeCommand(bridge.shell, 'ui.state')
  expect((state.result as { consoleErrorCount: number }).consoleErrorCount).toBe(50)

  const all = await invokeCommand(bridge.shell, 'ui.console', { level: 'all', limit: 100 })
  const allEntries = all.result as {
    entries: { message: string; level: string }[]
    totalBuffered: number
  }
  expect(allEntries.totalBuffered).toBe(100)
  expect(allEntries.entries).toHaveLength(100)
  expect(allEntries.entries[0]).toMatchObject({ level: 'error', message: 'e 50' })
  expect(allEntries.entries[1]).toMatchObject({ level: 'warn', message: 'w 51' })
  expect(allEntries.entries[99]).toMatchObject({ level: 'warn', message: 'w 149' })

  const errors = await invokeCommand(bridge.shell, 'ui.console', { level: 'error', limit: 10 })
  const errorEntries = (errors.result as { entries: { message: string; level: string }[] }).entries
  expect(errorEntries).toHaveLength(10)
  expect(errorEntries.map((entry) => entry.message)).toEqual([
    'e 130',
    'e 132',
    'e 134',
    'e 136',
    'e 138',
    'e 140',
    'e 142',
    'e 144',
    'e 146',
    'e 148',
  ])
  expect(errorEntries.every((entry) => entry.level === 'error')).toBe(true)

  const defaults = await invokeCommand(bridge.shell, 'ui.console', { level: 'unknown' })
  expect((defaults.result as { entries: unknown[] }).entries).toHaveLength(50)
  expect((defaults.result as { entries: { message: string }[] }).entries[0]?.message).toBe('e 100')

  // Stable string inputs keep the exact old join/coercion and 1000-character cap.
  console.error('a', undefined, { b: 1 }, 2n, 'c')
  const capped = await invokeCommand(bridge.shell, 'ui.console', { limit: 1 })
  const message = (capped.result as { entries: { message: string }[] }).entries[0]!.message
  expect(message).toBe('a  {"b":1} 2 c')
  console.error('x'.repeat(1500), 'tail')
  const long = await invokeCommand(bridge.shell, 'ui.console', { limit: 1 })
  expect((long.result as { entries: { message: string }[] }).entries[0]!.message).toBe(
    'x'.repeat(1000)
  )
})

test('ui.state and ui.snapshot preserve exact summaries, ordering, filtering and refs', async () => {
  const m = counts()
  const nodes = [
    element(m, {
      text: '  Open   save   menu  ',
      id: 'save',
      attrs: { 'aria-label': 'Save changes', role: 'button', 'data-testid': 'save-btn' },
      rect: { x: 1.4, y: 2.6, width: 30.2, height: 14.8 },
    }),
    element(m, { text: 'Hidden', style: { visibility: 'hidden' } }),
    element(m, { text: 'Zero', rect: { width: 0, height: 10 } }),
    element(m, { text: 'Offscreen', rect: { top: 900 } }),
    element(m, { text: 'Transparent', style: { opacity: '0' } }),
    element(m, { text: 'No display', style: { display: 'none' } }),
    element(m, {
      text: 'Delete',
      input: 'input',
      value: 'draft-value-longer-than-limit-'.repeat(8),
      attrs: { 'aria-label': 'Delete item', 'aria-selected': 'true' },
      rect: { x: 5, y: 6, width: 70, height: 24 },
    }),
    element(m, {
      text: 'Disabled',
      attrs: { disabled: '', 'aria-disabled': 'true' },
      rect: { x: 5, y: 40, width: 50, height: 20 },
    }),
  ]
  nodes[1]!.attributes.set('aria-hidden', 'true')
  const bridge = startBridge({ nodes })
  await drain()
  bridge.fixture.doc.activeElement = nodes[0]!
  bridge.fixture.setBodyText('body needle')
  bridge.fixture.selectors.set('#ready', nodes[0]!)

  const state = await invokeCommand(bridge.shell, 'ui.state')
  expect(state.result).toEqual({
    href: 'http://localhost/work?a=1#h',
    pathname: '/work',
    search: '?a=1',
    hash: '#h',
    title: 'Fixture',
    visibilityState: 'visible',
    viewport: { width: 1280, height: 800 },
    focusedElement: {
      tag: 'button',
      id: 'save',
      role: 'button',
      ariaLabel: 'Save changes',
      testId: 'save-btn',
      text: 'Open save menu',
      rect: { x: 1, y: 3, width: 30, height: 15 },
    },
    consoleErrorCount: 0,
  })
  expect(Object.keys((state.result as { focusedElement: object }).focusedElement)).toEqual([
    'tag',
    'id',
    'role',
    'ariaLabel',
    'testId',
    'text',
    'rect',
  ])

  resetCounts(bridge.fixture.m)
  const snapshot = await invokeCommand(bridge.shell, 'ui.snapshot', { maxNodes: 2 })
  expect(snapshot.result).toEqual({
    pathname: '/work',
    search: '?a=1',
    title: 'Fixture',
    totalVisible: 3,
    nodes: [
      {
        ref: 'e1',
        tag: 'button',
        id: 'save',
        role: 'button',
        ariaLabel: 'Save changes',
        testId: 'save-btn',
        text: 'Open save menu',
        rect: { x: 1, y: 3, width: 30, height: 15 },
      },
      {
        ref: 'e2',
        tag: 'input',
        ariaLabel: 'Delete item',
        text: 'Delete',
        value: 'draft-value-longer-than-limit-'.repeat(8).slice(0, 160),
        selected: true,
        rect: { x: 5, y: 6, width: 70, height: 24 },
      },
    ],
  })
  // Visibility reads each element's rect once (except aria-hidden skips it) and the
  // summarized nodes reuse that rect instead of measuring a second time.
  expect(bridge.fixture.m.rect).toBe(nodes.length - 1)
  expect(bridge.fixture.m.style).toBeLessThan(nodes.length)

  const filtered = await invokeCommand(bridge.shell, 'ui.snapshot', {
    filter: 'delete',
    maxNodes: 10,
  })
  expect(filtered.result).toMatchObject({
    totalVisible: 1,
    nodes: [{ ref: 'e1', ariaLabel: 'Delete item', text: 'Delete' }],
  })

  const clicked = await invokeCommand(bridge.shell, 'ui.click', { ref: 'e1' })
  expect(clicked.result).toMatchObject({
    clicked: true,
    element: { tag: 'input', ariaLabel: 'Delete item' },
  })
  expect(nodes[6]!.m.clicks).toBe(1)

  await invokeCommand(bridge.shell, 'ui.snapshot', { maxNodes: 1 })
  const stale = await replyFor(bridge.shell, {
    requestId: 'stale',
    method: 'ui.click',
    params: { ref: 'e2' },
  })
  expect(stale).toEqual({
    requestId: 'stale',
    ok: false,
    error: 'Ref "e2" is stale or no longer mounted. Run ui.snapshot again.',
  })
})

test('resolution, input typing, keys, navigation, eval and wait preserve their contracts', async () => {
  const m = counts()
  const input = new FakeInput(m, {
    value: 'old',
    attrs: { 'aria-label': '  Name field new  ', placeholder: 'Type name' },
  })
  const hidden = element(m, { text: 'Duplicate', style: { visibility: 'hidden' } })
  const visible = element(m, { text: '  Duplicate   target  ', tag: 'DIV', attrs: { role: 'tab' } })
  const editable = element(m, {
    text: 'edit me',
    attrs: { contenteditable: 'true', 'aria-label': 'Editor more' },
  })
  const plain = element(m, { text: 'Plain text' })
  const nodes = [hidden, visible, input, editable, plain]
  const bridge = startBridge({ nodes })
  await drain()
  bridge.fixture.setBodyText(`large body ready ${'word '.repeat(2000)}`)
  bridge.fixture.selectors.set('#ready', visible)

  const byAria = await invokeCommand(bridge.shell, 'ui.type', {
    ariaLabel: 'name field',
    text: ' new',
    clear: false,
    submit: true,
  })
  expect(byAria.result).toEqual({ typed: true, valueLength: 7 })
  expect(input.value).toBe('old new')
  expect(
    input.events.map((event) => `${event.type}:${(event as TestKeyboardEvent).key ?? ''}`)
  ).toEqual(['input:', 'change:', 'keydown:Enter'])

  const byText = await invokeCommand(bridge.shell, 'ui.click', { text: 'duplicate target' })
  expect(byText.result).toMatchObject({
    clicked: true,
    element: { tag: 'div', text: 'Duplicate target' },
  })

  const byRole = await invokeCommand(bridge.shell, 'ui.click', { role: 'tab' })
  expect(byRole.result).toMatchObject({
    clicked: true,
    element: { tag: 'div', text: 'Duplicate target' },
  })

  const byEditor = await invokeCommand(bridge.shell, 'ui.type', {
    ariaLabel: 'Editor',
    text: ' more',
    clear: false,
  })
  expect(byEditor.result).toEqual({ typed: true, valueLength: 12 })
  expect(editable.textContent).toBe('edit me more')

  const notEditable = await replyFor(bridge.shell, {
    requestId: 'not-editable',
    method: 'ui.type',
    params: { text: 'Plain text' },
  })
  expect(notEditable).toEqual({
    requestId: 'not-editable',
    ok: false,
    error: 'Matched element <button> is not editable.',
  })

  const byPlaceholder = await invokeCommand(bridge.shell, 'ui.click', { placeholder: 'type name' })
  expect(byPlaceholder.result).toMatchObject({ clicked: true, element: { tag: 'input' } })

  const missing = await replyFor(bridge.shell, {
    requestId: 'missing-selector',
    method: 'ui.click',
    params: { selector: '#absent' },
  })
  expect(missing).toEqual({
    requestId: 'missing-selector',
    ok: false,
    error: 'No element matched selector: #absent',
  })
  const noCriteria = await replyFor(bridge.shell, {
    requestId: 'no-criteria',
    method: 'ui.click',
    params: {},
  })
  expect(noCriteria).toEqual({
    requestId: 'no-criteria',
    ok: false,
    error: 'Specify one of: ref, selector, text, ariaLabel, placeholder, or role.',
  })
  const noMatch = await replyFor(bridge.shell, {
    requestId: 'no-match',
    method: 'ui.click',
    params: { ariaLabel: 'nope', text: 'none', placeholder: 'x', role: 'dialog' },
  })
  expect(noMatch).toEqual({
    requestId: 'no-match',
    ok: false,
    error:
      'No visible interactive element matched {"ariaLabel":"nope","text":"none","placeholder":"x","role":"dialog"}.',
  })

  bridge.fixture.doc.activeElement = visible
  const key = await invokeCommand(bridge.shell, 'ui.key', {
    key: 'Escape',
    meta: true,
    ctrl: true,
    alt: true,
    shift: true,
  })
  expect(key.result).toEqual({ dispatched: true, key: 'Escape', target: 'div' })
  expect(visible.events.map((event) => event.type)).toEqual(['keydown', 'keyup'])
  const badKey = await replyFor(bridge.shell, {
    requestId: 'bad-key',
    method: 'ui.key',
    params: {},
  })
  expect(badKey.error).toBe('ui.key requires a "key" string (e.g. "k", "Escape", "Enter").')

  const navigate = await invokeCommand(bridge.shell, 'ui.navigate', {
    to: '/next?tab=2#part',
  })
  expect(navigate.result).toEqual({
    navigated: true,
    to: '/next?tab=2#part',
    pathname: '/next',
  })
  expect(bridge.fixture.dispatched.map((event) => event.type)).toEqual(['popstate'])
  expect(bridge.fixture.location.pathname).toBe('/next')

  const badNavigate = await replyFor(bridge.shell, {
    requestId: 'bad-nav',
    method: 'ui.navigate',
    params: { to: 'https://evil.test/' },
  })
  expect(badNavigate).toEqual({
    requestId: 'bad-nav',
    ok: false,
    error: 'ui.navigate requires a relative path starting with "/".',
  })

  const evalResult = await invokeCommand(bridge.shell, 'ui.eval', {
    expression: '({ document: document.title, value: 7, missing: undefined })',
  })
  expect(evalResult.result).toEqual({ value: { document: 'Fixture', value: 7 } })
  const evalEmpty = await replyFor(bridge.shell, {
    requestId: 'eval-empty',
    method: 'ui.eval',
    params: { expression: '  ' },
  })
  expect(evalEmpty.ok).toBe(false)
  const evalError = await replyFor(bridge.shell, {
    requestId: 'eval-error',
    method: 'ui.eval',
    params: { expression: '(() => { throw new Error("private stack") })()' },
  })
  expect(evalError).toEqual({
    requestId: 'eval-error',
    ok: false,
    error: 'private stack',
  })

  const waitMissing = await replyFor(bridge.shell, {
    requestId: 'wait-missing',
    method: 'ui.wait',
    params: {},
  })
  expect(waitMissing.error).toBe('ui.wait requires at least one of: selector, text, or pathname.')

  resetCounts(bridge.fixture.m)
  const waited = await invokeCommand(bridge.shell, 'ui.wait', {
    selector: '#ready',
    pathname: '/next',
    text: 'ready',
    timeoutMs: 100,
  })
  expect(waited.result).toEqual({ matched: true, pathname: '/next' })

  resetCounts(bridge.fixture.m)
  const beforeTimeout = bridge.shell.replies.length
  bridge.shell.send({
    requestId: 'wait-timeout',
    method: 'ui.wait',
    params: { pathname: '/other', selector: '#ready', text: 'needle', timeoutMs: 0 },
  })
  const timeoutDeadline = Date.now() + 1000
  while (bridge.shell.replies.length === beforeTimeout && Date.now() < timeoutDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  expect(bridge.shell.replies.length).toBe(beforeTimeout + 1)
  const mismatch = bridge.shell.replies[beforeTimeout]!
  expect(mismatch).toEqual({
    requestId: 'wait-timeout',
    ok: false,
    error:
      'Timed out after 100ms waiting for {"selector":"#ready","text":"needle","pathname":"/other"}.',
  })
  expect(bridge.fixture.m.bodyText).toBe(0)
  expect(bridge.fixture.m.queryOne).toBe(0)
})

test('large snapshot, dom, click, console and wait stay within single-pass operation bounds', async () => {
  const N = 1500
  const bridge = startBridge({ count: N })
  await drain()
  const fixture = bridge.fixture

  for (let index = 0; index < 100; index += 1) {
    if (index % 2 === 0) console.error('err', index)
    else console.warn('warn', index)
  }
  await drain()

  resetCounts(fixture.m)
  const snapshot = patchArrayOps(() => {
    bridge.shell.send({ requestId: 'snap', method: 'ui.snapshot', params: {} })
  })
  expect(snapshot.ops).toEqual({ filter: 0, map: 0, slice: 0, from: 0, splice: 0, shift: 0 })
  await drain()
  const snapReply = bridge.shell.replies.find((entry) => entry.requestId === 'snap')!
  expect(snapReply.result as { totalVisible: number; nodes: unknown[] }).toMatchObject({
    totalVisible: N,
  })
  expect((snapReply.result as { nodes: unknown[] }).nodes).toHaveLength(120)
  expect(fixture.m.listIter).toBe(0)
  expect(fixture.m.listIndex).toBe(N)
  expect(fixture.m.rect).toBe(N)
  expect(fixture.m.style).toBe(N)

  resetCounts(fixture.m)
  const dom = patchArrayOps(() => {
    bridge.shell.send({ requestId: 'dom', method: 'ui.dom', params: {} })
  })
  expect(dom.ops).toEqual({ filter: 0, map: 0, slice: 0, from: 0, splice: 0, shift: 0 })
  await drain()
  const domReply = bridge.shell.replies.find((entry) => entry.requestId === 'dom')!
  expect(domReply.result).toMatchObject({ totalMatches: N })
  expect((domReply.result as { nodes: unknown[] }).nodes).toHaveLength(60)
  expect(fixture.m.listIter).toBe(0)
  expect(fixture.m.listIndex).toBe(60)
  expect(fixture.m.rect).toBe(60)

  resetCounts(fixture.m)
  const click = patchArrayOps(() => {
    bridge.shell.send({
      requestId: 'click',
      method: 'ui.click',
      params: { text: `Button ${N - 1}` },
    })
  })
  expect(click.ops).toEqual({ filter: 0, map: 0, slice: 0, from: 0, splice: 0, shift: 0 })
  await drain()
  const clickReply = bridge.shell.replies.find((entry) => entry.requestId === 'click')!
  expect(clickReply).toMatchObject({ ok: true, result: { clicked: true } })
  expect(fixture.m.listIter).toBe(0)
  expect(fixture.m.listIndex).toBe(N)
  // Only the matched element pays for visibility and the post-click summary rect.
  expect(fixture.m.rect).toBe(2)
  expect(fixture.m.style).toBe(1)
  expect(fixture.m.clicks).toBe(1)

  resetCounts(fixture.m)
  const consoleOp = patchArrayOps(() => {
    bridge.shell.send({
      requestId: 'console',
      method: 'ui.console',
      params: { level: 'error', limit: 5 },
    })
  })
  expect(consoleOp.ops.filter).toBe(0)
  expect(consoleOp.ops.slice).toBe(0)
  await drain()
  const consoleReply = bridge.shell.replies.find((entry) => entry.requestId === 'console')!
  const consoleResult = consoleReply.result as { entries: { message: string }[] }
  expect(consoleResult.entries.map((entry) => entry.message)).toEqual([
    'err 90',
    'err 92',
    'err 94',
    'err 96',
    'err 98',
  ])

  resetCounts(fixture.m)
  const stateOp = patchArrayOps(() => {
    bridge.shell.send({ requestId: 'state', method: 'ui.state', params: {} })
  })
  expect(stateOp.ops.filter).toBe(0)
  await drain()

  resetCounts(fixture.m)
  const burst = patchArrayOps(() => {
    for (let index = 0; index < 220; index += 1) console.warn('burst', index)
  })
  expect(burst.ops.splice).toBe(0)
  expect(burst.ops.shift).toBe(0)
  const state = await invokeCommand(bridge.shell, 'ui.state')
  expect((state.result as { consoleErrorCount: number }).consoleErrorCount).toBe(0)
  const consoleState = await invokeCommand(bridge.shell, 'ui.console', { limit: 100 })
  expect((consoleState.result as { totalBuffered: number }).totalBuffered).toBe(100)
  expect((consoleState.result as { entries: { message: string }[] }).entries[0]?.message).toBe(
    'burst 120'
  )
})

test('stop restores capture, unsubscribes, ignores late events and allows a clean restart', async () => {
  const bridge = startBridge()
  await drain()
  const { fixture, shell } = bridge
  const wrappedError = console.error
  const wrappedWarn = console.warn
  expect(fixture.listenerCount('error')).toBe(1)
  expect(fixture.listenerCount('unhandledrejection')).toBe(1)

  // A request in flight while stopping must not reply after cleanup.
  let releaseExpression: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    releaseExpression = resolve
  })
  fixture.target.bridgeGate = gate
  shell.send({
    requestId: 'in-flight',
    method: 'ui.eval',
    params: { expression: 'window.bridgeGate.then(() => 7)' },
  })
  bridge.stop()
  expect(console.error).not.toBe(wrappedError)
  expect(console.warn).not.toBe(wrappedWarn)
  expect(fixture.listenerCount('error')).toBe(0)
  expect(fixture.listenerCount('unhandledrejection')).toBe(0)
  expect(shell.unsubscribed()).toBe(1)
  releaseExpression?.()
  await drain()
  expect(shell.replies.some((entry) => entry.requestId === 'in-flight')).toBe(false)

  // Stopping again is a no-op and late events on the old handler are ignored.
  stopDevControlBridge()
  expect(shell.unsubscribed()).toBe(1)
  const before = shell.replies.length
  shell.send({ requestId: 'after-stop', method: 'ui.state' })
  await drain()
  expect(shell.replies.length).toBe(before)

  // Restart after stop installs exactly one new listener and capture pair.
  const restarted = startBridge()
  await drain()
  const state = await invokeCommand(restarted.shell, 'ui.state')
  expect(state).toMatchObject({ ok: true, result: { title: 'Fixture' } })
  expect(restarted.fixture.listenerCount('error')).toBe(1)
  expect(restarted.fixture.m.listenCalls).toBe(1)
})

test('a console wrapper kept by another observer records only during its bridge lifetime', async () => {
  const bridge = startBridge()
  await drain()
  const previousWarn = console.warn
  const previousError = console.error
  console.warn = (...args) => previousWarn(...args)
  console.error = (...args) => previousError(...args)

  stopDevControlBridge()
  console.warn('while stopped')
  startDevControlBridge(bridge.fixture.target as unknown as Window)
  await drain()
  console.error('after restart')
  const reply = await invokeCommand(bridge.shell, 'ui.console')
  expect(bridge.warnCalls).toEqual([['while stopped']])
  expect(bridge.errorCalls).toEqual([['after restart']])
  expect(reply.result).toMatchObject({
    totalBuffered: 1,
    entries: [{ level: 'error', message: 'after restart' }],
  })
})
