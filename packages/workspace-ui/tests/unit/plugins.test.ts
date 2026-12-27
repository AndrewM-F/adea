import { describe, expect, setSystemTime, test } from 'bun:test'
import { catalogFromIndex } from '../../src/marketplace-catalog'

import type { AgentHqApiClient } from '@adea-ai/api-client'

import {
  canonicalDigest,
  canonicalJson,
  compiledBrandMarks,
  loadBrowsingCatalog,
  loadPublicBrowsingCatalog,
  loadRegistryArtifacts,
  MarketplaceCatalogError,
  mapRegistryCatalog,
  navigationCatalogIndexUrl,
  verifyRegistryArtifacts,
} from '../../src/marketplace-catalog'
import {
  createRegistryPluginsProvider,
  defaultPluginFilter,
  filterWorkspacePlugins,
  getPopularWorkspacePlugins,
  groupWorkspacePlugins,
  popularWorkspaceProductKeys,
  workspacePluginCategoryOrder,
} from '../../src/plugins'
import type { RegistryArtifactBundle, RegistryCatalog } from '../../src/marketplace-catalog'

const refusingProvider = (status: number) =>
  createRegistryPluginsProvider({
    client: marketplaceClient({ catalog: () => new Response('', { status }) }),
    getWorkspaceId: () => 'local-workspace',
    getUserId: () => null,
  })

function pagedInstallation(n: number) {
  return {
    canonicalContentDigest: `sha256:${'a'.repeat(64)}`,
    installationId: `ins_${n}`,
    pluginId: `plugin:test:p${n}`,
    releaseId: `release:${'b'.repeat(64)}`,
    state: 'installed' as const,
  }
}

type MarketplaceRoute = (
  body: Record<string, unknown>,
  headers: Headers
) => unknown | Promise<unknown>

/**
 * A client whose marketplace reads answer from `routes`; the reads go over `syncTransport`. A route
 * answer that is a Response is sent as it is, anything else as JSON. Installations default to none.
 */
function marketplaceClient(
  routes: Readonly<{ catalog: MarketplaceRoute; installations?: MarketplaceRoute }>,
  methods: Readonly<Record<string, unknown>> = {}
): AgentHqApiClient {
  const answer = async (route: MarketplaceRoute, init: RequestInit | undefined) => {
    const value = await route(JSON.parse(String(init?.body)), new Headers(init?.headers))
    return value instanceof Response ? value : Response.json(value)
  }
  return {
    ...methods,
    syncTransport: () => ({
      authHeaders: () => ({}),
      baseUrl: '/api',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/marketplace/catalog') return answer(routes.catalog, init)
        if (url === '/api/marketplace/installations/list')
          return answer(routes.installations ?? (() => ({ installations: [] })), init)
        return new Response(null, { status: 404 })
      }) as typeof fetch,
    }),
  } as unknown as AgentHqApiClient
}

