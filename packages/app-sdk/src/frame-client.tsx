/**
 * The runtime inside a downloaded app's sandboxed frame (frame-protocol.ts). The window imports
 * this module only to learn its own URL (`FRAME_RUNTIME_URL`) and hands that URL to the frame,
 * which imports it and calls `startAppFrame`. In the frame it publishes the shared modules, builds
 * an `AppHost` whose every operation is a call to the window, loads the app's module and draws the
 * one view the frame is for.
 *
 * The frame has an opaque origin, so some browser APIs an app may use don't work there as they do
 * in a page. The runtime stands in for them: `localStorage` and `sessionStorage` are kept in
 * memory (`localStorage` is saved through the window), the clipboard goes through the host (and
 * its grants), and web links and `window.open` go to the system browser.
 */
import { render } from '@solidjs/web'
import { createSignal, type Accessor, type Component } from 'solid-js'

import { defineApp, type AppDefinition, type AppViewLoader } from './define'
import {
  FRAME_BOOT_MESSAGE,
  FRAME_LOCAL_STORAGE_LIMIT,
  FRAME_PROTOCOL,
  FRAME_SAVE_FILE_LIMIT,
  isOpenableLink,
  type AppDescriptor,
  type FrameBoot,
  type FrameCallName,
  type FrameCalls,
  type FrameInit,
  type FrameRegion,
  type FrameResponse,
  type FrameState,
  type FrameStorageChanges,
  type FrameTheme,
  type FrameToWindow,
  type WindowToFrame,
} from './frame-protocol'
import { AppHostError, createAppHost, type AppHost, type AppSidecarState } from './host'
import { AppView, AppWidgetFrameProvider, type AppWidgetFrame } from './shell'

/** This module's own URL: the window passes it to a frame, which imports it to boot. */
export const FRAME_RUNTIME_URL = import.meta.url

type Call = <Name extends FrameCallName>(
  name: Name,
  ...args: Parameters<FrameCalls[Name]>
) => Promise<Awaited<ReturnType<FrameCalls[Name]>>>

/** The frame's end of the port: calls with replies, and the window's pushes. */
export function connectFramePort(
  port: MessagePort,
  handlers: Readonly<{
    state(state: FrameState): void
    theme(theme: FrameTheme): void
    storage?(changes: FrameStorageChanges): void
  }>
): Readonly<{ call: Call; send(message: FrameToWindow): void }> {
  let next = 1
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
  port.addEventListener('message', (event: MessageEvent<WindowToFrame>) => {
    const message = event.data
    if (message.type === 'reply') {
      const pending = waiting.get(message.id)
      if (!pending) return
      waiting.delete(message.id)
      if (message.ok) pending.resolve(message.value)
      else pending.reject(new AppHostError(message.message))
    } else if (message.type === 'state') handlers.state(message.state)
    else if (message.type === 'theme') handlers.theme(message.theme)
    else if (message.type === 'storage') handlers.storage?.(message.changes)
  })
  port.start()
  const send = (message: FrameToWindow) => port.postMessage(message)
  const call = ((name: FrameCallName, ...args: unknown[]) =>
    new Promise((resolve, reject) => {
      const id = next++
      waiting.set(id, { resolve, reject })
      send({ type: 'call', id, name, args })
    })) as Call
  return { call, send }
}

/** Puts Adea's look on the frame's document: root classes, attributes and stylesheets. */
export function applyFrameTheme(doc: Document, theme: FrameTheme): void {
  const root = doc.documentElement
  root.className = theme.className
  for (const name of root.getAttributeNames())
    if (
      (name.startsWith('data-') || name === 'style' || name === 'lang') &&
      !(name in theme.attributes)
    )
      root.removeAttribute(name)
  for (const [name, value] of Object.entries(theme.attributes)) root.setAttribute(name, value)
  // Sheets that stay are kept as they are: an unchanged one is never fetched and applied again.
  const previous = new Set(doc.head.querySelectorAll('[data-adea-theme]'))
  const sheets = theme.stylesheets.map((sheet) => {
    for (const element of previous) {
      if (
        'href' in sheet
          ? element.getAttribute('href') === sheet.href
          : element.localName === 'style' && element.textContent === sheet.text
      ) {
        previous.delete(element)
        return element
      }
    }
    const element =
      'href' in sheet
        ? Object.assign(doc.createElement('link'), { rel: 'stylesheet', href: sheet.href })
        : Object.assign(doc.createElement('style'), { textContent: sheet.text })
    element.setAttribute('data-adea-theme', '')
    return element
  })
  for (const element of previous) element.remove()
  // The window's order decides its ties and its cascade layers. The whole group goes first, so the
  // app's own stylesheet (added last) wins over it.
  let next: ChildNode | null = doc.head.firstChild
  for (const element of sheets) {
    if (element === next) next = element.nextSibling
    else doc.head.insertBefore(element, next)
  }
}

