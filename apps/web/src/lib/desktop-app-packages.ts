// Installed apps through the desktop shell (apps/desktop/shell/src/app-packages). The shell reads
// app sources, verifies and installs packages, and serves each installed module at
// `/__apps/<id>/<version>/<path>`; this window imports those modules on Adea's own Solid and
// App SDK and registers them as installed apps. Only the desktop app has installed apps.
import { buildDevCommand } from '@adea-ai/dev-view/browser'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type {
  AppPackageExport,
  AppPackageLinkResult,
  AppPackagePreview,
  AppPackageProject,
  AppPackageSecrets,
  AppPackagesLibraryService,
  AppPackagesState,
  AppPackageSidecarState,
  AppPackageStorage,
  LoadableAppPackage,
  StartingApp,
} from '@adea-ai/workspace-ui/app-packages'
import type { AppSettingField } from '@adea-ai/app-sdk/settings'
import type { AppDefinition } from '@adea-ai/app-sdk/define'
import type { AppDescriptor } from '@adea-ai/app-sdk/frame-protocol'
import { createSignal } from 'solid-js'
import { invoke, listen } from './desktop-bridge'

/**
 * The desktop's own folder picker: the picked folder, or undefined when none was. Unlike
 * `pickDesktopFolder`, a Linux desktop with no file chooser is a refusal, since there is no typed
 * path to fall back to here and the button would do nothing.
 */
async function pickFolder(): Promise<string | undefined> {
  const result = await invoke<{ paths?: readonly string[]; chooserMissing?: boolean } | null>(
    'desktop_folder_pick'
  )
  if (result?.chooserMissing === true) throw new Error('chooser_missing')
  return result?.paths?.[0] || undefined
}

const loaded = new Map<string, LoadableAppPackage>()
const unloading = new Map<string, Promise<void>>()
let sharedExposed: Promise<void> | undefined
let listening = false
const changeListeners = new Set<() => void>()
const [justInstalled, setJustInstalled] = createSignal<readonly string[]>([])
let lastJustInstalled: readonly string[] = []
// How this window's first load of each app goes. Undefined until the shell has said which apps there
// are; an app that loaded leaves the map, one that didn't stays in it as failed. The map is updated
// in place behind a revision signal, so settling each app in a large catalog costs O(1).
const [startingRevision, setStartingRevision] = createSignal(0)
let startingApps: Map<string, StartingApp> | undefined
/** What isn't known yet, for an app the window opened on before the shell answered. */
const UNLISTED: StartingApp = Object.freeze({})
/** Shared empty `before` list for a registration with no later app. */
const NO_BEFORE: readonly string[] = Object.freeze([])

type CachedImport<Module> = () => Promise<Module>

/** Dynamic imports are cached once loaded, and retried if the chunk itself failed. */
function cachedImport<Module>(loadChunk: () => Promise<Module>): CachedImport<Module> {
  let pending: Promise<Module> | undefined
  return () => {
    if (!pending) {
      pending = loadChunk().catch((error: unknown) => {
        pending = undefined
        throw error
      })
    }
    return pending
  }
}

const loadHostModules = cachedImport(() => import('@adea-ai/app-sdk/host-modules'))
const loadSharedModules = cachedImport(() => import('@adea-ai/app-sdk/shared-modules'))
const loadRegistry = cachedImport(() => import('@adea-ai/app-sdk/registry'))
const loadFrameProtocol = cachedImport(() => import('@adea-ai/app-sdk/frame-protocol'))
const loadFrameModules = cachedImport(async () => {
  const [frames, client, host] = await Promise.all([
    import('@adea-ai/app-sdk/frame-host'),
    import('@adea-ai/app-sdk/frame-client'),
    import('@adea-ai/app-sdk/host'),
  ])
  return {
    frames,
    FRAME_RUNTIME_URL: client.FRAME_RUNTIME_URL,
    createAppHost: host.createAppHost,
  }
})
const loadNotify = cachedImport(() => import('@adea-ai/app-ui/lib/notify'))
const loadAppPackagesUi = cachedImport(() => import('@adea-ai/workspace-ui/app-packages'))

