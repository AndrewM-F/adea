import type { AgentHqApiClient } from '@adea-ai/api-client'
import { browserStorage, readPersisted, writePersisted } from '@adea-ai/state'

import {
  categoryLabel,
  canonicalDigest,
  installationResponseState,
  loadRegistryArtifacts,
  mapRegistryCatalog,
  MarketplaceCatalogError,
  type VerifiedRegistryCatalog,
  loadBrowsingCatalog,
  loadPublicBrowsingCatalog,
} from './marketplace-catalog'
import type {
  WorkspacePlugin,
  WorkspacePluginCategory,
  WorkspacePluginDefinition,
  WorkspacePluginsProvider,
  WorkspacePluginsProviderState,
} from './platform'

export const workspacePluginCategoryOrder = Object.freeze([
  'Productivity',
  'Communication',
  'Developer Tools',
  'Data & Analytics',
  'Business & Operations',
  'Finance',
  'Creativity',
  'Education & Research',
  'Scientific Research',
  'Security',
] satisfies readonly WorkspacePluginCategory[])

const popularNames = [
  'gmail',
  'github',
  'google-drive',
  'google-calendar',
  'notion',
  'slack',
] as const
export const popularWorkspaceProductKeys = Object.freeze(popularNames)

export type WorkspacePluginFilter = Readonly<{
  ownership: 'all' | WorkspacePlugin['ownership']
  type: 'all' | 'apps' | 'connectors' | 'skills'
}>

export const defaultPluginFilter: WorkspacePluginFilter = Object.freeze({
  ownership: 'all',
  type: 'all',
})

export type RegistryPluginsProviderOptions = Readonly<{
  client: AgentHqApiClient | (() => AgentHqApiClient)
  getWorkspaceId: () => string | undefined
  getUserId: () => string | null | undefined
  requestedHarness?: string
}>

const PLUGIN_CACHE_STORAGE_KEY = 'adea:plugin-catalog-cache:v2'
// The verified catalog itself is global (identical for every workspace), so
// the primary snapshot persists under a workspace-independent key: guest
// workspaces are ephemeral (a new id on every bootstrap) and would otherwise
// never hit any workspace-keyed cache. The global snapshot contains no
// installation rows; those are principal-shaped and use the scoped cache.
// Bump the key so older snapshots that included installation rows are ignored.
const GLOBAL_CATALOG_CACHE_KEY = 'adea:plugin-catalog-global:v2'
const PLUGIN_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000
/**
 * What a snapshot says of a plugin's status follows `mapRegistryCatalog`. Raise this when those
 * rules change, so an earlier snapshot is read again instead of offering what can't be added.
 */
const PLUGIN_SNAPSHOT_RULES = 1
const PLUGIN_REFRESH_INTERVAL_MS = 15 * 60 * 1000

type PersistedPluginCache = Readonly<{
  catalogId: string
  cachedAt: number
  rules: number
  plugins: readonly WorkspacePlugin[]
}>

type PersistedGlobalCatalog = Readonly<{
  catalogId: string
  cachedAt: number
  rules: number
  plugins: readonly WorkspacePlugin[]
}>

function isCatalogSnapshot(entry: unknown): entry is PersistedGlobalCatalog {
  if (entry === null || typeof entry !== 'object') return false
  const candidate = entry as PersistedGlobalCatalog
  return (
    typeof candidate.catalogId === 'string' &&
    candidate.rules === PLUGIN_SNAPSHOT_RULES &&
    Array.isArray(candidate.plugins) &&
    typeof candidate.cachedAt === 'number' &&
    Date.now() - candidate.cachedAt <= PLUGIN_CACHE_MAX_AGE_MS
  )
}

function pluginCacheIdentity(workspaceId: string | undefined, userId: string | null | undefined) {
  const principal =
    userId === undefined
      ? { kind: 'unknown' }
      : userId === null
        ? { kind: 'anonymous' }
        : { kind: 'principal', userId }
  return JSON.stringify([workspaceId ?? null, principal])
}