/** Whether these values fit what the shell keeps for one app's `localStorage`. */
function fitsLocalStorage(values: ReadonlyMap<string, string>): boolean {
  let characters = 0
  for (const [key, value] of values) characters += key.length + value.length + 6
  // A character is at most six bytes of JSON, so a small store needs no measuring.
  if (characters * 6 < FRAME_LOCAL_STORAGE_LIMIT) return true
  const json = JSON.stringify(Object.fromEntries(values))
  return new TextEncoder().encode(json).byteLength <= FRAME_LOCAL_STORAGE_LIMIT
}

/** A Storage kept in memory, for the frame's `localStorage` and `sessionStorage`. */
export function memoryStorage(
  /** The values to start from; a Map is used as it is, so its owner can change it too. */
  initial: Readonly<Record<string, string>> | Map<string, string> = {},
  changed: (changes: FrameStorageChanges) => void = () => {},
  fits: (values: ReadonlyMap<string, string>) => boolean = () => true
): Storage {
  const values = initial instanceof Map ? initial : new Map(Object.entries(initial))
  const storage = {
    get length() {
      return values.size
    },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(String(key)) ?? null,
    setItem(key: string, value: string) {
      if (values.get(String(key)) === String(value)) return
      // As a browser's own storage does when it is full, so the app can say so.
      if (!fits(new Map(values).set(String(key), String(value))))
        throw new DOMException('localStorage is full', 'QuotaExceededError')
      values.set(String(key), String(value))
      changed({ [String(key)]: String(value) })
    },
    removeItem(key: string) {
      if (values.delete(String(key))) changed({ [String(key)]: null })
    },
    clear() {
      if (values.size === 0) return
      const cleared = Object.fromEntries([...values.keys()].map((key) => [key, null]))
      values.clear()
      changed(cleared)
    },
  }
  return storage as Storage
}

const define = (target: object, key: string, value: unknown) =>
  Object.defineProperty(target, key, { value, configurable: true, enumerable: true })

