/**
 * The window's side of a downloaded app's sandboxed frame (frame-protocol.ts). `AppFrame` draws
 * one view of the app as an iframe and answers the frame's calls with the app's `AppHost`, the
 * same grant-checked host an in-page app gets; `runHiddenFrame` boots a frame that only describes
 * the app or runs one of its commands. `frameAppDefinition` turns an app's description into the
 * definition the shell registers: every view, widget and Settings page of it is a frame.
 */
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { toast } from '@adea-ai/ui/components/ui/toast'
import { Package } from '@lucide/solid'
import {
  createEffect,
  createSignal,
  onCleanup,
  onSettled,
  Show,
  untrack,
  type Accessor,
} from 'solid-js'

import { defineApp, fullWidth, type AppDefinition, type AppIcon } from './define'
import {
  APP_FRAME_SANDBOX,
  appFrameHolder,
  FRAME_LEFT_MESSAGE,
  FRAME_SCHEME_MESSAGE,
} from './frame-holder'
import {
  FRAME_BOOT_MESSAGE,
  FRAME_CALL_NAMES,
  FRAME_PROTOCOL,
  FRAME_SAVE_FILE_LIMIT,
  isOpenableLink,
  checkDescriptor,
  type AppDescriptor,
  type FrameBoot,
  type FrameCallName,
  type FrameCalls,
  type FrameRegion,
  type FrameRequest,
  type FrameResponse,
  type FrameState,
  type FrameStorageChanges,
  type FrameTheme,
  type FrameToWindow,
  type WindowToFrame,
} from './frame-protocol'
import { frameCommandHost } from './frame-commands'
import { useAppHost, type AppHost, type AppSidecarState } from './host'
import { registeredApps } from './registry'

/** What the shell knows of a downloaded app it runs in frames. */
export type FrameSource = Readonly<{
  id: string
  name: string
  /** The frame document (`/__apps/<id>/<version>/__frame/<key>`), served with the app's policy. */
  frameUrl: string
  moduleUrl: string
  cssUrl?: string
  base: string
  sdk: number
  grants: readonly string[]
  /** The runtime module the frame imports (the window's own build of frame-client). */
  runtime: string
}>

/** Where a frame keeps its `localStorage` between runs (in the app's own storage). */
export const FRAME_LOCAL_STORAGE_KEY = 'adea.local-storage'

const SHEET_SELECTOR = 'link[rel="stylesheet"], style'
const APP_SHEET_ATTRIBUTE = 'data-adea-app-stylesheet'

/** Adea's look at this moment, for frames to copy. */
export function captureTheme(doc: Document = document): FrameTheme {
  const root = doc.documentElement
  const attributes: Record<string, string> = {}
  for (const name of root.getAttributeNames())
    if (name.startsWith('data-') || name === 'style' || name === 'lang')
      attributes[name] = root.getAttribute(name) ?? ''
  const stylesheets: FrameTheme['stylesheets'][number][] = []
  for (const element of doc.querySelectorAll(SHEET_SELECTOR)) {
    if (element.hasAttribute(APP_SHEET_ATTRIBUTE)) continue
    if (element instanceof HTMLLinkElement) {
      if (element.href && !element.disabled) stylesheets.push({ href: element.href })
    } else if (element.textContent) stylesheets.push({ text: element.textContent })
  }
  return { className: root.className, attributes, stylesheets }
}

/** Calls `changed` when the window's look changes (theme, zoom, stylesheets). */
function watchTheme(doc: Document, changed: () => void): () => void {
  if (typeof MutationObserver === 'undefined') return () => {}
  let queued = false
  const observer = new MutationObserver(() => {
    if (queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      changed()
    })
  })
  observer.observe(doc.documentElement, { attributes: true })
  observer.observe(doc.head, { childList: true, subtree: true, characterData: true })
  return () => observer.disconnect()
}

const noop = () => {}

