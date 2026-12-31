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
  WorkspacePluginSurface,
  WorkspacePluginInstallationStatus,
  WorkspacePluginsProviderState,
} from './platform'

import { mirroredIconUrl } from './mirrored-icon'

type JsonObject = Record<string, unknown>

const textEncoder = new TextEncoder()
const HEX_BYTES = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'))
const QUOTED_KEY_CACHE: Record<string, string> = Object.create(null)
const QUOTED_KEY_CACHE_LIMIT = 2048
const QUOTED_KEY_MAX_LENGTH = 256
let quotedKeyCacheSize = 0

function quotedKey(key: string): string {
  const cached = QUOTED_KEY_CACHE[key]
  if (cached !== undefined) return cached
  const quoted = JSON.stringify(key)
  if (key.length <= QUOTED_KEY_MAX_LENGTH && quotedKeyCacheSize < QUOTED_KEY_CACHE_LIMIT) {
    QUOTED_KEY_CACHE[key] = quoted
    quotedKeyCacheSize += 1
  }
  return quoted
}

/** Mirrored URLs are immutable, so validating one once serves every card and refresh that names it. */
const MIRRORED_ICON_CACHE_LIMIT = 1024
const MIRRORED_ICON_MAX_LENGTH = 2048
const mirroredIconCache = new Map<string, string>()

function cachedMirroredIconUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const cached = mirroredIconCache.get(value)
  if (cached !== undefined) return cached === '' ? undefined : cached
  const resolved = mirroredIconUrl(value)
  if (value.length <= MIRRORED_ICON_MAX_LENGTH) rememberMirroredIcon(value, resolved)
  if (resolved !== undefined && resolved !== value && resolved.length <= MIRRORED_ICON_MAX_LENGTH)
    rememberMirroredIcon(resolved, resolved)
  return resolved
}

function rememberMirroredIcon(value: string, resolved: string | undefined): void {
  if (mirroredIconCache.size >= MIRRORED_ICON_CACHE_LIMIT) {
    const oldest = mirroredIconCache.keys().next().value
    if (oldest !== undefined) mirroredIconCache.delete(oldest)
  }
  mirroredIconCache.set(value, resolved ?? '')
}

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
  return brandMarksFromNavigation(parsed)
}

function brandMarksFromNavigation(parsed: unknown): ReadonlyMap<string, string> {
  if (!isObject(parsed) || !isObject(parsed.brandMarks)) return new Map()
  const marks = new Map<string, string>()
  for (const [productKey, url] of Object.entries(parsed.brandMarks)) {
    const mirrored = cachedMirroredIconUrl(url)
    if (mirrored) marks.set(productKey, mirrored)
  }
  return marks
}

