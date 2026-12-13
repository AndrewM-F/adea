import { describe, expect, test } from 'bun:test'

import { defineApp, fullWidth, type AppDefinition } from '../../src/define'
import {
  connectFramePort,
  createFrameHost,
  describeApp,
  isFrameBoot,
  memoryStorage,
  regionLoader,
} from '../../src/frame-client'
import { answerFrameCall, frameAppDefinition, frameCallHandlers } from '../../src/frame-host'
import {
  FRAME_BOOT_MESSAGE,
  FRAME_PROTOCOL,
  checkDescriptor,
  type FrameInit,
  type FrameState,
  type FrameToWindow,
} from '../../src/frame-protocol'
import { createAppHost, type AppHost } from '../../src/host'

const Icon = () => null
const view = async () => () => null

function app(overrides: Partial<AppDefinition> = {}): AppDefinition {
  return defineApp({
    id: 'dev.example.notes',
    name: 'Notes',
    description: 'Quick notes.',
    icon: Icon,
    surface: 'dev',
    layout: fullWidth,
    main: view,
    ...overrides,
  })
}

const state: FrameState = {
  settings: {},
  project: undefined,
  active: true,
  mode: undefined,
  openable: [],
  sidecars: {},
}

function init(grants: readonly string[]): FrameInit {
  return {
    protocol: FRAME_PROTOCOL,
    app: { id: 'dev.example.notes', name: 'Notes' },
    region: { kind: 'main' },
    moduleUrl: 'http://127.0.0.1:1/__apps/dev.example.notes/1.0.0/app/main.js',
    base: 'http://127.0.0.1:1/__apps/dev.example.notes/1.0.0/',
    sdk: 1,
    grants,
    external: true,
    theme: { className: '', attributes: {}, stylesheets: [] },
    state,
    localStorage: {},
  }
}

/** A frame host wired to a window host through a real MessageChannel, as a frame is. */
function bridged(windowHost: AppHost, grants: readonly string[]) {
  const channel = new MessageChannel()
  const handlers = frameCallHandlers(windowHost, () => {})
  channel.port1.addEventListener('message', (event: MessageEvent<FrameToWindow>) => {
    const message = event.data
    if (message.type === 'call')
      void answerFrameCall(handlers, message).then((reply) => channel.port1.postMessage(reply))
  })
  channel.port1.start()
  const { call } = connectFramePort(channel.port2, { state: () => {}, theme: () => {} })
  const frame = createFrameHost(init(grants), call, () => state)
  return {
    frame,
    close() {
      channel.port1.close()
      channel.port2.close()
    },
  }
}

describe('frame bridge', () => {
  test('the window host decides: an ungranted clipboard write is refused in the frame', async () => {
    const written: string[] = []
    const windowHost = createAppHost({
      app: { id: 'dev.example.notes', name: 'Notes' },
      granted: () => false,
      clipboard: {
        readText: async () => 'secret',
        writeText: async (text) => void written.push(text),
      },
    })
    // The frame claims the grant; the window, which holds the real grants, still refuses.
    const { frame, close } = bridged(windowHost, ['clipboard-write', 'clipboard-read'])
    await expect(frame.clipboard.writeText('hi')).rejects.toThrow()
    await expect(frame.clipboard.readText()).rejects.toThrow()
    expect(written).toEqual([])
    close()
  })

  test('granted calls reach the window host and their values come back', async () => {
    const written: string[] = []
    const stored = new Map<string, unknown>()
    const windowHost = createAppHost({
      app: { id: 'dev.example.notes', name: 'Notes' },
      granted: (permission) => permission === 'clipboard-write',
      clipboard: { readText: async () => '', writeText: async (text) => void written.push(text) },
      storage: {
        get: async (key) => stored.get(key),
        set: async (key, value) => void stored.set(key, value),
        delete: async (key) => void stored.delete(key),
      },
    })
    const { frame, close } = bridged(windowHost, ['clipboard-write'])
    await frame.clipboard.writeText('hello')
    expect(written).toEqual(['hello'])
    await frame.storage.set('draft', { text: 'x' })
    expect(await frame.storage.get('draft')).toEqual({ text: 'x' })
    close()
  })

  test('unknown calls and non-web links are refused', async () => {
    const opened: string[] = []
    const handlers = frameCallHandlers(
      createAppHost({
        app: { id: 'dev.example.notes', name: 'Notes' },
        openExternal: (url) => void opened.push(url),
      }),
      () => {}
    )
    const unknown = await answerFrameCall(handlers, {
      type: 'call',
      id: 1,
      name: 'evaluate' as never,
      args: [],
    })
    expect(unknown).toMatchObject({ ok: false })
    const file = await answerFrameCall(handlers, {
      type: 'call',
      id: 2,
      name: 'openExternal',
      args: ['file:///etc/passwd'],
    })
    expect(file).toMatchObject({ ok: false })
    const web = await answerFrameCall(handlers, {
      type: 'call',
      id: 3,
      name: 'openExternal',
      args: ['https://adea.dev'],
    })
    expect(web).toMatchObject({ ok: true })
    expect(opened).toEqual(['https://adea.dev'])
  })
})