async function serializeResponse(response: Response): Promise<FrameResponse> {
  return {
    status: response.status,
    statusText: response.statusText,
    headers: [...response.headers.entries()],
    body: await response.arrayBuffer(),
  }
}

async function readLocalStorage(host: AppHost): Promise<Record<string, string>> {
  const stored = await host.storage.get(FRAME_LOCAL_STORAGE_KEY)
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return {}
  return Object.fromEntries(
    Object.entries(stored).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string'
    )
  )
}

type LocalStorageSave = { changes: Record<string, string | null>; done: Promise<void> }

/** Each app's last `localStorage` save, until it is written; `queued` takes later changes in. */
const lastSaves = new Map<string, LocalStorageSave>()
const queuedSaves = new Map<string, LocalStorageSave>()
/** Changes whose save was refused, by app: they go with the next save. */
const refusedChanges = new Map<string, Record<string, string | null>>()
/** The open frames of each app, told what another one changes. */
const openFrames = new Map<string, Set<(changes: FrameStorageChanges) => void>>()

function withChanges(
  values: Readonly<Record<string, string>>,
  changes: FrameStorageChanges = {}
): Record<string, string> {
  return Object.fromEntries(
    Object.entries({ ...values, ...changes }).filter(
      (entry): entry is [string, string] => entry[1] !== null
    )
  )
}

/**
 * Writes one frame's `localStorage` changes over what is stored. An app's frames (main view,
 * sidebar, widgets) each hold a copy, so a frame's whole copy would undo what another one wrote.
 */
function saveLocalStorage(host: AppHost, changes: FrameStorageChanges): Promise<void> {
  const { id } = host.app
  const queued = queuedSaves.get(id)
  if (queued) {
    Object.assign(queued.changes, changes)
    return queued.done
  }
  const write = async (previous: Promise<void> | undefined): Promise<void> => {
    await previous?.catch(() => undefined)
    queuedSaves.delete(id)
    const changed = { ...refusedChanges.get(id), ...save.changes }
    try {
      const values = await readLocalStorage(host)
      await host.storage.set(FRAME_LOCAL_STORAGE_KEY, withChanges(values, changed))
      refusedChanges.delete(id)
    } catch (error) {
      // Said once, until a save lands again.
      if (!refusedChanges.has(id))
        toast.error(`${host.app.name} couldn't save its changes`, {
          description: 'They are kept until you close ADEA.',
        })
      refusedChanges.set(id, changed)
      throw error
    }
  }
  const save: LocalStorageSave = { changes: { ...changes }, done: Promise.resolve() }
  queuedSaves.set(id, save)
  save.done = write(lastSaves.get(id)?.done).finally(() => {
    if (lastSaves.get(id) === save) lastSaves.delete(id)
  })
  lastSaves.set(id, save)
  return save.done
}

/** How long a browser may count a click as just made (`navigator.userActivation`). */
const CLICK_LASTS_MS = 5_000

/**
 * Whether the person just used the app, so a link it opens is theirs: they used its frame, and that
 * click isn't the one that opened the app (`bootedAt`). A command has no view: the press that ran it
 * counts. Checked here because the app can change what its own document says about clicks.
 */
function justUsed(iframe: HTMLIFrameElement, region: FrameRegion, bootedAt: number): boolean {
  if (iframe.ownerDocument.defaultView?.navigator.userActivation?.isActive !== true) return false
  if (region.kind === 'command') return true
  const focused = (iframe.getRootNode() as Document | ShadowRoot).activeElement === iframe
  return focused && performance.now() - bootedAt >= CLICK_LASTS_MS
}

const openRequests = new Map<string, number>()

/**
 * Asks before a web link opens that no click in the app stands behind: an address can carry what
 * the app has read to any site, past its network permission. One question per app at a time.
 */
