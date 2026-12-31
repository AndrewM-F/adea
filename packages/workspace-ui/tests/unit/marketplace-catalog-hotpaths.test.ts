import { afterEach, describe, expect, spyOn, test } from 'bun:test'

import {
  canonicalDigest,
  canonicalJson,
  catalogFromIndex,
  categoryLabel,
  compiledBrandMarks,
  loadPublicBrowsingCatalog,
  mapRegistryCatalog,
  verifyRegistryArtifacts,
  type RegistryArtifactBundle,
  type RegistryCatalog,
} from '../../src/marketplace-catalog'

const restores: (() => void)[] = []
afterEach(() => {
  for (const restore of restores.splice(0)) restore()
})

function watchOperations() {
  const parse = spyOn(JSON, 'parse')
  const entries = spyOn(Object, 'entries')
  const localeCompare = spyOn(String.prototype, 'localeCompare')
  const toSorted = spyOn(Array.prototype, 'toSorted')
  const map = spyOn(Array.prototype, 'map')
  const filter = spyOn(Array.prototype, 'filter')
  const originalDigest = globalThis.crypto.subtle.digest
  let digest = 0
  globalThis.crypto.subtle.digest = function (
    this: SubtleCrypto,
    ...args: Parameters<SubtleCrypto['digest']>
  ): Promise<ArrayBuffer> {
    digest += 1
    return originalDigest.apply(this, args)
  }
  const restore = () => {
    parse.mockRestore()
    entries.mockRestore()
    localeCompare.mockRestore()
    toSorted.mockRestore()
    map.mockRestore()
    filter.mockRestore()
    globalThis.crypto.subtle.digest = originalDigest
  }
  restores.push(restore)
  return () => {
    const counts = {
      parse: parse.mock.calls.length,
      entries: entries.mock.calls.length,
      localeCompare: localeCompare.mock.calls.length,
      toSorted: toSorted.mock.calls.length,
      map: map.mock.calls.length,
      filter: filter.mock.calls.length,
      digest,
    }
    restore()
    restores.splice(restores.indexOf(restore), 1)
    return counts
  }
}

function referenceCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(referenceCanonicalJson).join(',')}]`
  const object = value as Record<string, unknown>
  return `{${Object.keys(object)
    .toSorted()
    .map((key) => `${JSON.stringify(key)}:${referenceCanonicalJson(object[key])}`)
    .join(',')}}`
}

const digestOf = (digit: string) => `sha256:${digit.repeat(64)}`
const RELEASE_ID = `release:${'a'.repeat(64)}`
const DIGEST = digestOf('b')
const COMMIT = 'c'.repeat(40)

function indexProduct(key: string) {
  return {
    authors: ['Author'],
    categories: ['developer-tools'],
    description: `Description for ${key}`,
    displayName: `Product ${key}`,
    keywords: ['shared', 'catalog'],
    license: 'MIT',
    pluginId: `plugin:test:${key}`,
    release: {
      canonicalContentDigest: DIGEST,
      capabilities: [
        { name: 'Read mail', type: 'connector' },
        { name: 'Other', type: 'skill' },
      ],
      contentResolution: 'complete',
      packageDigest: digestOf('d'),
      packageStatus: 'portable',
      releaseId: RELEASE_ID,
      requiredConnectors: ['gmail'],
      requiredCredentials: ['google.oauth'],
      sourceRevision: COMMIT,
    },
    provenance: {
      pluginSubdirectory: 'plugins',
      repositoryUrl: 'https://example.com/repo',
      resolvedCommitSha: COMMIT,
    },
    securityClassification: { level: 'standard' },
    sourceId: 'source',
    upstreamName: key,
  }
}

function indexFixture(keys: readonly string[]) {
  const products: Record<string, unknown> = {}
  for (const key of keys) products[key] = indexProduct(key)
  return {
    products,
    text: JSON.stringify({ catalogId: 'catalog:abc', products, schemaVersion: 1 }),
  }
}

function rawPlugin(pluginId: string) {
  return {
    authors: ['OpenAI'],
    availableReleases: [
      {
        capabilities: [
          { metadata: {}, name: 'Read mail', paths: [], securityImpact: 'low', type: 'connector' },
        ],
        canonicalContentDigest: DIGEST,
        contentResolution: 'complete',
        releaseId: RELEASE_ID,
        releaseMetadata: { publishedAt: '2026-08-31T00:00:00.000Z' },
        requiredConnectors: ['gmail'],
        requiredCredentials: ['google.oauth'],
      },
    ],
    capabilitySummary: { connector: 1 },
    categories: ['productivity'],
    currentReleaseId: RELEASE_ID,
    description: 'Search mail.',
    displayName: 'Gmail',
    harnessCompatibility: { codex: 'supported' },
    homepage: 'https://example.com/gmail',
    icons: ['https://example.com/gmail.svg'],
    keywords: ['mail'],
    license: { name: 'Apache-2.0' },
    pluginId,
    productGroupingKey: pluginId.slice('plugin:'.length),
    provenance: { repositoryUrl: 'https://example.com/repo', resolvedCommitSha: COMMIT },
    securityClassification: { level: 'standard' },
    sourceId: 'openai-official',
  }
}

async function fixtureArtifacts(plugins: readonly unknown[]): Promise<RegistryArtifactBundle> {
  const body = {
    generatedAt: '2026-08-31T00:00:00.000Z',
    plugins,
    schemaVersion: 1 as const,
    sources: [{ sourceId: 'openai-official' }],
  }
  const catalogId = `catalog:${(await canonicalDigest(body)).slice('sha256:'.length)}`
  const files = {
    'catalog-summary.v1.json': JSON.stringify({
      catalogId,
      generatedAt: body.generatedAt,
      pluginCount: plugins.length,
      schemaVersion: 1,
    }),
    'catalog.v1.json': JSON.stringify({ ...body, catalogId }),
    'categories.v1.json': JSON.stringify({
      brandMarks: {
        gmail:
          'https://gitlab.com/adea-ai/ade/plugins/-/raw/catalog-assets/icon-0123456789abcdef0123456789abcdef.png',
        vendor: 'https://example.com/logo.png',
      },
      categories: ['productivity'],
      catalogId,
      schemaVersion: 1,
    }),
    'compatibility.v1.json': JSON.stringify({ catalogId, plugins: [], schemaVersion: 1 }),
    'sources.lock.json': JSON.stringify({ catalogId, schemaVersion: 1, sources: [] }),
  } as const
  const integrityFiles: Record<string, string> = {}
  for (const [name, text] of Object.entries(files))
    integrityFiles[name] = await canonicalDigest(text)
  return {
    ...files,
    'integrity.json': JSON.stringify({ catalogId, files: integrityFiles, schemaVersion: 1 }),
  }
}

const icon = (digit: string) =>
  `https://gitlab.com/adea-ai/ade/plugins/-/raw/main/catalog-assets/icon-${digit.repeat(32)}.png`
