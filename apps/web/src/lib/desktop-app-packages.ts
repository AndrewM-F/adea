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
// How this window's first load of each app goes. Undefined until the shell has said which apps there
// are; an app that loaded leaves the map, one that didn't stays in it as failed.
const [firstLoad, setFirstLoad] = createSignal<ReadonlyMap<string, StartingApp>>()
/** What isn't known yet, for an app the window opened on before the shell answered. */
const UNLISTED: StartingApp = Object.freeze({})

function startingApp(id: string): StartingApp | undefined {
  const apps = firstLoad()
  return apps ? apps.get(id) : UNLISTED
}

function settle(id: string): void {
  setFirstLoad((apps) => {
    const app = apps?.get(id)
    if (!apps || !app) return apps
    const next = new Map(apps)
    if (loaded.has(id)) next.delete(id)
    else next.set(id, { ...app, failed: true })
    return next
  })
}

/** The first load ended before the shell listed any app: nothing is on its way. */
const noAppsListed = () => setFirstLoad((apps) => apps ?? new Map<string, StartingApp>())

/**
 * Publishes the modules installed apps share with the shell, once. On demand: a window with no
 * installed apps never loads the shared-module table.
 */
function exposeShared(): Promise<void> {
  sharedExposed ??= import('@adea-ai/app-sdk/host-modules')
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

/** Whether what this window registered is how the app runs now: its build, where, a frame's grants. */
function unchanged(current: LoadableAppPackage | undefined, app: LoadableAppPackage): boolean {
  // A folder or link install's URLs carry its package hash, so an edit without a new version
  // reloads.
  return (
    current?.version === app.version &&
    current.url === app.url &&
    current.runtime === app.runtime &&
    (app.runtime !== 'frame' || String(current.grants) === String(app.grants))
  )
}

/** Says once that the shell couldn't read which apps were installed, so they are gone for now. */
async function tellLostList(): Promise<void> {
  if ((await invoke<boolean>('app_packages_take_lost_list')) !== true) return
  const { notifyWarning } = await import('@adea-ai/app-ui/lib/notify')
  notifyWarning('Install your apps again', {
    description: "ADEA couldn't read its list of installed apps. Their data was kept.",
    key: 'app-packages-lost',
  })
}

/** Each installed app's own load, by id. */
type AppLoads = ReadonlyMap<string, Promise<void>>

/** What the shell listed last: a load that ends after its app was replaced or removed counts no more. */
let wanted: readonly LoadableAppPackage[] = []
const inFlight = new Map<string, Readonly<{ app: LoadableAppPackage; done: Promise<void> }>>()
/** When each app registered, counted up. */
const registeredAt = new Map<string, number>()
let registrations = 0

let starting: Promise<AppLoads> = Promise.resolve(new Map())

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
  setFirstLoad((known) => known ?? new Map(apps.map(({ id, name }) => [id, { name }])))
  wanted = apps
  const appIds = new Set(apps.map((app) => app.id))
  await Promise.all([...loaded.keys()].filter((id) => !appIds.has(id)).map(unload))
  if (apps.length === 0) return new Map()
  await exposeShared()
  const [{ attachAppStylesheet, detachAppStylesheet, loadAppModule }, { registerApps }] =
    await Promise.all([
      import('@adea-ai/app-sdk/shared-modules'),
      import('@adea-ai/app-sdk/registry'),
    ])
  // Side by side, so an app that is slow or never answers holds up no other. Each still takes its
  // place in install order, which decides between two apps that claim the same thing.
  const register = (definition: AppDefinition, app: LoadableAppPackage, since: number) => {
    const later = wanted
      .slice(wanted.findIndex(({ id }) => id === app.id) + 1)
      .filter(({ id }) => (registeredAt.get(id) ?? 0) > since)
    registerApps([definition], 'installed', { before: later.map(({ id }) => id) })
    registeredAt.set(app.id, ++registrations)
    loaded.set(app.id, app)
  }
  const stillWanted = (app: LoadableAppPackage) =>
    unchanged(
      wanted.find(({ id }) => id === app.id),
      app
    )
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
    // An earlier call is loading this very build.
    const done =
      running && unchanged(running.app, app)
        ? running.done
        : loadApp(app).finally(() => {
            if (inFlight.get(app.id)?.done === done) inFlight.delete(app.id)
            settle(app.id)
          })
    inFlight.set(app.id, { app, done })
    loads.set(app.id, done)
  }
  void Promise.all(loads.values()).then(
    () => {
      if (wanted === apps)
        setJustInstalled(apps.filter((app) => app.justInstalled).map((app) => app.id))
    },
    () => undefined
  )
  return loads
}