function startingApp(id: string): StartingApp | undefined {
  startingRevision()
  return startingApps ? startingApps.get(id) : UNLISTED
}

function startingChanged(): void {
  setStartingRevision((revision) => revision + 1)
}

function settle(id: string): void {
  if (!startingApps) return
  const app = startingApps.get(id)
  if (!app) return
  if (loaded.has(id)) {
    startingApps.delete(id)
    startingChanged()
  } else if (!app.failed) {
    startingApps.set(id, { ...app, failed: true })
    startingChanged()
  }
}

/** The first load ended before the shell listed any app: nothing is on its way. */
const noAppsListed = () => {
  if (startingApps) return
  startingApps = new Map()
  startingChanged()
}

/**
 * Publishes the modules installed apps share with the shell, once. On demand: a window with no
 * installed apps never loads the shared-module table.
 */
function exposeShared(): Promise<void> {
  sharedExposed ??= loadHostModules()
    .then((module) => module.exposeHostModules())
    .catch((error: unknown) => {
      // Not kept: the next load of the installed apps asks for the modules again.
      sharedExposed = undefined
      throw error
    })
  return sharedExposed
}

/**
 * Unloads the version an update replaced when the new one didn't load: its files are deleted, so
 * its views would open and never fill. (A personal app's failed edit keeps the build in memory.)
 */
async function dropReplaced(app: LoadableAppPackage): Promise<void> {
  const current = loaded.get(app.id)
  if (!current) return
  if (current.version !== app.version || current.runtime === 'frame' || app.runtime === 'frame')
    await unload(app.id)
}

function grantsEqual(
  left: LoadableAppPackage['grants'],
  right: LoadableAppPackage['grants']
): boolean {
  if (left === right) return true
  if (
    left.length === right.length &&
    left.join === Array.prototype.join &&
    right.join === Array.prototype.join
  ) {
    let same = true
    for (let i = 0; i < left.length; i++) {
      if (left[i] !== right[i] || typeof left[i] !== 'string') {
        same = false
        break
      }
    }
    if (same) return true
  }
  // An element can itself contain a comma, so keep the original string equality for the fallback.
  return String(left) === String(right)
}

/** Whether what this window registered is how the app runs now: its build, where, a frame's grants. */
function unchanged(current: LoadableAppPackage | undefined, app: LoadableAppPackage): boolean {
  // A folder or link install's URLs carry its package hash, so an edit without a new version
  // reloads.
  return (
    current?.version === app.version &&
    current.url === app.url &&
    current.runtime === app.runtime &&
    (app.runtime !== 'frame' || grantsEqual(current.grants, app.grants))
  )
}

/** Says once that the shell couldn't read which apps were installed, so they are gone for now. */
async function tellLostList(): Promise<void> {
  if ((await invoke<boolean>('app_packages_take_lost_list')) !== true) return
  const { notifyWarning } = await loadNotify()
  notifyWarning('Install your apps again', {
    description: "ADEA couldn't read its list of installed apps. Their data was kept.",
    key: 'app-packages-lost',
  })
}

/** Each installed app's own load, by id. */
type AppLoads = ReadonlyMap<string, Promise<void>>
const NO_LOADS: AppLoads = new Map()
const RESOLVED_LOAD: Promise<void> = Promise.resolve()

/** What the shell listed last: a load that ends after its app was replaced or removed counts no more. */
let wanted: readonly LoadableAppPackage[] = []
/** Positions in `wanted`, built once per new list and only when a load needs one. */
let wantedPositionsCache:
  | { apps: readonly LoadableAppPackage[]; positions: ReadonlyMap<string, number> }
  | undefined