/** Stands in for the browser APIs an opaque-origin frame lacks or must not use directly. */
export function installFrameShims(
  win: Window & typeof globalThis,
  init: FrameInit,
  call: Call
): Readonly<{ receiveStorage(changes: FrameStorageChanges): void }> {
  // Sent at once: the frame goes away as soon as its view does, and only the window can wait.
  const saveLocal = (changes: FrameStorageChanges) =>
    void call('localStorageSave', changes).catch(() => undefined)
  const local = new Map(Object.entries(init.localStorage))
  define(win, 'localStorage', memoryStorage(local, saveLocal, fitsLocalStorage))
  define(win, 'sessionStorage', memoryStorage())
  define(win.navigator, 'clipboard', {
    readText: () => call('clipboardRead'),
    writeText: (text: string) => call('clipboardWrite', String(text)),
    async write([item]: readonly ClipboardItem[]) {
      if (item?.types.includes('image/png'))
        return call('clipboardWriteImage', await (await item.getType('image/png')).arrayBuffer())
      if (!item?.types.includes('text/plain')) throw new Error('only text or a PNG can be copied')
      return call('clipboardWrite', await (await item.getType('text/plain')).text())
    },
  })
  const openWeb = (href: string) => {
    // A mail link starts another program, so it takes a click or key press in the app itself.
    if (/^mailto:/i.test(href) && !win.navigator.userActivation?.isActive) return
    if (init.external && isOpenableLink(href))
      void call('openExternal', href).catch(() => undefined)
  }
  define(win, 'open', (url?: string | URL) => {
    if (url !== undefined) openWeb(new URL(String(url), win.location.href).href)
    return null
  })
  // Escape always leaves full screen, whatever the app does with the key.
  win.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape' || !win.document.fullscreenElement) return
      event.preventDefault()
      event.stopImmediatePropagation()
      void win.document.exitFullscreen()
    },
    true
  )
  const saveFile = trackDownloads(win, call)
  // Most views download with a link they never attach (`link.click()`): its click never reaches
  // the document, so the link's own click hands the file over.
  const click = win.HTMLAnchorElement.prototype.click
  define(win.HTMLAnchorElement.prototype, 'click', function (this: HTMLAnchorElement) {
    if (this.hasAttribute('download') && !this.isConnected) return saveFile(this)()
    return click.call(this)
  })
  // A sandboxed frame opens no new windows: a web link the app draws goes to the system browser,
  // and a download (`<a download>`) goes to the window, which saves it. The frame must not follow
  // the link itself, whatever the app's handlers do with the click, so the click is stopped here
  // first; one the app prevented is the app's own and goes nowhere.
  win.document.addEventListener(
    'click',
    (event) => {
      if (event.defaultPrevented || event.button !== 0) return
      const anchor = (event.target as Element | null)?.closest?.('a[href]')
      if (!(anchor instanceof win.HTMLAnchorElement)) return
      const href = anchor.href
      const download = anchor.hasAttribute('download')
      if (!download && (!isOpenableLink(href) || isSameDocument(href, win.location.href))) return
      event.preventDefault()
      let handled = false
      Object.defineProperties(event, {
        preventDefault: {
          value: () => {
            handled = true
          },
        },
        defaultPrevented: { get: () => handled },
      })
      // The link as it was clicked: a handler may take it away before the click is over.
      const save = download ? saveFile(anchor) : undefined
      setTimeout(() => {
        if (handled) return
        if (save) save()
        else openWeb(href)
      })
    },
    true
  )
  return {
    receiveStorage(changes) {
      for (const [key, value] of Object.entries(changes))
        if (value === null) local.delete(key)
        else local.set(key, value)
    },
  }
}

/** A link to a place in the page it is on (`#section`), which the frame follows itself. */
function isSameDocument(href: string, page: string): boolean {
  return href.includes('#') && href.split('#')[0] === page.split('#')[0]
}

/** The Blob a `data:` URL holds (the frame's policy does not let it fetch one). */
export function dataUrlBlob(href: string): Blob | undefined {
  const match = /^data:([^,]*?)(;base64)?,(.*)$/s.exec(href)
  if (!match) return undefined
  const [, type = '', base64, payload = ''] = match
  const mime = type.split(';')[0] ?? ''
  if (!base64) return new Blob([decodeURIComponent(payload)], { type: mime })
  const binary = atob(payload)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  return new Blob([bytes], { type: mime })
}

/**
 * Keeps the Blobs behind the frame's object URLs, so a download link the app clicks can be handed
 * to the window: a sandboxed frame cannot download, and the window cannot read the frame's URLs.
 */
function trackDownloads(win: Window & typeof globalThis, call: Call) {
  const blobs = new Map<string, Blob>()
  const create = win.URL.createObjectURL.bind(win.URL)
  const revoke = win.URL.revokeObjectURL.bind(win.URL)
  define(win.URL, 'createObjectURL', (object: Blob | MediaSource) => {
    const url = create(object)
    if (object instanceof win.Blob) blobs.set(url, object)
    return url
  })
  define(win.URL, 'revokeObjectURL', (url: string) => {
    // A link that revokes its URL right after click() still saves: the Blob goes once read.
    setTimeout(() => blobs.delete(url), 10_000)
    revoke(url)
  })
  const read = async (href: string): Promise<Blob | undefined> =>
    blobs.get(href) ?? dataUrlBlob(href)
  return (anchor: HTMLAnchorElement) => {
    const name = anchor.getAttribute('download') || anchor.pathname.split('/').pop() || 'download'
    const href = anchor.href
    return () =>
      void read(href)
        .then(async (blob) => {
          if (!blob || blob.size > FRAME_SAVE_FILE_LIMIT) return
          await call('saveFile', name, await blob.arrayBuffer(), blob.type)
        })
        .catch(() => undefined)
  }
}

