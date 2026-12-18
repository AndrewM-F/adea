/**
 * The shared hop for workspace-scoped Control Plane APIs (ADR 0013):
 * runtime discovery and device sync. They speak contract major 4 and name
 * exactly one envelope workspace, so a request may only ever run under a
 * per-request signed credential minted for the caller's own mapped `wsp_`.
 *
 * Nothing here logs a request or response body. Failures log one structured
 * line of operation, status and a sanitized code.
 *
 * No `server-only` marker: Bun-run unit tests import this module directly,
 * and the compiled client-boundary guard keeps `src/server` out of browsers.
 */
import { ControlPlaneClient, ControlPlaneClientError } from '@adea-ai/sdk'
import { Cause, Effect, Exit, Option } from 'effect'

import { callControlPlaneOperation } from './control-plane-sdk'

import {
  CONTROL_PLANE_SERVICE_PRINCIPAL_ID,
  controlPlaneCredentialEffect,
  type ControlPlaneCredential,
  type ControlPlaneScopeIds,
  type ControlPlaneServiceScope,
} from './control-plane-credential'
import { runtimeEnvironment } from './effect/runtime-config'
import {
  controlPlaneFetch,
  controlPlaneOriginAllowed,
  controlPlaneSdkBaseUrl,
} from './control-plane-transport'

/** Discovery and device sync use the pinned public SDK contract major 4. */
const CONTROL_PLANE_ADMIN_CONTRACT_VERSION = Object.freeze({ major: 4, minor: 0 })

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const OPAQUE_ID_PATTERN = /^[a-z]{3}_[0-9A-HJKMNP-TV-Z]{26}$/u
const CONTROL_PLANE_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,63}$/u

export type ControlPlaneProxyErrorCode =
  | 'CONTROL_PLANE_UNAVAILABLE'
  | 'CONTROL_PLANE_REQUEST_REJECTED'
  | (string & {})

/** A failure the route renders as `{ code, message }` with `status`. */
export class ControlPlaneProxyError extends Error {
  constructor(
    readonly code: ControlPlaneProxyErrorCode,
    message: string,
    readonly status = 503
  ) {
    super(message)
    this.name = 'ControlPlaneProxyError'
  }
}

/**
 * Runs one Control Plane read as an Effect. An error the caller maps to an expected failure
 * becomes that typed failure; any other error is a defect, rethrown unchanged by the Promise facade.
 */
export function controlPlaneRead<A, E>(
  run: () => Promise<A>,
  expected: (cause: unknown) => E | undefined
): Effect.Effect<A, E> {
  return Effect.promise(() =>
    run().then(
      (value) => ({ ok: true, value }) as const,
      (cause: unknown) => ({ ok: false, cause }) as const
    )
  ).pipe(
    Effect.flatMap((outcome) => {
      if (outcome.ok) return Effect.succeed(outcome.value)
      const failure = expected(outcome.cause)
      return failure === undefined ? Effect.die(outcome.cause) : Effect.fail(failure)
    })
  )
}

/** The Promise facade of an Effect read: an expected failure is thrown as `toError` makes it. */
export async function controlPlanePromise<A, E>(
  effect: Effect.Effect<A, E>,
  toError: (failure: E) => Error
): Promise<A> {
  const exit = await Effect.runPromiseExit(effect)
  if (Exit.isSuccess(exit)) return exit.value
  const expected = Cause.findErrorOption(exit.cause)
  if (Option.isSome(expected)) throw toError(expected.value)
  throw Cause.squash(exit.cause)
}

export type ControlPlaneHopDependencies = Readonly<{
  /** Resolves the authorized Adea workspace's mapped Control Plane scope. */
  resolveControlPlaneScope: () => Promise<ControlPlaneScopeIds | null>
  environment?: Readonly<Record<string, string | undefined>>
  fetch?: typeof fetch
  now?: () => number
}>

/**
 * Mints `<prefix>_<ULID>` in the Control Plane identifier grammar: ten
 * characters of millisecond time, then 80 random bits.
 */
function mintOpaqueIdentifier(prefix: string, now: number): string {
  let time = Math.max(0, Math.floor(now))
  let timePart = ''
  for (let index = 0; index < 10; index += 1) {
    timePart = CROCKFORD_ALPHABET[time % 32] + timePart
    time = Math.floor(time / 32)
  }
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let randomPart = ''
  for (const byte of bytes) randomPart += CROCKFORD_ALPHABET[byte & 31]
  return `${prefix}_${timePart}${randomPart}`
}