describe('frame descriptors', () => {
  test('an app describes itself and the window checks it', () => {
    const definition = app({
      widgets: [{ id: 'recent', title: 'Recent notes', icon: Icon, body: view }],
      commands: [{ id: 'new', title: 'New note', run: () => {} }],
    })
    const descriptor = checkDescriptor(
      JSON.parse(JSON.stringify(describeApp(definition))),
      definition.id
    )
    expect(descriptor.main).toBe(true)
    expect(descriptor.widgets.map((widget) => widget.id)).toEqual(['recent'])
    expect(descriptor.commands.map((command) => command.id)).toEqual(['new'])
    expect(regionLoader(definition, { kind: 'widget', id: 'recent' })).toBe(view)
    expect(regionLoader(definition, { kind: 'utilities' })).toBeUndefined()
  })

  test('a descriptor for another app, a sidebar or another surface is refused or narrowed', () => {
    const described = describeApp(app())
    expect(() => checkDescriptor(described, 'dev.example.other')).toThrow()
    expect(() => checkDescriptor({ ...described, surface: 'agent' }, described.id)).toThrow()
    const narrowed = checkDescriptor(
      { ...described, layout: { sidebar: true, utilities: false } },
      described.id
    )
    expect(narrowed.layout.sidebar).toBe(false)
  })

  test('the window registers each view of a framed app as a frame', () => {
    const descriptor = checkDescriptor(
      describeApp(app({ commands: [{ id: 'new', title: 'New note', run: () => {} }] })),
      'dev.example.notes'
    )
    const definition = frameAppDefinition(descriptor, {
      id: 'dev.example.notes',
      name: 'Notes',
      frameUrl: '/__apps/dev.example.notes/1.0.0/__frame',
      moduleUrl: '/__apps/dev.example.notes/1.0.0/app/main.js',
      base: '/__apps/dev.example.notes/1.0.0/',
      sdk: 1,
      grants: [],
      runtime: '/assets/frame-client.js',
    })
    expect(definition.id).toBe('dev.example.notes')
    expect(typeof definition.main).toBe('function')
    expect(definition.commands?.map((command) => command.id)).toEqual(['new'])
    expect(definition.layout.sidebar).toBe(false)
  })
})

describe('frame shims', () => {
  test('memory storage behaves like Storage and reports changes', () => {
    const saved: Record<string, string>[] = []
    const storage = memoryStorage({ a: '1' }, (values) => void saved.push({ ...values }))
    expect(storage.getItem('a')).toBe('1')
    storage.setItem('b', '2')
    expect(storage.length).toBe(2)
    storage.removeItem('a')
    expect(storage.key(0)).toBe('b')
    storage.clear()
    expect(storage.length).toBe(0)
    expect(saved).toEqual([{ a: '1', b: '2' }, { b: '2' }, {}])
  })

  test('only a well-formed boot message boots a frame', () => {
    expect(isFrameBoot({ type: FRAME_BOOT_MESSAGE, runtime: '/assets/x.js', init: {} })).toBe(true)
    expect(isFrameBoot({ type: 'other', runtime: '/assets/x.js' })).toBe(false)
    expect(isFrameBoot(null)).toBe(false)
  })
})