function readPersistedGlobalCatalog(): PersistedGlobalCatalog | undefined {
  // Through the persistence boundary (#302): an expired or malformed entry is
  // stale (dropped, no quarantine), while unparseable text is corruption and
  // is preserved for diagnostics.
  return readPersisted(browserStorage(), GLOBAL_CATALOG_CACHE_KEY, (parsed) =>
    isCatalogSnapshot(parsed) ? parsed : undefined
  ).value
}

function writePersistedGlobalCatalog(entry: PersistedGlobalCatalog): void {
  writePersisted(browserStorage(), GLOBAL_CATALOG_CACHE_KEY, entry)
}

function readPersistedPlugins(
  workspaceId: string,
  userId: string | null | undefined
): PersistedPluginCache | undefined {
  // Each installation snapshot belongs to one workspace/principal pair.
  return readPersisted(browserStorage(), PLUGIN_CACHE_STORAGE_KEY, (parsed) => {
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const entry = (parsed as Record<string, unknown>)[pluginCacheIdentity(workspaceId, userId)]
    return isCatalogSnapshot(entry) ? entry : undefined
  }).value
}

function writePersistedPlugins(
  workspaceId: string,
  userId: string | null | undefined,
  entry: PersistedPluginCache
): void {
  // Read-modify-write over scoped entries; other workspace/principal snapshots
  // survive, and malformed storage is not overwritten.
  const current = readPersisted(browserStorage(), PLUGIN_CACHE_STORAGE_KEY, (parsed) =>
    parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
      ? undefined
      : (parsed as Record<string, PersistedPluginCache>)
  ).value
  writePersisted(browserStorage(), PLUGIN_CACHE_STORAGE_KEY, {
    ...current,
    [pluginCacheIdentity(workspaceId, userId)]: entry,
  })
}