export type AdminCorrelation = Readonly<{ requestId: string; traceId: string }>

/**
 * Carries an inbound request/trace id only when it already satisfies the
 * Control Plane grammar (`req_…`, `trc_…`); anything else is replaced, never
 * forwarded, so a malformed header cannot fail the envelope.
 */
export function adminCorrelation(request: Request | undefined, now: number): AdminCorrelation {
  const requestId = request?.headers.get('x-request-id')?.trim()
  const traceId = request?.headers.get('x-correlation-id')?.trim()
  return {
    requestId:
      requestId && requestId.startsWith('req_') && OPAQUE_ID_PATTERN.test(requestId)
        ? requestId
        : mintOpaqueIdentifier('req', now),
    traceId:
      traceId && traceId.startsWith('trc_') && OPAQUE_ID_PATTERN.test(traceId)
        ? traceId
        : mintOpaqueIdentifier('trc', now),
  }
}

/** The signed credential for one administration hop, or a refusal. */
export function scopedAdminCredentialEffect(
  scopes: readonly ControlPlaneServiceScope[],
  dependencies: ControlPlaneHopDependencies
): Effect.Effect<ControlPlaneCredential> {
  return Effect.suspend(() =>
    controlPlaneCredentialEffect(
      { resolveScope: dependencies.resolveControlPlaneScope, scopes },
      dependencies.environment ?? runtimeEnvironment(),
      dependencies.now?.() ?? Date.now()
    )
  ).pipe(
    Effect.catchDefect(() =>
      Effect.die(
        new ControlPlaneProxyError('CONTROL_PLANE_UNAVAILABLE', 'Control Plane is not configured')
      )
    )
  )
}

/** The read envelope context every list/get request carries. */
export function readEnvelope(
  credential: ControlPlaneCredential,
  correlation: AdminCorrelation,
  operation: string,
  parameters: Record<string, unknown>,
  now: number
) {
  return {
    caller: { servicePrincipalId: CONTROL_PLANE_SERVICE_PRINCIPAL_ID },
    contractVersion: CONTROL_PLANE_ADMIN_CONTRACT_VERSION,
    correlation: { traceId: correlation.traceId },
    operation,
    parameters,
    requestId: correlation.requestId,
    requestedAt: new Date(now).toISOString(),
    workspaceId: credential.workspaceId,
  }
}

/**
 * The command envelope context. `hashedPayload` is what `payloadHash`
 * digests; callers pass the payload without any write-only secret, matching
 * the Control Plane, which recomputes its own hash and never trusts ours.
 */
export async function commandEnvelope(
  credential: ControlPlaneCredential,
  correlation: AdminCorrelation,
  input: Readonly<{
    operation: string
    idempotencyKey: string
    payload: Record<string, unknown>
    hashedPayload?: Record<string, unknown>
    now: number
    /**
     * A stable ISO instant for retried commands. CP binds an idempotency key to a digest that
     * includes `issuedAt`, so a retry must repeat the first attempt's value. Credential expiry
     * and the command id still follow `now`.
     */
    issuedAt?: string
  }>
) {
  return {
    caller: { servicePrincipalId: CONTROL_PLANE_SERVICE_PRINCIPAL_ID },
    commandId: mintOpaqueIdentifier('cmd', input.now),
    contractVersion: CONTROL_PLANE_ADMIN_CONTRACT_VERSION,
    correlation: { traceId: correlation.traceId },
    idempotencyKey: input.idempotencyKey,
    issuedAt: input.issuedAt ?? new Date(input.now).toISOString(),
    operation: input.operation,
    payload: input.payload,
    payloadHash: await sha256Hex(canonicalJson(input.hashedPayload ?? input.payload)),
    requestId: correlation.requestId,
    workspaceId: credential.workspaceId,
  }
}

/**
 * POSTs one envelope and returns the response envelope's `data`. Rejections
 * carry the Control Plane's error code when it is a plain identifier, never
 * its message or any echoed input.
 */