/** Reads what the window needs to register an app from its definition. */
export function describeApp(definition: AppDefinition): AppDescriptor {
  return {
    id: definition.id,
    name: definition.name,
    description: definition.description,
    ...(definition.railLabel ? { railLabel: definition.railLabel } : {}),
    layout: definition.layout,
    surface: definition.surface,
    main: Boolean(definition.main),
    ...(definition.keepMounted ? { keepMounted: true } : {}),
    ...(definition.sidebar ? { sidebar: true } : {}),
    utilities: Boolean(definition.utilities),
    ...(definition.settings ? { settings: definition.settings } : {}),
    widgets: (definition.widgets ?? []).map((widget) => ({
      id: widget.id,
      title: widget.title,
      ...(widget.defaultShown !== undefined ? { defaultShown: widget.defaultShown } : {}),
      ...(widget.defaultColumn !== undefined ? { defaultColumn: widget.defaultColumn } : {}),
    })),
    settingsPages: (definition.settingsPages ?? []).map((page) => ({
      id: page.id,
      label: page.label,
      group: page.group,
      ...(page.description ? { description: page.description } : {}),
    })),
    commands: (definition.commands ?? []).map((command) => ({
      id: command.id,
      title: command.title,
      ...(command.shortcut ? { shortcut: command.shortcut } : {}),
    })),
    ...(definition.keywords ? { keywords: definition.keywords } : {}),
    ...(definition.slots ? { slots: definition.slots } : {}),
  }
}

/** The loader for the view a frame shows, or undefined when the app has none. */
export function regionLoader(
  definition: AppDefinition,
  region: FrameRegion
): AppViewLoader | undefined {
  switch (region.kind) {
    case 'main':
      return definition.main
    case 'sidebar':
      return definition.sidebar
    case 'utilities':
      return definition.utilities
    case 'widget':
      return definition.widgets?.find((widget) => widget.id === region.id)?.body
    case 'settings-page':
      return definition.settingsPages?.find((page) => page.id === region.id)?.body
    default:
      return undefined
  }
}