/** The mirrored mark each product in a verified browsing index carries, keyed by product key. */
function indexBrandMarksFromParsed(parsed: unknown): ReadonlyMap<string, string> {
  const marks = new Map<string, string>()
  if (!isObject(parsed) || !isObject(parsed.products)) return marks
  for (const [productKey, product] of Object.entries(parsed.products)) {
    const url = isObject(product) && isObject(product.icon) ? product.icon.assetUrl : undefined
    const mirrored = cachedMirroredIconUrl(url)
    if (mirrored) marks.set(productKey, mirrored)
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
  if (Array.isArray(value)) {
    let out = '['
    for (let index = 0; index < value.length; index += 1) {
      if (index > 0) out += ','
      if (index in value) out += canonicalJson(value[index])
    }
    return `${out}]`
  }
  const object = value as JsonObject
  // Object.keys returns a fresh array, so in-place sorting avoids a second copy.
  // eslint-disable-next-line unicorn/no-array-sort
  const keys = Object.keys(object).sort()
  let out = '{'
  for (let index = 0; index < keys.length; index += 1) {
    if (index > 0) out += ','
    const key = keys[index]!
    out += `${quotedKey(key)}:${canonicalJson(object[key])}`
  }
  return `${out}}`
}

function digestHex(digest: ArrayBuffer): string {
  const bytes = new Uint8Array(digest)
  let hex = ''
  for (let index = 0; index < bytes.length; index += 1) hex += HEX_BYTES[bytes[index]!]!
  return `sha256:${hex}`
}

async function digestText(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', textEncoder.encode(text))
  return digestHex(digest)
}

export async function canonicalDigest(value: unknown): Promise<string> {
  return digestText(canonicalJson(value))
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
  const rawCatalog = requireObject(
    parseJsonArtifact(artifacts['catalog.v1.json'], 'catalog.v1.json'),
    'catalog.v1.json'
  )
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
  const { catalogId: _catalogId, ...catalogBody } = rawCatalog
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
    brandMarks: brandMarksFromNavigation(categories),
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
  const plugins: RegistryPlugin[] = []
  const ids = new Set<string>()
  let duplicatePluginId: string | undefined
  for (let index = 0; index < candidate.plugins.length; index += 1) {
    const plugin = parsePlugin(candidate.plugins[index], index)
    plugins.push(plugin)
    if (ids.has(plugin.pluginId)) {
      if (duplicatePluginId === undefined) duplicatePluginId = plugin.pluginId
    } else {
      ids.add(plugin.pluginId)
    }
  }
  if (duplicatePluginId !== undefined) {
    throw new MarketplaceCatalogError(
      'verification-failure',
      `Duplicate marketplace pluginId: ${duplicatePluginId}`
    )
  }
  return {
    schemaVersion: 1,
    catalogId: candidate.catalogId,
    generatedAt: candidate.generatedAt,
    sources: candidate.sources.map((source) => requireObject(source, 'catalog source')),
    plugins,
  }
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

function declaredArtifactDigestFrom(integrity: unknown, name: string): string | undefined {
  if (!isObject(integrity) || !isStringRecord(integrity.files)) return undefined
  return integrity.files[name]
}

/** The digest `integrity.json` declares for an artifact, when it declares one. */
function declaredArtifactDigest(integrityText: string, name: string): string | undefined {
  try {
    return declaredArtifactDigestFrom(JSON.parse(integrityText), name)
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
 * `integrity.json` states for it and carries the same catalog id; main's own
 * snapshot of the index is the fallback when the asset branch lacks it. This is for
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
    const declared = declaredArtifactDigestFrom(integrity, 'catalog-index.v1.json')
    if (!id || !declared) return undefined
    // The asset branch keeps every published index by id. When it is missing (never published, or
    // being republished) main's snapshot carries the same index beside the integrity.json just read;
    // either copy is accepted only when it matches the declared digest.
    let indexText = await read(`catalogs/${id}/catalog-index.v1.json`, 'catalog-assets')
    let indexDigest = indexText === undefined ? undefined : await canonicalDigest(indexText)
    if (indexDigest !== declared) {
      indexText = await read('generated/catalog-index.v1.json', 'main')
      indexDigest = indexText === undefined ? undefined : await canonicalDigest(indexText)
    }
    if (indexText === undefined || indexDigest !== declared) return undefined
    let parsedIndex: unknown
    try {
      parsedIndex = JSON.parse(indexText)
    } catch {
      return undefined
    }
    const catalog = catalogFromParsedIndex(parsedIndex)
    if (!catalog || catalog.catalogId !== integrity.catalogId) return undefined
    // Marks are the mirrored files the catalog compiled: the verified index's own, then the
    // navigation artifact's. Without one a card draws the logo initials.
    const marksTrusted =
      navigationText !== undefined &&
      (await canonicalDigest(navigationText)) ===
        declaredArtifactDigestFrom(integrity, 'categories.v1.json')
    const brandMarks = new Map(indexBrandMarksFromParsed(parsedIndex))
    if (marksTrusted && navigationText !== undefined) {
      let navigation: unknown
      try {
        navigation = JSON.parse(navigationText)
      } catch {
        navigation = undefined
      }
      for (const [key, url] of brandMarksFromNavigation(navigation)) brandMarks.set(key, url)
    }
    return { catalog, brandMarks }
  } catch {
    return undefined
  }
}

const compareProductKeys = new Intl.Collator().compare

function stringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  for (let index = 0; index < value.length; index += 1) {
    if (typeof value[index] !== 'string') return value.filter(isStringValue)
  }
  return value as readonly string[]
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
  return catalogFromParsedIndex(parsed)
}

function catalogFromParsedIndex(parsed: unknown): RegistryCatalog | undefined {
  if (!isObject(parsed) || !isObject(parsed.products)) return undefined
  const catalogId = typeof parsed.catalogId === 'string' ? parsed.catalogId : undefined
  if (!catalogId) return undefined
  const products = parsed.products
  const plugins: RegistryPlugin[] = []
  // Object.keys returns a fresh array, so in-place sorting avoids a second copy.
  // eslint-disable-next-line unicorn/no-array-sort
  const productKeys = Object.keys(products).sort(compareProductKeys)
  for (const productKey of productKeys) {
    const value = products[productKey]
    if (!isObject(value)) continue
    const release = isObject(value.release) ? value.release : undefined
    if (!release || typeof release.releaseId !== 'string') continue
    const product = value as Record<string, unknown>
    const provenance = isObject(product.provenance) ? product.provenance : {}
    const hasPackageStatus = typeof release.packageStatus === 'string'
    const hasPackageDigest = typeof release.packageDigest === 'string'
    let releaseMetadata: JsonObject = {}
    if (hasPackageStatus || hasPackageDigest) {
      const agentPlugins: JsonObject = {}
      if (hasPackageStatus) agentPlugins.status = release.packageStatus
      if (hasPackageDigest) agentPlugins.packageDigest = release.packageDigest
      releaseMetadata = { agentPlugins }
    }
    const capabilities: { name: string; type: string }[] = []
    if (Array.isArray(release.capabilities)) {
      for (const capability of release.capabilities) {
        if (!isObject(capability)) continue
        capabilities.push({
          name: stringValue(capability.name),
          type: stringValue(capability.type),
        })
      }
    }
    plugins.push({
      authors: stringArray(product.authors),
      availableReleases: [
        {
          canonicalContentDigest: stringValue(release.canonicalContentDigest),
          capabilities,
          contentResolution:
            stringValue(release.contentResolution) === 'metadata-only'
              ? 'metadata-only'
              : 'complete',
          pluginSubdirectory: stringValue(provenance.pluginSubdirectory) ?? '.',
          releaseId: release.releaseId,
          releaseMetadata,
          requiredConnectors: stringArray(release.requiredConnectors),
          requiredCredentials: stringArray(release.requiredCredentials),
          resolvedCommitSha: stringValue(release.sourceRevision),
          resolvedRepositoryUrl: stringValue(provenance.repositoryUrl),
        },
      ],
      capabilitySummary: isObject(product.capabilitySummary) ? product.capabilitySummary : {},
      categories: stringArray(product.categories),
      currentReleaseId: release.releaseId,
      description: stringValue(product.description),
      displayName: stringValue(product.displayName) ?? productKey,
      harnessCompatibility: isObject(product.compatibility) ? product.compatibility : {},
      icons: [],
      keywords: stringArray(product.keywords),
      license: { name: stringValue(product.license) ?? 'Unknown' },
      pluginId: stringValue(product.pluginId),
      productGroupingKey: productKey,
      upstreamPluginName: stringValue(product.upstreamName) ?? productKey,
      provenance,
      securityClassification: isObject(product.securityClassification)
        ? product.securityClassification
        : {},
      sourceId: stringValue(product.sourceId),
      ...(typeof product.homepage === 'string' ? { homepage: product.homepage } : {}),
    } as unknown as RegistryPlugin)
  }
  return {
    catalogId,
    generatedAt: stringValue(parsed.generatedAt),
    plugins,
    schemaVersion: 1,
    sources: [],
  } as RegistryCatalog
}

type RegistryInstallation = VerifiedRegistryCatalog['installations'][number]

type InstallationSnapshot = Readonly<{
  pluginIds: readonly string[]
  releaseIds: readonly string[]
  contentDigests: readonly string[]
  packageDigests: readonly (string | undefined)[]
  installationIds: readonly (string | undefined)[]
  states: readonly WorkspacePluginInstallationStatus[]
}>

type MappedCatalogEntry = Readonly<{
  plugins: readonly RegistryPlugin[]
  pluginCount: number
  marks: ReadonlyMap<string, string>
  installations: InstallationSnapshot
  result: readonly WorkspacePlugin[]
}>

const EMPTY_COMPILED_MARKS: ReadonlyMap<string, string> = new Map()
const mappedCatalogCache = new WeakMap<RegistryCatalog, MappedCatalogEntry[]>()
const MAPPED_CATALOG_CACHE_LIMIT = 4

function snapshotInstallations(
  installations: readonly RegistryInstallation[]
): InstallationSnapshot {
  const pluginIds: string[] = []
  const releaseIds: string[] = []
  const contentDigests: string[] = []
  const packageDigests: (string | undefined)[] = []
  const installationIds: (string | undefined)[] = []
  const states: WorkspacePluginInstallationStatus[] = []
  for (const installation of installations) {
    pluginIds.push(installation.pluginId)
    releaseIds.push(installation.releaseId)
    contentDigests.push(installation.canonicalContentDigest)
    packageDigests.push(installation.packageDigest)
    installationIds.push(installation.installationId)
    states.push(installation.state)
  }
  return { pluginIds, releaseIds, contentDigests, packageDigests, installationIds, states }
}

function sameInstallations(
  snapshot: InstallationSnapshot,
  installations: readonly RegistryInstallation[]
): boolean {
  if (snapshot.states.length !== installations.length) return false
  for (let index = 0; index < installations.length; index += 1) {
    const installation = installations[index]!
    if (
      installation.pluginId !== snapshot.pluginIds[index] ||
      installation.releaseId !== snapshot.releaseIds[index] ||
      installation.canonicalContentDigest !== snapshot.contentDigests[index] ||
      installation.packageDigest !== snapshot.packageDigests[index] ||
      installation.installationId !== snapshot.installationIds[index] ||
      installation.state !== snapshot.states[index]
    )
      return false
  }
  return true
}

export function mapRegistryCatalog(
  catalog: RegistryCatalog,
  installations: readonly RegistryInstallation[],
  /** Marks compiled by the marketplace, keyed by product key. */
  compiledMarks: ReadonlyMap<string, string> = EMPTY_COMPILED_MARKS
): readonly WorkspacePlugin[] {
  const plugins = catalog.plugins
  const entries = mappedCatalogCache.get(catalog)
  if (entries !== undefined) {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]!
      if (
        entry.plugins === plugins &&
        entry.pluginCount === plugins.length &&
        entry.marks === compiledMarks &&
        sameInstallations(entry.installations, installations)
      )
        return entry.result
    }
  }
  const result = mapRegistryPlugins(plugins, installations, compiledMarks)
  const entry: MappedCatalogEntry = {
    plugins,
    pluginCount: plugins.length,
    marks: compiledMarks,
    installations: snapshotInstallations(installations),
    result,
  }
  if (entries === undefined) {
    mappedCatalogCache.set(catalog, [entry])
  } else {
    entries.push(entry)
    if (entries.length > MAPPED_CATALOG_CACHE_LIMIT) entries.shift()
  }
  return result
}