const legacyIcon = (digit: string) =>
  `https://gitlab.com/adea-ai/ade/plugins/-/raw/catalog-assets/icon-${digit.repeat(32)}.png`

function referenceCategoryLabel(value: string): string {
  return value
    .split('-')
    .filter(Boolean)
    .map((part) => `${part[0]?.toLocaleUpperCase() ?? ''}${part.slice(1)}`)
    .join(' ')
}

describe('marketplace catalog hot paths', () => {
  test('canonical JSON keeps its exact encoding and digest known-answer', async () => {
    const cases: unknown[] = [
      null,
      undefined,
      true,
      false,
      0,
      -0,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '',
      'a"b\\c\n',
      [1, undefined, null, 'x'],
      { nested: { z: 1, a: [2, { b: true, a: null }] } },
      { u: undefined, f: () => 1, s: Symbol('x') },
      Object.assign(Object.create({ inherited: 1 }), { own: 2 }),
    ]
    const sparse: unknown[] = []
    sparse[0] = 1
    sparse[2] = 3
    cases.push(sparse, JSON.parse('{"__proto__":3,"a":1,"z":{"é":"東京","😀":2}}'))
    for (const value of cases) expect(canonicalJson(value)).toBe(referenceCanonicalJson(value))
    expect(await canonicalDigest({ a: 1 })).toBe(
      'sha256:015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862'
    )
  })

  test('category labels stay identical for empty, repeated and Unicode separators', () => {
    for (const value of [
      '',
      'productivity',
      'developer-tools',
      'école-東京-🙂',
      '-a--b-',
      '--',
      'a-b-c',
    ])
      expect(categoryLabel(value)).toBe(referenceCategoryLabel(value))
  })

  test('a 1,000-product index parses once, sorts exactly and preserves field quirks', () => {
    const keys = Array.from(
      { length: 1000 },
      (_, index) => `product-${String(999 - index).padStart(4, '0')}`
    )
    const fixture = indexFixture(keys)
    const expectedOrder = Object.keys(fixture.products).toSorted((left, right) =>
      left.localeCompare(right)
    )
    const finish = watchOperations()
    const catalog = catalogFromIndex(fixture.text)
    const counts = finish()
    expect(counts.parse).toBe(1)
    expect(counts.entries).toBe(0)
    expect(counts.localeCompare).toBe(0)
    expect(counts.toSorted).toBe(0)
    expect(counts.map).toBe(0)
    expect(counts.filter).toBe(0)
    expect(catalog?.plugins.map((plugin) => plugin.productGroupingKey)).toEqual(expectedOrder)
    expect(catalog?.plugins).toHaveLength(1000)

    const mixed = catalogFromIndex(
      JSON.stringify({
        catalogId: 'catalog:abc',
        products: {
          z: indexProduct('z'),
          a: {
            authors: ['A', 7, 'B'],
            categories: ['dev-tools', 3, 'x'],
            keywords: [2, 'kw'],
            pluginId: 'plugin:test:a',
            release: {
              capabilities: [{ name: 'N', type: 'connector' }, 5, { type: 'skill' }, { name: 'M' }],
              packageDigest: digestOf('e'),
              packageStatus: 'portable',
              releaseId: RELEASE_ID,
              requiredConnectors: ['gmail', 9],
              requiredCredentials: ['cred'],
            },
            provenance: { pluginSubdirectory: 'sub', repositoryUrl: 'https://example.com/repo' },
            sourceId: 'source',
          },
          c: { release: { releaseId: RELEASE_ID } },
          bad: 'not-an-object',
          noRelease: { release: { name: 'missing id' } },
        },
      })
    )!
    expect(mixed.plugins.map((plugin) => plugin.productGroupingKey)).toEqual(['a', 'c', 'z'])
    expect(mixed.plugins[0]).toMatchObject({
      authors: ['A', 'B'],
      categories: ['dev-tools', 'x'],
      keywords: ['kw'],
      pluginId: 'plugin:test:a',
      availableReleases: [
        {
          canonicalContentDigest: '',
          capabilities: [
            { name: 'N', type: 'connector' },
            { name: '', type: 'skill' },
            { name: 'M', type: '' },
          ],
          pluginSubdirectory: 'sub',
          releaseMetadata: { agentPlugins: { packageDigest: digestOf('e'), status: 'portable' } },
          requiredConnectors: ['gmail'],
          requiredCredentials: ['cred'],
        },
      ],
    })
    // Missing fields keep the existing default quirks rather than inventing a product name.
    expect(mixed.plugins[1]).toMatchObject({
      displayName: '',
      license: { name: '' },
      upstreamPluginName: '',
    })
    expect(mixed.plugins[1]?.availableReleases[0]?.pluginSubdirectory).toBe('')
  })

  test('artifact verification parses each artifact once and keeps validation order', async () => {
    const plugin = rawPlugin('plugin:test:one')
    const artifacts = await fixtureArtifacts([plugin])
    const finish = watchOperations()
    const verified = await verifyRegistryArtifacts(artifacts)
    const counts = finish()
    expect(counts.parse).toBe(6)
    expect(counts.digest).toBe(6)
    expect([...verified.brandMarks]).toEqual([
      [
        'gmail',
        'https://gitlab.com/adea-ai/ade/plugins/-/raw/main/catalog-assets/icon-0123456789abcdef0123456789abcdef.png',
      ],
    ])
    expect([...verified.brandMarks]).toEqual([
      ...compiledBrandMarks(artifacts['categories.v1.json']),
    ])

    const duplicate = rawPlugin('plugin:test:dup')
    await expect(
      verifyRegistryArtifacts(await fixtureArtifacts([duplicate, duplicate]))
    ).rejects.toThrow('Duplicate marketplace pluginId: plugin:test:dup')
    const malformed = { ...rawPlugin('plugin:test:bad'), displayName: '' }
    await expect(
      verifyRegistryArtifacts(await fixtureArtifacts([duplicate, duplicate, malformed]))
    ).rejects.toThrow('Marketplace plugin schema is invalid: plugin:test:bad')
  })

  test('public browsing parses each text once, digests the index once and keeps mark order', async () => {
    const catalogId = `catalog:${'f'.repeat(64)}`
    const products = {
      z: { ...indexProduct('z'), icon: { assetUrl: legacyIcon('1') } },
      b: { ...indexProduct('b'), icon: { assetUrl: legacyIcon('2') } },
      a: { ...indexProduct('a'), icon: { assetUrl: 'https://example.com/vendor.png' } },
    }
    for (let index = 0; index < 1000; index += 1)
      products[`product-${String(index).padStart(4, '0')}` as keyof typeof products] = indexProduct(
        `product-${String(index).padStart(4, '0')}`
      ) as (typeof products)['z']
    const indexText = JSON.stringify({ catalogId, products, schemaVersion: 1 })
    const navigation = JSON.stringify({ brandMarks: { b: legacyIcon('3'), c: legacyIcon('4') } })
    const id = catalogId.slice('catalog:'.length)
    const files: Record<string, string> = {
      'main:generated/integrity.json': JSON.stringify({
        catalogId,
        files: {
          'catalog-index.v1.json': await canonicalDigest(indexText),
          'categories.v1.json': await canonicalDigest(navigation),
        },
      }),
      'main:generated/categories.v1.json': navigation,
      [`catalog-assets:catalogs/${id}/catalog-index.v1.json`]: indexText,
    }
    const fetched: string[] = []
    const fetchImpl = (async (url: string) => {
      const match = /\/files\/([^/]+)\/raw\?ref=(.+)$/.exec(String(url))
      const key = match ? `${match[2]}:${decodeURIComponent(match[1]!)}` : String(url)
      fetched.push(key)
      const body = files[key]
      return body === undefined ? new Response('', { status: 404 }) : new Response(body)
    }) as unknown as typeof fetch
    const finish = watchOperations()
    const published = await loadPublicBrowsingCatalog(fetchImpl)
    const counts = finish()
    expect(counts.parse).toBe(3)
    expect(counts.digest).toBe(2)
    expect(fetched.toSorted()).toEqual([
      'catalog-assets:catalogs/' + id + '/catalog-index.v1.json',
      'main:generated/categories.v1.json',
      'main:generated/integrity.json',
    ])
    expect(published?.catalog.plugins).toHaveLength(1003)
    expect([...(published?.brandMarks ?? [])]).toEqual([
      ['z', icon('1')],
      ['b', icon('3')],
      ['c', icon('4')],
    ])
    // The vendor URL is still refused and never enters the marks cache.
    expect(published?.brandMarks.has('a')).toBe(false)
  })

  test('mapping 1,000 plugins reuses unchanged projections until installation values change', () => {
    const keys = Array.from({ length: 1000 }, (_, index) => `p${String(index).padStart(4, '0')}`)
    const catalog = catalogFromIndex(indexFixture(keys).text)!
    let pluginReads = 0
    const proxiedPlugins = catalog.plugins.map(
      (plugin) =>
        new Proxy(plugin, {
          get(target, property, receiver) {
            if (typeof property === 'string') pluginReads += 1
            return Reflect.get(target, property, receiver)
          },
        })
    )
    const proxiedCatalog = { ...catalog, plugins: proxiedPlugins } as RegistryCatalog
    const firstRelease = catalog.plugins[0]!.availableReleases[0]!
    const installations = Array.from({ length: 40 }, (_, index) => {
      const plugin = catalog.plugins[index * 25]!
      const release = plugin.availableReleases[0]!
      return {
        canonicalContentDigest: release.canonicalContentDigest,
        installationId: `ins_${index}`,
        pluginId: plugin.pluginId,
        releaseId: release.releaseId,
        state: 'installed' as const,
      }
    })
    const marks = new Map([['p0000', icon('1')]])

    const first = mapRegistryCatalog(proxiedCatalog, installations, marks)
    expect(first).toHaveLength(1000)
    expect(pluginReads).toBeGreaterThan(1000)
    expect(first[0]?.installationId).toBe('ins_0')
    expect(first[0]?.iconUrl).toBe(icon('1'))
    expect(firstRelease.releaseId).toBe(installations[0]?.releaseId)

    pluginReads = 0
    const repeated = mapRegistryCatalog(proxiedCatalog, installations, marks)
    expect(repeated).toBe(first)
    expect(pluginReads).toBe(0)

    pluginReads = 0
    const refreshed = mapRegistryCatalog(
      proxiedCatalog,
      installations.map((entry) => ({ ...entry })),
      marks
    )
    expect(refreshed).toBe(first)
    expect(pluginReads).toBe(0)

    const changedInstallations = installations.map((entry, index) =>
      index === 0 ? { ...entry, installationId: 'ins_changed' } : entry
    )
    const changed = mapRegistryCatalog(proxiedCatalog, changedInstallations, marks)
    expect(changed).not.toBe(first)
    expect(pluginReads).toBeGreaterThan(0)
    expect(changed[0]?.installationId).toBe('ins_changed')
    expect(changed[1]).toEqual(first[1])
    // A different mark map is a distinct projection, not the cached one.
    const marked = mapRegistryCatalog(proxiedCatalog, installations, new Map())
    expect(marked).not.toBe(first)
    expect(marked[0]?.iconUrl).toBeUndefined()
  })
})