// What a framed app is (its views, widgets, commands), as a hidden frame of it once reported for
// this version. Kept beside its settings, under a key the app's own storage can't name.
const DESCRIPTOR_KEY = 'adea:descriptor'

/** The build an app's descriptor belongs to: its version, and the package hash its URL may carry. */
const buildOf = (app: LoadableAppPackage) => [app.version, ...app.url.split('?').slice(1)].join('?')

async function storedDescriptor(app: LoadableAppPackage): Promise<AppDescriptor | undefined> {
  const stored = await invoke<unknown>('app_packages_storage_get', {
    id: app.id,
    key: DESCRIPTOR_KEY,
  }).catch(() => undefined)
  if (typeof stored !== 'object' || stored === null) return undefined
  const { version, descriptor } = stored as { version?: unknown; descriptor?: unknown }
  if (version !== buildOf(app)) return undefined
  const { checkDescriptor } = await import('@adea-ai/app-sdk/frame-protocol')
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
  const [frames, { FRAME_RUNTIME_URL }, { createAppHost }] = await Promise.all([
    import('@adea-ai/app-sdk/frame-host'),
    import('@adea-ai/app-sdk/frame-client'),
    import('@adea-ai/app-sdk/host'),
  ])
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
  let descriptor = await storedDescriptor(app)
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
      value: { version: buildOf(app), descriptor },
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
    import('@adea-ai/app-sdk/registry').then(({ unregisterApp }) => unregisterApp(id)),
    import('@adea-ai/app-sdk/shared-modules').then(({ detachAppStylesheet }) =>
      detachAppStylesheet(id)
    ),
  ])
    .then(() => undefined)
    .finally(() => unloading.delete(id))
  unloading.set(id, result)
  return result
}

async function applyLibraryRevocations(state: AppPackagesState): Promise<AppPackagesState> {
  await Promise.all(state.revoked.filter((app) => loaded.has(app.id)).map((app) => unload(app.id)))
  return state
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
  const project = items.find((item) => item.id === projectId)
  const repos = Array.isArray(project?.repos) ? (project.repos as unknown[]) : []
  for (const repo of repos) {
    if (typeof repo !== 'object' || repo === null) continue
    const { rootBookmarkId, canonicalRoot } = repo as Record<string, unknown>
    if (typeof rootBookmarkId !== 'string' || typeof canonicalRoot !== 'string') continue
    const name = canonicalRoot.split(/[\\/]/).findLast((part) => part !== '') ?? canonicalRoot
    return { id: rootBookmarkId, root: canonicalRoot, name }
  }
  return undefined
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
    const { appSecretFailureCopy } = await import('@adea-ai/workspace-ui/app-packages')
    const code = error instanceof Error ? error.message : String(error)
    throw new Error(appSecretFailureCopy(code), { cause: error })
  }
}

function secretsFor(id: string): AppPackageSecrets {
  return Object.freeze({
    keys: () => invoke<readonly string[]>('app_packages_secret_keys', { id }),
    set: (key: string, value: string) =>
      saidInWords(invoke('app_packages_secret_set', { id, key, value })),
    delete: (key: string) => saidInWords(invoke('app_packages_secret_delete', { id, key })),
  })
}

function storageFor(id: string): AppPackageStorage {
  return Object.freeze({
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
    settings: (id: string) => ({
      async read() {
        const stored = await invoke<unknown>('app_packages_storage_get', { id, key: SETTINGS_KEY })
        return typeof stored === 'object' && stored !== null && !Array.isArray(stored)
          ? (stored as Record<string, unknown>)
          : undefined
      },
      async write(values: Readonly<Record<string, unknown>>) {
        await invoke('app_packages_storage_set', { id, key: SETTINGS_KEY, value: values })
      },
    }),
    grants: (id: string) => loaded.get(id)?.grants,
    assetUrl(id: string, path: string) {
      const app = loaded.get(id)
      // Package paths only: the shell serves just the files the install recorded.
      if (
        !app ||
        path === '' ||
        path.startsWith('/') ||
        path.split('/').some((part) => part === '..' || part === '.' || part === '')
      )
        return undefined
      return `${app.base}${path.split('/').map(encodeURIComponent).join('/')}`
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
