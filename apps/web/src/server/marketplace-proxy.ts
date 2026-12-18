import { createHash, randomBytes } from 'node:crypto'

import { Data, Effect, Result } from 'effect'

import { RuntimeConfig, runtimeConfigLayer } from './effect/runtime-config'
import { controlPlaneFetch, controlPlaneOriginAllowed } from './control-plane-transport'
import { runEffectPromise } from './effect/promise-boundary'
import { readHttpResponseJsonEffect, scopedHttpResponse } from './effect/http-response'

import {
  CONTROL_PLANE_SERVICE_PRINCIPAL_ID,
  controlPlaneCredentialEffect,
  type ControlPlaneCredential,
  type ControlPlaneScopeIds,
  type ControlPlaneServiceScope,
} from './control-plane-credential'

const contractVersion = { major: 4, minor: 0 } as const
// The service principal the Control Plane registered for this shell. One
// spelling; a mismatch makes the Control Plane reject marketplace calls.
const servicePrincipalId = CONTROL_PLANE_SERVICE_PRINCIPAL_ID

/**
 * How the proxy learns the active Adea workspace's Control Plane scope
 * (ADR 0013). Routes pass a resolver bound to the workspace they already
 * authorized; it is only consulted when per-request signing is configured.
 */
export type MarketplaceProxyDependencies = Readonly<{
  resolveControlPlaneScope?: () => Promise<ControlPlaneScopeIds | null>
  /**
   * Whether a streamed body keeps the upstream `Content-Encoding`. Only the Workers runtime makes
   * the bytes on the wire match that header for a body it did not read (it passes the encoded
   * bytes through, or encodes again); elsewhere `fetch` hands back a decoded body. Defaults to
   * whether this runs on Workers.
   */
  forwardsContentEncoding?: boolean
}>

/** Whether this runs on Cloudflare Workers, which encodes a response to match its header. */
function runsOnWorkers(): boolean {
  return globalThis.navigator?.userAgent === 'Cloudflare-Workers'
}

/**
 * Inbound correlation for a Control Plane hop. A caller that already has a
 * request/trace id (the web lane's own edge, another proxy, a retry) keeps
 * it, so one incident correlates across every hop instead of starting a new
 * chain at this boundary. Anything malformed or unbounded is discarded and a
 * fresh id minted — a propagated value is never trusted, only carried.
 */
export type InboundCorrelation = Readonly<{ requestId?: string; traceId?: string }>

const CORRELATION_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u

export function inboundCorrelation(request: Request | undefined): InboundCorrelation {
  if (!request) return {}
  const requestId = request.headers.get('x-request-id')?.trim()
  const traceId = request.headers.get('x-correlation-id')?.trim()
  return {
    ...(requestId && CORRELATION_PATTERN.test(requestId) ? { requestId } : {}),
    ...(traceId && CORRELATION_PATTERN.test(traceId) ? { traceId } : {}),
  }
}

/**
 * One page of a workspace's installations. The Control Plane returns at most
 * `limit` (default and maximum 100) per read and `installationsPage.nextCursor`
 * while more remain; the caller passes that cursor back to read the next page.
 * `installations/list` takes it; a Control Plane before that read pages the
 * installations on the catalog read instead.
 */
export type MarketplaceInstallationsPage = Readonly<{ cursor?: string; limit?: number }>

const MARKETPLACE_INSTALLATIONS_PAGE_MAX = 100
const CURSOR_PATTERN = /^cur_[A-Za-z0-9_-]{4,508}$/u
/** A catalog snapshot's identity, which the caller names to skip the artifacts it holds. */
const KNOWN_CATALOG_ID_PATTERN = /^catalog:[a-f0-9]{64}$/u

/**
 * The catalog id the caller already holds, from its body: `undefined` when it names none,
 * `null` when it is malformed.
 */
export function marketplaceKnownCatalogId(
  body: Readonly<Record<string, unknown>>
): string | undefined | null {
  const { knownCatalogId } = body
  if (knownCatalogId === undefined) return undefined
  return typeof knownCatalogId === 'string' && KNOWN_CATALOG_ID_PATTERN.test(knownCatalogId)
    ? knownCatalogId
    : null
}

