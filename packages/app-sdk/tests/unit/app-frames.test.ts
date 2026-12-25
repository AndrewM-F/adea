import { describe, expect, test } from 'bun:test'

import { defineApp, fullWidth, type AppDefinition } from '../../src/define'
import {
  connectFramePort,
  createFrameHost,
  dataUrlBlob,
  describeApp,
  isFrameBoot,
  memoryStorage,
  regionLoader,
} from '../../src/frame-client'
import { answerFrameCall, frameAppDefinition, frameCallHandlers } from '../../src/frame-host'
import {
  FRAME_BOOT_MESSAGE,
  FRAME_PROTOCOL,
  FRAME_SAVE_FILE_LIMIT,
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

  test('a picture reaches the window clipboard only with the grant', async () => {
    const copied: Blob[] = []
    const windowHost = (allowed: boolean) =>
      createAppHost({
        app: { id: 'dev.example.notes', name: 'Notes' },
        granted: () => allowed,
        clipboard: {
          readText: async () => '',
          writeText: async () => {},
          writeImage: async (png) => void copied.push(png),
        },
      })
    const png = new Blob(['png'], { type: 'image/png' })
    const { frame, close } = bridged(windowHost(true), ['clipboard-write'])
    await frame.clipboard.writeImage(png)
    expect(copied.map((blob) => blob.type)).toEqual(['image/png'])
    expect(await copied[0]!.text()).toBe('png')
    close()
    const ungranted = bridged(windowHost(false), ['clipboard-write'])
    await expect(ungranted.frame.clipboard.writeImage(png)).rejects.toThrow()
    expect(copied).toHaveLength(1)
    ungranted.close()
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

  test('a download larger than the limit, or not bytes, is refused', async () => {
    const handlers = frameCallHandlers(
      createAppHost({ app: { id: 'dev.example.notes', name: 'Notes' } }),
      () => {}
    )
    const large = await answerFrameCall(handlers, {
      type: 'call',
      id: 1,
      name: 'saveFile',
      args: ['big.bin', new ArrayBuffer(FRAME_SAVE_FILE_LIMIT + 1), 'application/octet-stream'],
    })
    expect(large).toMatchObject({ ok: false })
    const text = await answerFrameCall(handlers, {
      type: 'call',
      id: 2,
      name: 'saveFile',
      args: ['note.md', 'not bytes' as never, 'text/markdown'],
    })
    expect(text).toMatchObject({ ok: false })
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
    expect(regionLoader(definition, { kind: 'sidebar' })).toBeUndefined()
    const withSidebar = app({ layout: { sidebar: true, utilities: false }, sidebar: view })
    expect(regionLoader(withSidebar, { kind: 'sidebar' })).toBe(view)
  })

  test('a descriptor for another app, an inconsistent sidebar, or another surface is refused or narrowed', () => {
    const described = describeApp(app())
    expect(() => checkDescriptor(described, 'dev.example.other')).toThrow()
    expect(() => checkDescriptor({ ...described, surface: 'agent' }, described.id)).toThrow()
    const narrowed = checkDescriptor(
      { ...described, layout: { sidebar: true, utilities: false } },
      described.id
    )
    expect(narrowed.layout.sidebar).toBe(false)
    const hidden = checkDescriptor({ ...described, sidebar: true }, described.id)
    expect(hidden.layout.sidebar).toBe(false)
    expect(hidden.sidebar).toBeUndefined()
  })

  test('the window registers each view of a framed app as a frame', () => {
    const descriptor = checkDescriptor(
      JSON.parse(
        JSON.stringify(
          describeApp(
            app({
              layout: { sidebar: true, utilities: true },
              sidebar: view,
              utilities: view,
              commands: [{ id: 'new', title: 'New note', run: () => {} }],
            })
          )
        )
      ),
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
    expect(typeof definition.sidebar).toBe('function')
    expect(typeof definition.utilities).toBe('function')
    expect(definition.commands?.map((command) => command.id)).toEqual(['new'])
    expect(definition.layout).toEqual({ sidebar: true, utilities: true })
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

  test('a data: URL download is read without fetching it', async () => {
    const plain = dataUrlBlob('data:text/plain;charset=utf-8,a%20b')
    expect(plain?.type).toStartWith('text/plain')
    expect(await plain?.text()).toBe('a b')
    const base64 = dataUrlBlob('data:image/svg+xml;base64,PHN2Zy8+')
    expect(base64?.type).toBe('image/svg+xml')
    expect(await base64?.text()).toBe('<svg/>')
    expect(dataUrlBlob('blob:null/1234')).toBeUndefined()
  })

  test('only a well-formed boot message boots a frame', () => {
    expect(isFrameBoot({ type: FRAME_BOOT_MESSAGE, runtime: '/assets/x.js', init: {} })).toBe(true)
    expect(isFrameBoot({ type: 'other', runtime: '/assets/x.js' })).toBe(false)
    expect(isFrameBoot(null)).toBe(false)
  })
})
