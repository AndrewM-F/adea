// What a downloaded app keeps in `localStorage`: its frames share one saved record, through the
// real window bridge and frame shims over a MessageChannel.
import { afterAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

const { MessageChannel: NativeMessageChannel } = globalThis
GlobalRegistrator.register({ url: 'http://127.0.0.1:1/' })
globalThis.MessageChannel = NativeMessageChannel

const { toast } = await import('@adea-ai/ui/components/ui/toast')
const { bootFrame } = await import('../../src/frame-host')
const { connectFramePort, installFrameShims } = await import('../../src/frame-client')
const { createAppHost } = await import('../../src/host')

type FrameBoot = import('../../src/frame-protocol').FrameBoot
type WindowToFrame = import('../../src/frame-protocol').WindowToFrame
type FrameBridge = import('../../src/frame-host').FrameBridge

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const KEY = 'adea.local-storage'
const theme = { className: '', attributes: {}, stylesheets: [] }

let apps = 0
let saved: Map<string, unknown>
let failGet: boolean
let failSet: boolean
let source: Parameters<typeof bootFrame>[0]['source']
let changed: () => void
beforeEach(() => {
  saved = new Map()
  failGet = false
  failSet = false
  changed = () => {}
  const id = `dev.example.notes${++apps}`
  source = {
    id,
    name: 'Notes',
    frameUrl: '/app/__frame',
    moduleUrl: '/app/main.js',
    base: '/app/',
    sdk: 1,
    grants: [],
    runtime: '/runtime.js',
  }
})

const record = () => (saved.get(KEY) ?? {}) as Record<string, string>
/** Resolves once `done` holds, checked after each save. */
const until = (done: () => boolean) =>
  new Promise<void>((resolve) => {
    changed = () => {
      if (done()) resolve()
    }
    changed()
  })

async function openFrame(): Promise<{
  localStorage: Storage
  bridge: FrameBridge
  /** Resolves once the window answered the frame. */
  answered: Promise<void>
  /** Resolves once the frame heard of another frame's change. */
  told: Promise<void>
}> {
  const host = createAppHost({
    app: { id: source.id, name: source.name },
    storage: {
      get: async (key) => {
        if (failGet) throw new Error('unreadable')
        return saved.get(key) ?? null
      },
      set: async (key, value) => {
        if (failSet) throw new Error('disk full')
        saved.set(key, structuredClone(value))
        changed()
      },
      delete: async (key) => void saved.delete(key),
    },
  })
  const booted = Promise.withResolvers<{ boot: FrameBoot; port: MessagePort }>()
  const iframe = document.createElement('iframe')
  Object.defineProperty(iframe, 'contentWindow', {
    value: {
      postMessage: (boot: FrameBoot, _: string, [port]: MessagePort[]) =>
        booted.resolve({ boot, port: port! }),
    },
  })
  const bridge = bootFrame({
    iframe,
    source,
    region: { kind: 'main' },
    host,
    state: () => ({
      settings: {},
      project: undefined,
      active: true,
      mode: undefined,
      openable: [],
      sidecars: {},
    }),
    external: false,
    theme: () => theme,
  })
  const { boot, port } = await booted.promise
  // The parts of a frame's own window the shims touch.
  const win = {
    navigator: {},
    addEventListener() {},
    HTMLAnchorElement: class {
      click() {}
    },
    document: { addEventListener() {} },
    URL: { createObjectURL: () => '', revokeObjectURL() {} },
    Blob,
  } as unknown as Window & typeof globalThis
  const { call } = connectFramePort(port, {
    state() {},
    theme() {},
    storage: (changes) => shims.receiveStorage(changes),
  })
  const shims = installFrameShims(win, boot.init, call)
  const heard = (type: WindowToFrame['type']) =>
    new Promise<void>((resolve) =>
      port.addEventListener('message', (event: MessageEvent<WindowToFrame>) => {
        if (event.data.type === type) resolve()
      })
    )
  return {
    localStorage: win.localStorage,
    bridge,
    answered: heard('reply'),
    told: heard('storage'),
  }
}

test('two frames of an app keep what each of them saved', async () => {
  const view = await openFrame()
  const widget = await openFrame()
  view.localStorage.setItem('note', 'from the view')
  widget.localStorage.setItem('todo', 'from the widget')
  await until(() => record().note !== undefined && record().todo !== undefined)
  expect(record()).toEqual({ note: 'from the view', todo: 'from the widget' })
  // The view reads what the widget saved, so a list both add to keeps both entries.
  await view.told
  expect(view.localStorage.getItem('todo')).toBe('from the widget')
  view.localStorage.removeItem('todo')
  await until(() => record().todo === undefined)
  expect(record()).toEqual({ note: 'from the view' })
  view.bridge.dispose()
  widget.bridge.dispose()
})

test('the last change before a frame closes is saved', async () => {
  const frame = await openFrame()
  frame.localStorage.setItem('note', 'typed just before closing')
  await frame.answered
  frame.bridge.dispose()
  await until(() => record().note !== undefined)
  expect(record()).toEqual({ note: 'typed just before closing' })
  // And a view opened at once has it.
  expect((await openFrame()).localStorage.getItem('note')).toBe('typed just before closing')
})

test('values that could not be read are not replaced by the next change', async () => {
  saved.set(KEY, { old: 'a year of notes' })
  failGet = true
  const frame = await openFrame()
  failGet = false
  frame.localStorage.setItem('new', 'one more')
  await until(() => record().new !== undefined)
  expect(record()).toEqual({ old: 'a year of notes', new: 'one more' })
  frame.bridge.dispose()
})

test('a change that could not be saved says so, and goes with the next one', async () => {
  const said = Promise.withResolvers<void>()
  const shown = spyOn(toast, 'error').mockImplementation(() => {
    said.resolve()
    return 1
  })
  const frame = await openFrame()
  failSet = true
  frame.localStorage.setItem('first', '1')
  await said.promise
  // A view opened meanwhile has it too.
  expect((await openFrame()).localStorage.getItem('first')).toBe('1')
  failSet = false
  frame.localStorage.setItem('second', '2')
  await until(() => record().second !== undefined)
  expect(record()).toEqual({ first: '1', second: '2' })
  expect(shown).toHaveBeenCalledTimes(1)
  shown.mockRestore()
  frame.bridge.dispose()
})

test('an app is told when its localStorage is full, as in a browser', async () => {
  const frame = await openFrame()
  frame.localStorage.setItem('note', 'kept')
  expect(() => frame.localStorage.setItem('big', 'x'.repeat(512 * 1024))).toThrow('full')
  expect(frame.localStorage.getItem('big')).toBeNull()
  await until(() => record().note !== undefined)
  expect(record()).toEqual({ note: 'kept' })
  frame.bridge.dispose()
})
