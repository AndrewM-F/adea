// Installed apps through the desktop shell (apps/desktop/shell/src/app-packages). The shell reads
// app sources, verifies and installs packages, and serves each installed module at
// `/__apps/<id>/<version>/<path>`; this window imports those modules on Adea's own Solid and
// App SDK and registers them as installed apps. Only the desktop app has installed apps.
import { buildDevCommand } from '@adea-ai/dev-view/browser'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type {
  AppPackageLinkResult,
  AppPackagePreview,
  AppPackageProject,
  AppPackageSecrets,
  AppPackagesLibraryService,
  AppPackagesState,
  AppPackageSidecarState,
  AppPackageStorage,
  LoadableAppPackage,
} from '@adea-ai/workspace-ui/app-packages'
import type { AppSettingField } from '@adea-ai/app-sdk/settings'
import { invoke, pickDesktopFolder } from './desktop-bridge'

const loaded = new Map<string, LoadableAppPackage>()
const unloading = new Map<string, Promise<void>>()
let sharedExposed: Promise<void> | undefined

/**
 * Publishes the modules installed apps share with the shell, once. On demand: a window with no
 * installed apps never loads the shared-module table.
 */
function exposeShared(): Promise<void> {
  sharedExposed ??= import('@adea-ai/app-sdk/host-modules').then((module) =>
    module.exposeHostModules()
  )
  return sharedExposed
}

async function load(): Promise<readonly string[]> {
  const apps = await invoke<readonly LoadableAppPackage[]>('app_packages_loadable')
  const appIds = new Set(apps.map((app) => app.id))
  await Promise.all([...loaded.keys()].filter((id) => !appIds.has(id)).map(unload))
  if (apps.length === 0) return [...loaded.keys()]
  await exposeShared()
  const [{ attachAppStylesheet, detachAppStylesheet, loadAppModule }, { registerApps }] =
    await Promise.all([
      import('@adea-ai/app-sdk/shared-modules'),
      import('@adea-ai/app-sdk/registry'),
    ])
  for (const app of apps) {
    await unloading.get(app.id)
    const current = loaded.get(app.id)
    if (current?.version === app.version) {
      loaded.set(app.id, app)
      continue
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
      registerApps([definition], 'installed')
      loaded.set(app.id, app)
    } catch (error) {
      // The version still registered keeps its own stylesheet.
      if (current?.css) await attachAppStylesheet(app.id, current.css).catch(() => undefined)
      else detachAppStylesheet(app.id)
      // One app that fails to load never keeps the others (or the window) from starting.
      console.warn(`[app-packages] ${app.id} did not load`, error)
    }
  }
  return [...loaded.keys()]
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

function secretsFor(id: string): AppPackageSecrets {
  return Object.freeze({
    keys: () => invoke<readonly string[]>('app_packages_secret_keys', { id }),
    set: async (key: string, value: string) => {
      await invoke('app_packages_secret_set', { id, key, value })
    },
    delete: async (key: string) => {
      await invoke('app_packages_secret_delete', { id, key })
    },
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
    update: (id: string) => invoke<AppPackagesState>('app_packages_update', { id }),
    addLink: (url: string) => invoke<AppPackageLinkResult>('app_packages_add_link', { url }),
    // The desktop's own folder picker; the shell reads the folder, the window only names it.
    async stageFolder() {
      const path = await pickDesktopFolder()
      if (!path) return undefined
      return invoke<AppPackagePreview>('app_packages_stage_folder', { path })
    },
    installStaged: (token: string, grants: readonly string[]) =>
      invoke<AppPackagesState>('app_packages_install_staged', { token, grants }),
    discardStaged: (token: string) =>
      invoke<AppPackagesState>('app_packages_discard_staged', { token }),
    uninstall: (id: string, keepData: boolean) =>
      invoke<AppPackagesState>('app_packages_uninstall', { id, keepData }),
    load,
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