async function waitFor(condition: () => boolean) {
  for (let tries = 0; !condition(); tries += 1) {
    if (tries > 200) throw new Error('condition not met')
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

async function fixtureArtifacts(options: { agentPlugins?: Record<string, string> } = {}): Promise<{
  artifacts: RegistryArtifactBundle
  catalog: RegistryCatalog
}> {
  const release = {
    capabilities: [
      {
        metadata: {},
        name: 'Read mail',
        paths: ['gmail.search'],
        securityImpact: 'low',
        type: 'connector',
      },
    ],
    canonicalContentDigest: `sha256:${'b'.repeat(64)}`,
    contentResolution: 'complete' as const,
    releaseId: `release:${'c'.repeat(64)}`,
    releaseMetadata: { publishedAt: '2026-08-31T00:00:00.000Z' },
    requiredConnectors: ['gmail'],
    requiredCredentials: ['google.oauth'],
    resolvedCommitSha: 'a'.repeat(40),
    ...(options.agentPlugins ? { agentPlugins: options.agentPlugins } : {}),
  }
  const plugin = {
    authors: ['OpenAI'],
    availableReleases: [release],
    capabilitySummary: { connector: 1 },
    categories: ['productivity'],
    currentReleaseId: release.releaseId,
    description: 'Search mail.',
    displayName: 'Gmail',
    harnessCompatibility: { codex: 'supported' },
    homepage: 'https://example.com/gmail',
    icons: ['https://example.com/gmail.svg'],
    keywords: ['mail', 'schedule'],
    license: { name: 'Apache-2.0' },
    pluginId: 'plugin:openai-official:gmail',
    productGroupingKey: 'gmail',
    provenance: {
      repositoryUrl: 'https://github.com/openai/plugins',
      resolvedCommitSha: 'a'.repeat(40),
    },
    securityClassification: { level: 'standard' },
    sourceId: 'openai-official',
  }
  const body = {
    generatedAt: '2026-08-31T00:00:00.000Z',
    plugins: [plugin],
    schemaVersion: 1 as const,
    sources: [{ sourceId: 'openai-official' }],
  }
  const catalogId = `catalog:${(await canonicalDigest(body)).slice('sha256:'.length)}`
  const catalog = { ...body, catalogId }
  const catalogText = JSON.stringify(catalog)
  const summaryText = JSON.stringify({
    catalogId,
    generatedAt: body.generatedAt,
    pluginCount: 1,
    schemaVersion: 1,
  })
  const categoriesText = JSON.stringify({
    categories: ['productivity'],
    catalogId,
    schemaVersion: 1,
  })
  const compatibilityText = JSON.stringify({ catalogId, plugins: [], schemaVersion: 1 })
  const lockText = JSON.stringify({ catalogId, schemaVersion: 1, sources: [] })
  const files = {
    'catalog-summary.v1.json': summaryText,
    'catalog.v1.json': catalogText,
    'categories.v1.json': categoriesText,
    'compatibility.v1.json': compatibilityText,
    'sources.lock.json': lockText,
  }
  const integrityFiles: Record<string, string> = {}
  for (const [name, text] of Object.entries(files))
    integrityFiles[name] = await canonicalDigest(text)
  const integrityText = JSON.stringify({ catalogId, files: integrityFiles, schemaVersion: 1 })
  return {
    artifacts: {
      'catalog-summary.v1.json': summaryText,
      'catalog.v1.json': catalogText,
      'categories.v1.json': categoriesText,
      'compatibility.v1.json': compatibilityText,
      'integrity.json': integrityText,
      'sources.lock.json': lockText,
    },
    catalog,
  }
}

function installInMemoryStorage(): { restore: () => void } {
  const values = new Map<string, string>()
  const previous = (globalThis as { window?: unknown }).window
  ;(globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      removeItem: (key: string) => void values.delete(key),
      setItem: (key: string, value: string) => void values.set(key, value),
    },
  }
  return {
    restore: () => {
      ;(globalThis as { window?: unknown }).window = previous
    },
  }
}

describe('registry marketplace catalog', () => {
  test('replicates canonical JSON and verifies every catalog artifact', async () => {
    expect(canonicalJson({ z: 1, a: [2, { b: true, a: null }] })).toBe(
      '{"a":[2,{"a":null,"b":true}],"z":1}'
    )
    const fixture = await fixtureArtifacts()
    const verified = await verifyRegistryArtifacts(fixture.artifacts)
    expect(verified.catalog.catalogId).toBe(fixture.catalog.catalogId)
    expect(verified.releaseId).toBe(fixture.catalog.catalogId)
  })

  test('rejects a tampered artifact', async () => {
    const fixture = await fixtureArtifacts()
    await expect(
      verifyRegistryArtifacts({
        ...fixture.artifacts,
        'catalog.v1.json': `${fixture.artifacts['catalog.v1.json']}\n`,
      })
    ).rejects.toThrow('digest mismatch')
  })

  test('accepts a release that also publishes consumer shards and brand marks', async () => {
    const fixture = await fixtureArtifacts()
    const catalogId = fixture.catalog.catalogId
    const extra = {
      'catalog-index.v1.json': JSON.stringify({ catalogId, products: {}, schemaVersion: 1 }),
      'icon-0123456789abcdef0123456789abcdef.png': 'binary',
    }
    const declared: Record<string, string> = {}
    for (const name of [
      'catalog.v1.json',
      'catalog-summary.v1.json',
      'categories.v1.json',
      'compatibility.v1.json',
      'sources.lock.json',
    ])
      declared[name] = (
        JSON.parse(fixture.artifacts['integrity.json']) as { files: Record<string, string> }
      ).files[name]!
    declared['catalog-index.v1.json'] = await canonicalDigest(extra['catalog-index.v1.json'])
    declared['shelf-productivity.v1.json'] = await canonicalDigest(
      extra['shelf-productivity.v1.json']
    )
    declared['icon-0123456789abcdef0123456789abcdef.png'] = await canonicalDigest(
      extra['icon-0123456789abcdef0123456789abcdef.png']
    )
    const verified = await verifyRegistryArtifacts({
      ...fixture.artifacts,
      ...extra,
      'integrity.json': JSON.stringify({
        assets: [],
        catalogId,
        files: declared,
        schemaVersion: 1,
      }),
    })
    expect(verified.catalog.catalogId).toBe(catalogId)
  })

  test('rejects a manifest that omits a required artifact', async () => {
    const fixture = await fixtureArtifacts()
    const integrity = JSON.parse(fixture.artifacts['integrity.json']) as {
      files: Record<string, string>
    }
    const files = { ...integrity.files }
    delete files['categories.v1.json']
    await expect(
      verifyRegistryArtifacts({
        ...fixture.artifacts,
        'integrity.json': JSON.stringify({
          catalogId: fixture.catalog.catalogId,
          files,
          schemaVersion: 1,
        }),
      })
    ).rejects.toThrow('integrity metadata is invalid')
  })

  test('maps source-qualified plugin IDs and preserves registry release metadata', async () => {
    const fixture = await fixtureArtifacts()
    const [plugin] = mapRegistryCatalog(fixture.catalog, [])
    expect(plugin).toMatchObject({
      canonicalContentDigest: `sha256:${'b'.repeat(64)}`,
      id: 'plugin:openai-official:gmail',
      pluginId: 'plugin:openai-official:gmail',
      releaseId: `release:${'c'.repeat(64)}`,
      sourceId: 'openai-official',
      sourceRevision: 'a'.repeat(40),
    })
    expect(plugin.icons).toEqual(['https://example.com/gmail.svg'])
    expect(plugin.requiredConnectors).toEqual(['gmail'])
    expect(plugin.requiredCredentials).toEqual(['google.oauth'])
  })

  test('surfaces canonical Agent Plugins package status without treating it as approval', async () => {
    const fixture = await fixtureArtifacts()
    const release = fixture.catalog.plugins[0]!.availableReleases[0]!
    const catalog = {
      ...fixture.catalog,
      plugins: [
        {
          ...fixture.catalog.plugins[0]!,
          availableReleases: [
            {
              ...release,
              releaseMetadata: {
                ...release.releaseMetadata,
                agentPlugins: {
                  packageDigest: `sha256:${'d'.repeat(64)}`,
                  status: 'partial',
                },
              },
            },
          ],
        },
      ],
    }
    const [plugin] = mapRegistryCatalog(catalog, [])
    expect(plugin).toMatchObject({
      agentPluginsStatus: 'partial',
      installationPolicy: 'not-available',
      installationStatus: 'unavailable',
      packageDigest: `sha256:${'d'.repeat(64)}`,
    })
  })

  test('a plugin installed from an earlier release keeps its place while it cannot be added', async () => {
    const fixture = await fixtureArtifacts({
      agentPlugins: { packageDigest: `sha256:${'d'.repeat(64)}`, status: 'portable' },
    })
    const [blocked] = mapRegistryCatalog(fixture.catalog, [])
    expect(filterWorkspacePlugins([blocked!], 'marketplace', '')).toEqual([])
    expect(filterWorkspacePlugins([blocked!], 'marketplace', blocked!.name)).toEqual([])
    const [kept] = mapRegistryCatalog(fixture.catalog, [
      {
        canonicalContentDigest: `sha256:${'e'.repeat(64)}`,
        installationId: 'installation-1',
        pluginId: blocked!.id,
        releaseId: `release:${'e'.repeat(64)}`,
        state: 'installed',
      },
    ])
    expect(kept).toMatchObject({ installed: true, installationId: 'installation-1' })
    expect(filterWorkspacePlugins([kept!], 'marketplace', '')).toEqual([kept!])
    expect(filterWorkspacePlugins([kept!], 'yours', '')).toEqual([kept!])
  })

  test('loads the registry through the provider and submits the exact release request', async () => {
    const fixture = await fixtureArtifacts()
    const requests: unknown[] = []
    const client = marketplaceClient(
      {
        catalog: () => ({
          artifacts: fixture.artifacts,
          catalogId: fixture.catalog.catalogId,
          releaseId: fixture.catalog.catalogId,
          state: 'ready' as const,
        }),
      },
      {
        requestMarketplaceInstall: async (_workspaceId: string, input: unknown) => {
          requests.push(input)
          return {
            canonicalContentDigest: `sha256:${'b'.repeat(64)}`,
            installationId: 'installation-1',
            message: 'pending authorization',
            releaseId: `release:${'c'.repeat(64)}`,
            state: 'pending-authorization' as const,
          }
        },
      }
    )
    const provider = createRegistryPluginsProvider({
      client,
      getWorkspaceId: () => 'workspace-1',
      getUserId: () => 'user-1',
      requestedHarness: 'codex',
    })
    const plugins = await provider.list()
    expect(filterWorkspacePlugins(plugins, 'yours', '')).toEqual([])
    const after = await provider.requestInstall('plugin:openai-official:gmail')
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      canonicalContentDigest: `sha256:${'b'.repeat(64)}`,
      pluginId: 'plugin:openai-official:gmail',
      releaseId: `release:${'c'.repeat(64)}`,
      requestedHarness: 'codex',
      installationInstanceId: expect.stringMatching(/^marketplace:[a-f0-9]{64}$/u),
      workspaceIdentity: { userId: 'user-1', workspaceId: 'workspace-1' },
    })
    expect((requests[0] as { idempotencyKey: string }).idempotencyKey).toMatch(
      /^marketplace:[a-f0-9]{64}$/u
    )
    expect(after[0]?.installationStatus).toBe('pending-authorization')
    expect(filterWorkspacePlugins(after, 'yours', '').map(({ id }) => id)).toEqual([])
  })

  test('a release with Agent Plugins components fails closed without asking for an install plan', async () => {
    // Control Plane never served an install plan to the cloud; the request only ever failed.
    const fixture = await fixtureArtifacts({
      agentPlugins: { packageDigest: `sha256:${'d'.repeat(64)}`, status: 'portable' },
    })
    const calls: string[] = []
    const client = marketplaceClient(
      {
        catalog: () => ({
          artifacts: fixture.artifacts,
          catalogId: fixture.catalog.catalogId,
          releaseId: fixture.catalog.catalogId,
          state: 'ready' as const,
        }),
      },
      {
        requestMarketplaceInstallPlan: async () => {
          calls.push('install-plan')
          throw new Error('404')
        },
        requestMarketplaceInstall: async () => {
          calls.push('install')
          throw new Error('not reached')
        },
      }
    )
    const provider = createRegistryPluginsProvider({
      client,
      getWorkspaceId: () => 'workspace-1',
      getUserId: () => 'user-1',
      requestedHarness: 'codex',
    })
    const [listed] = await provider.list()
    // The list says so before anyone presses Add.
    expect(listed!.installationStatus).toBe('unavailable')
    const refused = await provider.requestInstall('plugin:openai-official:gmail').catch((e) => e)
    expect(refused).toBeInstanceOf(MarketplaceCatalogError)
    expect((refused as MarketplaceCatalogError).state).toBe('unavailable')
    expect(calls).toEqual([])
  })

  test('uninstalls the workspace installation through the Control Plane handle', async () => {
    const fixture = await fixtureArtifacts()
    const [mapped] = mapRegistryCatalog(fixture.catalog, [])
    const installation = {
      canonicalContentDigest: mapped!.canonicalContentDigest!,
      installationId: 'ins_0123456789abcdef0123456789',
      pluginId: mapped!.id,
      releaseId: mapped!.releaseId!,
      state: 'installed' as const,
      ...(mapped!.packageDigest ? { packageDigest: mapped!.packageDigest } : {}),
    }
    const uninstalls: [string, string][] = []
    let reported: string = installation.installationId
    const client = marketplaceClient(
      {
        catalog: () => ({
          artifacts: fixture.artifacts,
          catalogId: fixture.catalog.catalogId,
          releaseId: fixture.catalog.catalogId,
          state: 'ready' as const,
        }),
        installations: () => ({ installations: [installation] }),
      },
      {
        uninstallMarketplaceInstallation: async (workspaceId: string, installationId: string) => {
          uninstalls.push([workspaceId, installationId])
          return {
            installation: { ...installation, installationId: reported, state: 'uninstalled' },
            replayed: false,
          }
        },
      }
    )
    const provider = createRegistryPluginsProvider({
      client,
      getWorkspaceId: () => 'workspace-1',
      getUserId: () => 'user-1',
    })
    const before = await provider.list()
    expect(before[0]).toMatchObject({
      installationId: installation.installationId,
      installed: true,
    })

    // A mismatched result is refused and the installation stays listed.
    reported = 'ins_somethingelse'
    await expect(provider.requestUninstall!(installation.pluginId)).rejects.toMatchObject({
      state: 'verification-failure',
    })

    reported = installation.installationId
    const after = await provider.requestUninstall!(installation.pluginId)
    expect(uninstalls).toEqual([
      ['workspace-1', installation.installationId],
      ['workspace-1', installation.installationId],
    ])
    expect(after[0]?.installed).toBeFalse()
    expect(after[0]?.installationId).toBeUndefined()
    expect(filterWorkspacePlugins(after, 'yours', '')).toEqual([])

    // Nothing left to uninstall.
    await expect(provider.requestUninstall!(installation.pluginId)).rejects.toMatchObject({
      state: 'unavailable',
    })
  })

  test('same-workspace principal changes reject late catalog reads and keep installation caches separate', async () => {
    const fixture = await fixtureArtifacts()
    const [mapped] = mapRegistryCatalog(fixture.catalog, [])
    const installation = (installationId: string) => ({
      canonicalContentDigest: mapped!.canonicalContentDigest!,
      installationId,
      pluginId: mapped!.id,
      releaseId: mapped!.releaseId!,
      state: 'installed' as const,
    })
    const storage = installInMemoryStorage()
    let principal = 'user-a'
    const reads: Array<ReturnType<typeof deferred<{ principal: string }>>> = []
    const client = marketplaceClient({
      catalog: () => ({
        artifacts: fixture.artifacts,
        catalogId: fixture.catalog.catalogId,
        releaseId: fixture.catalog.catalogId,
        state: 'ready' as const,
      }),
      installations: async () => {
        const pending = deferred<{ principal: string }>()
        reads.push(pending)
        const scope = await pending.promise
        return {
          installations: [installation(scope.principal === 'user-a' ? 'install-a' : 'install-b')],
        }
      },
    })
    const provider = createRegistryPluginsProvider({
      client,
      getWorkspaceId: () => 'workspace-1',
      getUserId: () => principal,
    })

    try {
      const userAList = provider.list()
      await waitFor(() => reads.length === 1)
      principal = 'user-b'
      const userBList = provider.list()
      await waitFor(() => reads.length === 2)

      reads[1]!.resolve({ principal: 'user-b' })
      const userBPlugins = await userBList
      expect(userBPlugins[0]).toMatchObject({ installed: true, installationId: 'install-b' })

      reads[0]!.resolve({ principal: 'user-a' })
      await expect(userAList).rejects.toThrow('workspace identity changed')

      // A new provider for the same workspace/principal reads the B snapshot;
      // the late A response did not replace it in memory or persistent storage.
      const cachedProvider = createRegistryPluginsProvider({
        client,
        getWorkspaceId: () => 'workspace-1',
        getUserId: () => 'user-b',
      })
      const cachedBPlugins = await cachedProvider.list()
      expect(cachedBPlugins[0]).toMatchObject({ installed: true, installationId: 'install-b' })
    } finally {
      storage.restore()
    }
  })

  test('follows the installation cursor until the Control Plane reports no next page', async () => {
    // The Control Plane lists at most 100 installations per read; a workspace
    // with more must page or the App Library loses the rest.
    const fixture = await fixtureArtifacts()
    const installation = pagedInstallation
    const pages: Record<string, { installations: unknown[]; next?: string }> = {
      first: { installations: [installation(1), installation(2)], next: 'cur_cGFnZTI' },
      cur_cGFnZTI: { installations: [installation(3), installation(4)], next: 'cur_cGFnZTM' },
      cur_cGFnZTM: { installations: [installation(5)] },
    }
    const catalogReads: unknown[] = []
    const calls: unknown[] = []
    const client = marketplaceClient({
      catalog: (body) => {
        catalogReads.push(body)
        return {
          artifacts: fixture.artifacts,
          catalogId: fixture.catalog.catalogId,
          releaseId: fixture.catalog.catalogId,
          state: 'ready' as const,
        }
      },
      installations: (body) => {
        calls.push(body)
        const { installations, next } = pages[(body.cursor as string | undefined) ?? 'first']!
        return {
          installations,
          installationsPage: next === undefined ? {} : { nextCursor: next },
        }
      },
    })

    const loaded = await loadRegistryArtifacts(client, 'workspace-1')

    expect(loaded.installations.map((entry) => entry.installationId)).toEqual([
      'ins_1',
      'ins_2',
      'ins_3',
      'ins_4',
      'ins_5',
    ])
    // The catalog is read once; every installations page has its own read.
    expect(catalogReads).toEqual([{ workspaceId: 'workspace-1' }])
    expect(calls).toEqual([
      { workspaceId: 'workspace-1' },
      { cursor: 'cur_cGFnZTI', workspaceId: 'workspace-1' },
      { cursor: 'cur_cGFnZTM', workspaceId: 'workspace-1' },
    ])
  })

  test('pages installations on the catalog read while installations/list is missing', async () => {
    // A Control Plane on contract 4 before installations/list answers it 404.
    const fixture = await fixtureArtifacts()
    const calls: unknown[] = []
    const client = marketplaceClient({
      catalog: (body) => {
        calls.push(body)
        const later = body.cursor === 'cur_cGFnZTI'
        return {
          artifacts: { ...fixture.artifacts, 'catalog-latest.v1.json': '{}' },
          catalogId: fixture.catalog.catalogId,
          installations: later ? [pagedInstallation(2)] : [pagedInstallation(1)],
          installationsPage: later ? {} : { nextCursor: 'cur_cGFnZTI' },
          releaseId: fixture.catalog.catalogId,
          state: 'ready' as const,
        }
      },
      installations: () => Response.json({ code: 'MARKETPLACE_REQUEST_REJECTED' }, { status: 404 }),
    })

    const loaded = await loadRegistryArtifacts(client, 'workspace-1')

    expect(loaded.installations.map((entry) => entry.installationId)).toEqual(['ins_1', 'ins_2'])
    expect(calls).toEqual([
      { workspaceId: 'workspace-1' },
      { cursor: 'cur_cGFnZTI', workspaceId: 'workspace-1' },
    ])
    // The latest pointer that contract 4 still sends is neither verified nor kept.
    expect(Object.keys(loaded.artifacts)).not.toContain('catalog-latest.v1.json')
  })

  test('fails closed when the installation cursor repeats instead of truncating', async () => {
    const fixture = await fixtureArtifacts()
    let reads = 0
    const client = marketplaceClient({
      catalog: () => ({
        artifacts: fixture.artifacts,
        catalogId: fixture.catalog.catalogId,
        releaseId: fixture.catalog.catalogId,
        state: 'ready' as const,
      }),
      installations: () => {
        reads += 1
        return { installations: [], installationsPage: { nextCursor: 'cur_c3R1Y2s' } }
      },
    })

    await expect(loadRegistryArtifacts(client, 'workspace-1')).rejects.toMatchObject({
      state: 'unavailable',
    })
    expect(reads).toBe(2)
  })

  test('browses the published catalog when the hosted read refuses a device-local workspace', async () => {
    const storage = installInMemoryStorage()
    const previousFetch = globalThis.fetch
    const catalogId = `catalog:${'a'.repeat(64)}`
    const index = JSON.stringify({
      catalogId,
      products: {
        github: {
          name: 'GitHub',
          description: 'Repositories and pull requests.',
          category: 'developer-tools',
          release: { releaseId: 'rel_1', version: '1.0.0' },
        },
      },
    })
    try {
      const requested: string[] = []
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = decodeURIComponent(String(input))
        requested.push(url)
        if (url.includes('generated/integrity.json'))
          return new Response(
            JSON.stringify({
              catalogId,
              files: { 'catalog-index.v1.json': await canonicalDigest(index) },
            })
          )
        if (url.includes(`catalogs/${'a'.repeat(64)}/catalog-index.v1.json`))
          return new Response(index)
        return new Response('', { status: 404 })
      }) as unknown as typeof fetch
      const provider = refusingProvider(403)
      const plugins = await provider.list()
      expect(provider.getState?.()).toBe('ready')
      expect(plugins.length).toBe(catalogFromIndex(index)!.plugins.length)
      expect(requested.every((url) => url.startsWith('https://gitlab.com/api/v4/'))).toBe(true)

      // A workspace this computer serves is never named to Adea, which has no record of it.
      storage.restore()
      const local = installInMemoryStorage()
      let hosted = 0
      const signedOut = createRegistryPluginsProvider({
        client: marketplaceClient(
          { catalog: () => new Response('', { status: ++hosted && 502 }) },
          { hasLocalAgent: () => true }
        ),
        getWorkspaceId: () => 'local-workspace',
        getUserId: () => null,
      })
      try {
        expect((await signedOut.list()).length).toBe(plugins.length)
        // The saved catalog shows at once the next time, still without asking Adea.
        expect((await signedOut.list()).length).toBe(plugins.length)
        expect(signedOut.getState?.()).toBe('ready')
        expect(hosted).toBe(0)
      } finally {
        local.restore()
      }

      // An outage is not a refusal: it still reports the catalog unavailable.
      const again = installInMemoryStorage()
      try {
        await expect(refusingProvider(503).list()).rejects.toThrow()
      } finally {
        again.restore()
      }
    } finally {
      globalThis.fetch = previousFetch
      storage.restore()
    }
  })

  test('names the verified catalog on later reads and keeps it while it is current', async () => {
    // A catalog release is immutable, so once one is verified the next read
    // names it: the answer carries no artifacts (or is a 304), and only the
    // installations are read again.
    const fixture = await fixtureArtifacts()
    const catalogId = fixture.catalog.catalogId
    const storage = installInMemoryStorage()
    try {
      const catalogReads: Array<{ body: Record<string, unknown>; etag: string | null }> = []
      let installationReads = 0
      let answer: 'full' | 'known' | 'not-modified' | 'other' = 'full'
      const client = marketplaceClient({
        catalog: (body, headers) => {
          catalogReads.push({ body, etag: headers.get('if-none-match') })
          if (answer === 'not-modified')
            return new Response(null, { headers: { etag: 'W/"known"' }, status: 304 })
          if (answer === 'known')
            return Response.json(
              { catalogId, releaseId: catalogId, state: 'stale' },
              { headers: { etag: 'W/"known"' } }
            )
          if (answer === 'other')
            return { catalogId: `catalog:${'9'.repeat(64)}`, releaseId: catalogId, state: 'ready' }
          return Response.json(
            { artifacts: fixture.artifacts, catalogId, releaseId: catalogId, state: 'ready' },
            { headers: { etag: 'W/"full"' } }
          )
        },
        installations: () => {
          installationReads += 1
          return { installations: installationReads > 1 ? [pagedInstallation(1)] : [] }
        },
      })

      const first = await loadRegistryArtifacts(client, 'workspace-1')
      expect(first.etag).toBe('W/"full"')
      expect(catalogReads[0]).toEqual({ body: { workspaceId: 'workspace-1' }, etag: null })

      answer = 'known'
      const known = await loadRegistryArtifacts(client, 'workspace-1', first)
      expect(catalogReads[1]).toEqual({
        body: { knownCatalogId: catalogId, workspaceId: 'workspace-1' },
        etag: 'W/"full"',
      })
      expect(known.catalog).toBe(first.catalog)
      expect(known.state).toBe('stale')
      expect(known.etag).toBe('W/"known"')
      expect(known.installations.map((entry) => entry.installationId)).toEqual(['ins_1'])

      answer = 'not-modified'
      const unchanged = await loadRegistryArtifacts(client, 'workspace-1', known)
      expect(catalogReads[2]?.etag).toBe('W/"known"')
      expect(unchanged.catalog).toBe(first.catalog)
      expect(installationReads).toBe(3)

      // An answer without artifacts for a catalog it did not name is refused.
      answer = 'other'
      await expect(loadRegistryArtifacts(client, 'workspace-1', first)).rejects.toMatchObject({
        state: 'verification-failure',
      })

      // The provider names the catalog it holds once its cache is due a refresh.
      answer = 'full'
      const provider = createRegistryPluginsProvider({
        client,
        getWorkspaceId: () => 'workspace-1',
        getUserId: () => 'user-1',
      })
      await provider.list()
      const before = catalogReads.length
      answer = 'known'
      setSystemTime(new Date(Date.now() + 16 * 60 * 1000))
      await provider.list()
      await waitFor(() => catalogReads.length === before + 1)
      expect(catalogReads.at(-1)?.body.knownCatalogId).toBe(catalogId)
    } finally {
      storage.restore()
      setSystemTime()
    }
  })

  test('keeps Popular first and retains grouped previews for dynamic catalog categories', async () => {
    const fixture = await fixtureArtifacts()
    const plugins = mapRegistryCatalog(fixture.catalog, [])
    // Popular picks by the source-independent product key: the fixture's
    // gmail entry ships from openai-official while the live catalog sources
    // the same product from cursor-official and claude-official.
    expect(
      getPopularWorkspacePlugins(plugins).map(({ productGroupingKey }) => productGroupingKey)
    ).toEqual(['gmail'])
    expect(popularWorkspaceProductKeys[0]).toBe('gmail')
    expect(groupWorkspacePlugins(plugins).map(({ category }) => category)).toEqual(['Productivity'])
    expect(workspacePluginCategoryOrder).toContain('Productivity')
    expect(
      filterWorkspacePlugins(plugins, 'marketplace', 'schedule', {
        ...defaultPluginFilter,
      }).map(({ id }) => id)
    ).toEqual(['plugin:openai-official:gmail'])
  })
})

