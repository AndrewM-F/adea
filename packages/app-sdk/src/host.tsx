/**
 * What an app can ask of Adea. The shell gives every app view an `AppHost` through context; apps
 * read it with the hooks below and never import the shell. Installed apps get the same host, with
 * host operations checked against the permissions the user approved. Modules from Adea's catalog,
 * from local folders and with full access share Adea's page, where host grants do not isolate their
 * code. Every other module runs in a sandboxed frame, and its sidecar in an OS sandbox where the
 * computer has one.
 *
 * Services are a typed bag the shell fills (`AppServices`). A package that owns a service declares
 * it by augmenting the interface, e.g. dev-view adds `devRuntime`:
 *
 *   declare module '@adea-ai/app-sdk/host' {
 *     interface AppServices { devRuntime: DevRuntimeService }
 *   }
 */
import type { JSX } from '@solidjs/web'
import { createContext, useContext, type Accessor } from 'solid-js'

import type { AppSettingValue, AppSettingValues } from './settings'

// biome-ignore lint/suspicious/noEmptyInterface: augmented by service owners
export interface AppServices {}

export type AppNotice = Readonly<{
  title: string
  description?: string
  tone?: 'default' | 'success' | 'warning' | 'error'
}>

/** A sidecar the host runs for the app (installed apps with a `sidecar` in their manifest). */
export type AppSidecarState =
  | Readonly<{ status: 'starting' }>
  | Readonly<{ status: 'running'; info: Readonly<Record<string, unknown>> }>
  | Readonly<{ status: 'failed'; message: string }>
  | Readonly<{ status: 'unavailable' }>

/**
 * The app's own key-value store. Installed apps' values are kept by the desktop in the app's data
 * folder (they survive restarts and updates; uninstalling with "delete data" clears them). Values
 * are JSON; the desktop caps key length, value size and the total, and refuses a write past them.
 */
export type AppStorage = Readonly<{
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
}>

/**
 * The app's `secret` settings, kept by the desktop in the OS credential store. A view can set,
 * clear and list them, never read one back: only the app's sidecar gets the values, as its
 * environment when it starts (`readAppSecret` in `@adea-ai/app-sdk/sidecar`), so restart the
 * sidecar after a change.
 */
export type AppSecrets = Readonly<{
  /** The keys that hold a value. */
  keys(): Promise<readonly string[]>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}>

/** The system clipboard. Installed apps need `clipboard-read` / `clipboard-write` granted. */
export type AppClipboard = Readonly<{
  readText(): Promise<string>
  writeText(text: string): Promise<void>
  /** Copies a PNG picture. */
  writeImage(png: Blob): Promise<void>
}>

/** What a shell supplies; the browser's own clipboard copies pictures where it names no way to. */
type SuppliedClipboard = Omit<AppClipboard, 'writeImage'> & Partial<AppClipboard>

/** A host call the app was not granted, or a sidecar that isn't running. */
export class AppHostError extends Error {}

/** `id` is the project's root bookmark id; pass it to `sidecar()` for a project-scoped sidecar. */
export type AppProject = Readonly<{ id: string; root: string; name: string }>

export type AppHost = Readonly<{
  app: Readonly<{ id: string; name: string }>
  /** Permissions the user granted (installed apps). Built-in apps hold every permission. */
  granted(permission: string): boolean
  services: Partial<AppServices>
  /**
   * The project the user has open, for apps that work on one (project-scoped sidecars use it when
   * `sidecar()` gets no scope). Undefined when no project is open or the app lacks project-files.
   */
  project: Accessor<AppProject | undefined>
  /** True while this app's view is on screen (`keepMounted` views stay mounted when hidden). */
  active: Accessor<boolean>
  /**
   * The mode another app opened this one in (`modeOf`: Kanban opens Agent in `board`), or
   * undefined when it was opened as itself.
   */
  mode: Accessor<string | undefined>
  /**
   * Hands a link to the system browser. Undefined where the shell has no browser hand-off (the web
   * app); apps then open links in a new tab or hide browser-only actions.
   */
  openExternal?: (url: string) => void
  /** Opens another app, optionally with app-specific parameters. */
  openApp(id: string, params?: Readonly<Record<string, string>>): void
  /** Whether `openApp(id)` opens that app: it exists and the user has it turned on. */
  canOpenApp(id: string): boolean
  /** Opens Settings, optionally at a section id. */
  openSettings(section?: string): void
  /** Takes this app out of the rail (it stays in the App Library) and opens the Library. */
  turnOff(): void
  /**
   * Shows a toast. An installed app may while its own view is on screen; at any other time it
   * needs `notifications`, and without it the notice is dropped.
   */
  notify(notice: AppNotice): void
  /** Where the app may portal toolbar controls into the shell's top bar. */
  toolbarMount: Accessor<HTMLElement | undefined>
  settings: Accessor<AppSettingValues>
  setSetting(key: string, value: AppSettingValue): void
  /** The app's sidecar for a scope (a project root for project-scoped sidecars). */
  sidecar(scope?: string): Accessor<AppSidecarState>
  /**
   * Stops the app's sidecar for a scope and starts a fresh one (after a settings or secret
   * change); `sidecar(scope)` follows the new one. Resolves with its state once it reported.
   */
  restartSidecar(scope?: string): Promise<AppSidecarState>
  /** The app's own persisted key-value store. */
  storage: AppStorage
  /** The app's `secret` settings (write-only from the view). */
  secrets: AppSecrets
  /**
   * A request to the app's own sidecar, at the loopback `port` its ready line names, with its
   * `token` (if it gave one) as a bearer token. Waits while the sidecar starts; rejects with an
   * AppHostError when it isn't running. `path` starts with `/`.
   */
  sidecarFetch(path: string, init?: RequestInit, scope?: string): Promise<Response>
  /**
   * The URL of one of the app's own package files (`assets/logo.svg`), served by the desktop
   * after the install verified it. Undefined where the app has no package (built-in apps).
   */
  assetUrl(path: string): string | undefined
  /** The clipboard; rejects with an AppHostError where the permission wasn't granted. */
  clipboard: AppClipboard
}>