function askToOpen(host: AppHost, url: string): void {
  const { id, name } = host.app
  const previous = openRequests.get(id)
  if (previous !== undefined) toast.dismiss(previous)
  const question = toast.info(`${name} wants to open ${new URL(url).host}`, {
    description: url.length > 200 ? `${url.slice(0, 200)}…` : url,
    duration: 15_000,
    action: () => (
      <Button
        size="xs"
        variant="outline"
        onClick={() => {
          toast.dismiss(question)
          host.openExternal?.(url)
        }}
      >
        Open
      </Button>
    ),
  })
  openRequests.set(id, question)
}

/** Answers one frame call with the app's host. Anything the host refuses rejects. */
export function frameCallHandlers(
  host: AppHost,
  watchSidecar: (scope?: string) => void,
  clicked: () => boolean = () => false,
  ask: (url: string) => void = (url) => askToOpen(host, url)
): { [Name in FrameCallName]: (...args: Parameters<FrameCalls[Name]>) => unknown } {
  const requests = new Map<number, AbortController>()
  return {
    openExternal(url) {
      if (typeof url !== 'string' || !isOpenableLink(url))
        throw new Error('only web and mail links open')
      if (clicked()) host.openExternal?.(url)
      else if (/^mailto:/i.test(url)) throw new Error('a mail link opens on a click')
      else ask(url)
    },
    openApp: (id, params) => host.openApp(String(id), params),
    openSettings: (section) => host.openSettings(section),
    turnOff: () => host.turnOff(),
    notify: (notice) => host.notify(notice),
    setSetting: (key, value) => host.setSetting(String(key), value),
    restartSidecar: (scope) => host.restartSidecar(scope),
    watchSidecar: (scope) => watchSidecar(scope),
    storageGet: (key) => host.storage.get(String(key)),
    storageSet: (key, value) => host.storage.set(String(key), value),
    storageDelete: (key) => host.storage.delete(String(key)),
    secretKeys: () => host.secrets.keys(),
    secretSet: (key, value) => host.secrets.set(String(key), String(value)),
    secretDelete: (key) => host.secrets.delete(String(key)),
    clipboardRead: () => host.clipboard.readText(),
    clipboardWrite: (text) => host.clipboard.writeText(String(text)),
    clipboardWriteImage(png) {
      if (!(png instanceof ArrayBuffer) || png.byteLength > FRAME_SAVE_FILE_LIMIT)
        throw new Error('the picture is too large to copy')
      return host.clipboard.writeImage(new Blob([png], { type: 'image/png' }))
    },
    async sidecarFetch(path: string, init: FrameRequest, scope?: string) {
      const { cancel } = init
      const controller = new AbortController()
      if (cancel !== undefined) requests.set(cancel, controller)
      try {
        const response = await host.sidecarFetch(
          String(path),
          {
            ...(init.method ? { method: init.method } : {}),
            headers: init.headers ? ([...init.headers] as [string, string][]) : [],
            ...(init.body !== undefined ? { body: init.body } : {}),
            signal: controller.signal,
          },
          scope
        )
        return await serializeResponse(response)
      } finally {
        if (cancel !== undefined) requests.delete(cancel)
      }
    },
    sidecarCancel: (cancel) => requests.get(cancel)?.abort(),
    localStorageSave: (changes) => saveLocalStorage(host, changes),
    saveFile(name, data, type) {
      if (!(data instanceof ArrayBuffer) || data.byteLength > FRAME_SAVE_FILE_LIMIT)
        throw new Error('the file is too large to save')
      saveDownload(fileName(name), new Blob([data], { type: mimeType(type) }))
    },
  }
}

/** A plain file name: no folders, no control characters. */
function fileName(name: unknown): string {
  const base =
    String(name ?? '')
      .split(/[\\/]/)
      .pop() ?? ''
  // oxlint-disable-next-line no-control-regex -- strips control characters from a file name
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  return clean && clean !== '.' && clean !== '..' ? clean.slice(0, 200) : 'download'
}

/** A MIME type the window can label a Blob with; anything else saves as bytes. */
function mimeType(type: unknown): string {
  const value = String(type ?? '')
  return /^[\w.+-]+\/[\w.+-]+$/.test(value) ? value : 'application/octet-stream'
}