const inFlight = new Map<string, Readonly<{ app: LoadableAppPackage; done: Promise<void> }>>()
/** When each app registered, counted up. */
const registeredAt = new Map<string, number>()
let registrations = 0

let starting: Promise<AppLoads> = Promise.resolve(NO_LOADS)

function wantedPositions(): ReadonlyMap<string, number> {
  if (wantedPositionsCache?.apps !== wanted) {
    const positions = new Map<string, number>()
    for (let i = 0; i < wanted.length; i++) {
      const id = wanted[i].id
      if (!positions.has(id)) positions.set(id, i)
    }
    wantedPositionsCache = { apps: wanted, positions }
  }
  return wantedPositionsCache.positions
}

/**
 * Loads what is installed now, and resolves once `id` did (or, without one, once every app did):
 * an app that never answers holds up no other's install or update. The list is read one call at a
 * time, since an install here and its event ask for it together.
 */
async function load(id?: string): Promise<readonly string[]> {
  starting = starting.then(startLoads, startLoads)
  try {
    const loads = await starting
    await (id === undefined ? Promise.all(loads.values()) : loads.get(id))
    return [...loaded.keys()]
  } finally {
    noAppsListed()
  }
}

async function startLoads(): Promise<AppLoads> {
  if (!listening) {
    listening = true
    void tellLostList().catch(() => undefined)
    // Another window installed, updated or removed an app, or a personal app's files changed.
    void listen('app-packages-changed', () => {
      void load()
        .catch(() => undefined)
        .then(() => {
          for (const listener of changeListeners) listener()
        })
    }).catch(() => undefined)
  }
  const apps = await invoke<readonly LoadableAppPackage[]>('app_packages_loadable')
  if (!startingApps) {
    const initial = new Map<string, StartingApp>()
    for (const app of apps) initial.set(app.id, { name: app.name })
    startingApps = initial
    startingChanged()
  }
  wanted = apps
  wantedPositionsCache = undefined
  if (loaded.size > 0) {
    const appIds = new Set<string>()
    for (const app of apps) appIds.add(app.id)
    const removed: Promise<void>[] = []
    for (const id of loaded.keys()) if (!appIds.has(id)) removed.push(unload(id))
    if (removed.length > 0) await Promise.all(removed)
  }
  if (apps.length === 0) return NO_LOADS
  await exposeShared()
  const [{ attachAppStylesheet, detachAppStylesheet, loadAppModule }, { registerApps }] =
    await Promise.all([loadSharedModules(), loadRegistry()])
  // Side by side, so an app that is slow or never answers holds up no other. Each still takes its
  // place in install order, which decides between two apps that claim the same thing.
  const register = (definition: AppDefinition, app: LoadableAppPackage, since: number) => {
    let before: readonly string[] = NO_BEFORE
    if (registrations !== since) {
      const positions = wantedPositions()
      const start = (positions.get(app.id) ?? -1) + 1
      const later: string[] = []
      for (let i = start; i < wanted.length; i++) {
        const id = wanted[i].id
        if ((registeredAt.get(id) ?? 0) > since) later.push(id)
      }
      if (later.length > 0) before = later
    }
    registerApps([definition], 'installed', { before })
    registeredAt.set(app.id, ++registrations)
    loaded.set(app.id, app)
  }
  const stillWanted = (app: LoadableAppPackage) => {
    const position = wantedPositions().get(app.id)
    return unchanged(position === undefined ? undefined : wanted[position], app)
  }
  const loadApp = async (app: LoadableAppPackage): Promise<void> => {
    const since = registrations
    await unloading.get(app.id)
    const current = loaded.get(app.id)
    if (unchanged(current, app)) {
      loaded.set(app.id, app)
      return
    }
    if (app.runtime === 'frame') {
      try {
        const definition = await framedDefinition(app)
        if (!stillWanted(app)) return
        register(definition, app, since)
        detachAppStylesheet(app.id)
      } catch (error) {
        if (!stillWanted(app)) return
        console.warn(`[app-packages] ${app.id} did not load`, error)
        await dropReplaced(app)
      }
      return
    }
    try {
      // The app's own stylesheet goes in first so its first paint is styled; like the module, its
      // URL carries the version, so an update links the new file.
      if (app.css) await attachAppStylesheet(app.id, app.css)
      else detachAppStylesheet(app.id)
      // A module URL carries its version, so an update imports the new files rather than the
      // cached ones.
      const loadedDefinition = await loadAppModule(app.url, { id: app.id, sdk: app.sdk })
      // Settings declared in adea-app.json (checked by the shell) when the module lists none.
      const definition =
        !loadedDefinition.settings && app.settings
          ? Object.freeze({
              ...loadedDefinition,
              settings: app.settings as unknown as readonly AppSettingField[],
            })
          : loadedDefinition
      if (!stillWanted(app)) return
      register(definition, app, since)
    } catch (error) {
      if (!stillWanted(app)) return
      // The version still registered keeps its own stylesheet.
      if (current?.css) await attachAppStylesheet(app.id, current.css).catch(() => undefined)
      else detachAppStylesheet(app.id)
      // One app that fails to load never keeps the others (or the window) from starting.
      console.warn(`[app-packages] ${app.id} did not load`, error)
      await dropReplaced(app)
    }
  }
  const loads = new Map<string, Promise<void>>()
  for (const app of apps) {
    const running = inFlight.get(app.id)
    let done: Promise<void>
    if (running && unchanged(running.app, app)) {
      // An earlier call is loading this very build.
      done = running.done
    } else if (!running && !unloading.has(app.id) && unchanged(loaded.get(app.id), app)) {
      // Nothing about this build changed: keep the registered app and just take the new record.
      loaded.set(app.id, app)
      done = RESOLVED_LOAD
    } else {
      done = loadApp(app).finally(() => {
        if (inFlight.get(app.id)?.done === done) inFlight.delete(app.id)
        settle(app.id)
      })
      inFlight.set(app.id, { app, done })
    }
    loads.set(app.id, done)
  }
  void Promise.all(loads.values()).then(
    () => {
      if (wanted !== apps) return
      const installed: string[] = []
      for (const app of apps) if (app.justInstalled) installed.push(app.id)
      let same = installed.length === lastJustInstalled.length
      if (same) {
        for (let i = 0; i < installed.length; i++) {
          if (installed[i] !== lastJustInstalled[i]) {
            same = false
            break
          }
        }
      }
      if (same) return
      lastJustInstalled = installed
      setJustInstalled(installed)
    },
    () => undefined
  )
  return loads
}

