import {
  ApiClientError,
  listMarketplaceInstallations,
  readMarketplaceCatalog,
  type AgentHqApiClient,
  type ApiMarketplaceInstallResponse,
  type MarketplaceCatalogSnapshot,
  type MarketplaceInstallationEntry,
} from '@adea-ai/api-client'

import type {
  WorkspacePlugin,
  WorkspacePluginInstallationStatus,
  WorkspacePluginsProviderState,
} from './platform'

import { PLUGIN_ORG_DOMAINS } from './plugin-brand-domains'
type JsonObject = Record<string, unknown>

export type RegistryArtifactBundle = Readonly<{
  'catalog.v1.json': string
  'catalog-summary.v1.json': string
  'categories.v1.json': string
  'compatibility.v1.json': string
  'integrity.json': string
  'sources.lock.json': string
  'catalog-index.v1.json'?: string
}>

/**
 * The brand mark the catalog compiled for a product, keyed by product key.
 *
 * These marks are resolved and mirrored upstream, so a client renders one
 * instead of looking a favicon up at request time.
 */
export function compiledBrandMarks(
  navigationText: string | undefined
): ReadonlyMap<string, string> {
  if (!navigationText) return new Map()
  let parsed: unknown
  try {
    parsed = JSON.parse(navigationText)
  } catch {
    return new Map()
  }
  if (!isObject(parsed) || !isObject(parsed.brandMarks)) return new Map()
  const marks = new Map<string, string>()
  for (const [productKey, url] of Object.entries(parsed.brandMarks)) {
    if (typeof url === 'string' && url.startsWith('https://')) marks.set(productKey, url)
  }
  return marks
}

export type RegistryCatalog = Readonly<{
  schemaVersion: 1
  catalogId: string
  generatedAt: string
  sources: readonly JsonObject[]
  plugins: readonly RegistryPlugin[]
}>

type RegistryPlugin = Readonly<{
  pluginId: string
  displayName: string
  description: string
  productGroupingKey: string
  categories: readonly string[]
  keywords: readonly string[]
  authors: readonly string[]
  homepage?: string
  icons: readonly string[]
  sourceId: string
  currentReleaseId: string
  availableReleases: readonly RegistryRelease[]
  capabilitySummary: JsonObject
  harnessCompatibility: JsonObject
  license: JsonObject
  provenance: JsonObject
  securityClassification: JsonObject
  [key: string]: unknown
}>

type RegistryRelease = Readonly<{
  releaseId: string
  canonicalContentDigest: string
  contentResolution: 'complete' | 'metadata-only'
  requiredConnectors: readonly string[]
  requiredCredentials: readonly string[]
  capabilities: readonly Readonly<{
    type: string
    name: string
    paths: readonly string[]
    metadata: JsonObject
    securityImpact: string
  }>[]
  releaseMetadata: JsonObject
  /** Canonical Agent Plugins descriptor, when this release was resynchronized. */
  agentPlugins?: JsonObject
  packageDigest?: string
  [key: string]: unknown
}>

export type VerifiedRegistryCatalog = Readonly<{
  catalog: RegistryCatalog
  artifacts: RegistryArtifactBundle
  /** Compiled brand marks by product key; empty when the index is absent. */
  brandMarks: ReadonlyMap<string, string>
  /** Browsing catalog loaded from the published index, when it verified. */
  browsingCatalog?: RegistryCatalog
  releaseId: string
  state: 'ready' | 'stale'
  /** The catalog read's ETag, sent back as `If-None-Match` on the next read. */
  etag?: string
  installations: readonly {
    pluginId: string
    releaseId: string
    canonicalContentDigest: string
    installationId?: string
    installationInstanceId?: string
    packageDigest?: string
    state: WorkspacePluginInstallationStatus
  }[]
}>

export class MarketplaceCatalogError extends Error {
  constructor(
    readonly state: Exclude<WorkspacePluginsProviderState, 'idle' | 'loading' | 'ready'>,
    message: string
  ) {
    super(message)
    this.name = 'MarketplaceCatalogError'
  }
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const object = value as JsonObject
  return `{${Object.keys(object)
    .toSorted()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
    .join(',')}}`
}