describe('compiled brand marks', () => {
  test('reads the marks the marketplace compiled', () => {
    const marks = compiledBrandMarks(
      JSON.stringify({
        brandMarks: {
          gmail:
            'https://gitlab.com/adea-ai/ade/plugins/-/raw/catalog-assets/icon-0123456789abcdef0123456789abcdef.png',
          notion: 'http://insecure/icon.png',
          slack: 'https://cdn.example/catalog/abc/icon-1.png',
        },
        catalogId: 'catalog:abc',
        schemaVersion: 1,
      })
    )
    expect(marks.get('gmail')).toBe(
      'https://gitlab.com/adea-ai/ade/plugins/-/raw/main/catalog-assets/icon-0123456789abcdef0123456789abcdef.png'
    )
    expect(marks.has('notion')).toBe(false)
    // A mark anywhere but the mirror is dropped, whatever the catalog says.
    expect(marks.has('slack')).toBe(false)
    expect(marks.size).toBe(1)
  })

  test('ignores navigation without usable marks', () => {
    expect(compiledBrandMarks(undefined).size).toBe(0)
    expect(compiledBrandMarks('not json').size).toBe(0)
    expect(compiledBrandMarks(JSON.stringify({ brandMarks: 'nope' })).size).toBe(0)
    expect(compiledBrandMarks(JSON.stringify({ categories: [] })).size).toBe(0)
  })

  test('a card shows only the compiled mark, never a vendor or favicon-service URL', async () => {
    const fixture = await fixtureArtifacts()
    const [plain] = mapRegistryCatalog(fixture.catalog, [])
    // The plugin declares its own icon on example.com; loading it would tell that host who
    // browses the catalog, so the card draws initials instead.
    expect(plain?.icons).toEqual(['https://example.com/gmail.svg'])
    expect(plain?.iconUrl).toBeUndefined()
    const key = fixture.catalog.plugins[0]!.productGroupingKey
    const [marked] = mapRegistryCatalog(
      fixture.catalog,
      [],
      new Map([
        [
          key,
          'https://gitlab.com/adea-ai/ade/plugins/-/raw/catalog-assets/icon-0123456789abcdef0123456789abcdef.png',
        ],
      ])
    )
    expect(marked?.iconUrl).toBe(
      'https://gitlab.com/adea-ai/ade/plugins/-/raw/main/catalog-assets/icon-0123456789abcdef0123456789abcdef.png'
    )
    const [elsewhere] = mapRegistryCatalog(
      fixture.catalog,
      [],
      new Map([[key, 'https://cdn.example/catalog/abc/icon-1.png']])
    )
    expect(elsewhere?.iconUrl).toBeUndefined()
  })
})