/** Reads `cursor`/`limit` from a caller's body; `null` when either is malformed. */
export function marketplaceInstallationsPage(
  body: Readonly<Record<string, unknown>>
): MarketplaceInstallationsPage | null {
  const { cursor, limit } = body
  if (cursor !== undefined && (typeof cursor !== 'string' || !CURSOR_PATTERN.test(cursor)))
    return null
  if (
    limit !== undefined &&
    (typeof limit !== 'number' ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MARKETPLACE_INSTALLATIONS_PAGE_MAX)
  )
    return null
  return {
    ...(typeof cursor === 'string' ? { cursor } : {}),
    ...(typeof limit === 'number' ? { limit } : {}),
  }
}

const ENTITY_TAGS_MAX = 1024
const ENTITY_TAGS_PATTERN = /^(?:W\/)?"[\x21\x23-\x7e]*"(?:\s*,\s*(?:W\/)?"[\x21\x23-\x7e]*")*$/u
const ENTITY_TAG_PATTERN = /^(?:W\/)?"[\x21\x23-\x7e]{0,1022}"$/u

/**
 * The caller's `If-None-Match` for a catalog read, when it is a well-formed,
 * bounded list of entity tags; anything else is dropped so the read is an
 * ordinary full read.
 */
export function catalogIfNoneMatch(request: Request | undefined): string | undefined {
  const value = request?.headers.get('if-none-match')?.trim()
  return value && value.length <= ENTITY_TAGS_MAX && ENTITY_TAGS_PATTERN.test(value)
    ? value
    : undefined
}

export function proxyMarketplaceCatalogEffect(
  input: Readonly<
    {
      workspaceId: string
      userId: string
      ifNoneMatch?: string
      /** The catalog the caller holds: a Control Plane that knows it answers without artifacts. */
      knownCatalogId?: string
    } & MarketplaceInstallationsPage
  >,
  inbound: InboundCorrelation = {},
  dependencies: MarketplaceProxyDependencies = {}
): Effect.Effect<Response, MarketplaceProxyError> {
  return Effect.gen(function* () {
    const credential = yield* marketplaceCredentialEffect('marketplace:read', dependencies)
    const requestId = inbound.requestId ?? identifier('req')
    const traceId = inbound.traceId ?? identifier('trc')
    return yield* proxyControlPlaneEffect(
      credential,
      '/v1/marketplace/catalog',
      {
        caller: { servicePrincipalId },
        contractVersion,
        correlation: { traceId },
        operation: 'marketplace.catalog.read',
        // Control Plane scopes every marketplace identity to the authenticated
        // service workspace: the caller's Adea workspace id never crosses
        // this boundary, and an identity outside the envelope workspace is
        // rejected before any catalog read.
        // A Control Plane that does not know `knownCatalogId` ignores it and
        // answers in full. The cursor and limit page installations on a Control
        // Plane before `installations/list`; a later one ignores them.
        parameters: {
          ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
          ...(input.knownCatalogId === undefined ? {} : { knownCatalogId: input.knownCatalogId }),
          workspaceIdentity: { userId: input.userId, workspaceId: credential.workspaceId },
        },
        requestId,
        requestedAt: new Date().toISOString(),
        workspaceId: credential.workspaceId,
      },
      requestId,
      // The catalog is tens of megabytes; buffer-free streaming keeps the
      // worker under Cloudflare's resource limits. The Control Plane tags each
      // answer with a weak ETag and answers a matching `If-None-Match` with an
      // empty 304, which passes through.
      {
        streamThrough: true,
        forwardsContentEncoding: dependencies.forwardsContentEncoding ?? runsOnWorkers(),
        ...(input.ifNoneMatch === undefined ? {} : { ifNoneMatch: input.ifNoneMatch }),
      }
    )
  })
}

/**
 * One page of the workspace's marketplace installations, without the catalog
 * (`marketplace.installation.list`). A Control Plane before this read answers
 * 404, which the caller takes as "page the catalog read instead".
 */