/** `work`, or the signal's reason as soon as it aborts; `abandoned` then tells the other side. */
async function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal,
  abandoned: () => Promise<unknown>
): Promise<T> {
  const aborted = Promise.withResolvers<never>()
  const abort = () => {
    void abandoned().catch(() => undefined)
    aborted.reject(signal.reason)
  }
  if (signal.aborted) abort()
  else signal.addEventListener('abort', abort, { once: true })
  try {
    return await Promise.race([work, aborted.promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

const asJson = (value: unknown): unknown =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value))

/** An `AppHost` whose operations are calls to the window and whose state the window pushes. */
export function createFrameHost(init: FrameInit, call: Call, state: Accessor<FrameState>): AppHost {
  const sidecars = new Map<string, Accessor<AppSidecarState>>()
  const sidecar = (scope?: string) => {
    const key = scope ?? ''
    let accessor = sidecars.get(key)
    if (!accessor) {
      accessor = () => state().sidecars[key] ?? { status: 'starting' }
      sidecars.set(key, accessor)
      void call('watchSidecar', scope).catch(() => undefined)
    }
    return accessor
  }
  const grants = new Set(init.grants)
  let nextCancel = 1
  return createAppHost({
    app: init.app,
    granted: (permission) => grants.has(permission),
    project: () => state().project,
    active: () => state().active,
    mode: () => state().mode,
    ...(init.external
      ? { openExternal: (url: string) => void call('openExternal', url).catch(() => undefined) }
      : {}),
    openApp: (id, params) => void call('openApp', id, params).catch(() => undefined),
    canOpenApp: (id) => state().openable.includes(id),
    openSettings: (section) => void call('openSettings', section).catch(() => undefined),
    turnOff: () => void call('turnOff').catch(() => undefined),
    notify: (notice) => void call('notify', notice).catch(() => undefined),
    settings: () => state().settings,
    setSetting: (key, value) => void call('setSetting', key, value).catch(() => undefined),
    sidecar,
    restartSidecar: (scope) => call('restartSidecar', scope),
    storage: {
      get: (key) => call('storageGet', key),
      // As JSON, like the store keeps it: a Solid store is a proxy, which a message can't carry.
      set: async (key, value) => call('storageSet', key, asJson(value)),
      delete: (key) => call('storageDelete', key),
    },
    secrets: {
      keys: () => call('secretKeys'),
      set: (key, value) => call('secretSet', key, value),
      delete: (key) => call('secretDelete', key),
    },
    // The window fetches from the sidecar (the frame's policy reaches no loopback port).
    sidecarFetch: async (path, requestInit = {}, scope) => {
      if (!path.startsWith('/')) throw new AppHostError('sidecarFetch: path must start with /')
      const { body, signal } = requestInit
      signal?.throwIfAborted()
      const headers = new Headers(requestInit.headers)
      let serialized: string | ArrayBuffer | undefined
      if (typeof body === 'string' || body instanceof ArrayBuffer) serialized = body
      else if (body !== undefined && body !== null) {
        // A form, search parameters or a Blob name their own type, as they do in `fetch`.
        const packed = new Response(body)
        const type = packed.headers.get('content-type')
        if (type && !headers.has('content-type')) headers.set('content-type', type)
        serialized = await packed.arrayBuffer()
      }
      const cancel = signal ? nextCancel++ : undefined
      const asked = call(
        'sidecarFetch',
        path,
        {
          ...(requestInit.method ? { method: requestInit.method } : {}),
          headers: [...headers.entries()],
          ...(serialized !== undefined ? { body: serialized } : {}),
          ...(cancel !== undefined ? { cancel } : {}),
        },
        scope
      )
      const reply: FrameResponse = await (signal && cancel !== undefined
        ? untilAborted(asked, signal, () => call('sidecarCancel', cancel))
        : asked)
      return new Response(reply.status === 204 || reply.status === 304 ? null : reply.body, {
        status: reply.status,
        statusText: reply.statusText,
        headers: reply.headers as [string, string][],
      })
    },
    assetUrl: (path) =>
      new URL(path.split('/').map(encodeURIComponent).join('/'), new URL(init.base, location.href))
        .href,
    clipboard: {
      readText: () => call('clipboardRead'),
      writeText: (text) => call('clipboardWrite', text),
      writeImage: async (png) => call('clipboardWriteImage', await png.arrayBuffer()),
    },
  })
}

/** The rows a framed widget's card has room for (the window sizes the card itself). */
const FRAME_WIDGET_ROWS = 8

/** A Home widget's card, as far as a frame can draw it: the window draws the card itself. */
function frameWidget(): AppWidgetFrame {
  const [rows] = createSignal(FRAME_WIDGET_ROWS)
  return { rows, header: () => {} }
}

/** Whether a key pressed in `target` edits text there. */
function isEditable(target: EventTarget | undefined): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target instanceof HTMLInputElement)
    return !/^(?:button|checkbox|color|file|image|radio|range|reset|submit)$/.test(target.type)
  return target instanceof HTMLTextAreaElement || target.isContentEditable
}

/** Imports the app's module through a module script, as the window does for in-page apps. */
type LoadModule = (
  url: string,
  expected: Readonly<{ id: string; sdk: number }>
) => Promise<AppDefinition>

/** The window's shortcuts (Cmd+K, tab switches) still work while the app has focus. */
export function forwardWindowKeys(
  win: Pick<Window, 'addEventListener'>,
  send: (message: FrameToWindow) => void
): void {
  win.addEventListener('keydown', (event) => {
    if (event.defaultPrevented) return
    const editable = isEditable(event.composedPath()[0])
    if (!(event.metaKey || event.ctrlKey)) {
      if (!event.altKey && !/^F\d+$/.test(event.key)) return
      // In a text field Alt writes a symbol or moves by word.
      if (editable) return
    }
    send({
      type: 'key',
      key: {
        key: event.key,
        code: event.code,
        altKey: event.altKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        repeat: event.repeat,
      },
      editable,
    })
  })
}

/** How tall a widget or Settings page is whose content only fills what it is given, in CSS pixels. */
const FILLED_HEIGHT = 240

/**
 * How tall `root` is with its content. Content that is as tall as its container (`height: 100%`)
 * leaves a root that follows it at nothing, so that root gets a height for it to fill.
 */
export function contentHeight(root: HTMLElement): number {
  const { height } = root.getBoundingClientRect()
  if (height > 0 || root.childElementCount === 0) return height
  root.style.height = `${FILLED_HEIGHT}px`
  const fills = [...root.querySelectorAll('*')].some(
    (element) => element.getBoundingClientRect().height >= FILLED_HEIGHT
  )
  if (fills) return FILLED_HEIGHT
  root.style.height = 'auto'
  return 0
}