const AppHostContext = createContext<AppHost | undefined>(undefined)

export function AppHostProvider(props: { host: AppHost; children: JSX.Element }) {
  return <AppHostContext value={props.host}>{props.children}</AppHostContext>
}

export function useAppHost(): AppHost {
  const host = useContext(AppHostContext)
  if (!host) throw new Error('useAppHost: no AppHostProvider above this view')
  return host
}

/** A service the shell provides, or undefined where this build has none (the web app has no dev runtime). */
export function useService<Name extends keyof AppServices>(
  name: Name
): AppServices[Name] | undefined {
  return useAppHost().services[name]
}

export function useAppSettings(): Accessor<AppSettingValues> {
  return useAppHost().settings
}

export function useAppSetting<Value extends AppSettingValue>(key: string): Accessor<Value> {
  const settings = useAppHost().settings
  return () => settings()[key] as Value
}

export function useNotify(): AppHost['notify'] {
  return useAppHost().notify
}

export function useOpenExternal(): AppHost['openExternal'] {
  return useAppHost().openExternal
}

export function useToolbarMount(): Accessor<HTMLElement | undefined> {
  return useAppHost().toolbarMount
}

export function useAppActive(): Accessor<boolean> {
  return useAppHost().active
}

export function useAppMode(): Accessor<string | undefined> {
  return useAppHost().mode
}

export function useProject(): Accessor<AppProject | undefined> {
  return useAppHost().project
}

export function useSidecar(scope?: string): Accessor<AppSidecarState> {
  return useAppHost().sidecar(scope)
}

export function useAppStorage(): AppStorage {
  return useAppHost().storage
}

export function useAppSecrets(): AppSecrets {
  return useAppHost().secrets
}

export function useSidecarFetch(
  scope?: string
): (path: string, init?: RequestInit) => Promise<Response> {
  const host = useAppHost()
  return (path, init) => host.sidecarFetch(path, init, scope)
}

export function useAssetUrl(): AppHost['assetUrl'] {
  return useAppHost().assetUrl
}

export function useClipboard(): AppClipboard {
  return useAppHost().clipboard
}

const SIDECAR_WAIT_MS = 20_000

/**
 * Waits out `starting`, then fetches from the running sidecar's loopback port. `onUnreachable`
 * hears that nothing answered there, so the host can check whether the sidecar still runs.
 */
export async function fetchFromSidecar(
  state: Accessor<AppSidecarState>,
  path: string,
  init: RequestInit = {},
  onUnreachable?: () => void
): Promise<Response> {
  if (!path.startsWith('/')) throw new AppHostError('sidecarFetch: path must start with /')
  const deadline = Date.now() + SIDECAR_WAIT_MS
  let current = state()
  while (current.status === 'starting' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    current = state()
  }
  if (current.status !== 'running') throw new AppHostError(`sidecar ${current.status}`)
  const { port, token } = current.info
  if (typeof port !== 'number' || !Number.isInteger(port) || port <= 0 || port > 65_535)
    throw new AppHostError('the sidecar named no port')
  // The port is the app's word. Adea's own is no sidecar, and this window's requests carry its origin.
  if (globalThis.location?.origin === `http://127.0.0.1:${port}`)
    throw new AppHostError('the sidecar named a port that is not its own')
  const headers = new Headers(init.headers)
  if (typeof token === 'string' && !headers.has('authorization'))
    headers.set('authorization', `Bearer ${token}`)
  try {
    return await fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers, redirect: 'error' })
  } catch (error) {
    if (!init.signal?.aborted) onUnreachable?.()
    throw error
  }
}