export function proxyMarketplaceInstallationsEffect(
  input: Readonly<{ workspaceId: string; userId: string } & MarketplaceInstallationsPage>,
  inbound: InboundCorrelation = {},
  dependencies: MarketplaceProxyDependencies = {}
): Effect.Effect<Response, MarketplaceProxyError> {
  return Effect.gen(function* () {
    const credential = yield* marketplaceCredentialEffect('marketplace:read', dependencies)
    const requestId = inbound.requestId ?? identifier('req')
    const traceId = inbound.traceId ?? identifier('trc')
    return yield* proxyControlPlaneEffect(
      credential,
      '/v1/marketplace/installations/list',
      {
        caller: { servicePrincipalId },
        contractVersion,
        correlation: { traceId },
        operation: 'marketplace.installation.list',
        // As for the catalog: the identity names the authenticated scope.
        parameters: {
          ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
          workspaceIdentity: { userId: input.userId, workspaceId: credential.workspaceId },
        },
        requestId,
        requestedAt: new Date().toISOString(),
        workspaceId: credential.workspaceId,
      },
      requestId
    )
  })
}

export function proxyMarketplaceInstallEffect(
  input: Readonly<{
    canonicalContentDigest: string
    idempotencyKey: string
    pluginId: string
    releaseId: string
    requestedHarness: string
    installationInstanceId?: string
    workspaceIdentity: Readonly<{ userId: string; workspaceId: string }>
  }>,
  inbound: InboundCorrelation = {},
  dependencies: MarketplaceProxyDependencies = {}
): Effect.Effect<Response, MarketplaceProxyError> {
  return Effect.gen(function* () {
    const credential = yield* marketplaceCredentialEffect('marketplace:install', dependencies)
    const requestId = inbound.requestId ?? identifier('req')
    const traceId = inbound.traceId ?? identifier('trc')
    const commandId = identifier('cmd')
    // Installations are tracked under the authenticated scope, so the identity
    // in the payload names the same workspace as the envelope. The Control
    // Plane keys idempotency by (envelope workspace, key), so a scoped request
    // already replays only within its own workspace.
    const payload = {
      ...input,
      workspaceIdentity: {
        userId: input.workspaceIdentity.userId,
        workspaceId: credential.workspaceId,
      },
    }
    // The Control Plane never replays an uninstalled installation: a reinstall
    // needs a new idempotency key. The client key is deterministic, so each
    // uninstall/reinstall cycle moves to the next derived key. Every probe is
    // itself idempotent, so a retried reinstall still lands on the same
    // installation.
    for (let generation = 0; ; generation += 1) {
      const result = yield* Effect.result(
        proxyControlPlaneEffect(
          credential,
          '/v1/marketplace/install',
          {
            caller: { servicePrincipalId },
            commandId: generation === 0 ? commandId : identifier('cmd'),
            contractVersion,
            correlation: { traceId },
            idempotencyKey: reinstallIdempotencyKey(input.idempotencyKey, generation),
            issuedAt: new Date().toISOString(),
            operation: 'marketplace.install.request',
            payload,
            payloadHash: sha256(canonicalJson(payload)),
            requestId,
            workspaceId: credential.workspaceId,
          },
          requestId
        )
      )
      if (Result.isSuccess(result)) return result.success
      const error = result.failure
      if (
        error.upstreamCode !== 'MARKETPLACE_INSTALLATION_UNINSTALLED' ||
        generation + 1 >= MAX_REINSTALL_GENERATIONS
      )
        return yield* Effect.fail(error)
    }
  })
}

/** Bounds the reinstall probe; each step is one Control Plane round trip. */
export const MAX_REINSTALL_GENERATIONS = 16

export function reinstallIdempotencyKey(key: string, generation: number): string {
  if (generation === 0) return key
  const derived = `${key}:reinstall-${generation}`
  // The Control Plane caps keys at 128 characters; a long client key is
  // hashed instead of truncated so distinct keys stay distinct.
  return derived.length <= 128 ? derived : `marketplace-reinstall:${sha256(key)}:${generation}`
}

/** The Control Plane installation handle grammar (`ins_…`). */
export const MARKETPLACE_INSTALLATION_ID_PATTERN = /^ins_[a-z0-9]{1,124}$/u