/** Saves a file as the window's own download, the way the app's view did in the window. */
function saveDownload(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.rel = 'noopener'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

type FrameHandlers = ReturnType<typeof frameCallHandlers>

/** The reply to one frame call: the handler's value, or the reason it refused. */
export async function answerFrameCall(
  handlers: FrameHandlers,
  message: Extract<FrameToWindow, { type: 'call' }>
): Promise<WindowToFrame> {
  const handler = FRAME_CALL_NAMES.includes(message.name)
    ? (handlers[message.name] as (...args: readonly unknown[]) => unknown)
    : undefined
  try {
    if (!handler) throw new Error(`no host call ${String(message.name)}`)
    const value = await handler(...(Array.isArray(message.args) ? message.args : []))
    return { type: 'reply', id: message.id, ok: true, value }
  } catch (error) {
    return {
      type: 'reply',
      id: message.id,
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

export type FrameBridge = Readonly<{
  /** Resolves with the frame's first answer: ready, described, done or failed. */
  settled: Promise<FrameToWindow>
  /** Sends the frame the host's state now (settings, project, sidecars). */
  pushState(): void
  dispose(): void
}>

type BootOptions = Readonly<{
  iframe: HTMLIFrameElement
  source: FrameSource
  region: FrameRegion
  host: AppHost
  /** The state the frame reads; called inside a reactive scope when there is one. */
  state: Accessor<FrameState>
  external: boolean
  theme: () => FrameTheme
  /** Told each sidecar scope the frame starts reading, so the caller can follow its state. */
  onWatchSidecar?: (scope: string) => void
  /** Told why the app failed, as it opened or later. */
  onFailed?: (message: string) => void
  /** Told how tall the content of a widget or Settings page is. */
  onHeight?: (height: number) => void
  /** Told that the command started. */
  onRunning?: () => void
}>

/** How long a closed frame's last calls are still answered. */
const FRAME_LAST_CALLS_MS = 5_000

/** Opens the port to a frame whose document has loaded and boots it. */
export function bootFrame(options: BootOptions): FrameBridge {
  const { iframe, source, region, host } = options
  const bootedAt = performance.now()
  const channel = new MessageChannel()
  const port = channel.port1
  let settle: (message: FrameToWindow) => void = noop
  const settled = new Promise<FrameToWindow>((resolve) => (settle = resolve))
  const watched = new Set<string>()
  let pushState: () => void = noop
  const reply = (message: WindowToFrame) => port.postMessage(message)
  const calls = frameCallHandlers(
    host,
    (scope) => {
      watched.add(scope ?? '')
      pushState()
      options.onWatchSidecar?.(scope ?? '')
    },
    () => justUsed(iframe, region, bootedAt)
  )
  const frames = openFrames.get(host.app.id) ?? new Set()
  openFrames.set(host.app.id, frames)
  const receive = (changes: FrameStorageChanges) => reply({ type: 'storage', changes })
  frames.add(receive)
  const handlers: typeof calls = {
    ...calls,
    localStorageSave(changes) {
      for (const other of frames) if (other !== receive) other(changes)
      return calls.localStorageSave(changes)
    },
  }
  port.addEventListener('message', (event: MessageEvent<FrameToWindow>) => {
    const message = event.data
    if (message?.type === 'call') {
      void answerFrameCall(handlers, message).then(reply)
    } else if (message?.type === 'key') {
      // The window's shortcuts read keydown where it bubbles; the frame's element stands in, as a
      // text field while the person types in one (Ctrl+B there is the app's, not the sidebar's).
      if (message.editable) iframe.setAttribute('role', 'textbox')
      iframe.dispatchEvent(
        new KeyboardEvent('keydown', { ...message.key, bubbles: true, cancelable: true })
      )
      if (message.editable) iframe.removeAttribute('role')
    } else if (message?.type === 'press') {
      iframe.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true }))
    } else if (message?.type === 'height') {
      options.onHeight?.(message.height)
    } else if (message?.type === 'running') {
      options.onRunning?.()
    } else if (message?.type) {
      settle(message)
      if (message.type === 'failed') options.onFailed?.(message.message)
    }
  })
  port.start()
  const sidecars = (): Record<string, AppSidecarState> =>
    Object.fromEntries(
      [...watched].map((scope) => [scope, host.sidecar(scope || undefined)()] as const)
    )
  const currentState = (): FrameState => ({ ...options.state(), sidecars: sidecars() })
  pushState = () => reply({ type: 'state', state: currentState() })
  const stopTheme = watchTheme(iframe.ownerDocument, () => {
    reply({ type: 'theme', theme: options.theme() })
    // nosemgrep: javascript.browser.security.wildcard-postmessage-configuration.wildcard-postmessage-configuration - an opaque-origin frame has no origin to name; this is only the colour scheme
    iframe.contentWindow?.postMessage(
      { type: FRAME_SCHEME_MESSAGE, scheme: colorScheme(iframe.ownerDocument) },
      '*'
    )
  })
  // What a frame that just closed wrote is read back only once it is stored.
  void Promise.resolve(lastSaves.get(host.app.id)?.done)
    .catch(() => undefined)
    .then(() => readLocalStorage(host))
    .catch((): Record<string, string> => ({}))
    .then((stored) => {
      const localStorage = withChanges(stored, refusedChanges.get(host.app.id))
      const boot: FrameBoot = {
        type: FRAME_BOOT_MESSAGE,
        runtime: source.runtime,
        init: {
          protocol: FRAME_PROTOCOL,
          app: { id: source.id, name: source.name },
          region,
          moduleUrl: new URL(source.moduleUrl, iframe.ownerDocument.baseURI).href,
          ...(source.cssUrl
            ? { cssUrl: new URL(source.cssUrl, iframe.ownerDocument.baseURI).href }
            : {}),
          base: new URL(source.base, iframe.ownerDocument.baseURI).href,
          sdk: source.sdk,
          grants: source.grants,
          external: options.external,
          theme: options.theme(),
          state: currentState(),
          localStorage,
        },
      }
      // The frame's origin is opaque, so no target origin names it; only it holds this window.
      // nosemgrep: javascript.browser.security.wildcard-postmessage-configuration.wildcard-postmessage-configuration - an opaque-origin frame has no origin to name; the message goes to this iframe's own window and carries only the app's own state
      iframe.contentWindow?.postMessage(boot, '*', [channel.port2])
    })
  return {
    settled,
    pushState: () => pushState(),
    dispose() {
      stopTheme()
      frames.delete(receive)
      // The frame's last calls (a save as its view closes) are still on their way.
      setTimeout(() => port.close(), FRAME_LAST_CALLS_MS)
    },
  }
}

/** The colour scheme the window draws in. */
function colorScheme(doc: Document): string {
  return doc.defaultView?.getComputedStyle(doc.documentElement).colorScheme || 'normal'
}

/** The holder page (frame-holder.ts) an iframe shows for a region of an app. */
function holderPage(source: FrameSource, region: FrameRegion, doc: Document): string {
  return appFrameHolder({
    src: new URL(frameSrc(source, region), doc.baseURI).href,
    title: frameTitle(source, region),
    colorScheme: colorScheme(doc),
  })
}

/** The address of a region's frame document. */
export function frameSrc(source: FrameSource, region: FrameRegion): string {
  const params = new URLSearchParams({ region: region.kind })
  if ('id' in region) params.set('id', region.id)
  return `${source.frameUrl}?${params}`
}

/** What a frame is called: an app shows several at once, so each says which part of it it is. */
function frameTitle(source: FrameSource, region: FrameRegion): string {
  switch (region.kind) {
    case 'sidebar':
      return `${source.name} sidebar`
    case 'utilities':
      return `${source.name} utilities`
    case 'widget':
      return `${source.name} widget`
    case 'settings-page':
      return `${source.name} settings`
    default:
      return source.name
  }
}

/** The frame state an `AppHost` gives a view. */
function hostState(host: AppHost): FrameState {
  return {
    settings: host.settings(),
    project: host.project(),
    active: host.active(),
    mode: host.mode(),
    openable: registeredApps()
      .map((app) => app.id)
      .filter((id) => host.canOpenApp(id)),
    sidecars: {},
  }
}

export type AppFrameProps = Readonly<{ source: FrameSource; region: FrameRegion }>

/** The regions as tall as their content; a Settings page leaves its menus room to open. */
const LEAST_HEIGHT: Partial<Record<FrameRegion['kind'], number>> = {
  widget: 0,
  'settings-page': 320,
}
/** Taller content scrolls in its frame, so one that grows with its frame stops here. */
const MOST_HEIGHT = 2_000

/** One view of a downloaded app, drawn by the app in its sandboxed frame. */
export function AppFrame(props: AppFrameProps) {
  const host = useAppHost()
  const [failure, setFailure] = createSignal<string>()
  const [drawn, setDrawn] = createSignal(false)
  const [watchedSidecars, setWatchedSidecars] = createSignal<readonly string[]>([])
  let iframe: HTMLIFrameElement | undefined
  let bridge: FrameBridge | undefined
  let booted = false
  // A frame that navigates away from its document is not the app's anymore.
  const leave = () => {
    bridge?.dispose()
    setFailure('The app left its view.')
  }
  const onLoad = () => {
    if (!iframe) return
    if (booted) return leave()
    booted = true
    // A cross-origin frame may only move focus once it has it: a main view on screen gets it
    // before it starts, as an app's view in the window would (its search box takes the keys).
    if (props.region.kind === 'main' && (iframe.checkVisibility?.() ?? true)) iframe.focus()
    bridge = bootFrame({
      iframe,
      source: props.source,
      region: props.region,
      host,
      state: () => hostState(host),
      external: host.openExternal !== undefined,
      theme: () => captureTheme(iframe?.ownerDocument),
      onWatchSidecar: (scope) =>
        setWatchedSidecars((scopes) => (scopes.includes(scope) ? scopes : [...scopes, scope])),
      onFailed: setFailure,
      onHeight: (height) => {
        const least = LEAST_HEIGHT[props.region.kind]
        if (least === undefined || !Number.isFinite(height) || !iframe) return
        iframe.style.flex = 'none'
        iframe.style.height = `${Math.ceil(Math.min(Math.max(height, least), MOST_HEIGHT))}px`
      },
    })
    void bridge.settled.then((message) => {
      if (message.type !== 'failed') setDrawn(true)
    })
  }
  // Settings, project, sidecars and the rest follow the host while the view shows. A sidecar
  // answers after the frame asked for it, so each one the frame reads is followed here.
  createEffect(
    () => [
      hostState(host),
      ...watchedSidecars().map((scope) => host.sidecar(scope || undefined)()),
    ],
    () => bridge?.pushState()
  )
  onCleanup(() => bridge?.dispose())
  // Escape leaves the app's full screen from the frame (frame-client.tsx) and, with the keyboard
  // still in the window, from here.
  const leaveFullscreen = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !iframe || document.fullscreenElement !== iframe) return
    event.preventDefault()
    event.stopImmediatePropagation()
    void document.exitFullscreen()
  }
  onSettled(() => {
    window.addEventListener('keydown', leaveFullscreen, true)
    return () => window.removeEventListener('keydown', leaveFullscreen, true)
  })
  const open = (element: HTMLIFrameElement) => {
    iframe = element
    element.addEventListener('load', onLoad)
  }
  const openAgain = () => {
    bridge?.dispose()
    bridge = undefined
    booted = false
    setDrawn(false)
    setFailure(undefined)
  }
  const onMessage = (event: MessageEvent) => {
    if (!iframe || event.source !== iframe.contentWindow) return
    if ((event.data as { type?: unknown } | null)?.type === FRAME_LEFT_MESSAGE) leave()
  }
  // nosemgrep: javascript.browser.security.insufficient-postmessage-origin-validation.insufficient-postmessage-origin-validation - an opaque-origin frame has no origin to check; the handler checks the source window
  window.addEventListener('message', onMessage)
  onCleanup(() => window.removeEventListener('message', onMessage))
  // Read once each time the frame opens: a new page would start the app over.
  const page = () => untrack(() => holderPage(props.source, props.region, document))
  return (
    <Show
      when={failure()}
      keyed
      fallback={
        <>
          <Show when={!drawn()}>
            <LoadingBar label={`Loading ${props.source.name}`} />
          </Show>
          <iframe
            ref={open}
            srcdoc={page()}
            sandbox={APP_FRAME_SANDBOX}
            allow="fullscreen"
            title={frameTitle(props.source, props.region)}
            referrerpolicy="no-referrer"
            // Until the app's document has ADEA's look, the browser paints it white in a dark
            // window. See-through rather than hidden, so it can already take focus.
            class={
              drawn()
                ? 'block size-full min-h-0 flex-1 border-0 bg-transparent'
                : 'block size-full min-h-0 flex-1 border-0 bg-transparent opacity-0'
            }
          />
        </>
      }
    >
      {(message) => (
        <EmptyState
          title={`${props.source.name} ${drawn() ? 'stopped working' : "couldn't open"}`}
          detail={message}
          announceAs="alert"
          action={openAgain}
          actionLabel="Try again"
        />
      )}
    </Show>
  )
}