// What a framed app is (its views, widgets, commands), as a hidden frame of it once reported for
// this version. Kept beside its settings, under a key the app's own storage can't name.
const DESCRIPTOR_KEY = 'adea:descriptor'

/** The build an app's descriptor belongs to: its version, and the package hash its URL may carry. */
function buildOf(app: LoadableAppPackage): string {
  const query = app.url.indexOf('?')
  return query === -1 ? app.version : `${app.version}?${app.url.slice(query + 1)}`
}

async function storedDescriptor(
  app: LoadableAppPackage,
  build: string
): Promise<AppDescriptor | undefined> {
  const stored = await invoke<unknown>('app_packages_storage_get', {
    id: app.id,
    key: DESCRIPTOR_KEY,
  }).catch(() => undefined)
  if (typeof stored !== 'object' || stored === null) return undefined
  const { version, descriptor } = stored as { version?: unknown; descriptor?: unknown }
  if (version !== build) return undefined
  const { checkDescriptor } = await loadFrameProtocol()
  try {
    return checkDescriptor(descriptor, app.id)
  } catch {
    return undefined
  }
}

/**
 * A downloaded app's definition: each view a sandboxed frame of the app's own (App SDK
 * frame-host.tsx). Its module never runs in this window, not even to describe itself.
 */