const icon = (digit: string) =>
  `https://gitlab.com/adea-ai/ade/plugins/-/raw/main/catalog-assets/icon-${digit.repeat(32)}.png`

// Serves the marketplace's public file API from a map of `ref:path` to body, recording each read.
const publicFetch = (files: Record<string, string>, fetched: string[]) =>
  (async (url: string) => {
    const match = /\/files\/([^/]+)\/raw\?ref=(.+)$/.exec(String(url))
    const key = match ? `${match[2]}:${decodeURIComponent(match[1]!)}` : String(url)
    fetched.push(key)
    const body = files[key]
    return body === undefined ? new Response('', { status: 404 }) : new Response(body)
  }) as unknown as typeof fetch

describe('browsing from the published index', () => {
  const release = {
    canonicalContentDigest: `sha256:${'b'.repeat(64)}`,
    capabilities: [{ name: 'Read mail', type: 'connector' }],
    contentResolution: 'complete',
    packageStatus: 'portable',
    releaseId: `release:${'c'.repeat(64)}`,
    requiredConnectors: ['gmail'],
    requiredCredentials: ['google.oauth'],
    sourceRevision: 'a'.repeat(40),
  }
  const indexText = JSON.stringify({
    catalogId: 'catalog:abc',
    products: {
      gmail: {
        authors: ['OpenAI'],
        categories: ['productivity'],
        description: 'Search mail.',
        displayName: 'Gmail',
        keywords: ['mail'],
        license: 'Apache-2.0',
        pluginId: 'plugin:openai-official:gmail',
        provenance: {
          pluginSubdirectory: '.',
          repositoryUrl: 'https://github.com/openai/plugins',
          resolvedCommitSha: 'a'.repeat(40),
        },
        release,
        securityClassification: { level: 'standard' },
        sourceId: 'openai-official',
        upstreamName: 'gmail',
      },
    },
    schemaVersion: 1,
  })
  const navigation = JSON.stringify({
    catalogId: 'catalog:abc',
    catalogIndexUrl: 'https://cdn.example/catalog-index.json',
  })

  test('reads the index URL the navigation artifact publishes', () => {
    expect(navigationCatalogIndexUrl(navigation)).toBe('https://cdn.example/catalog-index.json')
    expect(navigationCatalogIndexUrl(undefined)).toBeUndefined()
    expect(navigationCatalogIndexUrl('not json')).toBeUndefined()
    expect(
      navigationCatalogIndexUrl(JSON.stringify({ catalogIndexUrl: 'http://insecure' }))
    ).toBeUndefined()
  })

  test('maps a browsing card and its install facts from the index', async () => {
    const digest = await canonicalDigest(indexText)
    const verified = {
      artifacts: {
        'categories.v1.json': navigation,
        'integrity.json': JSON.stringify({ files: { 'catalog-index.v1.json': digest } }),
      },
      catalog: { catalogId: 'catalog:abc' },
    } as unknown as VerifiedRegistryCatalog
    const fetched: string[] = []
    const catalog = await loadBrowsingCatalog(verified, (async (url: string) => {
      fetched.push(String(url))
      return new Response(indexText, { status: 200 })
    }) as unknown as typeof fetch)
    expect(fetched).toEqual(['https://cdn.example/catalog-index.json'])
    const [plugin] = mapRegistryCatalog(catalog!, [], new Map())
    // Identity the icon fallback depends on survives the reshape.
    expect(catalog!.plugins[0]!.upstreamPluginName).toBe('gmail')
    expect(plugin).toMatchObject({
      id: 'plugin:openai-official:gmail',
      kind: 'connector',
      name: 'Gmail',
      publisher: 'OpenAI',
      requiredConnectors: ['gmail'],
      requiredCredentials: ['google.oauth'],
      sourceRevision: 'a'.repeat(40),
      agentPluginsStatus: 'portable',
    })
  })

  test('refuses an index that does not match the declared digest', async () => {
    const digest = await canonicalDigest(indexText)
    const verified = {
      artifacts: {
        'categories.v1.json': navigation,
        'integrity.json': JSON.stringify({ files: { 'catalog-index.v1.json': digest } }),
      },
      catalog: { catalogId: 'catalog:abc' },
    } as unknown as VerifiedRegistryCatalog
    expect(
      await loadBrowsingCatalog(
        verified,
        (async () => new Response('{"different":true}', { status: 200 })) as unknown as typeof fetch
      )
    ).toBeUndefined()
  })

  test('preserves Unicode category labels, repeated names and first-seen surface order', () => {
    const product = {
      categories: ['école-東京-🙂'],
      release: {
        releaseId: 'v1',
        capabilities: ['command', 'connector', 'mcp-server', 'command', 'hook'].map((type) => ({
          type,
          name: type,
        })),
      },
    }
    const catalog = catalogFromIndex(
      JSON.stringify({
        catalogId: 'unicode',
        products: { a: product, b: product, c: { release: { releaseId: 'v1' } } },
      })
    )!
    const mapped = mapRegistryCatalog(catalog, [])
    for (const plugin of mapped.slice(0, 2)) {
      expect(plugin.category).toBe('École 東京 🙂')
      expect(plugin.capabilities).toEqual(['command', 'connector', 'mcp-server', 'command', 'hook'])
      expect(plugin.surfaces).toEqual(['command', 'mcp', 'hook'])
      expect(plugin.kind).toBe('connector')
    }
    expect(mapped[2]?.category).toBe('Other')
    expect(mapped[2]?.capabilities).toEqual(['Plugin metadata'])
    expect(mapped[2]?.surfaces).toEqual([])
  })

  describe('with no account', () => {
    const catalogId = `catalog:${'d'.repeat(64)}`
    const publicIndex = indexText.replace('catalog:abc', catalogId)
    const integrity = async () =>
      JSON.stringify({
        catalogId,
        files: { 'catalog-index.v1.json': await canonicalDigest(publicIndex) },
      })

    test('keeps mark order apart from sorted products and overlays verified navigation marks', async () => {
      const index = JSON.stringify({
        catalogId,
        products: {
          z: { icon: { assetUrl: icon('1') } },
          b: { release, icon: { assetUrl: icon('2') } },
          a: { release, icon: { assetUrl: 'https://example.com/icon.png' } },
        },
      })
      const navigationMarks = JSON.stringify({ brandMarks: { b: icon('3') } })
      const published = await loadPublicBrowsingCatalog(
        publicFetch(
          {
            'main:generated/integrity.json': JSON.stringify({
              catalogId,
              files: {
                'catalog-index.v1.json': await canonicalDigest(index),
                'categories.v1.json': await canonicalDigest(navigationMarks),
              },
            }),
            'main:generated/categories.v1.json': navigationMarks,
            [`catalog-assets:catalogs/${'d'.repeat(64)}/catalog-index.v1.json`]: index,
          },
          []
        )
      )
      expect(published?.catalog.plugins.map((plugin) => plugin.productGroupingKey)).toEqual([
        'a',
        'b',
      ])
      expect([...(published?.brandMarks ?? [])]).toEqual([
        ['z', icon('1')],
        ['b', icon('3')],
      ])
    })

    test('reads the index from the asset branch by catalog id', async () => {
      const fetched: string[] = []
      const published = await loadPublicBrowsingCatalog(
        publicFetch(
          {
            'main:generated/integrity.json': await integrity(),
            [`catalog-assets:catalogs/${'d'.repeat(64)}/catalog-index.v1.json`]: publicIndex,
          },
          fetched
        )
      )
      expect(published?.catalog.catalogId).toBe(catalogId)
      expect(fetched).not.toContain('main:generated/catalog-index.v1.json')
    })

    test("falls back to main's snapshot when the asset branch is missing", async () => {
      const fetched: string[] = []
      const published = await loadPublicBrowsingCatalog(
        publicFetch(
          {
            'main:generated/integrity.json': await integrity(),
            'main:generated/catalog-index.v1.json': publicIndex,
          },
          fetched
        )
      )
      expect(published?.catalog.catalogId).toBe(catalogId)
      expect(published?.catalog.plugins[0]?.upstreamPluginName).toBe('gmail')
      expect(fetched).toContain('main:generated/catalog-index.v1.json')
    })

    test('refuses a fallback index that does not match the declared digest', async () => {
      expect(
        await loadPublicBrowsingCatalog(
          publicFetch(
            {
              'main:generated/integrity.json': await integrity(),
              'main:generated/catalog-index.v1.json': '{"different":true}',
            },
            []
          )
        )
      ).toBeUndefined()
    })
  })
})