function mapRegistryPlugins(
  plugins: readonly RegistryPlugin[],
  installations: readonly RegistryInstallation[],
  compiledMarks: ReadonlyMap<string, string>
): readonly WorkspacePlugin[] {
  const states = new Map<string, RegistryInstallation>()
  for (const installation of installations) states.set(installation.pluginId, installation)
  const categories = new Map<string, string>()
  return plugins.map((plugin) => {
    const pluginId = plugin.pluginId
    const currentReleaseId = plugin.currentReleaseId
    const availableReleases = plugin.availableReleases
    let release: RegistryRelease | undefined
    if (availableReleases.length > 0 && availableReleases[0]!.releaseId === currentReleaseId) {
      release = availableReleases[0]!
    } else {
      for (let index = 1; index < availableReleases.length; index += 1) {
        const candidate = availableReleases[index]!
        if (candidate.releaseId === currentReleaseId) {
          release = candidate
          break
        }
      }
    }
    if (!release)
      throw new MarketplaceCatalogError(
        'verification-failure',
        `Current release is missing: ${pluginId}`
      )
    const installation = states.get(pluginId)
    const agentPlugins =
      release.agentPlugins ??
      (isObject(release.releaseMetadata['agentPlugins'])
        ? release.releaseMetadata['agentPlugins']
        : undefined)
    const agentPluginsStatus = agentPlugins ? agentPluginsStatusValue(agentPlugins['status']) : ''
    const packageDigest = agentPlugins ? digestValue(agentPlugins['packageDigest']) : undefined
    // A release with Agent Plugins components needs a verified installation plan, which nothing
    // serves yet: `requestInstall` refuses it, so the list doesn't offer it.
    const installable = release.contentResolution !== 'metadata-only' && !agentPlugins
    const releasePackageDigest = release.packageDigest ?? packageDigest
    const currentInstallation =
      installation &&
      installation.releaseId === release.releaseId &&
      installation.canonicalContentDigest === release.canonicalContentDigest &&
      (releasePackageDigest === undefined || installation.packageDigest === releasePackageDigest)
        ? installation
        : undefined
    // What a workspace installed from an earlier release stays its own to remove while the current
    // release can't be added.
    const ownInstallation = currentInstallation ?? (installable ? undefined : installation)
    const installationStatus = ownInstallation
      ? ownInstallation.state
      : installable
        ? 'available'
        : 'unavailable'
    const pluginCategories = plugin.categories
    const categoryKey = pluginCategories[0] ?? 'other'
    let category = categories.get(categoryKey)
    if (category === undefined) {
      category = categoryLabel(categoryKey)
      categories.set(categoryKey, category)
    }
    const capabilities: string[] = []
    const surfaces: WorkspacePluginSurface[] = []
    for (const capability of release.capabilities) {
      capabilities.push(capability.name)
      const surface = surfaceForCapability(capability.type)
      if (!surfaces.includes(surface)) surfaces.push(surface)
    }
    const connector = surfaces.includes('mcp') || release.requiredConnectors.length > 0
    const authors = plugin.authors
    const productGroupingKey = plugin.productGroupingKey
    const provenance = plugin.provenance
    const sourceId = plugin.sourceId
    const license = plugin.license
    return {
      auth:
        release.requiredCredentials.length > 0
          ? release.requiredConnectors.length > 0
            ? 'oauth'
            : 'api-key'
          : 'workspace',
      authenticationPolicy: release.requiredCredentials.length > 0 ? 'on-install' : 'on-use',
      capabilities: capabilities.length > 0 ? capabilities : ['Plugin metadata'],
      categories: pluginCategories,
      category,
      contentResolution: release.contentResolution,
      description: plugin.description,
      harnessCompatibility: plugin.harnessCompatibility,
      homepage: plugin.homepage,
      iconKey: `registry:${pluginId}`,
      // Only the mark the catalog compiled and mirrored at publication: a logo is never looked up
      // at render time from a favicon or icon service, nor loaded from a vendor's own URL, since
      // either would tell that host which plugins this person browses (docs/privacy.md).
      iconUrl: cachedMirroredIconUrl(compiledMarks.get(productGroupingKey)),
      iconProductKey: productGroupingKey,
      icons: plugin.icons,
      id: pluginId,
      installed: installationStatus === 'installed',
      ...(ownInstallation?.installationId
        ? { installationId: ownInstallation.installationId }
        : {}),
      installationPolicy: installationStatus === 'unavailable' ? 'not-available' : 'available',
      ...(agentPluginsStatus ? { agentPluginsStatus } : {}),
      installationStatus,
      kind: connector ? 'connector' : 'skill',
      keywords: plugin.keywords,
      license: stringValue(license.name),
      licenseMetadata: license,
      name: plugin.displayName,
      authors,
      ownership: 'public',
      pluginId,
      productGroupingKey,
      provenance,
      publisher: authors[0] ?? sourceId,
      releaseId: release.releaseId,
      canonicalContentDigest: release.canonicalContentDigest,
      ...(releasePackageDigest ? { packageDigest: releasePackageDigest } : {}),
      requiredConnectors: release.requiredConnectors,
      requiredCredentials: release.requiredCredentials,
      securityClassification: plugin.securityClassification,
      source: sourceId,
      sourceId,
      sourceRevision: stringValue(provenance.resolvedCommitSha),
      sourceUrl: stringValue(provenance.repositoryUrl),
      surfaces,
      updateMetadata: release.releaseMetadata,
    } satisfies WorkspacePlugin
  })
}