async function framedDefinition(app: LoadableAppPackage): Promise<AppDefinition> {
  if (!app.frame) throw new Error('no frame document')
  const { frames, FRAME_RUNTIME_URL, createAppHost } = await loadFrameModules()
  const source = {
    id: app.id,
    name: app.name,
    frameUrl: app.frame,
    moduleUrl: app.url,
    ...(app.css ? { cssUrl: app.css } : {}),
    base: app.base,
    sdk: app.sdk,
    grants: app.grants,
    runtime: FRAME_RUNTIME_URL,
  }
  const build = buildOf(app)
  let descriptor = await storedDescriptor(app, build)
  if (!descriptor) {
    // Describing needs nothing the app was granted: it only reads its own definition.
    const host = createAppHost({
      app: { id: app.id, name: app.name },
      granted: () => false,
      storage: storageFor(app.id),
    })
    descriptor = await frames.describeFrameApp(source, host)
    await invoke('app_packages_storage_set', {
      id: app.id,
      key: DESCRIPTOR_KEY,
      value: { version: build, descriptor },
    }).catch(() => undefined)
  }
  return frames.frameAppDefinition(descriptor, source, {
    ...(app.icon ? { icon: app.icon } : {}),
    ...(app.railIcon ? { railIcon: app.railIcon } : {}),
    ...(app.settings
      ? { settings: app.settings as unknown as NonNullable<AppDefinition['settings']> }
      : {}),
  })
}

function unload(id: string): Promise<void> {
  const pending = unloading.get(id)
  if (pending) return pending
  loaded.delete(id)
  const result = Promise.all([
    loadRegistry().then(({ unregisterApp }) => unregisterApp(id)),
    loadSharedModules().then(({ detachAppStylesheet }) => detachAppStylesheet(id)),
  ])
    .then(() => undefined)
    .finally(() => unloading.delete(id))
  unloading.set(id, result)
  return result
}

function applyLibraryRevocations(state: AppPackagesState): Promise<AppPackagesState> {
  if (loaded.size === 0 || state.revoked.length === 0) return Promise.resolve(state)
  let pending: Promise<void>[] | undefined
  for (const app of state.revoked) {
    if (loaded.has(app.id)) (pending ??= []).push(unload(app.id))
  }
  return pending ? Promise.all(pending).then(() => state) : Promise.resolve(state)
}

/**
 * A Dev Runtime project as installed apps see it: its first repository's root bookmark (the id a
 * project sidecar is started with; the shell resolves the folder from it) and that folder.
 */
async function projectFor(
  devRuntime: DevRuntimeService,
  projectId: string
): Promise<AppPackageProject | undefined> {
  const scope = devRuntime.preferenceScope?.()
  if (!scope) return undefined
  const reply = await devRuntime.execute(
    buildDevCommand({ operation: 'dev.project.list', scope, body: { limit: 500 } })
  )
  if (!reply.ok) return undefined
  const items = (reply.value as { items?: readonly Record<string, unknown>[] }).items ?? []
  let project: Record<string, unknown> | undefined
  for (const item of items) {
    if (item.id === projectId) {
      project = item
      break
    }
  }
  const repos = Array.isArray(project?.repos) ? (project.repos as unknown[]) : []
  for (const repo of repos) {
    if (typeof repo !== 'object' || repo === null) continue
    const { rootBookmarkId, canonicalRoot } = repo as Record<string, unknown>
    if (typeof rootBookmarkId !== 'string' || typeof canonicalRoot !== 'string') continue
    return { id: rootBookmarkId, root: canonicalRoot, name: lastPathPart(canonicalRoot) }
  }
  return undefined
}