/**
 * Boots the frame: the frame document's bootstrap calls this with the port and init the window
 * sent. Resolves once the view is drawn (or the description or command is done).
 */
export async function startAppFrame(
  port: MessagePort,
  init: FrameInit,
  win: Window & typeof globalThis = window
): Promise<void> {
  if (init.protocol !== FRAME_PROTOCOL) throw new Error(`frame protocol ${init.protocol}`)
  const [state, setState] = createSignal(init.state)
  let shims: ReturnType<typeof installFrameShims> | undefined
  const { call, send } = connectFramePort(port, {
    state: (next) => setState(next),
    theme: (theme) => applyFrameTheme(win.document, theme),
    storage: (changes) => shims?.receiveStorage(changes),
  })
  try {
    applyFrameTheme(win.document, init.theme)
    shims = installFrameShims(win, init, call)
    forwardWindowKeys(win, send)
    // A press here closes the menu ADEA has open, as a press anywhere else in the window does.
    win.addEventListener('pointerdown', () => send({ type: 'press' }), { capture: true })
    const [{ exposeHostModules }, { loadAppModule }] = await Promise.all([
      import('./host-modules'),
      import('./shared-modules'),
    ])
    exposeHostModules()
    if (init.cssUrl) {
      const link = Object.assign(win.document.createElement('link'), {
        rel: 'stylesheet',
        href: init.cssUrl,
      })
      win.document.head.append(link)
    }
    const load: LoadModule = loadAppModule
    const definition = defineApp(await load(init.moduleUrl, { id: init.app.id, sdk: init.sdk }))
    const region = init.region
    if (region.kind === 'describe') {
      send({ type: 'described', descriptor: describeApp(definition) })
      return
    }
    const host = createFrameHost(init, call, state)
    if (region.kind === 'command') {
      const command = definition.commands?.find((candidate) => candidate.id === region.id)
      if (!command) throw new Error(`no command ${region.id}`)
      // Commands run without a view, as they do in the window.
      send({ type: 'running' })
      await command.run()
      send({ type: 'done' })
      return
    }
    const loader = regionLoader(definition, region)
    const root = win.document.getElementById('app') ?? win.document.body
    const view =
      region.kind === 'main' ? 'main' : `${region.kind}:${'id' in region ? region.id : ''}`
    // A view that failed is drawn by the window, which says so and offers a new frame.
    const failed = (message: string) => {
      send({ type: 'failed', message })
      return <></>
    }
    const View: Component = () => (
      <AppView app={definition} host={host} view={view} load={loader} failed={failed} />
    )
    const dispose = render(
      () =>
        region.kind === 'widget' ? (
          <AppWidgetFrameProvider frame={frameWidget()}>
            <View />
          </AppWidgetFrameProvider>
        ) : (
          <View />
        ),
      root
    )
    // Home and Settings scroll as one page, so the window makes this frame as tall as what it shows,
    // and a wheel over it scrolls them.
    if (region.kind === 'widget' || region.kind === 'settings-page') {
      Object.assign(win.document.documentElement.style, {
        overflow: 'auto',
        overscrollBehavior: 'auto',
      })
      root.style.height = 'auto'
      const measure = () => send({ type: 'height', height: contentHeight(root) })
      new ResizeObserver(measure).observe(root)
      // A root given a height keeps it whatever it holds, so content that changes is measured anew.
      new MutationObserver(() => {
        if (root.style.height === 'auto') return
        root.style.height = 'auto'
        measure()
      }).observe(root, { childList: true, subtree: true })
    }
    // The frame goes with its view, so this is the app's last word: what its views do on cleanup
    // (save a draft) runs here, as it does for an app in the window.
    win.addEventListener('pagehide', (event) => {
      if (!event.persisted) dispose()
    })
    send({ type: 'ready' })
  } catch (error) {
    send({ type: 'failed', message: error instanceof Error ? error.message : String(error) })
  }
}

/** The boot message's shape check, for the frame document's bootstrap. */
export function isFrameBoot(value: unknown): value is FrameBoot {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: unknown }).type === FRAME_BOOT_MESSAGE &&
    typeof (value as { runtime?: unknown }).runtime === 'string'
  )
}