describe('plugin grouping and search cost', () => {
  const categories = [...workspacePluginCategoryOrder, 'Unknown Extra'] as never[]

  const plugin = (index: number) => ({
    capabilities: ['cap'],
    category: categories[index % categories.length]!,
    description: 'a reasonably long description of the plugin',
    id: `p${index}`,
    installed: index % 3 === 0,
    keywords: ['shared', `kw${index}`],
    kind: 'app' as const,
    name: `Plugin ${index}`,
    ownership: 'community' as const,
    publisher: 'Someone',
    surfaces: ['app'] as const,
    version: '1',
  })

  test('popular picks keep the last match for each key in popularity order', () => {
    const plugins = ['github', 'gmail', 'github', 'unlisted'].map((productGroupingKey, i) => ({
      ...plugin(i),
      productGroupingKey,
    }))
    expect(getPopularWorkspacePlugins([...plugins, plugin(4)])).toEqual([plugins[1], plugins[2]])
    expect(getPopularWorkspacePlugins([])).toEqual([])
  })

  test('groups in the canonical order, including a category it does not know', () => {
    // The previous shape filtered the whole list once per category
    // (O(categories x plugins)). This pins the OUTPUT of the single-pass
    // version against that shape exactly, so the optimisation cannot quietly
    // reorder the App Library rail.
    const plugins = Array.from({ length: 53 }, (_, index) => plugin(index))
    const preferred = new Map<string, number>(
      workspacePluginCategoryOrder.map((category, order) => [category, order])
    )
    const names = [...new Set(plugins.map((entry) => entry.category))].toSorted(
      (left, right) =>
        (preferred.get(left) ?? Number.MAX_SAFE_INTEGER) -
          (preferred.get(right) ?? Number.MAX_SAFE_INTEGER) || left.localeCompare(right)
    )
    const previous = names.flatMap((category) => {
      const items = plugins.filter((entry) => entry.category === category)
      return items.length > 0 ? [{ category, plugins: items }] : []
    })

    const grouped = groupWorkspacePlugins(plugins)
    expect(grouped.map((group) => group.category)).toEqual(previous.map((group) => group.category))
    expect(grouped.map((group) => group.plugins.map((entry) => entry.id))).toEqual(
      previous.map((group) => group.plugins.map((entry) => entry.id))
    )
    // An unlisted category sorts last rather than being dropped.
    expect(grouped.at(-1)?.category).toBe('Unknown Extra')
  })

  test('a memoised haystack never serves stale text', () => {
    // The search text is built once per plugin OBJECT and reused, so the risk
    // this guards is a cache outliving the data. Two different needles over the
    // same plugin set must each match only their own results; a haystack cached
    // wrongly would return the wrong rows on the second query.
    const plugins = Array.from({ length: 40 }, (_, index) => plugin(index))
    expect(filterWorkspacePlugins(plugins, 'marketplace', 'Plugin 7').map((p) => p.id)).toContain(
      'p7'
    )
    // A needle matching nothing must match nothing, even after a populated
    // query has warmed the cache for every plugin.
    expect(filterWorkspacePlugins(plugins, 'marketplace', 'no-such-needle')).toEqual([])
    // And the original needle still works afterwards.
    expect(filterWorkspacePlugins(plugins, 'marketplace', 'Plugin 7').map((p) => p.id)).toContain(
      'p7'
    )
    // A non-name field that participates in the match is still searched.
    expect(filterWorkspacePlugins(plugins, 'marketplace', 'shared').length).toBe(40)
  })
})