/** The last non-empty `/` or `\\` separated part, or the path itself when it has none. */
function lastPathPart(path: string): string {
  let end = path.length
  while (end > 0) {
    const code = path.charCodeAt(end - 1)
    if (code !== 47 && code !== 92) break
    end--
  }
  if (end === 0) return path
  let start = end
  while (start > 0) {
    const code = path.charCodeAt(start - 1)
    if (code === 47 || code === 92) break
    start--
  }
  return path.slice(start, end)
}

// An app's own keys and the shell's settings record share the desktop's per-app store, under
// prefixes the app can't reach: `host.storage` only ever names `app:` keys. The App SDK's sidecar
// helper reads the same layout (`APP_SETTINGS_STORAGE_KEY`, `APP_STORAGE_KEY_PREFIX`).
const APP_KEY = 'app:'
const SETTINGS_KEY = 'adea:settings'

/** Apps show what a refused save says, so it says it in words, not the shell's code. */
async function saidInWords(change: Promise<unknown>): Promise<void> {
  try {
    await change
  } catch (error) {
    const { appSecretFailureCopy } = await loadAppPackagesUi()
    const code = error instanceof Error ? error.message : String(error)
    throw new Error(appSecretFailureCopy(code), { cause: error })
  }
}

const secretsAdapters = new Map<string, AppPackageSecrets>()
function secretsFor(id: string): AppPackageSecrets {
  const cached = secretsAdapters.get(id)
  if (cached) return cached
  const adapter = Object.freeze({
    keys: () => invoke<readonly string[]>('app_packages_secret_keys', { id }),
    set: (key: string, value: string) =>
      saidInWords(invoke('app_packages_secret_set', { id, key, value })),
    delete: (key: string) => saidInWords(invoke('app_packages_secret_delete', { id, key })),
  })
  secretsAdapters.set(id, adapter)
  return adapter
}

const storageAdapters = new Map<string, AppPackageStorage>()
function storageFor(id: string): AppPackageStorage {
  const cached = storageAdapters.get(id)
  if (cached) return cached
  const adapter = Object.freeze({
    get: async (key: string) =>
      (await invoke<unknown>('app_packages_storage_get', { id, key: `${APP_KEY}${key}` })) ??
      undefined,
    set: async (key: string, value: unknown) => {
      await invoke('app_packages_storage_set', { id, key: `${APP_KEY}${key}`, value })
    },
    delete: async (key: string) => {
      await invoke('app_packages_storage_delete', { id, key: `${APP_KEY}${key}` })
    },
  })
  storageAdapters.set(id, adapter)
  return adapter
}

const settingsAdapters = new Map<string, ReturnType<AppPackagesLibraryService['settings']>>()
function settingsFor(id: string): ReturnType<AppPackagesLibraryService['settings']> {
  const cached = settingsAdapters.get(id)
  if (cached) return cached
  const adapter = Object.freeze({
    async read() {
      const stored = await invoke<unknown>('app_packages_storage_get', { id, key: SETTINGS_KEY })
      return typeof stored === 'object' && stored !== null && !Array.isArray(stored)
        ? (stored as Record<string, unknown>)
        : undefined
    },
    async write(values: Readonly<Record<string, unknown>>) {
      await invoke('app_packages_storage_set', { id, key: SETTINGS_KEY, value: values })
    },
  })
  settingsAdapters.set(id, adapter)
  return adapter
}

