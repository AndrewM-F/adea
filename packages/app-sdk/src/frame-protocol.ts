/**
 * The messages between Adea's window and a downloaded app's sandboxed frame. A Community or
 * third-party app does not run in Adea's page: the shell serves each of its views as a document
 * of its own, in an `<iframe sandbox="allow-scripts allow-forms">` with no `allow-same-origin`,
 * so the frame has an opaque origin and no way into Adea's DOM, cookies, storage or bridge. Its
 * Content-Security-Policy lets it reach only the hosts its `network:` grants name, and the page
 * that holds it (frame-holder.ts) keeps it from navigating anywhere else.
 *
 * The frame talks to the window over one `MessagePort` the window hands it at boot. The window
 * answers calls with the app's `AppHost`, which checks every operation against the permissions the
 * user granted, and pushes the state the host's accessors read (settings, project, sidecars).
 *
 * Everything here crosses the boundary as structured-clone data: no functions, no elements.
 */
import { checkAppSlots, type AppSlots } from './component-tree'
import type { AppLayout, AppSurface } from './define'
import type { AppNotice, AppProject, AppSidecarState } from './host'
import type { AppSettingField, AppSettingValues } from './settings'

/** Bumped when a message changes shape; the frame refuses a window that speaks another. */
export const FRAME_PROTOCOL = 'adea.app-frame/1'

/** The `postMessage` that boots a frame: its runtime, its init and (transferred) its port. */
export const FRAME_BOOT_MESSAGE = 'adea-app-frame-boot'

/** What a frame document shows. `describe` and `command` frames are hidden and short-lived. */
export type FrameRegion =
  | Readonly<{ kind: 'main' }>
  | Readonly<{ kind: 'sidebar' }>
  | Readonly<{ kind: 'utilities' }>
  | Readonly<{ kind: 'widget'; id: string }>
  | Readonly<{ kind: 'settings-page'; id: string }>
  | Readonly<{ kind: 'describe' }>
  | Readonly<{ kind: 'command'; id: string }>

/** A stylesheet of Adea's window, copied into the frame so the app's views look like Adea. */
export type FrameStylesheet = Readonly<{ href: string }> | Readonly<{ text: string }>

/** Adea's look at this moment: the root element's classes and attributes and the stylesheets. */
export type FrameTheme = Readonly<{
  className: string
  /** The root element's `data-*`, `style` and `lang` attributes. */
  attributes: Readonly<Record<string, string>>
  stylesheets: readonly FrameStylesheet[]
}>

/** The state an app's host accessors read, kept current by `state` messages. */
export type FrameState = Readonly<{
  settings: AppSettingValues
  project: AppProject | undefined
  active: boolean
  mode: string | undefined
  /** Apps `openApp` would open (`canOpenApp`). */
  openable: readonly string[]
  /** Sidecar states by scope (`''` is the app's own scope). */
  sidecars: Readonly<Record<string, AppSidecarState>>
}>

export type FrameInit = Readonly<{
  protocol: typeof FRAME_PROTOCOL
  app: Readonly<{ id: string; name: string }>
  region: FrameRegion
  /** The app's ES module (served by the shell after its files verified). */
  moduleUrl: string
  /** The app's own stylesheet, linked unscoped: nothing else shares the frame's document. */
  cssUrl?: string
  /** Where the app's package files are served, ending in `/` (`host.assetUrl`). */
  base: string
  sdk: number
  grants: readonly string[]
  /** Whether the shell can hand links to the system browser (`host.openExternal`). */
  external: boolean
  theme: FrameTheme
  state: FrameState
  /** The app's `localStorage` as it was left, restored into the frame's own storage shim. */
  localStorage: Readonly<Record<string, string>>
}>

export type FrameBoot = Readonly<{
  type: typeof FRAME_BOOT_MESSAGE
  /** The frame runtime module (the window's own build of `@adea-ai/app-sdk/frame-client`). */
  runtime: string
  init: FrameInit
}>

/** A serializable `RequestInit` for `sidecarFetch`. */
export type FrameRequest = Readonly<{
  method?: string
  headers?: readonly (readonly [string, string])[]
  body?: string | ArrayBuffer
  /** Names the request, when the app can give it up (`sidecarCancel`). */
  cancel?: number
}>

/** `localStorage` keys an app's frame set, or removed (null). Its other frames have keys too. */
export type FrameStorageChanges = Readonly<Record<string, string | null>>

/** What the shell keeps under one key of an app's storage (all its `localStorage`), as JSON bytes. */
export const FRAME_LOCAL_STORAGE_LIMIT = 512 * 1024