export function proxyMarketplaceInstallationGetEffect(
  input: Readonly<{ installationId: string; userId: string }>,
  inbound: InboundCorrelation = {},
  dependencies: MarketplaceProxyDependencies = {}
): Effect.Effect<Response, MarketplaceProxyError> {
  return Effect.gen(function* () {
    if (!MARKETPLACE_INSTALLATION_ID_PATTERN.test(input.installationId))
      return yield* Effect.fail(
        new MarketplaceProxyError(
          'MARKETPLACE_REQUEST_REJECTED',
          'Invalid marketplace installation',
          400
        )
      )
    const credential = yield* marketplaceCredentialEffect('marketplace:read', dependencies)
    const requestId = inbound.requestId ?? identifier('req')
    const traceId = inbound.traceId ?? identifier('trc')
    return yield* proxyControlPlaneEffect(
      credential,
      '/v1/marketplace/installations/get',
      {
        caller: { servicePrincipalId },
        contractVersion,
        correlation: { traceId },
        operation: 'marketplace.installation.get',
        // As for the catalog: the identity names the authenticated scope, so a
        // workspace can only ever read its own installations.
        parameters: {
          installationId: input.installationId,
          workspaceIdentity: { userId: input.userId, workspaceId: credential.workspaceId },
        },
        requestId,
        requestedAt: new Date().toISOString(),
        workspaceId: credential.workspaceId,
      },
      requestId
    )
  })
}

export function proxyMarketplaceUninstallEffect(
  input: Readonly<{ installationId: string; userId: string }>,
  inbound: InboundCorrelation = {},
  dependencies: MarketplaceProxyDependencies = {}
): Effect.Effect<Response, MarketplaceProxyError> {
  return Effect.gen(function* () {
    if (!MARKETPLACE_INSTALLATION_ID_PATTERN.test(input.installationId))
      return yield* Effect.fail(
        new MarketplaceProxyError(
          'MARKETPLACE_REQUEST_REJECTED',
          'Invalid marketplace installation',
          400
        )
      )
    const credential = yield* marketplaceCredentialEffect('marketplace:uninstall', dependencies)
    const requestId = inbound.requestId ?? identifier('req')
    const traceId = inbound.traceId ?? identifier('trc')
    const payload = {
      installationId: input.installationId,
      workspaceIdentity: { userId: input.userId, workspaceId: credential.workspaceId },
    }
    // Uninstall is terminal, so one key per (scope, installation, user) is
    // enough: a retry replays the original transition, and a second user's
    // uninstall of the same installation reports it as already uninstalled.
    // The Control Plane keys idempotency by (envelope workspace, key).
    const idempotencyKey = `marketplace-uninstall:${sha256(canonicalJson(payload))}`
    return yield* proxyControlPlaneEffect(
      credential,
      '/v1/marketplace/installations/uninstall',
      {
        caller: { servicePrincipalId },
        commandId: identifier('cmd'),
        contractVersion,
        correlation: { traceId },
        idempotencyKey,
        issuedAt: new Date().toISOString(),
        operation: 'marketplace.installation.uninstall',
        payload,
        payloadHash: sha256(canonicalJson(payload)),
        requestId,
        workspaceId: credential.workspaceId,
      },
      requestId
    )
  })
}

/**
 * The credential for one marketplace hop: a per-request signed JWT for the
 * active workspace's mapped scope. Without one the hop fails closed.
 */
function marketplaceCredentialEffect(
  scope: ControlPlaneServiceScope,
  dependencies: MarketplaceProxyDependencies
): Effect.Effect<ControlPlaneCredential, MarketplaceProxyError> {
  return controlPlaneCredentialEffect({
    resolveScope: dependencies.resolveControlPlaneScope,
    scopes: [scope],
  }).pipe(
    Effect.catchDefect(() =>
      Effect.fail(
        new MarketplaceProxyError('CONTROL_PLANE_UNAVAILABLE', 'Control Plane is not configured')
      )
    )
  )
}

/** One Control Plane hop's options: how the answer is read, and the caller's cache validator. */
type HopOptions = Readonly<{
  streamThrough?: boolean
  forwardsContentEncoding?: boolean
  ifNoneMatch?: string
}>

/** The Control Plane is not configured, or its origin is unusable: 503. */
class MarketplaceControlPlaneNotConfigured extends Data.TaggedError(
  'MarketplaceControlPlaneNotConfigured'
)<{}> {}