export function createDesktopAppPackages(devRuntime: DevRuntimeService): AppPackagesLibraryService {
  return Object.freeze({
    state: () => invoke<AppPackagesState>('app_packages_state').then(applyLibraryRevocations),
    refresh: () => invoke<AppPackagesState>('app_packages_refresh').then(applyLibraryRevocations),
    install: (source: string, id: string, grants: readonly string[]) =>
      invoke<AppPackagesState>('app_packages_install', { source, id, grants }),
    update: (id: string, grants?: readonly string[]) =>
      invoke<AppPackagesState>('app_packages_update', { id, ...(grants ? { grants } : {}) }),
    async cancel(id?: string) {
      await invoke('app_packages_cancel', id === undefined ? {} : { id })
    },
    setGrants: (id: string, grants: readonly string[]) =>
      invoke<AppPackagesState>('app_packages_set_grants', { id, grants }),
    setFullAccess: (id: string, on: boolean) =>
      invoke<AppPackagesState>('app_packages_set_full_access', { id, on }),
    setSafeMode: (on: boolean, session?: boolean) =>
      invoke<AppPackagesState>('app_packages_set_safe_mode', {
        on,
        ...(session ? { session } : {}),
      }).catch((error: unknown) => {
        // At start `load` follows this, so a failure here ends the start too.
        noAppsListed()
        throw error
      }),
    setUpWindowsSandbox: () => invoke<AppPackagesState>('app_packages_set_up_windows_sandbox'),
    addLink: (url: string) => invoke<AppPackageLinkResult>('app_packages_add_link', { url }),
    cancelLink: (url: string) => invoke<void>('app_packages_cancel_link', { url }),
    removeSource: (id: string) => invoke<AppPackagesState>('app_packages_remove_source', { id }),
    removalsSeen: () => invoke<AppPackagesState>('app_packages_removals_seen'),
    // The desktop's own folder picker; the shell reads the folder, the window only names it.
    async stageFolder() {
      const path = await pickFolder()
      if (!path) return undefined
      return invoke<AppPackagePreview>('app_packages_stage_folder', { path })
    },
    async exportApp(id: string) {
      const folder = await pickFolder()
      if (!folder) return undefined
      return invoke<AppPackageExport>('app_packages_export', { id, folder })
    },
    installStaged: (token: string, grants: readonly string[]) =>
      invoke<AppPackagesState>('app_packages_install_staged', { token, grants }),
    discardStaged: (token: string) =>
      invoke<AppPackagesState>('app_packages_discard_staged', { token }),
    uninstall: (id: string, keepData: boolean) =>
      invoke<AppPackagesState>('app_packages_uninstall', { id, keepData }),
    load,
    startingApp,
    onChanged(listener: () => void) {
      changeListeners.add(listener)
      return () => void changeListeners.delete(listener)
    },
    justInstalled,
    unload(id: string) {
      void unload(id).catch(() => undefined)
    },
    storage: storageFor,
    settings: settingsFor,
    grants: (id: string) => loaded.get(id)?.grants,
    assetUrl(id: string, path: string) {
      const app = loaded.get(id)
      // Package paths only: the shell serves just the files the install recorded.
      if (!app || path === '' || path.startsWith('/')) return undefined
      let start = 0
      for (;;) {
        const slash = path.indexOf('/', start)
        const end = slash === -1 ? path.length : slash
        const length = end - start
        if (
          length === 0 ||
          (length === 1 && path.charCodeAt(start) === 46) ||
          (length === 2 && path.charCodeAt(start) === 46 && path.charCodeAt(start + 1) === 46)
        )
          return undefined
        if (slash === -1) break
        start = slash + 1
      }
      let url = app.base
      start = 0
      for (;;) {
        const slash = path.indexOf('/', start)
        const end = slash === -1 ? path.length : slash
        if (start > 0) url += '/'
        url += encodeURIComponent(path.slice(start, end))
        if (slash === -1) break
        start = slash + 1
      }
      return url
    },
    startSidecar: (id: string, project?: string) =>
      invoke<AppPackageSidecarState>(
        'app_packages_sidecar_start',
        project === undefined ? { id } : { id, project }
      ),
    restartSidecar: (id: string, project?: string) =>
      invoke<AppPackageSidecarState>(
        'app_packages_sidecar_restart',
        project === undefined ? { id } : { id, project }
      ),
    setEnabled: async (id: string, enabled: boolean) => {
      await invoke('app_packages_set_enabled', { id, enabled })
    },
    secrets: secretsFor,
    project: (projectId: string) => projectFor(devRuntime, projectId).catch(() => undefined),
  })
}