export function createRegistryPluginsProvider(
  options: RegistryPluginsProviderOptions
): WorkspacePluginsProvider {
  let cache: VerifiedRegistryCatalog | undefined
  let state: WorkspacePluginsProviderState = 'idle'
  const apiClient = () => (typeof options.client === 'function' ? options.client() : options.client)

  let lastFetchAt = 0
  let cacheIdentity: string | undefined
  let cacheGeneration = 0

  const currentScope = () => {
    const workspaceId = options.getWorkspaceId()
    const userId = options.getUserId()
    const identity = pluginCacheIdentity(workspaceId, userId)
    if (cacheIdentity !== identity) {
      cache = undefined
      cacheIdentity = identity
      cacheGeneration += 1
      lastFetchAt = 0
      state = 'idle'
    }
    return { generation: cacheGeneration, identity, userId, workspaceId }
  }

  const scopeIsCurrent = (scope: ReturnType<typeof currentScope>) => {
    const current = currentScope()
    return current.generation === scope.generation && current.identity === scope.identity
  }

  const assertScopeIsCurrent = (scope: ReturnType<typeof currentScope>) => {
    if (!scopeIsCurrent(scope))
      throw new MarketplaceCatalogError(
        'unavailable',
        'The workspace identity changed while loading plugins'
      )
  }

  const refresh = async (
    scope: ReturnType<typeof currentScope>
  ): Promise<VerifiedRegistryCatalog> => {
    const { userId, workspaceId } = scope
    if (!workspaceId) {
      state = 'unavailable'
      throw new MarketplaceCatalogError('unavailable', 'A workspace is required to load plugins')
    }
    // A verified catalog already in hand is named on the read: while it is still
    // the published one, the Control Plane answers without the tens of megabytes
    // of artifacts (or with a 304) and only the installations are read again.
    const known = cache
    const verified = await loadRegistryArtifacts(apiClient(), workspaceId, known)
    assertScopeIsCurrent(scope)
    // Browsing reads the published index when the release provides one, which is
    // a few hundred kilobytes against tens of megabytes. Every failure path falls
    // back to the catalog, so this cannot break rendering. An unchanged release
    // keeps the browsing catalog it already loaded.
    const fresh: VerifiedRegistryCatalog = {
      ...verified,
      // Without a known principal, keep the shared catalog but withhold any
      // installation list the current client happened to return.
      installations: userId ? verified.installations : [],
      browsingCatalog:
        known !== undefined && known.catalog.catalogId === verified.catalog.catalogId
          ? known.browsingCatalog
          : await loadBrowsingCatalog(verified),
    }
    assertScopeIsCurrent(scope)
    cache = fresh
    lastFetchAt = Date.now()
    state = fresh.state === 'stale' ? 'stale' : 'ready'
    const mapped = mapRegistryCatalog(
      fresh.browsingCatalog ?? fresh.catalog,
      fresh.installations,
      fresh.brandMarks
    )
    writePersistedPlugins(workspaceId, userId, {
      catalogId: fresh.catalog.catalogId,
      cachedAt: lastFetchAt,
      rules: PLUGIN_SNAPSHOT_RULES,
      plugins: mapped,
    })
    writePersistedGlobalCatalog({
      catalogId: fresh.catalog.catalogId,
      cachedAt: lastFetchAt,
      rules: PLUGIN_SNAPSHOT_RULES,
      plugins: mapRegistryCatalog(fresh.browsingCatalog ?? fresh.catalog, [], fresh.brandMarks),
    })
    return fresh
  }

  /** The catalog the marketplace publishes, read with no account; undefined when it cannot be. */
  const browsePublished = async (
    scope: ReturnType<typeof currentScope>
  ): Promise<readonly WorkspacePlugin[] | undefined> => {
    const published = await loadPublicBrowsingCatalog()
    if (!published || !scopeIsCurrent(scope)) return undefined
    const plugins = mapRegistryCatalog(published.catalog, [], published.brandMarks)
    writePersistedGlobalCatalog({
      catalogId: published.catalog.catalogId,
      cachedAt: Date.now(),
      rules: PLUGIN_SNAPSHOT_RULES,
      plugins,
    })
    return plugins
  }

  const list = async (): Promise<readonly WorkspacePlugin[]> => {
    const scope = currentScope()
    const { userId, workspaceId } = scope
    if (!workspaceId) {
      state = 'unavailable'
      throw new MarketplaceCatalogError('unavailable', 'A workspace is required to load plugins')
    }
    // Adea has no record of a workspace this computer serves, so it could only refuse the read
    // (and would make a guest account to do it).
    if (apiClient().hasLocalAgent?.(workspaceId)) {
      const saved = readPersistedGlobalCatalog()
      if (saved) {
        state = 'ready'
        void browsePublished(scope).catch(() => undefined)
        return saved.plugins
      }
      state = 'loading'
      const plugins = await browsePublished(scope)
      if (scopeIsCurrent(scope)) state = plugins ? 'ready' : 'unavailable'
      if (plugins) return plugins
      throw new MarketplaceCatalogError('unavailable', 'The plugin catalog is unavailable')
    }
    if (!cache) {
      // Prefer a snapshot scoped to this workspace and principal so a shared
      // catalog snapshot cannot hide this principal's installation state.
      const persisted = readPersistedPlugins(workspaceId, userId)
      if (persisted) {
        state = 'ready'
        void refresh(scope).catch(() => undefined)
        return persisted.plugins
      }
      const global = readPersistedGlobalCatalog()
      // The global snapshot contains no installation rows. It can serve an
      // anonymous catalog immediately; identified users wait for this scoped
      // refresh so installed rows are present in this dialog's first list.
      if (global && userId == null) {
        state = 'ready'
        void refresh(scope).catch(() => undefined)
        return global.plugins
      }
      if (global) {
        state = 'loading'
        try {
          const fresh = await refresh(scope)
          return mapRegistryCatalog(
            fresh.browsingCatalog ?? fresh.catalog,
            fresh.installations,
            fresh.brandMarks
          )
        } catch (error) {
          if (!scopeIsCurrent(scope)) throw error
          state = 'stale'
          return global.plugins
        }
      }
    }
    if (cache && Date.now() - lastFetchAt > PLUGIN_REFRESH_INTERVAL_MS) {
      // The cached catalog renders immediately and the refresh it schedules is
      // the only read this call may cause: falling through to the awaited
      // refresh below would read the catalog twice on every stale call.
      void refresh(scope).catch(() => undefined)
      state = cache.state === 'stale' ? 'stale' : 'ready'
      return mapRegistryCatalog(
        cache.browsingCatalog ?? cache.catalog,
        cache.installations,
        cache.brandMarks
      )
    }
    state = 'loading'
    try {
      const fresh = await refresh(scope)
      return mapRegistryCatalog(
        fresh.browsingCatalog ?? fresh.catalog,
        fresh.installations,
        fresh.brandMarks
      )
    } catch (error) {
      if (!scopeIsCurrent(scope)) throw error
      if (error instanceof MarketplaceCatalogError && error.state === 'verification-failure') {
        state = 'verification-failure'
        throw error
      }
      if (cache) {
        state = 'stale'
        // Carry the persisted brand marks, as `refresh()` does. Omitting them
        // here meant a plugin that had its mirrored vendor icon on a fresh read
        // lost it as soon as the cache served a read, silently falling back to
        // a third-party favicon service.
        return mapRegistryCatalog(cache.catalog, cache.installations, cache.brandMarks)
      }
      // The hosted read refused this workspace, and browsing needs no account: show the catalog
      // the marketplace publishes instead of failing the dialog.
      const status = (error as { status?: unknown } | null)?.status
      const plugins = status === 401 || status === 403 ? await browsePublished(scope) : undefined
      if (plugins) {
        state = 'ready'
        return plugins
      }
      state = error instanceof MarketplaceCatalogError ? error.state : 'unavailable'
      throw error
    }
  }

  const requestInstall = async (pluginId: string): Promise<readonly WorkspacePlugin[]> => {
    const scope = currentScope()
    const { userId, workspaceId } = scope
    if (!workspaceId || !userId) {
      state = 'unavailable'
      throw new MarketplaceCatalogError(
        'unavailable',
        'A workspace and user identity are required to enable a plugin'
      )
    }
    // Installs need the verified artifacts, not just the mapped plugin list.
    if (!cache) await refresh(scope)
    assertScopeIsCurrent(scope)
    if (!cache)
      throw new MarketplaceCatalogError('unavailable', 'The plugin catalog is unavailable')
    if (cache.state !== 'ready') {
      state = 'stale'
      throw new MarketplaceCatalogError(
        'stale',
        'The marketplace snapshot is stale; refresh before enabling a plugin'
      )
    }
    const plugin = cache.catalog.plugins.find((candidate) => candidate.pluginId === pluginId)
    if (!plugin) throw new Error(`Unknown plugin: ${pluginId}`)
    const release = plugin.availableReleases.find(
      (candidate) => candidate.releaseId === plugin.currentReleaseId
    )
    if (!release)
      throw new MarketplaceCatalogError(
        'verification-failure',
        `Current release is missing: ${pluginId}`
      )
    const requestedHarness = options.requestedHarness ?? 'codex'
    if (
      release.contentResolution === 'metadata-only' ||
      release.agentPlugins?.status === 'unavailable'
    ) {
      state = 'unavailable'
      throw new MarketplaceCatalogError(
        'unavailable',
        release.contentResolution === 'metadata-only'
          ? 'This plugin is source metadata only and cannot be enabled'
          : 'This plugin has no portable Agent Plugins components for this catalog release'
      )
    }
    // A release with Agent Plugins components activates only under a verified installation plan,
    // which Control Plane does not serve to the cloud. It fails closed here, without a request.
    if (release.agentPlugins)
      throw new MarketplaceCatalogError(
        'unavailable',
        'This plugin cannot be enabled from this workspace yet'
      )
    const installationInstanceDigest = await canonicalDigest({
      pluginId,
      userId,
      workspaceId,
    })
    assertScopeIsCurrent(scope)
    const installationInstanceId = `marketplace:${installationInstanceDigest.slice('sha256:'.length)}`
    const idempotencyDigest = await canonicalDigest({
      canonicalContentDigest: release.canonicalContentDigest,
      installationInstanceId,
      pluginId,
      releaseId: release.releaseId,
      requestedHarness,
      userId,
      workspaceId,
    })
    assertScopeIsCurrent(scope)
    const response = await apiClient().requestMarketplaceInstall(workspaceId, {
      pluginId,
      releaseId: release.releaseId,
      canonicalContentDigest: release.canonicalContentDigest,
      requestedHarness,
      installationInstanceId,
      workspaceIdentity: { userId, workspaceId },
      idempotencyKey: `marketplace:${idempotencyDigest.slice('sha256:'.length)}`,
    })
    assertScopeIsCurrent(scope)
    if (!cache)
      throw new MarketplaceCatalogError('unavailable', 'The plugin catalog is unavailable')
    const installations = cache.installations.filter((candidate) => candidate.pluginId !== pluginId)
    cache = {
      ...cache,
      installations: [
        ...installations,
        {
          pluginId,
          releaseId: response.releaseId,
          canonicalContentDigest: response.canonicalContentDigest,
          ...(response.installationId ? { installationId: response.installationId } : {}),
          ...(response.installationInstanceId
            ? { installationInstanceId: response.installationInstanceId }
            : {}),
          ...(response.packageDigest ? { packageDigest: response.packageDigest } : {}),
          state: installationResponseState(response),
        },
      ],
    }
    // Same omission as the stale-cache read: a post-install refresh dropped the
    // brand marks it had just been displaying.
    return mapRegistryCatalog(cache.catalog, cache.installations, cache.brandMarks)
  }

  const requestUninstall = async (pluginId: string): Promise<readonly WorkspacePlugin[]> => {
    const scope = currentScope()
    const { userId, workspaceId } = scope
    if (!workspaceId || !userId) {
      state = 'unavailable'
      throw new MarketplaceCatalogError(
        'unavailable',
        'A workspace and user identity are required to uninstall a plugin'
      )
    }
    if (!cache) await refresh(scope)
    assertScopeIsCurrent(scope)
    if (!cache)
      throw new MarketplaceCatalogError('unavailable', 'The plugin catalog is unavailable')
    const installation = cache.installations.find(
      (candidate) => candidate.pluginId === pluginId && candidate.installationId
    )
    if (!installation?.installationId)
      throw new MarketplaceCatalogError(
        'unavailable',
        'This plugin has no Control Plane installation to uninstall'
      )
    const response = await apiClient().uninstallMarketplaceInstallation(
      workspaceId,
      installation.installationId
    )
    assertScopeIsCurrent(scope)
    if (
      response.installation.installationId !== installation.installationId ||
      response.installation.state !== 'uninstalled'
    ) {
      throw new MarketplaceCatalogError(
        'verification-failure',
        'Control Plane returned a mismatched uninstall result'
      )
    }
    // Uninstalled installations never return in the catalog, so dropping the
    // entry matches what the next refresh will report.
    cache = {
      ...cache,
      installations: cache.installations.filter(
        (candidate) => candidate.installationId !== installation.installationId
      ),
    }
    return mapRegistryCatalog(cache.catalog, cache.installations, cache.brandMarks)
  }

  return {
    cacheIdentity: () => pluginCacheIdentity(options.getWorkspaceId(), options.getUserId()),
    getState: () => {
      currentScope()
      return state
    },
    list,
    requestInstall,
    requestUninstall,
  }
}