/** A store in memory, for hosts that persist nothing (tests, previews, the web app). */
function memoryStorage(): AppStorage {
  const values = new Map<string, string>()
  return Object.freeze({
    get: async (key: string) => {
      const value = values.get(key)
      return value === undefined ? undefined : JSON.parse(value)
    },
    set: async (key: string, value: unknown) => {
      values.set(key, JSON.stringify(value))
    },
    delete: async (key: string) => {
      values.delete(key)
    },
  })
}

/** Secret names in memory, for hosts with no credential store; the values go nowhere. */
function memorySecrets(): AppSecrets {
  const keys = new Set<string>()
  return Object.freeze({
    keys: async () => [...keys],
    set: async (key: string) => {
      keys.add(key)
    },
    delete: async (key: string) => {
      keys.delete(key)
    },
  })
}

function checkedClipboard(
  granted: (permission: string) => boolean,
  supplied?: SuppliedClipboard
): AppClipboard {
  const need = (permission: string) => {
    if (!granted(permission)) throw new AppHostError(`${permission} was not granted`)
    const clipboard = supplied ?? globalThis.navigator?.clipboard
    if (!clipboard) throw new AppHostError('no clipboard here')
    return clipboard
  }
  return Object.freeze({
    readText: async () => need('clipboard-read').readText(),
    writeText: async (text: string) => need('clipboard-write').writeText(text),
    writeImage: async (png: Blob) => {
      need('clipboard-write')
      if (supplied?.writeImage) return supplied.writeImage(png)
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
    },
  })
}

/**
 * Builds a host from what the shell has; anything left out does nothing (or reads as unavailable),
 * so a shell that has no sidecars or notifications still gives every app a complete host.
 */
export function createAppHost(
  input: Readonly<{ app: AppHost['app'] }> &
    Partial<Omit<AppHost, 'app' | 'clipboard'> & { clipboard: SuppliedClipboard }>
): AppHost {
  let stored: AppSettingValues = {}
  const granted = input.granted ?? (() => true)
  const active = input.active ?? (() => true)
  const sidecar = input.sidecar ?? (() => () => ({ status: 'unavailable' as const }))
  return Object.freeze({
    app: input.app,
    granted,
    services: input.services ?? {},
    project: () => (granted('project-files') ? input.project?.() : undefined),
    active,
    mode: input.mode ?? (() => undefined),
    openExternal: input.openExternal,
    openApp: input.openApp ?? (() => {}),
    canOpenApp: input.canOpenApp ?? (() => false),
    openSettings: input.openSettings ?? (() => {}),
    turnOff: input.turnOff ?? (() => {}),
    notify: (notice: AppNotice) => {
      // What an app says of its own view while it is on screen ("Copied", "Couldn't save") is
      // part of the view; a notice from anywhere else needs the permission.
      if (active() || granted('notifications')) input.notify?.(notice)
    },
    toolbarMount: input.toolbarMount ?? (() => undefined),
    settings: input.settings ?? (() => stored),
    setSetting:
      input.setSetting ??
      ((key: string, value: AppSettingValue) => {
        stored = { ...stored, [key]: value }
      }),
    sidecar,
    restartSidecar:
      input.restartSidecar ?? (() => Promise.resolve({ status: 'unavailable' as const })),
    storage: input.storage ?? memoryStorage(),
    secrets: input.secrets ?? memorySecrets(),
    sidecarFetch:
      input.sidecarFetch ??
      ((path: string, init?: RequestInit, scope?: string) =>
        fetchFromSidecar(sidecar(scope), path, init)),
    assetUrl: input.assetUrl ?? (() => undefined),
    clipboard: checkedClipboard(granted, input.clipboard),
  })
}

/** A host for tests and previews: no services, settings in memory. */
export function createStaticAppHost(
  input: Readonly<{
    app: AppHost['app']
    services?: Partial<AppServices>
    settings?: AppSettingValues
  }>
): AppHost {
  let settings: AppSettingValues = input.settings ?? {}
  return createAppHost({
    app: input.app,
    services: input.services,
    settings: () => settings,
    setSetting: (key, value) => {
      settings = { ...settings, [key]: value }
    },
  })
}