export async function canonicalDigest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(value))
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
  return `sha256:${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

function parseJsonArtifact(text: string, name: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new MarketplaceCatalogError(
      'verification-failure',
      `Marketplace artifact is not JSON: ${name}`
    )
  }
}

/** The mutable latest pointer a Control Plane before contract 5 still sends beside `catalog.v1.json`. */
const LATEST_POINTER = 'catalog-latest.v1.json'

export async function verifyRegistryArtifacts(
  artifacts: RegistryArtifactBundle
): Promise<VerifiedRegistryCatalog> {
  const rawCatalog = parseJsonArtifact(artifacts['catalog.v1.json'], 'catalog.v1.json')
  const catalog = parseCatalog(rawCatalog)
  const summary = requireObject(
    parseJsonArtifact(artifacts['catalog-summary.v1.json'], 'catalog-summary.v1.json'),
    'catalog-summary.v1.json'
  )
  const categories = requireObject(
    parseJsonArtifact(artifacts['categories.v1.json'], 'categories.v1.json'),
    'categories.v1.json'
  )
  const compatibility = requireObject(
    parseJsonArtifact(artifacts['compatibility.v1.json'], 'compatibility.v1.json'),
    'compatibility.v1.json'
  )
  const lock = requireObject(
    parseJsonArtifact(artifacts['sources.lock.json'], 'sources.lock.json'),
    'sources.lock.json'
  )
  const integrity = requireObject(
    parseJsonArtifact(artifacts['integrity.json'], 'integrity.json'),
    'integrity.json'
  )
  const expectedFiles = [
    'catalog.v1.json',
    'catalog-summary.v1.json',
    'categories.v1.json',
    'compatibility.v1.json',
    'sources.lock.json',
  ] as const
  const integrityFiles = isStringRecord(integrity.files) ? integrity.files : undefined
  // A release declares every artifact it publishes, which is a superset of the
  // core set this client verifies: catalog releases also carry consumer shards
  // (catalog-index, shelf-*, category-*) and mirrored brand marks. Require every
  // expected artifact to be declared, and every artifact present here to be
  // declared, so a truncated or substituted manifest still fails.
  if (
    integrity.schemaVersion !== 1 ||
    integrity.catalogId !== catalog.catalogId ||
    integrityFiles === undefined ||
    expectedFiles.some((name) => integrityFiles[name] === undefined) ||
    Object.keys(artifacts).some(
      (name) =>
        name !== 'integrity.json' &&
        // Control Plane contract 4 still sends this pointer; it is never read or kept.
        name !== LATEST_POINTER &&
        integrityFiles[name] === undefined
    )
  ) {
    throw new MarketplaceCatalogError(
      'verification-failure',
      'Marketplace integrity metadata is invalid'
    )
  }
  if (
    summary.schemaVersion !== 1 ||
    summary.catalogId !== catalog.catalogId ||
    summary.pluginCount !== catalog.plugins.length ||
    categories.schemaVersion !== 1 ||
    categories.catalogId !== catalog.catalogId ||
    !Array.isArray(categories.categories) ||
    compatibility.schemaVersion !== 1 ||
    compatibility.catalogId !== catalog.catalogId ||
    !Array.isArray(compatibility.plugins) ||
    lock.schemaVersion !== 1
  ) {
    throw new MarketplaceCatalogError(
      'verification-failure',
      'Marketplace artifact metadata does not match the catalog'
    )
  }
  for (const name of expectedFiles) {
    const expected = integrityFiles[name]!
    if ((await canonicalDigest(artifacts[name])) !== expected) {
      throw new MarketplaceCatalogError(
        'verification-failure',
        `Marketplace artifact digest mismatch: ${name}`
      )
    }
  }
  const { catalogId: _catalogId, ...catalogBody } = requireObject(rawCatalog, 'catalog.v1.json')
  const expectedCatalogId = `catalog:${(await canonicalDigest(catalogBody)).slice('sha256:'.length)}`
  if (expectedCatalogId !== catalog.catalogId) {
    throw new MarketplaceCatalogError(
      'verification-failure',
      'Marketplace catalogId does not match its canonical body'
    )
  }
  // The registry does not add a second mutable release identifier to the catalog
  // body. The catalogId is the immutable release identity for this artifact set.
  return {
    catalog,
    artifacts,
    brandMarks: compiledBrandMarks(artifacts['categories.v1.json']),
    releaseId: catalog.catalogId,
    state: 'ready',
    installations: [],
  }
}

function parseCatalog(value: unknown): RegistryCatalog {
  const candidate = requireObject(value, 'catalog.v1.json') as JsonObject & {
    catalogId: string
    generatedAt: string
    plugins: readonly unknown[]
    schemaVersion: unknown
    sources: readonly unknown[]
  }
  if (
    candidate.schemaVersion !== 1 ||
    !/^catalog:[a-f0-9]{64}$/.test(stringValue(candidate.catalogId)) ||
    !timestamp(candidate.generatedAt) ||
    !Array.isArray(candidate.sources) ||
    !Array.isArray(candidate.plugins)
  ) {
    throw new MarketplaceCatalogError(
      'verification-failure',
      'Marketplace catalog schema is invalid'
    )
  }
  const plugins = candidate.plugins.map((plugin, index) => parsePlugin(plugin, index))
  const ids = new Set<string>()
  for (const plugin of plugins) {
    if (ids.has(plugin.pluginId)) {
      throw new MarketplaceCatalogError(
        'verification-failure',
        `Duplicate marketplace pluginId: ${plugin.pluginId}`
      )
    }
    ids.add(plugin.pluginId)
  }
  return {
    schemaVersion: 1,
    catalogId: candidate.catalogId,
    generatedAt: candidate.generatedAt,
    sources: candidate.sources.map((source) => requireObject(source, 'catalog source')),
    plugins,
  }
}

// Upstream plugin sources publish no icon data (`icons: []`), so logos are
// resolved from the plugin's own brand presence, mirroring how other agent
// clients (Open Grok, Cursor) do it: Google's favicon service keyed by the
// company's domain returns the real colored logo for nearly every provider;
// the Simple Icons CDN covers brands by name; plugins with neither fall
// back to the logo initials.
const GOOGLE_FAVICON_BASE = 'https://www.google.com/s2/favicons'
const SIMPLE_ICONS_BASE = 'https://cdn.simpleicons.org'

// Code hosts host the plugin SOURCE, not the brand — their favicon is never
// the provider logo.
const CODE_HOSTS = new Set(['github.com', 'www.github.com', 'gitlab.com'])

// Upstream names that map to a different Simple Icons slug than themselves
// (compound names like `deploy-on-aws`, or brands Simple Icons spells
// differently, like `google-drive` → `googledrive`).
const BRAND_SLUG_ALIASES: Readonly<Record<string, string>> = {
  'amazon-location-service': 'amazonaws',
  amazon: 'amazonaws',
  'atlassian-twg-cli': 'atlassian',
  'azure-cosmos-db-assistant': 'azurecosmosdb',
  azure: 'microsoftazure',
  'google-calendar': 'googlecalendar',
  'google-cloud-storage': 'googlecloud',
  'google-drive': 'googledrive',
  outlook: 'microsoftoutlook',
  'outlook-calendar': 'microsoftoutlook',
  'outlook-email': 'microsoftoutlook',
  'slack-by-salesforce': 'slack',
}

// Brand keywords recognized inside compound plugin names: the first token
// match wins, longest alias first.
const BRAND_TOKEN_SLUGS: Readonly<Record<string, string>> = {
  adobe: 'adobe',
  aws: 'amazonaws',
  azure: 'microsoftazure',
  cloudflare: 'cloudflare',
  figma: 'figma',
  github: 'github',
  gitlab: 'gitlab',
  google: 'google',
  outlook: 'microsoftoutlook',
  playwright: 'playwright',
  slack: 'slack',
}

function homepageHost(homepage: string): string | undefined {
  try {
    return new URL(homepage).hostname || undefined
  } catch {
    return undefined
  }
}

function faviconForDomain(domain: string): string {
  return `${GOOGLE_FAVICON_BASE}?domain=${encodeURIComponent(domain)}&sz=64`
}

function homepageFaviconUrl(homepage: string): string | undefined {
  const host = homepageHost(homepage)
  return host ? faviconForDomain(host) : undefined
}

export function pluginBrandIconUrl(upstreamName: string): string | undefined {
  const name = upstreamName.trim().toLowerCase()
  if (!name) return undefined
  const alias = BRAND_SLUG_ALIASES[name]
  if (alias) return `${SIMPLE_ICONS_BASE}/${alias}`
  const tokens = name.split(/[-_. ]+/).filter(Boolean)
  for (const token of tokens) {
    const slug = BRAND_TOKEN_SLUGS[token]
    if (slug) return `${SIMPLE_ICONS_BASE}/${slug}`
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) return undefined
  return `${SIMPLE_ICONS_BASE}/${name}`
}

/**
 * Best-effort logo resolution for a catalog plugin: upstream-provided icon,
 * the company website's favicon (via the brand domain for repository
 * homepages), the Simple Icons brand mark, or undefined — the caller falls
 * back to the logo initials.
 */
export function pluginIconUrl(
  plugin: {
    icons: readonly unknown[]
    homepage?: unknown
    upstreamPluginName?: unknown
  },
  /** Mark compiled and mirrored by the marketplace, when it publishes one. */
  compiledMarkUrl?: string
): string | undefined {
  const upstream = plugin.icons.find((icon): icon is string => typeof icon === 'string')
  if (upstream) return upstream
  // A compiled mark is the vendor's own file or their site's icon, resolved and
  // mirrored at publication, so it beats resolving one from a brand name or a
  // third-party favicon service at render time.
  if (compiledMarkUrl) return compiledMarkUrl
  const upstreamName =
    typeof plugin.upstreamPluginName === 'string' ? plugin.upstreamPluginName : undefined
  if (typeof plugin.homepage === 'string') {
    const host = homepageHost(plugin.homepage)
    if (host === undefined) return undefined
    // The company website's favicon is the provider logo itself.
    if (!CODE_HOSTS.has(host)) return homepageFaviconUrl(plugin.homepage)
    // Repository homepage: a mapped GitHub org gives the company's favicon…
    const org = new URL(plugin.homepage).pathname.split('/')[1]?.toLowerCase()
    const orgDomain = org ? PLUGIN_ORG_DOMAINS[org] : undefined
    if (orgDomain) return faviconForDomain(orgDomain)
    // …otherwise fall back to a brand mark by plugin name.
    if (upstreamName) return pluginBrandIconUrl(upstreamName)
    return undefined
  }
  if (upstreamName) return pluginBrandIconUrl(upstreamName)
  return undefined
}

/** The index URL the navigation artifact publishes, when it publishes one. */
export function navigationCatalogIndexUrl(navigationText: string | undefined): string | undefined {
  if (!navigationText) return undefined
  try {
    const parsed: unknown = JSON.parse(navigationText)
    if (!isObject(parsed)) return undefined
    const url = parsed.catalogIndexUrl
    return typeof url === 'string' && url.startsWith('https://') ? url : undefined
  } catch {
    return undefined
  }
}

/** The digest `integrity.json` declares for an artifact, when it declares one. */
function declaredArtifactDigest(integrityText: string, name: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(integrityText)
    if (!isObject(parsed) || !isStringRecord(parsed.files)) return undefined
    return parsed.files[name]
  } catch {
    return undefined
  }
}

/**
 * Loads the browsing catalog the marketplace published, or nothing.
 *
 * The index is fetched from the URL the navigation artifact declares and accepted
 * only when it matches the digest `integrity.json` already states, so browsing
 * reads a few hundred kilobytes instead of the full catalog without trusting a
 * second source. Any failure falls back to the catalog, which is why this is
 * safe to attempt on every refresh.
 */
export async function loadBrowsingCatalog(
  verified: VerifiedRegistryCatalog,
  fetchImpl: typeof fetch = fetch
): Promise<RegistryCatalog | undefined> {
  const url = navigationCatalogIndexUrl(verified.artifacts['categories.v1.json'])
  if (!url) return undefined
  const declared = declaredArtifactDigest(
    verified.artifacts['integrity.json'],
    'catalog-index.v1.json'
  )
  if (!declared) return undefined
  try {
    const response = await fetchImpl(url)
    if (!response.ok) return undefined
    const text = await response.text()
    if ((await canonicalDigest(text)) !== declared) return undefined
    const catalog = catalogFromIndex(text)
    return catalog && catalog.catalogId === verified.catalog.catalogId ? catalog : undefined
  } catch {
    return undefined
  }
}

/**
 * The marketplace repository's file API. Unlike its raw file pages it answers
 * cross-origin, so the app can read the published catalog with no session.
 */
const PUBLIC_CATALOG_FILES =
  'https://gitlab.com/api/v4/projects/adea-ai%2Fade%2Fplugins/repository/files'

const publicCatalogFile = (path: string, ref: string) =>
  `${PUBLIC_CATALOG_FILES}/${encodeURIComponent(path)}/raw?ref=${ref}`

/**
 * Loads the published browsing catalog with no account and no workspace.
 *
 * A device-local workspace has no hosted workspace for the Control Plane read
 * to authorize, and Plugins must still open. The marketplace publishes its
 * current `integrity.json` and navigation on `main` and each catalog's index
 * under its own id; the index is accepted only when it matches the digest
 * `integrity.json` states for it and carries the same catalog id. This is for
 * browsing: an install still goes through the verified Control Plane read.
 */
export async function loadPublicBrowsingCatalog(
  fetchImpl: typeof fetch = fetch
): Promise<{ catalog: RegistryCatalog; brandMarks: ReadonlyMap<string, string> } | undefined> {
  const read = async (path: string, ref: string) => {
    const response = await fetchImpl(publicCatalogFile(path, ref), {
      headers: { accept: 'application/json' },
    })
    return response.ok ? response.text() : undefined
  }
  try {
    const [integrityText, navigationText] = await Promise.all([
      read('generated/integrity.json', 'main'),
      read('generated/categories.v1.json', 'main'),
    ])
    if (!integrityText) return undefined
    const integrity: unknown = JSON.parse(integrityText)
    if (!isObject(integrity) || typeof integrity.catalogId !== 'string') return undefined
    const id = /^catalog:([0-9a-f]{64})$/.exec(integrity.catalogId)?.[1]
    const declared = declaredArtifactDigest(integrityText, 'catalog-index.v1.json')
    if (!id || !declared) return undefined
    const indexText = await read(`catalogs/${id}/catalog-index.v1.json`, 'catalog-assets')
    if (!indexText || (await canonicalDigest(indexText)) !== declared) return undefined
    const catalog = catalogFromIndex(indexText)
    if (!catalog || catalog.catalogId !== integrity.catalogId) return undefined
    // The navigation artifact only adds mirrored vendor marks; without a match the cards
    // fall back to the icons the index resolves.
    const marksTrusted =
      navigationText !== undefined &&
      (await canonicalDigest(navigationText)) ===
        declaredArtifactDigest(integrityText, 'categories.v1.json')
    return { catalog, brandMarks: marksTrusted ? compiledBrandMarks(navigationText) : new Map() }
  } catch {
    return undefined
  }
}

/**
 * Builds a catalog from the deduplicated product index.
 *
 * The index carries one record per product with the release facts an install
 * needs, plus the publisher and source a card shows. Reshaping it into the
 * catalog the mapper already consumes means browsing costs the index rather
 * than the full catalog, and every derived field keeps its existing definition.
 */
export function catalogFromIndex(indexText: string): RegistryCatalog | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(indexText)
  } catch {
    return undefined
  }
  if (!isObject(parsed) || !isObject(parsed.products)) return undefined
  const catalogId = typeof parsed.catalogId === 'string' ? parsed.catalogId : undefined
  if (!catalogId) return undefined
  const plugins: RegistryPlugin[] = []
  for (const [productKey, value] of Object.entries(parsed.products).toSorted(([a], [b]) =>
    a.localeCompare(b)
  )) {
    if (!isObject(value)) continue
    const release = isObject(value.release) ? value.release : undefined
    if (!release || typeof release.releaseId !== 'string') continue
    const product = value as Record<string, unknown>
    const provenance = isObject(product.provenance) ? product.provenance : {}
    const packages =
      typeof release.packageStatus === 'string' || typeof release.packageDigest === 'string'
        ? {
            agentPlugins: {
              ...(typeof release.packageStatus === 'string'
                ? { status: release.packageStatus }
                : {}),
              ...(typeof release.packageDigest === 'string'
                ? { packageDigest: release.packageDigest }
                : {}),
            },
          }
        : {}
    plugins.push({
      authors: Array.isArray(product.authors) ? product.authors.filter(isStringValue) : [],
      availableReleases: [
        {
          canonicalContentDigest: stringValue(release.canonicalContentDigest) ?? '',
          capabilities: Array.isArray(release.capabilities)
            ? release.capabilities.filter(isObject).map((capability) => ({
                name: stringValue(capability.name) ?? '',
                type: stringValue(capability.type) ?? '',
              }))
            : [],
          contentResolution:
            stringValue(release.contentResolution) === 'metadata-only'
              ? 'metadata-only'
              : 'complete',
          pluginSubdirectory: stringValue(provenance.pluginSubdirectory) ?? '.',
          releaseId: release.releaseId,
          releaseMetadata: packages,
          requiredConnectors: Array.isArray(release.requiredConnectors)
            ? release.requiredConnectors.filter(isStringValue)
            : [],
          requiredCredentials: Array.isArray(release.requiredCredentials)
            ? release.requiredCredentials.filter(isStringValue)
            : [],
          resolvedCommitSha: stringValue(release.sourceRevision) ?? '',
          resolvedRepositoryUrl: stringValue(provenance.repositoryUrl) ?? '',
        },
      ],
      capabilitySummary: isObject(product.capabilitySummary) ? product.capabilitySummary : {},
      categories: Array.isArray(product.categories) ? product.categories.filter(isStringValue) : [],
      currentReleaseId: release.releaseId,
      description: stringValue(product.description) ?? '',
      displayName: stringValue(product.displayName) ?? productKey,
      harnessCompatibility: isObject(product.compatibility) ? product.compatibility : {},
      icons: [],
      keywords: Array.isArray(product.keywords) ? product.keywords.filter(isStringValue) : [],
      license: { name: stringValue(product.license) ?? 'Unknown' },
      pluginId: stringValue(product.pluginId) ?? '',
      productGroupingKey: productKey,
      // The icon fallback chain resolves a brand mark by the plugin's upstream
      // name, so an index-derived plugin must carry it or those products lose
      // their icon entirely.
      upstreamPluginName: stringValue(product.upstreamName) ?? productKey,
      provenance: isObject(product.provenance) ? product.provenance : {},
      securityClassification: isObject(product.securityClassification)
        ? product.securityClassification
        : {},
      sourceId: stringValue(product.sourceId) ?? '',
      ...(typeof product.homepage === 'string' ? { homepage: product.homepage } : {}),
    } as unknown as RegistryPlugin)
  }
  return {
    catalogId,
    generatedAt: stringValue(parsed.generatedAt) ?? '',
    plugins,
    schemaVersion: 1,
    sources: [],
  } as RegistryCatalog
}

export function mapRegistryCatalog(
  catalog: RegistryCatalog,
  installations: readonly VerifiedRegistryCatalog['installations'][number][],
  /** Marks compiled by the marketplace, keyed by product key. */
  compiledMarks: ReadonlyMap<string, string> = new Map()
): readonly WorkspacePlugin[] {
  const states = new Map(installations.map((installation) => [installation.pluginId, installation]))
  return catalog.plugins.map((plugin) => {
    const release = plugin.availableReleases.find(
      (candidate) => candidate.releaseId === plugin.currentReleaseId
    )
    if (!release)
      throw new MarketplaceCatalogError(
        'verification-failure',
        `Current release is missing: ${plugin.pluginId}`
      )
    const installation = states.get(plugin.pluginId)
    const agentPlugins =
      release.agentPlugins ??
      (isObject(release.releaseMetadata['agentPlugins'])
        ? release.releaseMetadata['agentPlugins']
        : undefined)
    const agentPluginsStatus = agentPlugins ? agentPluginsStatusValue(agentPlugins['status']) : ''
    const packageDigest = agentPlugins ? digestValue(agentPlugins['packageDigest']) : undefined
    const installable =
      release.contentResolution !== 'metadata-only' && agentPluginsStatus !== 'unavailable'
    const releasePackageDigest = release.packageDigest ?? packageDigest
    const currentInstallation =
      installation &&
      installation.releaseId === release.releaseId &&
      installation.canonicalContentDigest === release.canonicalContentDigest &&
      (releasePackageDigest === undefined || installation.packageDigest === releasePackageDigest)
        ? installation
        : undefined
    const installationStatus = currentInstallation
      ? currentInstallation.state
      : installable
        ? 'available'
        : 'unavailable'
    const capabilities = release.capabilities.map((capability) => capability.name)
    const capabilityTypes = new Set(release.capabilities.map((capability) => capability.type))
    const connector =
      capabilityTypes.has('connector') ||
      capabilityTypes.has('mcp-server') ||
      release.requiredConnectors.length > 0
    const surfaces = [
      ...new Set(release.capabilities.map((capability) => surfaceForCapability(capability.type))),
    ]
    return {
      auth:
        release.requiredCredentials.length > 0
          ? release.requiredConnectors.length > 0
            ? 'oauth'
            : 'api-key'
          : 'workspace',
      authenticationPolicy: release.requiredCredentials.length > 0 ? 'on-install' : 'on-use',
      capabilities: capabilities.length > 0 ? capabilities : ['Plugin metadata'],
      categories: plugin.categories,
      category: categoryLabel(plugin.categories[0] ?? 'other'),
      contentResolution: release.contentResolution,
      description: plugin.description,
      harnessCompatibility: plugin.harnessCompatibility,
      homepage: plugin.homepage,
      iconKey: `registry:${plugin.pluginId}`,
      iconUrl: pluginIconUrl(plugin, compiledMarks.get(plugin.productGroupingKey)),
      icons: plugin.icons,
      id: plugin.pluginId,
      installed: installationStatus === 'installed',
      ...(currentInstallation?.installationId
        ? { installationId: currentInstallation.installationId }
        : {}),
      installationPolicy: installationStatus === 'unavailable' ? 'not-available' : 'available',
      ...(agentPluginsStatus ? { agentPluginsStatus } : {}),
      installationStatus,
      kind: connector ? 'connector' : 'skill',
      keywords: plugin.keywords,
      license: stringValue(plugin.license.name),
      licenseMetadata: plugin.license,
      name: plugin.displayName,
      authors: plugin.authors,
      ownership: 'public',
      pluginId: plugin.pluginId,
      productGroupingKey: plugin.productGroupingKey,
      provenance: plugin.provenance,
      publisher: plugin.authors[0] ?? plugin.sourceId,
      releaseId: release.releaseId,
      canonicalContentDigest: release.canonicalContentDigest,
      ...((release.packageDigest ?? packageDigest)
        ? { packageDigest: release.packageDigest ?? packageDigest }
        : {}),
      requiredConnectors: release.requiredConnectors,
      requiredCredentials: release.requiredCredentials,
      securityClassification: plugin.securityClassification,
      source: plugin.sourceId,
      sourceId: plugin.sourceId,
      sourceRevision: stringValue(plugin.provenance.resolvedCommitSha),
      sourceUrl: stringValue(plugin.provenance.repositoryUrl),
      surfaces,
      updateMetadata: release.releaseMetadata,
    } satisfies WorkspacePlugin
  })
}

export function categoryLabel(value: string): string {
  return value
    .split('-')
    .filter(Boolean)
    .map((part) => `${part[0]?.toLocaleUpperCase() ?? ''}${part.slice(1)}`)
    .join(' ')
}

/**
 * Reads and verifies the marketplace catalog. With `known`, the read names that snapshot: when the
 * Control Plane still has it (a 304, or an answer without artifacts), `known` is kept and only its
 * state is refreshed. Installations always come from their own paged read.
 */
export async function loadRegistryArtifacts(
  client: AgentHqApiClient,
  workspaceId: string,
  known?: VerifiedRegistryCatalog
): Promise<VerifiedRegistryCatalog> {
  const read = await readMarketplaceCatalog(client, workspaceId, {
    ...(known === undefined ? {} : { knownCatalogId: known.catalog.catalogId }),
    ...(known?.etag === undefined ? {} : { etag: known.etag }),
  })
  if (read.notModified) {
    if (known === undefined)
      throw new MarketplaceCatalogError(
        'verification-failure',
        'Control Plane answered an unconditional marketplace read as not modified'
      )
    return {
      ...known,
      ...(read.etag === undefined ? {} : { etag: read.etag }),
      installations: await readAllInstallations(client, workspaceId),
    }
  }
  const response = read.snapshot
  if (response.artifacts === undefined) {
    if (known === undefined || response.catalogId !== known.catalog.catalogId)
      throw new MarketplaceCatalogError(
        'verification-failure',
        'Control Plane returned a marketplace snapshot without its artifacts'
      )
    return {
      ...known,
      ...(read.etag === undefined ? {} : { etag: read.etag }),
      state: response.state,
      installations: await readAllInstallations(client, workspaceId),
    }
  }
  const { [LATEST_POINTER]: _latest, ...artifacts } = response.artifacts as Readonly<
    Record<string, string>
  >
  const verified = await verifyRegistryArtifacts(artifacts as RegistryArtifactBundle)
  if (
    response.catalogId !== verified.catalog.catalogId ||
    response.releaseId !== verified.releaseId
  ) {
    throw new MarketplaceCatalogError(
      'verification-failure',
      'Control Plane returned an inconsistent marketplace snapshot identity'
    )
  }
  return {
    ...verified,
    ...(read.etag === undefined ? {} : { etag: read.etag }),
    state: response.state,
    installations: await readAllInstallations(client, workspaceId, response),
  }
}

/** Bounds the installation walk: 100 pages of 100 is far past any real workspace. */
const MARKETPLACE_INSTALLATION_PAGES_MAX = 100

type InstallationsPage = Readonly<{
  installations?: readonly MarketplaceInstallationEntry[]
  installationsPage?: Readonly<{ nextCursor?: string }>
}>

/**
 * The Control Plane lists a workspace's installations at most 100 per read and names the next page
 * with `installationsPage.nextCursor`. Follow it to the end so the App Library sees every
 * installation; no cursor means done.
 *
 * A Control Plane before `installations/list` answers it 404. Until then the pages ride on the
 * catalog read: the first from `catalog` when this load had a full read, later ones from catalog
 * reads with a cursor.
 */
async function readAllInstallations(
  client: AgentHqApiClient,
  workspaceId: string,
  catalog?: MarketplaceCatalogSnapshot
): Promise<readonly MarketplaceInstallationEntry[]> {
  let next: (cursor: string | undefined) => Promise<InstallationsPage> = (cursor) =>
    listMarketplaceInstallations(client, workspaceId, cursor === undefined ? {} : { cursor })
  let first: InstallationsPage
  try {
    first = await next(undefined)
  } catch (error) {
    if (!(error instanceof ApiClientError) || error.status !== 404) throw error
    next = async (cursor) => {
      const read = await readMarketplaceCatalog(
        client,
        workspaceId,
        cursor === undefined ? {} : { cursor }
      )
      return read.notModified ? {} : read.snapshot
    }
    first = catalog?.installations === undefined ? await next(undefined) : catalog
  }
  const installations = [...(first.installations ?? [])]
  const seen = new Set<string>()
  let cursor = first.installationsPage?.nextCursor
  for (let pages = 1; cursor !== undefined; pages += 1) {
    if (seen.has(cursor) || pages >= MARKETPLACE_INSTALLATION_PAGES_MAX)
      throw new MarketplaceCatalogError(
        'unavailable',
        'Control Plane did not finish listing marketplace installations'
      )
    seen.add(cursor)
    const page = await next(cursor)
    installations.push(...(page.installations ?? []))
    cursor = page.installationsPage?.nextCursor
  }
  return installations
}

export function installationResponseState(
  response: ApiMarketplaceInstallResponse
): WorkspacePluginInstallationStatus {
  return response.state
}

function parsePlugin(value: unknown, index: number): RegistryPlugin {
  const plugin = requireObject(value, `catalog.plugins[${index}]`) as JsonObject & {
    authors?: unknown
    availableReleases: readonly unknown[]
    capabilitySummary?: unknown
    categories: readonly unknown[]
    currentReleaseId: string
    description?: unknown
    displayName: string
    harnessCompatibility: JsonObject
    homepage?: unknown
    icons: readonly unknown[]
    keywords?: unknown
    license: JsonObject
    pluginId: string
    productGroupingKey?: unknown
    provenance: JsonObject
    securityClassification: JsonObject
    sourceId: string
  }
  if (
    !/^plugin:[a-z0-9-]+:[a-z0-9][a-z0-9-]{1,127}$/.test(stringValue(plugin.pluginId)) ||
    !stringValue(plugin.displayName) ||
    !Array.isArray(plugin.categories) ||
    !Array.isArray(plugin.icons) ||
    !stringValue(plugin.sourceId) ||
    !/^release:[a-f0-9]{64}$/.test(stringValue(plugin.currentReleaseId)) ||
    !Array.isArray(plugin.availableReleases) ||
    !isObject(plugin.harnessCompatibility) ||
    !isObject(plugin.license) ||
    !isObject(plugin.provenance) ||
    !isObject(plugin.securityClassification)
  ) {
    throw new MarketplaceCatalogError(
      'verification-failure',
      `Marketplace plugin schema is invalid: ${plugin.pluginId || index}`
    )
  }
  if (
    !plugin.categories.every(isString) ||
    !plugin.icons.every(isString) ||
    (plugin.authors !== undefined &&
      (!Array.isArray(plugin.authors) || !plugin.authors.every(isString))) ||
    (plugin.keywords !== undefined &&
      (!Array.isArray(plugin.keywords) || !plugin.keywords.every(isString)))
  ) {
    throw new MarketplaceCatalogError(
      'verification-failure',
      `Marketplace plugin metadata is malformed: ${plugin.pluginId || index}`
    )
  }
  const releases = plugin.availableReleases.map((release, releaseIndex) =>
    parseRelease(release, `${index}.${releaseIndex}`)
  )
  if (!releases.some((release) => release.releaseId === plugin.currentReleaseId)) {
    throw new MarketplaceCatalogError(
      'verification-failure',
      `Current release is invalid: ${plugin.pluginId}`
    )
  }
  return {
    ...plugin,
    pluginId: plugin.pluginId,
    displayName: plugin.displayName,
    description: stringValue(plugin.description),
    productGroupingKey: stringValue(plugin.productGroupingKey),
    categories: plugin.categories,
    keywords: Array.isArray(plugin.keywords) ? plugin.keywords : [],
    authors: Array.isArray(plugin.authors) ? plugin.authors : [],
    homepage: stringValue(plugin.homepage) || undefined,
    icons: plugin.icons.filter(isString),
    sourceId: plugin.sourceId,
    currentReleaseId: plugin.currentReleaseId,
    availableReleases: releases,
    capabilitySummary: requireObject(plugin.capabilitySummary ?? {}, 'capabilitySummary'),
    harnessCompatibility: plugin.harnessCompatibility,
    license: plugin.license,
    provenance: plugin.provenance,
    securityClassification: plugin.securityClassification,
  }
}

function parseRelease(value: unknown, index: string): RegistryRelease {
  const release = requireObject(value, `catalog.release[${index}]`) as JsonObject & {
    canonicalContentDigest: string
    capabilities: readonly unknown[]
    contentResolution: string
    releaseId: string
    releaseMetadata: JsonObject
    requiredConnectors: readonly unknown[]
    requiredCredentials: readonly unknown[]
  }
  if (
    !/^release:[a-f0-9]{64}$/.test(stringValue(release.releaseId)) ||
    !/^sha256:[a-f0-9]{64}$/.test(stringValue(release.canonicalContentDigest)) ||
    !['complete', 'metadata-only'].includes(stringValue(release.contentResolution)) ||
    !Array.isArray(release.requiredConnectors) ||
    !Array.isArray(release.requiredCredentials) ||
    !Array.isArray(release.capabilities) ||
    !isObject(release.releaseMetadata)
  )
    throw new MarketplaceCatalogError(
      'verification-failure',
      `Marketplace release schema is invalid: ${index}`
    )
  if (
    !release.requiredConnectors.every(isString) ||
    !release.requiredCredentials.every(isString) ||
    !release.capabilities.every(isObject)
  )
    throw new MarketplaceCatalogError(
      'verification-failure',
      `Marketplace release metadata is malformed: ${index}`
    )
  return {
    ...release,
    releaseId: release.releaseId,
    canonicalContentDigest: release.canonicalContentDigest,
    contentResolution: release.contentResolution as RegistryRelease['contentResolution'],
    requiredConnectors: release.requiredConnectors,
    requiredCredentials: release.requiredCredentials,
    capabilities: release.capabilities.map(
      (capability) =>
        requireObject(capability, 'capability') as RegistryRelease['capabilities'][number]
    ),
    releaseMetadata: release.releaseMetadata,
    ...(isObject(release.releaseMetadata['agentPlugins'])
      ? {
          agentPlugins: release.releaseMetadata['agentPlugins'],
          ...(digestValue(release.releaseMetadata['agentPlugins']['packageDigest'])
            ? {
                packageDigest: digestValue(
                  release.releaseMetadata['agentPlugins']['packageDigest']
                ),
              }
            : {}),
        }
      : {}),
  }
}

function surfaceForCapability(
  type: string
): 'agent' | 'app' | 'command' | 'hook' | 'mcp' | 'skill' {
  if (type === 'mcp-server' || type === 'connector') return 'mcp'
  if (type === 'command') return 'command'
  if (type === 'agent') return 'agent'
  if (type === 'hook') return 'hook'
  return 'skill'
}

function requireObject(value: unknown, name: string): JsonObject {
  if (!isObject(value))
    throw new MarketplaceCatalogError('verification-failure', `${name} must be an object`)
  return value
}

function isStringValue(value: unknown): value is string {
  return typeof value === 'string'
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isObject(value) && Object.values(value).every(isString)
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function digestValue(value: unknown): string | undefined {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/u.test(value) ? value : undefined
}

function agentPluginsStatusValue(value: unknown): 'portable' | 'partial' | 'unavailable' | '' {
  return value === 'portable' || value === 'partial' || value === 'unavailable' ? value : ''
}

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}
