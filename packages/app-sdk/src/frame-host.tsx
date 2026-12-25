/**
 * The window's side of a downloaded app's sandboxed frame (frame-protocol.ts). `AppFrame` draws
 * one view of the app as an iframe and answers the frame's calls with the app's `AppHost`, the
 * same grant-checked host an in-page app gets; `runHiddenFrame` boots a frame that only describes
 * the app or runs one of its commands. `frameAppDefinition` turns an app's description into the
 * definition the shell registers: every view, widget and Settings page of it is a frame.
 */
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { Package } from '@lucide/solid'
import { createEffect, createSignal, onCleanup, Show, type Accessor } from 'solid-js'

import { defineApp, fullWidth, type AppDefinition, type AppIcon } from './define'
import {
  FRAME_BOOT_MESSAGE,
  FRAME_CALL_NAMES,
  FRAME_PROTOCOL,
  FRAME_SAVE_FILE_LIMIT,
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
  /** The frame document (`/__apps/<id>/<version>/__frame`), served with the app's policy. */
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

const isWebLink = (href: string) => /^https?:\/\//i.test(href)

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
    const values = await readLocalStorage(host)
    for (const [key, value] of Object.entries(save.changes))
      if (value === null) delete values[key]
      else values[key] = value
    await host.storage.set(FRAME_LOCAL_STORAGE_KEY, values)
  }
  const save: LocalStorageSave = { changes: { ...changes }, done: Promise.resolve() }
  queuedSaves.set(id, save)
  save.done = write(lastSaves.get(id)?.done).finally(() => {
    if (lastSaves.get(id) === save) lastSaves.delete(id)
  })
  lastSaves.set(id, save)
  return save.done
}

/** Answers one frame call with the app's host. Anything the host refuses rejects. */
export function frameCallHandlers(
  host: AppHost,
  watchSidecar: (scope?: string) => void
): { [Name in FrameCallName]: (...args: Parameters<FrameCalls[Name]>) => unknown } {
  const requests = new Map<number, AbortController>()
  return {
    openExternal(url) {
      if (typeof url !== 'string' || !isWebLink(url)) throw new Error('only web links open')
      host.openExternal?.(url)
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
}>

/** How long a closed frame's last calls are still answered. */
const FRAME_LAST_CALLS_MS = 5_000

/** Opens the port to a frame whose document has loaded and boots it. */
export function bootFrame(options: BootOptions): FrameBridge {
  const { iframe, source, region, host } = options
  const channel = new MessageChannel()
  const port = channel.port1
  let settle: (message: FrameToWindow) => void = noop
  const settled = new Promise<FrameToWindow>((resolve) => (settle = resolve))
  const watched = new Set<string>()
  let pushState: () => void = noop
  const handlers = frameCallHandlers(host, (scope) => {
    watched.add(scope ?? '')
    pushState()
    options.onWatchSidecar?.(scope ?? '')
  })
  const reply = (message: WindowToFrame) => port.postMessage(message)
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
  const stopTheme = watchTheme(iframe.ownerDocument, () =>
    reply({ type: 'theme', theme: options.theme() })
  )
  // What a frame that just closed wrote is read back only once it is stored.
  void Promise.resolve(lastSaves.get(host.app.id)?.done)
    .catch(() => undefined)
    .then(() => readLocalStorage(host))
    .catch((): Record<string, string> => ({}))
    .then((localStorage) => {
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
      // The frame's last calls (a save as its view closes) are still on their way.
      setTimeout(() => port.close(), FRAME_LAST_CALLS_MS)
    },
  }
}

/** The `src` of a region's frame document. */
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

const SANDBOX = 'allow-scripts allow-forms'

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

/** One view of a downloaded app, drawn by the app in its sandboxed frame. */
export function AppFrame(props: AppFrameProps) {
  const host = useAppHost()
  const [failure, setFailure] = createSignal<string>()
  const [drawn, setDrawn] = createSignal(false)
  const [watchedSidecars, setWatchedSidecars] = createSignal<readonly string[]>([])
  let iframe: HTMLIFrameElement | undefined
  let bridge: FrameBridge | undefined
  let booted = false
  const onLoad = () => {
    if (!iframe) return
    // A frame that navigates away from its document is not the app's anymore.
    if (booted) {
      bridge?.dispose()
      setFailure('The app left its view.')
      return
    }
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
            src={frameSrc(props.source, props.region)}
            sandbox={SANDBOX}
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
    iframe.setAttribute('sandbox', SANDBOX)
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
        })
        void bridge.settled.then((message) => {
          finish()
          if (message.type === 'failed') reject(new Error(message.message))
          else resolve(message)
        })
      },
      { once: true }
    )
    iframe.src = frameSrc(source, region)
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
