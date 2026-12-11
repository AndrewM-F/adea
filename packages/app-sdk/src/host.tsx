/**
 * What an app can ask of Adea. The shell gives every app view an `AppHost` through context; apps
 * read it with the hooks below and never import the shell. Installed apps get the same host, with
 * each call checked against the permissions the user approved.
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
  /** True while this app is the one on screen (kept-alive views stay mounted when hidden). */
  active: Accessor<boolean>
  /**
   * Hands a link to the system browser. Undefined where the shell has no browser hand-off (the web
   * app); apps then open links in a new tab or hide browser-only actions.
   */
  openExternal?: (url: string) => void
  /** Opens another app, optionally with app-specific parameters. */
  openApp(id: string, params?: Readonly<Record<string, string>>): void
  /** Opens Settings, optionally at a section id. */
  openSettings(section?: string): void
  /** Takes this app out of the rail (it stays in the App Library) and opens the Library. */
  turnOff(): void
  notify(notice: AppNotice): void
  /** Where the app may portal toolbar controls into the shell's top bar. */
  toolbarMount: Accessor<HTMLElement | undefined>
  settings: Accessor<AppSettingValues>
  setSetting(key: string, value: AppSettingValue): void
  /** The app's sidecar for a scope (a project root for project-scoped sidecars). */
  sidecar(scope?: string): Accessor<AppSidecarState>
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

export function useProject(): Accessor<AppProject | undefined> {
  return useAppHost().project
}

export function useSidecar(scope?: string): Accessor<AppSidecarState> {
  return useAppHost().sidecar(scope)
}

/**
 * Builds a host from what the shell has; anything left out does nothing (or reads as unavailable),
 * so a shell that has no sidecars or notifications still gives every app a complete host.
 */
export function createAppHost(
  input: Readonly<{ app: AppHost['app'] }> & Partial<Omit<AppHost, 'app'>>
): AppHost {
  let stored: AppSettingValues = {}
  return Object.freeze({
    app: input.app,
    granted: input.granted ?? (() => true),
    services: input.services ?? {},
    project: input.project ?? (() => undefined),
    active: input.active ?? (() => true),
    openExternal: input.openExternal,
    openApp: input.openApp ?? (() => {}),
    openSettings: input.openSettings ?? (() => {}),
    turnOff: input.turnOff ?? (() => {}),
    notify: input.notify ?? (() => {}),
    toolbarMount: input.toolbarMount ?? (() => undefined),
    settings: input.settings ?? (() => stored),
    setSetting:
      input.setSetting ??
      ((key: string, value: AppSettingValue) => {
        stored = { ...stored, [key]: value }
      }),
    sidecar: input.sidecar ?? (() => () => ({ status: 'unavailable' as const })),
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