export function categoryLabel(value: string): string {
  let label = ''
  let start = 0
  let first = true
  for (let index = 0; index <= value.length; index += 1) {
    if (index !== value.length && value.charCodeAt(index) !== 45) continue
    if (index > start) {
      const part = value.slice(start, index)
      const upper = part[0]?.toLocaleUpperCase() ?? ''
      label += `${first ? '' : ' '}${upper}${part.slice(1)}`
      first = false
    }
    start = index + 1
  }
  return label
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
  const pluginId = stringValue(plugin.pluginId)
  const displayName = stringValue(plugin.displayName)
  const sourceId = stringValue(plugin.sourceId)
  const currentReleaseId = stringValue(plugin.currentReleaseId)
  if (
    !/^plugin:[a-z0-9-]+:[a-z0-9][a-z0-9-]{1,127}$/.test(pluginId) ||
    !displayName ||
    !Array.isArray(plugin.categories) ||
    !Array.isArray(plugin.icons) ||
    !sourceId ||
    !/^release:[a-f0-9]{64}$/.test(currentReleaseId) ||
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
    !plugin.categories.every(isStringValue) ||
    !plugin.icons.every(isStringValue) ||
    (plugin.authors !== undefined &&
      (!Array.isArray(plugin.authors) || !plugin.authors.every(isStringValue))) ||
    (plugin.keywords !== undefined &&
      (!Array.isArray(plugin.keywords) || !plugin.keywords.every(isStringValue)))
  ) {
    throw new MarketplaceCatalogError(
      'verification-failure',
      `Marketplace plugin metadata is malformed: ${plugin.pluginId || index}`
    )
  }
  const releases: RegistryRelease[] = []
  let hasCurrentRelease = false
  for (let releaseIndex = 0; releaseIndex < plugin.availableReleases.length; releaseIndex += 1) {
    const release = parseRelease(plugin.availableReleases[releaseIndex], `${index}.${releaseIndex}`)
    releases.push(release)
    if (release.releaseId === currentReleaseId) hasCurrentRelease = true
  }
  if (!hasCurrentRelease) {
    throw new MarketplaceCatalogError(
      'verification-failure',
      `Current release is invalid: ${pluginId}`
    )
  }
  return {
    ...plugin,
    pluginId,
    displayName,
    description: stringValue(plugin.description),
    productGroupingKey: stringValue(plugin.productGroupingKey),
    categories: plugin.categories as readonly string[],
    keywords: Array.isArray(plugin.keywords) ? (plugin.keywords as readonly string[]) : [],
    authors: Array.isArray(plugin.authors) ? (plugin.authors as readonly string[]) : [],
    homepage: stringValue(plugin.homepage) || undefined,
    icons: plugin.icons as readonly string[],
    sourceId,
    currentReleaseId,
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
  const releaseId = stringValue(release.releaseId)
  const canonicalContentDigest = stringValue(release.canonicalContentDigest)
  const contentResolution = stringValue(release.contentResolution)
  if (
    !/^release:[a-f0-9]{64}$/.test(releaseId) ||
    !/^sha256:[a-f0-9]{64}$/.test(canonicalContentDigest) ||
    !['complete', 'metadata-only'].includes(contentResolution) ||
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
    !release.requiredConnectors.every(isStringValue) ||
    !release.requiredCredentials.every(isStringValue) ||
    !release.capabilities.every(isObject)
  )
    throw new MarketplaceCatalogError(
      'verification-failure',
      `Marketplace release metadata is malformed: ${index}`
    )
  const releaseMetadata = release.releaseMetadata
  const agentPlugins = isObject(releaseMetadata['agentPlugins'])
    ? releaseMetadata['agentPlugins']
    : undefined
  const packageDigest = agentPlugins ? digestValue(agentPlugins['packageDigest']) : undefined
  return {
    ...release,
    releaseId,
    canonicalContentDigest,
    contentResolution: contentResolution as RegistryRelease['contentResolution'],
    requiredConnectors: release.requiredConnectors as readonly string[],
    requiredCredentials: release.requiredCredentials as readonly string[],
    capabilities: release.capabilities as unknown as RegistryRelease['capabilities'],
    releaseMetadata,
    ...(agentPlugins
      ? {
          agentPlugins,
          ...(packageDigest ? { packageDigest } : {}),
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

function isStringRecord(value: unknown): value is Record<string, string> {
  return isObject(value) && Object.values(value).every(isStringValue)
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
