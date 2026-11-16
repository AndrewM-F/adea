import type { AgentHqApiClient } from './client/client'
import { ApiClientError } from './client/errors'

/**
 * The marketplace reads that revalidate and page on their own: the catalog read sends the snapshot
 * the caller already verified (`knownCatalogId`) and its ETag, and installations come from their own
 * paged read instead of riding on the catalog. They go over the client's signed-in transport.
 */
type MarketplaceTransport = Pick<AgentHqApiClient, 'syncTransport'>

/** The catalog artifacts a full read carries. A release may carry more; each is declared in `integrity.json`. */
export type MarketplaceCatalogArtifacts = Readonly<{
  'catalog.v1.json': string
  'catalog-summary.v1.json': string
  'categories.v1.json': string
  'compatibility.v1.json': string
  'integrity.json': string
  'sources.lock.json': string
  'catalog-index.v1.json'?: string
}>

export type MarketplaceInstallationEntry = Readonly<{
  pluginId: string
  releaseId: string
  canonicalContentDigest: string
  /** The handle for installation get and uninstall. */
  installationId?: string
  installationInstanceId?: string
  packageDigest?: string
  state: 'pending-authorization' | 'unavailable' | 'rejected-by-policy' | 'installed' | 'superseded'
}>

export type MarketplaceInstallationsPage = Readonly<{
  installations: readonly MarketplaceInstallationEntry[]
  /** Present while more installations remain; pass `nextCursor` back as `cursor`. */
  installationsPage?: Readonly<{ nextCursor?: string }>
}>

export type MarketplaceCatalogSnapshot = Readonly<{
  catalogId: string
  releaseId: string
  state: 'ready' | 'stale'
  /** Absent when the read named this snapshot as already known. */
  artifacts?: MarketplaceCatalogArtifacts
  /**
   * The first installations page. Only a Control Plane before `installations/list` sends it; it goes
   * away with Control Plane contract 5.
   */
  installations?: MarketplaceInstallationsPage['installations']
  installationsPage?: MarketplaceInstallationsPage['installationsPage']
}>

export type MarketplaceCatalogRead =
  | Readonly<{ notModified: true; etag?: string }>
  | Readonly<{ notModified: false; etag?: string; snapshot: MarketplaceCatalogSnapshot }>

async function post(
  client: MarketplaceTransport,
  path: string,
  body: unknown,
  extraHeaders: Readonly<Record<string, string>> = {}
): Promise<Response> {
  const transport = client.syncTransport()
  const headers = new Headers(transport.authHeaders())
  headers.set('Accept', 'application/json')
  headers.set('Content-Type', 'application/json')
  for (const [name, value] of Object.entries(extraHeaders)) headers.set(name, value)
  const base = transport.baseUrl.replace(/\/$/, '')
  return transport.fetch(`${base}${path}`, {
    body: JSON.stringify(body),
    // The same rule as the client: the desktop shell signs in by header, a browser by cookie.
    credentials: headers.get('X-Adea-Client') === 'desktop' ? 'omit' : 'include',
    headers,
    method: 'POST',
  })
}

async function failure(response: Response): Promise<ApiClientError> {
  let code: string | undefined
  let message: string | undefined
  try {
    const payload = (await response.json()) as {
      code?: unknown
      error?: unknown
      message?: unknown
    }
    const named = payload.code ?? payload.error
    code = typeof named === 'string' ? named : undefined
    message = typeof payload.message === 'string' ? payload.message : undefined
  } catch {
    // A non-JSON failure body keeps the status text.
  }
  return new ApiClientError(message ?? response.statusText, response.status, code)
}

/** Streaming proxies forward the Control Plane envelope verbatim, so the payload can arrive in `data`. */
function unwrap(parsed: unknown): unknown {
  return parsed !== null &&
    typeof parsed === 'object' &&
    'data' in parsed &&
    parsed.data !== undefined
    ? parsed.data
    : parsed
}

/**
 * Reads the marketplace catalog. With `knownCatalogId`, a Control Plane that still has that snapshot
 * answers without artifacts; with `etag`, an unchanged answer is a 304 (`notModified`). A Control Plane
 * on contract 4 ignores `knownCatalogId` and sends the full snapshot.
 */
export async function readMarketplaceCatalog(
  client: MarketplaceTransport,
  workspaceId: string,
  options: Readonly<{ knownCatalogId?: string; etag?: string; cursor?: string }> = {}
): Promise<MarketplaceCatalogRead> {
  const response = await post(
    client,
    '/marketplace/catalog',
    {
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
      ...(options.knownCatalogId === undefined ? {} : { knownCatalogId: options.knownCatalogId }),
      workspaceId,
    },
    options.etag === undefined ? {} : { 'If-None-Match': options.etag }
  )
  const etag = response.headers.get('etag') ?? undefined
  if (response.status === 304)
    return etag === undefined ? { notModified: true } : { notModified: true, etag }
  if (!response.ok) throw await failure(response)
  const snapshot = unwrap(await response.json()) as MarketplaceCatalogSnapshot
  return etag === undefined
    ? { notModified: false, snapshot }
    : { notModified: false, etag, snapshot }
}

/** One page of the workspace's marketplace installations, at most 100 entries. */
export async function listMarketplaceInstallations(
  client: MarketplaceTransport,
  workspaceId: string,
  page: Readonly<{ cursor?: string; limit?: number }> = {}
): Promise<MarketplaceInstallationsPage> {
  const response = await post(client, '/marketplace/installations/list', {
    ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
    ...(page.limit === undefined ? {} : { limit: page.limit }),
    workspaceId,
  })
  if (!response.ok) throw await failure(response)
  const parsed = unwrap(await response.json()) as Partial<MarketplaceInstallationsPage> | null
  if (!parsed || !Array.isArray(parsed.installations))
    throw new ApiClientError('Invalid marketplace installations response', 502, 'INVALID_RESPONSE')
  return {
    installations: parsed.installations,
    ...(parsed.installationsPage === undefined
      ? {}
      : { installationsPage: parsed.installationsPage }),
  }
}
