// Installed apps through the desktop shell (apps/desktop/shell/src/app-packages). The shell reads
// app sources, verifies and installs packages, and serves each installed module at
// `/__apps/<id>/<version>/<path>`; this window imports those modules on Adea's own Solid and
// App SDK and registers them as installed apps. Only the desktop app has installed apps.
import { buildDevCommand } from '@adea-ai/dev-view/browser'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type {
  AppPackageProject,
  AppPackagesLibraryService,
  AppPackagesState,
  AppPackageSidecarState,
  LoadableAppPackage,
} from '@adea-ai/workspace-ui/app-packages'
import { invoke } from './desktop-bridge'

const loaded = new Map<string, LoadableAppPackage>()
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
  if (apps.length === 0) return [...loaded.keys()]
  await exposeShared()
  const [{ loadAppModule }, { registerApps }] = await Promise.all([
    import('@adea-ai/app-sdk/shared-modules'),
    import('@adea-ai/app-sdk/registry'),
  ])
  for (const app of apps) {
    const current = loaded.get(app.id)
    if (current?.version === app.version) {
      loaded.set(app.id, app)
      continue
    }
    try {
      // A module URL carries its version, so an update imports the new files rather than the
      // cached ones.
      const definition = await loadAppModule(app.url, { id: app.id, sdk: app.sdk })
      registerApps([definition], 'installed')
      loaded.set(app.id, app)
    } catch (error) {
      // One app that fails to load never keeps the others (or the window) from starting.
      console.warn(`[app-packages] ${app.id} did not load`, error)
    }
  }
  return [...loaded.keys()]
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

export function createDesktopAppPackages(devRuntime: DevRuntimeService): AppPackagesLibraryService {
  return Object.freeze({
    state: () => invoke<AppPackagesState>('app_packages_state'),
    refresh: () => invoke<AppPackagesState>('app_packages_refresh'),
    install: (source: string, id: string, grants: readonly string[]) =>
      invoke<AppPackagesState>('app_packages_install', { source, id, grants }),
    update: (id: string) => invoke<AppPackagesState>('app_packages_update', { id }),
    uninstall: (id: string, keepData: boolean) =>
      invoke<AppPackagesState>('app_packages_uninstall', { id, keepData }),
    load,
    unload(id: string) {
      loaded.delete(id)
      void import('@adea-ai/app-sdk/registry').then(({ unregisterApp }) => unregisterApp(id))
    },
    grants: (id: string) => loaded.get(id)?.grants,
    startSidecar: (id: string, project?: string) =>
      invoke<AppPackageSidecarState>(
        'app_packages_sidecar_start',
        project === undefined ? { id } : { id, project }
      ),
    project: (projectId: string) => projectFor(devRuntime, projectId).catch(() => undefined),
  })
}