export type FrameResponse = Readonly<{
  status: number
  statusText: string
  headers: readonly (readonly [string, string])[]
  body: ArrayBuffer
}>

/**
 * The host operations a frame can call, each answered by the window's `AppHost` (which checks
 * grants) or refused. Arguments and results are structured-clone data.
 */
export type FrameCalls = {
  openExternal(url: string): void
  openApp(id: string, params?: Readonly<Record<string, string>>): void
  openSettings(section?: string): void
  turnOff(): void
  notify(notice: AppNotice): void
  setSetting(key: string, value: AppSettingValues[string]): void
  restartSidecar(scope?: string): AppSidecarState
  watchSidecar(scope?: string): void
  storageGet(key: string): unknown
  storageSet(key: string, value: unknown): void
  storageDelete(key: string): void
  secretKeys(): readonly string[]
  secretSet(key: string, value: string): void
  secretDelete(key: string): void
  clipboardRead(): string
  clipboardWrite(text: string): void
  /** Copies a PNG picture, given as its bytes. */
  clipboardWriteImage(png: ArrayBuffer): void
  sidecarFetch(path: string, init: FrameRequest, scope?: string): FrameResponse
  /** Gives up the `sidecarFetch` that named itself `cancel`. */
  sidecarCancel(cancel: number): void
  /** What changed in the frame's `localStorage` shim, written back so it survives the frame. */
  localStorageSave(changes: FrameStorageChanges): void
  /** A download the app started (`<a download>`): the window saves it, as a page's download. */
  saveFile(name: string, data: ArrayBuffer, type: string): void
}

export type FrameCallName = keyof FrameCalls

export const FRAME_CALL_NAMES: readonly FrameCallName[] = Object.freeze([
  'openExternal',
  'openApp',
  'openSettings',
  'turnOff',
  'notify',
  'setSetting',
  'restartSidecar',
  'watchSidecar',
  'storageGet',
  'storageSet',
  'storageDelete',
  'secretKeys',
  'secretSet',
  'secretDelete',
  'clipboardRead',
  'clipboardWrite',
  'clipboardWriteImage',
  'sidecarFetch',
  'sidecarCancel',
  'localStorageSave',
  'saveFile',
])

/** A link the system may open for an app: web or mail (the shell checks it again). */
export const isOpenableLink = (href: string): boolean => /^(?:https?:\/\/|mailto:)/i.test(href)

/** The largest download a frame can hand the window, in bytes. */
export const FRAME_SAVE_FILE_LIMIT = 64 * 1024 * 1024

/** A key press the frame did not handle, for the window's shortcuts (Cmd+K, tab switches). */
export type FrameKey = Readonly<{
  key: string
  code: string
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  repeat: boolean
}>

/** What an app is, as the frame reads it from the app's definition, for the window to register. */
export type AppDescriptor = Readonly<{
  id: string
  name: string
  description: string
  railLabel?: string
  layout: AppLayout
  surface: AppSurface
  main: boolean
  keepMounted?: boolean
  sidebar?: boolean
  utilities: boolean
  settings?: readonly AppSettingField[]
  widgets: readonly Readonly<{
    id: string
    title: string
    defaultShown?: boolean
    defaultColumn?: 0 | 1 | 2
  }>[]
  settingsPages: readonly Readonly<{
    id: string
    label: string
    group: string
    description?: string
  }>[]
  commands: readonly Readonly<{ id: string; title: string; shortcut?: string }>[]
  keywords?: readonly string[]
  /** What the app fills in ADEA's views (trees, top-bar buttons, icons), checked like a page app's. */
  slots?: AppSlots
}>

export type FrameToWindow =
  | Readonly<{ type: 'ready' }>
  | Readonly<{ type: 'call'; id: number; name: FrameCallName; args: readonly unknown[] }>
  | Readonly<{ type: 'described'; descriptor: AppDescriptor }>
  /** A command started; it takes as long as it needs until `done` or `failed`. */
  | Readonly<{ type: 'running' }>
  | Readonly<{ type: 'done' }>
  | Readonly<{ type: 'failed'; message: string }>
  /** `editable`: the key was pressed in a text field, where some shortcuts leave it alone. */
  | Readonly<{ type: 'key'; key: FrameKey; editable: boolean }>
  /** How tall the content of a widget or Settings page is now, in CSS pixels. */
  | Readonly<{ type: 'height'; height: number }>
  /** The person pressed somewhere in the frame. */
  | Readonly<{ type: 'press' }>