export async function postControlPlane(
  credential: ControlPlaneCredential,
  path: string,
  body: Record<string, unknown>,
  dependencies: ControlPlaneHopDependencies,
  operation: string
): Promise<unknown> {
  const environment = dependencies.environment ?? runtimeEnvironment()
  const origin = environment.CONTROL_PLANE_ORIGIN?.trim() || undefined
  const requestId =
    typeof body.requestId === 'string' &&
    body.requestId.startsWith('req_') &&
    OPAQUE_ID_PATTERN.test(body.requestId)
      ? body.requestId
      : ''
  try {
    if (
      !origin ||
      body.workspaceId !== credential.workspaceId ||
      body.operation !== operation ||
      !isRecord(body.caller) ||
      body.caller.servicePrincipalId !== CONTROL_PLANE_SERVICE_PRINCIPAL_ID
    )
      throw new Error('Invalid Control Plane scope or configuration')
    const url = new URL(origin)
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/' ||
      !controlPlaneOriginAllowed(url, environment)
    )
      throw new Error('Invalid Control Plane origin')
    const client = new ControlPlaneClient({
      baseUrl: controlPlaneSdkBaseUrl(url),
      credential: credential.token,
      fetch: workersServiceFetch(dependencies.fetch ?? controlPlaneFetch()),
      timeoutMs: 5_000,
    })
    const envelope = await callControlPlaneOperation(client, path, body)
    if (
      envelope.requestId !== requestId ||
      !isRecord(body.correlation) ||
      envelope.correlation.traceId !== body.correlation.traceId
    )
      throw new Error('Mismatched Control Plane response identity')
    return envelope.data
  } catch (cause) {
    // SDK errors can contain upstream text. Carry only a validated code from
    // a correlated rejection; everything else is a fixed unavailable error.
    const validRejection =
      cause instanceof ControlPlaneClientError &&
      cause.requestId === requestId &&
      cause.status !== undefined &&
      !['INVALID_CONTROL_PLANE_RESPONSE', 'INCOMPATIBLE_CONTRACT_VERSION'].includes(cause.code) &&
      CONTROL_PLANE_CODE_PATTERN.test(cause.code)
    const error = validRejection
      ? rejection(cause.status!, cause.code)
      : new ControlPlaneProxyError('CONTROL_PLANE_UNAVAILABLE', 'Control Plane is unavailable')
    reportFailure(
      operation,
      cause instanceof ControlPlaneClientError ? (cause.status ?? 0) : 0,
      error.code,
      requestId
    )
    throw error
  }
}

/**
 * The SDK's fetch, made safe for Workers. Workers refuse `redirect: 'error'` ("Invalid redirect
 * value") and refuse the global fetch called as a method of the SDK client ("Illegal
 * invocation"), so every hop failed as CONTROL_PLANE_UNAVAILABLE. The request goes out with
 * `redirect: 'manual'` and a 3xx is refused here, so a redirect still never carries the credential
 * anywhere else.
 */
function workersServiceFetch(request: typeof fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const refuseRedirect = init?.redirect === undefined || init.redirect === 'error'
    const response = await request(input, {
      ...init,
      redirect: refuseRedirect ? 'manual' : init.redirect,
    })
    if (
      refuseRedirect &&
      (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400))
    ) {
      await response.body?.cancel()
      throw new TypeError('The Control Plane answered with a redirect')
    }
    return response
  }) as typeof fetch
}

function rejection(status: number, code: string | undefined): ControlPlaneProxyError {
  // Authentication failures and outages are this deployment's problem, not
  // the caller's: report them as unavailable rather than leak the detail.
  if (status === 401 || status === 429 || status >= 500)
    return new ControlPlaneProxyError('CONTROL_PLANE_UNAVAILABLE', 'Control Plane is unavailable')
  const mapped = [400, 403, 404, 409, 422].includes(status) ? status : 400
  return new ControlPlaneProxyError(
    code ?? 'CONTROL_PLANE_REQUEST_REJECTED',
    mapped === 404
      ? 'The Control Plane has no such item in this workspace'
      : mapped === 409
        ? 'The request conflicts with the current Control Plane state'
        : mapped === 403
          ? 'The Control Plane does not allow this change'
          : 'The Control Plane rejected the request',
    mapped
  )
}

function reportFailure(operation: string, status: number, code: string, requestId: string) {
  console.warn(
    JSON.stringify({
      event: 'control_plane.admin.failed',
      operation,
      status,
      code,
      requestId,
    })
  )
}

/** WebCrypto, not node:crypto: this module is reachable from the client route graph. */
async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const object = value as Record<string, unknown>
  return `{${Object.keys(object)
    .toSorted()
    .filter((key) => object[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
    .join(',')}}`
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