/** The Control Plane could not be reached, or answered something the proxy cannot use: 503. */
class MarketplaceControlPlaneUnavailable extends Data.TaggedError(
  'MarketplaceControlPlaneUnavailable'
)<{ readonly message: string }> {}

/** The Control Plane rejected the request with a status below 500. Its own code is kept, if well formed. */
class MarketplaceRequestRejected extends Data.TaggedError('MarketplaceRequestRejected')<{
  readonly status: number
  readonly upstreamCode: string | undefined
}> {}

/** The expected failures of one Control Plane hop. */
type MarketplaceHopFailure =
  | MarketplaceControlPlaneNotConfigured
  | MarketplaceControlPlaneUnavailable
  | MarketplaceRequestRejected

/** The Effect hop: one POST to a Control Plane path, with every expected failure typed. */
function controlPlaneHop(
  credential: ControlPlaneCredential,
  path: string,
  body: Record<string, unknown>,
  requestId: string,
  options: HopOptions = {}
): Effect.Effect<Response, MarketplaceHopFailure, RuntimeConfig> {
  return Effect.scoped(
    Effect.gen(function* () {
      const { environment } = yield* RuntimeConfig
      const origin = environment.CONTROL_PLANE_ORIGIN?.trim()
      const token = credential.token
      if (!origin || !token) return yield* Effect.fail(new MarketplaceControlPlaneNotConfigured())
      const url = yield* Effect.try({
        try: () => new URL(path, origin.endsWith('/') ? origin : `${origin}/`),
        catch: () => new MarketplaceControlPlaneNotConfigured(),
      })
      if (!controlPlaneOriginAllowed(url, environment))
        return yield* Effect.fail(new MarketplaceControlPlaneNotConfigured())
      const unavailable = () =>
        new MarketplaceControlPlaneUnavailable({ message: 'Control Plane is unavailable' })
      const owned = yield* scopedHttpResponse((signal) =>
        controlPlaneFetch()(url, {
          body: JSON.stringify(body),
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'X-Request-ID': requestId,
            ...(options.ifNoneMatch === undefined ? {} : { 'If-None-Match': options.ifNoneMatch }),
          },
          method: 'POST',
          signal,
        })
      ).pipe(Effect.mapError(unavailable))
      const { response } = owned
      if (response.status === 304 && options.ifNoneMatch !== undefined) {
        // The caller's copy is current: answer with no body so it keeps it.
        return new Response(null, {
          status: 304,
          headers: {
            ...entityTagHeader(response),
            'cache-control': 'private, no-cache',
            'x-request-id': requestId,
          },
        })
      }
      if (!response.ok) {
        const status = response.status >= 500 ? 503 : response.status
        if (status === 503) return yield* Effect.fail(unavailable())
        const upstreamCode = yield* upstreamErrorCodeEffect(response)
        return yield* Effect.fail(new MarketplaceRequestRejected({ status, upstreamCode }))
      }
      // Large reads (the marketplace catalog is tens of megabytes) stream
      // through unparsed: buffering + re-serializing them in the worker
      // exceeds Cloudflare's resource limits. The request id rides back on the
      // response either way, so a caller can correlate its retry with the hop
      // that is already in flight.
      //
      // On Workers the unread body keeps its upstream `Content-Encoding`: the
      // runtime passes the gzip bytes through as they are instead of
      // decompressing and compressing them again. Anywhere else `fetch` hands
      // back a decoded body, so the header (and `content-length`) would
      // describe bytes it no longer has, and it is dropped.
      if (options.streamThrough) {
        const encoding = options.forwardsContentEncoding
          ? response.headers.get('content-encoding')
          : null
        const vary = response.headers.get('vary')
        const streamed = new Response(response.body, {
          headers: {
            'content-type': response.headers.get('content-type') ?? 'application/json',
            'cache-control': 'private, no-cache',
            'x-request-id': requestId,
            ...entityTagHeader(response),
            ...(encoding ? { 'content-encoding': encoding } : {}),
            ...(vary ? { vary } : {}),
          },
        })
        owned.transfer()
        return streamed
      }
      const envelope = (yield* readHttpResponseJsonEffect(response).pipe(
        Effect.mapError(unavailable)
      )) as { data?: unknown } | null
      if (!envelope || !('data' in envelope))
        return yield* Effect.fail(
          new MarketplaceControlPlaneUnavailable({
            message: 'Control Plane returned an invalid response',
          })
        )
      return Response.json(envelope.data)
    })
  )
}