/**
 * Whether a list shows this plugin: it can be added, or this workspace has asked for or installed
 * it. One that can't be added comes back by itself once its status says it can.
 */
export const isListedPlugin = (plugin: Pick<WorkspacePlugin, 'installationStatus'>): boolean =>
  plugin.installationStatus !== 'unavailable'

const isAppSurface = (plugin: WorkspacePlugin): boolean => plugin.surfaces.includes('app')

/**
 * The lowercase text a plugin is matched against, computed once per plugin
 * object.
 *
 * `filterWorkspacePlugins` runs on every keystroke of the App Library search, and
 * the previous shape built a nine-field template string and lowercased it for
 * every plugin on every call. The catalog is hundreds to thousands of plugins,
 * so that was the dominant cost of typing a query. Keyed by identity, so a
 * plugin whose text never changes is stringified once for the session.
 */
const searchHaystacks = new WeakMap<WorkspacePlugin, string>()

function searchHaystack(plugin: WorkspacePlugin): string {
  const cached = searchHaystacks.get(plugin)
  if (cached !== undefined) return cached
  const haystack = `${plugin.name} ${plugin.description} ${plugin.publisher} ${plugin.kind} ${
    plugin.category
  } ${plugin.capabilities.join(' ')} ${plugin.surfaces.join(' ')} ${
    plugin.keywords?.join(' ') ?? ''
  }`.toLocaleLowerCase()
  searchHaystacks.set(plugin, haystack)
  return haystack
}