export type WindowToFrame =
  | Readonly<{ type: 'reply'; id: number; ok: true; value: unknown }>
  | Readonly<{ type: 'reply'; id: number; ok: false; message: string }>
  | Readonly<{ type: 'state'; state: FrameState }>
  | Readonly<{ type: 'theme'; theme: FrameTheme }>
  /** Another frame of the app changed the `localStorage` they share. */
  | Readonly<{ type: 'storage'; changes: FrameStorageChanges }>

const ID = /^[a-z][a-z0-9]*(-[a-z0-9]+){0,8}$/

/** Checks a descriptor a frame sent; a malformed one throws, so nothing half-read registers. */
export function checkDescriptor(value: unknown, id: string): AppDescriptor {
  const fail = (message: string): never => {
    throw new Error(`app ${id} described itself wrongly: ${message}`)
  }
  if (typeof value !== 'object' || value === null) return fail('not an object')
  const raw = value as Record<string, unknown>
  const text = (key: string, max: number) => {
    const field = raw[key]
    if (typeof field !== 'string' || !field.trim() || field.length > max)
      fail(`${key} must be 1-${max} characters`)
    return field as string
  }
  if (raw.id !== id) fail(`it is ${String(raw.id)}`)
  const list = <T>(key: string, check: (item: Record<string, unknown>) => T): T[] => {
    const items = raw[key] ?? []
    if (!Array.isArray(items) || items.length > 64) return fail(`${key} must be a short list`)
    return items.map((item) => {
      if (typeof item !== 'object' || item === null) return fail(`${key} has a non-object`)
      return check(item as Record<string, unknown>)
    })
  }
  const contributionId = (item: Record<string, unknown>, kind: string) => {
    if (typeof item.id !== 'string' || !ID.test(item.id)) fail(`invalid ${kind} id`)
    return item.id as string
  }
  const label = (item: Record<string, unknown>, key: string) => {
    const field = item[key]
    if (typeof field !== 'string' || !field.trim() || field.length > 80) fail(`invalid ${key}`)
    return field as string
  }
  const layout = raw.layout as Record<string, unknown> | undefined
  if (typeof layout?.sidebar !== 'boolean' || typeof layout.utilities !== 'boolean')
    fail('invalid layout')
  if (raw.surface !== 'dev') fail('installed apps use the dev surface')
  const commands = list('commands', (item) => ({
    id: contributionId(item, 'command'),
    title: label(item, 'title'),
    ...(typeof item.shortcut === 'string' ? { shortcut: label(item, 'shortcut') } : {}),
  }))
  const slotsOf = (slots: unknown): AppSlots => {
    try {
      return checkAppSlots(
        slots,
        commands.map((command) => command.id)
      )
    } catch (error) {
      return fail(error instanceof Error ? error.message : 'invalid slots')
    }
  }
  const descriptor: AppDescriptor = {
    id,
    name: text('name', 40),
    description: text('description', 200),
    ...(typeof raw.railLabel === 'string' ? { railLabel: text('railLabel', 40) } : {}),
    layout: {
      sidebar: raw.sidebar === true && Boolean(layout?.sidebar),
      utilities: Boolean(layout?.utilities),
    },
    surface: 'dev',
    main: raw.main === true,
    ...(raw.keepMounted === true && raw.main === true ? { keepMounted: true } : {}),
    ...(raw.sidebar === true && Boolean(layout?.sidebar) ? { sidebar: true } : {}),
    utilities: raw.utilities === true && Boolean(layout?.utilities),
    ...(Array.isArray(raw.settings) ? { settings: raw.settings as AppSettingField[] } : {}),
    widgets: list('widgets', (item) => ({
      id: contributionId(item, 'widget'),
      title: label(item, 'title'),
      ...(typeof item.defaultShown === 'boolean' ? { defaultShown: item.defaultShown } : {}),
      ...(item.defaultColumn === 0 || item.defaultColumn === 1 || item.defaultColumn === 2
        ? { defaultColumn: item.defaultColumn }
        : {}),
    })),
    settingsPages: list('settingsPages', (item) => ({
      id: contributionId(item, 'settings page'),
      label: label(item, 'label'),
      group: label(item, 'group'),
      ...(typeof item.description === 'string' ? { description: label(item, 'description') } : {}),
    })),
    commands,
    ...(Array.isArray(raw.keywords)
      ? { keywords: raw.keywords.filter((word): word is string => typeof word === 'string') }
      : {}),
    ...(raw.slots === undefined ? {} : { slots: slotsOf(raw.slots) }),
  }
  if (
    !descriptor.main &&
    !descriptor.widgets.length &&
    !descriptor.settingsPages.length &&
    !Object.keys(descriptor.slots ?? {}).length
  )
    fail('it has no view')
  return descriptor
}