/** The one mapping from a hop failure to the Promise error the proxy callers have always thrown. */
function hopFailureError(failure: MarketplaceHopFailure): MarketplaceProxyError {
  // oxlint-disable-next-line no-underscore-dangle -- Data.TaggedError's own discriminant
  switch (failure._tag) {
    case 'MarketplaceControlPlaneNotConfigured':
      return new MarketplaceProxyError(
        'CONTROL_PLANE_UNAVAILABLE',
        'Control Plane is not configured'
      )
    case 'MarketplaceControlPlaneUnavailable':
      return new MarketplaceProxyError('CONTROL_PLANE_UNAVAILABLE', failure.message, 503)
    case 'MarketplaceRequestRejected':
      return new MarketplaceProxyError(
        'MARKETPLACE_REQUEST_REJECTED',
        'Control Plane rejected the marketplace request',
        failure.status,
        failure.upstreamCode
      )
  }
}

function proxyControlPlaneEffect(
  credential: ControlPlaneCredential,
  path: string,
  body: Record<string, unknown>,
  requestId: string,
  options: HopOptions = {}
): Effect.Effect<Response, MarketplaceProxyError> {
  return controlPlaneHop(credential, path, body, requestId, options).pipe(
    Effect.provide(runtimeConfigLayer()),
    Effect.mapError(hopFailureError)
  )
}

export class MarketplaceProxyError extends Error {
  constructor(
    readonly code: 'CONTROL_PLANE_UNAVAILABLE' | 'MARKETPLACE_REQUEST_REJECTED',
    message: string,
    readonly status = 503,
    /**
     * The Control Plane's own error code for a rejection, when it sent a
     * well-formed one. Proxy logic branches on it; it is never forwarded.
     */
    readonly upstreamCode?: string
  ) {
    super(message)
    this.name = 'MarketplaceProxyError'
  }
}

/** The upstream `ETag`, when it is one well-formed entity tag. */
function entityTagHeader(response: Response): Record<string, string> {
  const tag = response.headers.get('etag')?.trim()
  return tag && ENTITY_TAG_PATTERN.test(tag) ? { etag: tag } : {}
}

function upstreamErrorCodeEffect(response: Response): Effect.Effect<string | undefined> {
  return readHttpResponseJsonEffect(response).pipe(
    Effect.map((value) => {
      const body = value as { error?: { code?: unknown } } | null
      const code = body?.error?.code
      return typeof code === 'string' && /^[A-Z0-9_]{1,96}$/u.test(code) ? code : undefined
    }),
    Effect.catch(() => Effect.succeed(undefined))
  )
}

function identifier(prefix: 'cmd' | 'req' | 'trc'): string {
  return `${prefix}_${randomBytes(13).toString('hex').toUpperCase()}`
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const object = value as Record<string, unknown>
  return `{${Object.keys(object)
    .toSorted()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
    .join(',')}}`
}

export function proxyMarketplaceCatalog(
  ...args: Parameters<typeof proxyMarketplaceCatalogEffect>
): Promise<Response> {
  return runEffectPromise(proxyMarketplaceCatalogEffect(...args))
}

export function proxyMarketplaceInstallations(
  ...args: Parameters<typeof proxyMarketplaceInstallationsEffect>
): Promise<Response> {
  return runEffectPromise(proxyMarketplaceInstallationsEffect(...args))
}

export function proxyMarketplaceInstall(
  ...args: Parameters<typeof proxyMarketplaceInstallEffect>
): Promise<Response> {
  return runEffectPromise(proxyMarketplaceInstallEffect(...args))
}

export function proxyMarketplaceInstallationGet(
  ...args: Parameters<typeof proxyMarketplaceInstallationGetEffect>
): Promise<Response> {
  return runEffectPromise(proxyMarketplaceInstallationGetEffect(...args))
}

export function proxyMarketplaceUninstall(
  ...args: Parameters<typeof proxyMarketplaceUninstallEffect>
): Promise<Response> {
  return runEffectPromise(proxyMarketplaceUninstallEffect(...args))
}