const HIDDEN_FRAME_TIMEOUT_MS = 20_000

/** Boots a hidden frame (to describe the app or run a command) and removes it once it answers. */
export function runHiddenFrame(
  source: FrameSource,
  region: FrameRegion,
  host: AppHost,
  doc: Document = document
): Promise<FrameToWindow> {
  return new Promise((resolve, reject) => {
    const iframe = doc.createElement('iframe')
    iframe.setAttribute('sandbox', APP_FRAME_SANDBOX)
    iframe.setAttribute('hidden', '')
    iframe.setAttribute('aria-hidden', 'true')
    iframe.title = source.name
    iframe.referrerPolicy = 'no-referrer'
    let bridge: FrameBridge | undefined
    const finish = () => {
      clearTimeout(timer)
      bridge?.dispose()
      iframe.remove()
    }
    const timer = setTimeout(() => {
      finish()
      reject(new Error(`${source.name} did not answer`))
    }, HIDDEN_FRAME_TIMEOUT_MS)
    iframe.addEventListener(
      'load',
      () => {
        bridge = bootFrame({
          iframe,
          source,
          region,
          host,
          state: () => hostState(host),
          external: host.openExternal !== undefined,
          theme: () => captureTheme(doc),
          // Only an app that never starts is given up on: its command may take its time.
          onRunning: () => clearTimeout(timer),
        })
        void bridge.settled.then((message) => {
          finish()
          if (message.type === 'failed') reject(new Error(message.message))
          else resolve(message)
        })
      },
      { once: true }
    )
    iframe.srcdoc = holderPage(source, region, doc)
    doc.body.append(iframe)
  })
}