export function filterWorkspacePlugins(
  plugins: readonly WorkspacePlugin[],
  tab: 'marketplace' | 'yours',
  query: string,
  filter: WorkspacePluginFilter = defaultPluginFilter
): WorkspacePlugin[] {
  const needle = query.trim().toLocaleLowerCase()
  return plugins.filter(
    (plugin) =>
      isListedPlugin(plugin) &&
      (tab === 'marketplace' || plugin.installed) &&
      (filter.type === 'all' ||
        (filter.type === 'apps' && isAppSurface(plugin)) ||
        (filter.type === 'connectors' && plugin.kind === 'connector') ||
        (filter.type === 'skills' && plugin.kind === 'skill')) &&
      (filter.ownership === 'all' || plugin.ownership === filter.ownership) &&
      (needle.length === 0 || searchHaystack(plugin).includes(needle))
  )
}

export function groupWorkspacePlugins(plugins: readonly WorkspacePlugin[]) {
  const preferred = new Map<string, number>(
    workspacePluginCategoryOrder.map((category, index) => [category, index])
  )
  // One pass into buckets, rather than a `filter` per category: the previous
  // shape was O(categories x plugins) and this runs for the App Library rail's
  // counts on every catalog change.
  const buckets = new Map<string, WorkspacePlugin[]>()
  for (const plugin of plugins) {
    const bucket = buckets.get(plugin.category)
    if (bucket) bucket.push(plugin)
    else buckets.set(plugin.category, [plugin])
  }
  return [...buckets.keys()]
    .toSorted(
      (left, right) =>
        (preferred.get(left) ?? Number.MAX_SAFE_INTEGER) -
          (preferred.get(right) ?? Number.MAX_SAFE_INTEGER) || left.localeCompare(right)
    )
    .map((category) => ({ category, plugins: buckets.get(category)! }))
}

export function getPopularWorkspacePlugins(plugins: readonly WorkspacePlugin[]) {
  // Publishers rename and re-source products (openai-official entries now ship
  // as claude-official and cursor-official), so popular picks by the catalog's
  // source-independent product key and never by a source-qualified id.
  const popular = new Set<string>(popularWorkspaceProductKeys)
  const byKey = new Map(
    plugins
      .filter(
        (plugin): plugin is WorkspacePlugin & { productGroupingKey: string } =>
          plugin.productGroupingKey !== undefined && popular.has(plugin.productGroupingKey)
      )
      .map((plugin) => [plugin.productGroupingKey, plugin])
  )
  return popularWorkspaceProductKeys.flatMap((key) => {
    const plugin = byKey.get(key)
    return plugin ? [plugin] : []
  })
}

export { categoryLabel }
export type { WorkspacePluginDefinition }