/** Asks a hidden frame what the app is. */
export async function describeFrameApp(
  source: FrameSource,
  host: AppHost,
  doc?: Document
): Promise<AppDescriptor> {
  const answer = await runHiddenFrame(source, { kind: 'describe' }, host, doc)
  if (answer.type !== 'described') throw new Error(`${source.name} did not describe itself`)
  return checkDescriptor(answer.descriptor, source.id)
}

const isSvgIcon = (url: string): boolean => /\.svg(?:[?#]|$)/i.test(url)

/**
 * An icon drawn from the app's package file, or a package glyph when it has none.
 * SVG glyphs are drawn in `currentColor` through a mask so they follow light/dark
 * themes and active/hover states on the siderail, App Library tiles, widgets and Settings.
 */
export function frameAppIcon(url: string | undefined): AppIcon {
  if (!url) return Package
  if (isSvgIcon(url)) {
    const mask = `url("${encodeURI(url)}")`
    return (props) => (
      <span
        aria-hidden="true"
        data-app-icon="glyph"
        class={
          props.class
            ? `inline-block size-4 shrink-0 bg-current mask-(--app-icon) mask-contain mask-center mask-no-repeat ${props.class}`
            : 'inline-block size-4 shrink-0 bg-current mask-(--app-icon) mask-contain mask-center mask-no-repeat'
        }
        ref={(element) => {
          element.style.setProperty('--app-icon', mask)
          if (props.size !== undefined) {
            element.style.width = `${props.size}px`
            element.style.height = `${props.size}px`
          }
        }}
      />
    )
  }
  return (props) => (
    <img
      src={url}
      alt=""
      data-app-icon="image"
      width={props.size ?? 20}
      height={props.size ?? 20}
      class={props.class ? `shrink-0 object-contain ${props.class}` : 'shrink-0 object-contain'}
      draggable={false}
    />
  )
}

/**
 * The definition the shell registers for an app that runs in frames: each region, widget and
 * Settings page is a frame, and each command runs in a hidden one under the app's host.
 */
export function frameAppDefinition(
  descriptor: AppDescriptor,
  source: FrameSource,
  options: Readonly<{
    icon?: string
    /** Optional monochrome SVG icon used on the siderail. */
    railIcon?: string
    /** The manifest's settings, checked by the shell; preferred to the app's own claim. */
    settings?: AppDefinition['settings']
    /** The host a command runs under; by default the one the window names
     * (`provideFrameCommandHosts` in frame-commands.ts). */
    commandHost?: (id: string) => AppHost | undefined
  }> = {}
): AppDefinition {
  const icon = frameAppIcon(options.icon)
  const railIcon = options.railIcon ? frameAppIcon(options.railIcon) : undefined
  const view = (region: FrameRegion) => () =>
    Promise.resolve(() => <AppFrame source={source} region={region} />)
  const settings = options.settings ?? descriptor.settings
  return defineApp({
    id: descriptor.id,
    name: descriptor.name,
    description: descriptor.description,
    ...(descriptor.railLabel ? { railLabel: descriptor.railLabel } : {}),
    icon,
    ...(railIcon ? { railIcon } : {}),
    layout:
      descriptor.sidebar || descriptor.utilities
        ? { sidebar: Boolean(descriptor.sidebar), utilities: Boolean(descriptor.utilities) }
        : fullWidth,
    surface: 'dev',
    ...(descriptor.main ? { main: view({ kind: 'main' }) } : {}),
    ...(descriptor.keepMounted ? { keepMounted: true } : {}),
    ...(descriptor.sidebar ? { sidebar: view({ kind: 'sidebar' }) } : {}),
    ...(descriptor.utilities ? { utilities: view({ kind: 'utilities' }) } : {}),
    ...(settings?.length ? { settings } : {}),
    ...(descriptor.widgets.length
      ? {
          widgets: descriptor.widgets.map((widget) => ({
            ...widget,
            icon,
            body: view({ kind: 'widget', id: widget.id }),
          })),
        }
      : {}),
    ...(descriptor.settingsPages.length
      ? {
          settingsPages: descriptor.settingsPages.map((page) => ({
            ...page,
            icon,
            body: view({ kind: 'settings-page', id: page.id }),
          })),
        }
      : {}),
    ...(descriptor.commands.length
      ? {
          commands: descriptor.commands.map((command) => ({
            ...command,
            run: async () => {
              const host = (options.commandHost ?? frameCommandHost)(descriptor.id)
              if (!host) throw new Error(`${descriptor.name} is not open in this window`)
              await runHiddenFrame(source, { kind: 'command', id: command.id }, host)
            },
          })),
        }
      : {}),
    ...(descriptor.keywords ? { keywords: descriptor.keywords } : {}),
    ...(descriptor.slots ? { slots: descriptor.slots } : {}),
  })
}
