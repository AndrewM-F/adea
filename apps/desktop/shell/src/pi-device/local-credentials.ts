// Provider keys live only in the vault of this machine's Pi host. The shell answers every
// provider key call itself, against the loopback host, and never forwards one to the cloud: a key
// the user enters goes from the window to the host and nowhere else. A key the host cannot take
// (a provider it does not serve, or no Pi host running for the workspace) is refused, and so is
// every call while the host runs but is not ready (its GET /ready does not answer 200).
//
// The caller must present this machine's own desktop session, and the cloud must say that session
// may manage the workspace (owners and admins), so the cloud keeps deciding who may change keys
// even though it never sees one. The host is reached with a short-lived service credential signed
// by this machine's local key, which only this machine's host trusts. Responses are rebuilt from
// allow-listed metadata; the key is in one outbound request body and never in a response, a log or
// an error.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

import { API_KEY_PROVIDER_IDS } from '@adea-ai/types/model-providers'

import type {
  DesktopSessionCredential,
  DesktopSessionLoader,
} from '../dev-runtime/channel/identity'
import { piHostAssertionIssuer, signPiDeviceAssertion } from './assertion'
import type { PiDeviceIdentity } from './identity'
import type { PiDevicePairing } from './pairing'

/**
 * Providers the Pi host runs with one pasted key: the catalog Settings offers, equal to the host's
 * own set (control-plane `PI_API_KEY_PROVIDERS`). A key for any other provider is refused rather
 * than sent anywhere.
 */
export const PI_DEVICE_CREDENTIAL_PROVIDERS: ReadonlySet<string> = API_KEY_PROVIDER_IDS
/** The `kid` of the local service key; the host trusts it beside Adea's own. */
export const PI_DEVICE_LOCAL_KEY_ID = 'pi-device-local-v1'

export const CONTROL_PLANE_AUDIENCE = 'control-plane'
const CONTRACT_VERSION = Object.freeze({ major: 4, minor: 0 })
export const CREDENTIAL_LIFETIME_MS = 60_000
export const HOST_TIMEOUT_MS = 10_000
export const MAX_BODY_BYTES = 128 * 1024
const PAGE_LIMIT = 100
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const CREDENTIAL_ID = /^crd_[0-9A-HJKMNP-TV-Z]{26}$/
const PROVIDER = /^[a-z][a-z0-9.-]{0,127}$/
/** A second key's name: a short slug, which becomes part of its connector reference. */
const KEY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{16,96}$/
const STATUSES = new Set(['active', 'expired', 'revoked', 'secret_required'])
const ROUTE =
  /^\/api\/workspaces\/([0-9a-f-]{36})\/provider-keys(?:\/([A-Za-z0-9_]{1,64})\/(rotate|revoke))?$/
/** Settings › Providers' Start button. */
const HOST_START_ROUTE = /^\/api\/workspaces\/([0-9a-f-]{36})\/provider-keys\/host\/start$/
/** A host status as the manager names it (`PiDeviceStatus`), safe to hand to the window. */
const HOST_STATUS = /^[a-z][a-z_]{0,63}$/

/** This machine's Pi host manager, as Settings › Providers sees it. */
export type PiHostControl = Readonly<{
  /** Why the host is or is not serving (`PiDeviceStatus`), or undefined before it first answered. */
  status: () => string | undefined
  /** Starts the host when it is not serving, and answers its status after. */
  start: () => Promise<string>
}>

/** The Pi host this machine runs for one workspace, while it runs. */
export type PiDeviceLocalHost = Readonly<{
  workspaceId: string
  hostOrigin: string
  pairing: PiDevicePairing
  identity: PiDeviceIdentity
  /** True only while the host's GET /ready answers 200. */
  ready: () => boolean
  /** A call to the host failed: re-check its readiness before the next one. */
  recheck: () => void
}>

export type LocalCredentialContext = Readonly<{
  host: () => PiDeviceLocalHost | undefined
  /** The canonical Keychain-backed session loader; it throws when the store fails. */
  session: DesktopSessionLoader
  /** Sends a request to the cloud: the cloud proxy, used only to ask who may manage keys. */
  cloud: (request: Request) => Promise<Response>
  /**
   * The caller is already the machine's owner (a call that came over the shell's authenticated
   * bridge), so no session or cloud answer is asked for. Never set for a request from the proxy.
   */
  localOwner?: boolean
  /** The host's manager: its status names why keys are unavailable, and Start asks it to start. */
  control?: PiHostControl
  fetchImpl?: typeof fetch
  now?: () => number
}>

type Connection = Readonly<Record<string, string | number>>

/**
 * Answers every provider key call on this machine; returns undefined only for any other path, which
 * the caller forwards to the cloud.
 */
export async function handlePiDeviceCredentialRequest(
  request: Request,
  context: LocalCredentialContext
): Promise<Response | undefined> {
  const url = new URL(request.url)
  const hostStart = HOST_START_ROUTE.exec(url.pathname)
  if (hostStart) return startHost(request, hostStart[1]!, context)
  const route = ROUTE.exec(url.pathname)
  if (!route) return undefined
  const [, workspaceId, credentialId, action] = route
  const listing = request.method === 'GET' && !credentialId
  if (!listing && request.method !== 'POST') return failure(405, 'method_not_allowed')
  const text = listing ? '' : await boundedText(request)
  if (text === null) return failure(413, 'request_too_large')
  const body = listing ? null : parseJson(text)

  if (!credentialId && !listing) {
    if (!isRecord(body) || typeof body.provider !== 'string') return failure(400, 'invalid_request')
    if (!PI_DEVICE_CREDENTIAL_PROVIDERS.has(body.provider))
      return failure(
        422,
        'provider_not_supported_on_device',
        "This machine's Pi host cannot use keys for that provider, and ADEA does not store provider keys in the cloud"
      )
  }
  if (credentialId && !CREDENTIAL_ID.test(credentialId)) return failure(400, 'invalid_request')

  const running = context.host()
  const host =
    running && running.workspaceId === workspaceId && UUID.test(workspaceId!) ? running : undefined
  // A host that serves, but for another workspace, is named as such: "not running" would send the
  // person to a Start that cannot help while that workspace is the machine's current one.
  if (!host && running?.ready()) return hostUnavailable(context, 'host_other_workspace')
  if (!host || !host.ready()) return hostUnavailable(context)
  const client = hostClient(host, context)

  if (listing) {
    const access = await managerAccess(request, workspaceId!, context)
    if (access instanceof Response) return access
    try {
      return Response.json(
        { canManage: access, connections: await client.list() },
        { headers: { 'cache-control': 'private, no-store' } }
      )
    } catch {
      return hostUnavailable(context)
    }
  }

  const access = await managerAccess(request, workspaceId!, context)
  if (access instanceof Response) return access
  if (!access) return failure(403, 'forbidden')

  if (!credentialId) {
    const input = isRecord(body) ? parseCreate(body, context.now?.() ?? Date.now()) : null
    if (!input) return failure(400, 'invalid_request')
    const metadata = {
      connectorRef: input.connectorRef,
      provider: input.provider,
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
    }
    return client.command(
      '/v1/credentials/create',
      'credential.create',
      `provider-key-create:${input.idempotencyKey}`,
      metadata,
      { ...metadata, secret: input.secret },
      201
    )
  }
  if (action === 'rotate') {
    const input = parseRotate(body)
    if (!input) return failure(400, 'invalid_request')
    const target = { credentialId, expectedRevision: input.expectedRevision }
    return client.command(
      '/v1/credentials/rotate',
      'credential.rotate',
      `provider-key-rotate:${input.idempotencyKey}`,
      target,
      { ...target, secret: input.secret },
      200
    )
  }
  if (
    !isRecord(body) ||
    Object.keys(body).join(',') !== 'idempotencyKey' ||
    typeof body.idempotencyKey !== 'string' ||
    !IDEMPOTENCY_KEY.test(body.idempotencyKey)
  )
    return failure(400, 'invalid_request')
  const target = { credentialId }
  return client.command(
    '/v1/credentials/revoke',
    'credential.revoke',
    `provider-key-revoke:${body.idempotencyKey}`,
    target,
    target,
    200
  )
}

/** Why the host is not serving, when the manager says and the name is plain. */
export function hostUnavailableReason(
  control: PiHostControl | undefined,
  status = control?.status()
): string | undefined {
  return status && HOST_STATUS.test(status) ? status : undefined
}

/** The host is not serving: the refusal names why (`reason`), when the manager says. */
function hostUnavailable(
  context: Pick<LocalCredentialContext, 'control'>,
  status?: string
): Response {
  const reason = hostUnavailableReason(context.control, status ?? context.control?.status())
  return failure(503, 'pi_device_unavailable', undefined, reason ? { reason } : undefined)
}

/** Start: only the workspace's managers may ask, as for any key change. */
async function startHost(
  request: Request,
  workspaceId: string,
  context: LocalCredentialContext
): Promise<Response> {
  if (request.method !== 'POST') return failure(405, 'method_not_allowed')
  await request.body?.cancel()
  if (!context.control) return hostUnavailable(context)
  const access = await managerAccess(request, workspaceId, context)
  if (access instanceof Response) return access
  if (!access) return failure(403, 'forbidden')
  let status: string
  try {
    status = await context.control.start()
  } catch {
    return hostUnavailable(context)
  }
  if (status !== 'running' && status !== 'host_starting') return hostUnavailable(context, status)
  return Response.json({ status }, { headers: { 'cache-control': 'private, no-store' } })
}

/**
 * Whether the caller may change the workspace's keys: it must hold this machine's own session, and
 * the cloud must let that session read the workspace's invitations, which needs
 * `membership.manage`, held by exactly the owners and admins who hold `workspace.update`. A
 * response is a refusal to return as is.
 */
async function managerAccess(
  request: Request,
  workspaceId: string,
  context: LocalCredentialContext
): Promise<boolean | Response> {
  if (context.localOwner === true) return true
  const session = machineSession(context)
  if (session instanceof Response) return session
  const presented = request.headers.get('authorization') ?? ''
  if (
    !session ||
    !sameText(presented, `Desktop ${session.credential}`) ||
    !sameText(request.headers.get('x-adea-desktop-session') ?? '', session.sessionId)
  )
    return failure(401, 'unauthenticated')
  const url = new URL(`/api/v1/workspaces/${workspaceId}/invitations`, request.url)
  const headers = new Headers({ accept: 'application/json' })
  for (const name of ['authorization', 'x-adea-desktop-session', 'x-adea-client'])
    if (request.headers.has(name)) headers.set(name, request.headers.get(name)!)
  try {
    const response = await context.cloud(new Request(url, { method: 'GET', headers }))
    await response.body?.cancel()
    if (response.status === 401) return failure(401, 'unauthenticated')
    if (response.ok) return true
    if (response.status === 403 || response.status === 404) return false
  } catch {
    // The cloud could not answer; refused below like any other answer.
  }
  return failure(503, 'cloud_unreachable')
}

function hostClient(host: PiDeviceLocalHost, context: LocalCredentialContext) {
  const doFetch = context.fetchImpl ?? fetch
  const now = () => context.now?.() ?? Date.now()
  const workspaceId = host.pairing.controlPlaneWorkspaceId

  const post = async (
    path: string,
    scope: string,
    body: Readonly<{ requestId: string; correlation: { traceId: string } }>
  ) => {
    const { token } = signPiDeviceAssertion({
      audience: CONTROL_PLANE_AUDIENCE,
      keyId: PI_DEVICE_LOCAL_KEY_ID,
      issuer: piHostAssertionIssuer(host.pairing),
      controlPlaneWorkspaceId: workspaceId,
      signingKey: host.identity.localServiceKey,
      scopes: [scope],
      now: now(),
      lifetimeMs: CREDENTIAL_LIFETIME_MS,
    })
    // Checked again before each call: the host may have stopped being ready since the last one.
    if (!host.ready()) throw new HostRefusal(503, 'pi_device_unavailable')
    let response: Response
    try {
      response = await doFetch(new URL(path, host.hostOrigin), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'x-correlation-id': body.correlation.traceId,
        },
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(HOST_TIMEOUT_MS),
      })
    } catch (error) {
      host.recheck()
      throw error
    }
    if (response.status >= 500) host.recheck()
    const envelope: unknown = await response.json().catch(() => null)
    if (!isRecord(envelope) || envelope.requestId !== body.requestId)
      throw new HostRefusal(503, 'pi_device_unavailable')
    if (!response.ok) {
      const code = isRecord(envelope.error) ? envelope.error.code : undefined
      throw new HostRefusal(
        [400, 404, 409, 422].includes(response.status) ? response.status : 503,
        typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)
          ? code
          : 'pi_device_unavailable'
      )
    }
    return envelope.data
  }

  const read = (operation: string, parameters: Record<string, unknown>) => {
    const at = now()
    return {
      caller: { servicePrincipalId: 'svc_agent-hq' },
      contractVersion: CONTRACT_VERSION,
      correlation: { traceId: opaqueId('trc', at) },
      operation,
      parameters,
      requestId: opaqueId('req', at),
      requestedAt: new Date(at).toISOString(),
      workspaceId,
    }
  }

  const list = async (): Promise<Connection[]> => {
    const connections: Connection[] = []
    let cursor: string | undefined
    // The host holds this machine's keys only; a handful of pages is every one of them.
    for (let page = 0; page < 10; page += 1) {
      const data = await post(
        '/v1/credentials/list',
        'credential:read',
        read('credential.list', { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) })
      )
      if (!isRecord(data) || !Array.isArray(data.credentials)) throw new HostRefusal(503, '')
      for (const value of data.credentials) connections.push(connection(value, workspaceId))
      if (typeof data.nextCursor !== 'string' || !data.nextCursor) return connections
      cursor = data.nextCursor
    }
    throw new HostRefusal(503, '')
  }

  return {
    list,
    async command(
      path: string,
      operation: string,
      idempotencyKey: string,
      hashedPayload: Record<string, unknown>,
      payload: Record<string, unknown>,
      status: number
    ): Promise<Response> {
      const at = now()
      const body = {
        caller: { servicePrincipalId: 'svc_agent-hq' },
        commandId: opaqueId('cmd', at),
        contractVersion: CONTRACT_VERSION,
        correlation: { traceId: opaqueId('trc', at) },
        idempotencyKey,
        issuedAt: new Date(at).toISOString(),
        operation,
        payload,
        payloadHash: createHash('sha256').update(canonicalJson(hashedPayload)).digest('hex'),
        requestId: opaqueId('req', at),
        workspaceId,
      }
      try {
        const data = await post(path, 'credential:write', body)
        if (!isRecord(data)) throw new HostRefusal(503, '')
        return Response.json(
          { connection: connection(data.credential, workspaceId) },
          { status, headers: { 'cache-control': 'private, no-store' } }
        )
      } catch (error) {
        return error instanceof HostRefusal && error.code
          ? failure(error.status, error.code)
          : failure(503, 'pi_device_unavailable')
      }
    },
  }
}

class HostRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string
  ) {
    super('PI_DEVICE_HOST_REFUSED')
  }
}

/** Allow-listed metadata only; anything else the host sends is dropped. */
function connection(value: unknown, workspaceId: string): Connection {
  if (!isRecord(value) || value.workspaceId !== workspaceId) throw new HostRefusal(503, '')
  const { connectorRef, createdAt, credentialId, provider, revision, status } = value
  if (
    typeof credentialId !== 'string' ||
    typeof provider !== 'string' ||
    typeof connectorRef !== 'string' ||
    typeof revision !== 'number' ||
    typeof createdAt !== 'string' ||
    typeof status !== 'string' ||
    !STATUSES.has(status)
  )
    throw new HostRefusal(503, '')
  const result: Record<string, string | number> = {
    connectorRef,
    createdAt,
    credentialId,
    provider,
    revision,
    status,
  }
  for (const key of ['rotatedAt', 'expiresAt', 'revokedAt'] as const)
    if (typeof value[key] === 'string') result[key] = value[key]
  return Object.freeze(result)
}

function parseCreate(body: Record<string, unknown>, now: number) {
  const keys = Object.keys(body)
  if (
    !keys.every((key) =>
      ['expiresAt', 'idempotencyKey', 'name', 'provider', 'secret'].includes(key)
    )
  )
    return null
  const { idempotencyKey, name, provider, secret } = body
  if (
    typeof provider !== 'string' ||
    !PROVIDER.test(provider) ||
    typeof idempotencyKey !== 'string' ||
    !IDEMPOTENCY_KEY.test(idempotencyKey) ||
    !isSecret(secret) ||
    (name !== undefined && (typeof name !== 'string' || !KEY_NAME.test(name)))
  )
    return null
  let expiresAt: string | undefined
  if (body.expiresAt !== undefined) {
    if (typeof body.expiresAt !== 'string' || body.expiresAt.length > 64) return null
    const time = Date.parse(body.expiresAt)
    if (!Number.isFinite(time) || time <= now) return null
    expiresAt = new Date(time).toISOString()
  }
  // The connector reference is the provider's own; a second key of one provider is told apart by
  // its name (`connector:openai:work`), so the vault holds both and Settings picks which one is used.
  const connectorRef =
    name === undefined ? `connector:${provider}` : `connector:${provider}:${name.toLowerCase()}`
  return { connectorRef, idempotencyKey, provider, secret, expiresAt }
}

function parseRotate(body: unknown) {
  if (!isRecord(body)) return null
  const keys = Object.keys(body)
  if (!keys.every((key) => ['expectedRevision', 'idempotencyKey', 'secret'].includes(key)))
    return null
  const { expectedRevision, idempotencyKey, secret } = body
  if (
    typeof expectedRevision !== 'number' ||
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 1 ||
    typeof idempotencyKey !== 'string' ||
    !IDEMPOTENCY_KEY.test(idempotencyKey) ||
    !isSecret(secret)
  )
    return null
  return { expectedRevision, idempotencyKey, secret }
}

function isSecret(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 8 || value.length > 65_536) return false
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

/** The body once, bounded. Null when too large. */
export async function boundedText(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get('content-length') ?? '0')
  if (declared > MAX_BODY_BYTES) return null
  if (!request.body) return ''
  // A chunked body declares no length: count it as it arrives and stop at the cap, rather than
  // buffering the whole of it first.
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }
  return new TextDecoder().decode(Buffer.concat(chunks, total))
}

/**
 * This machine's signed-in session, or the refusal to answer with when the credential store failed:
 * a Keychain error fails closed instead of reading as signed out.
 */
export function machineSession(
  context: Pick<LocalCredentialContext, 'session'>
): DesktopSessionCredential | null | Response {
  try {
    return context.session()
  } catch {
    return failure(503, 'credential_store_unavailable')
  }
}

export function failure(
  status: number,
  code: string,
  message = 'This machine could not complete the request',
  extra?: Readonly<Record<string, string>>
): Response {
  return Response.json(
    { ...extra, code, message },
    { status, headers: { 'cache-control': 'private, no-store' } }
  )
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

export function sameText(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const object = value as Record<string, unknown>
  return `{${Object.keys(object)
    .toSorted()
    .filter((key) => object[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
    .join(',')}}`
}

/** `<prefix>_<ULID>` in the Control Plane identifier grammar. */
export function opaqueId(prefix: string, now: number): string {
  let time = Math.max(0, Math.floor(now))
  let timePart = ''
  for (let index = 0; index < 10; index += 1) {
    timePart = CROCKFORD[time % 32] + timePart
    time = Math.floor(time / 32)
  }
  let randomPart = ''
  for (const byte of randomBytes(16)) randomPart += CROCKFORD[byte & 31]
  return `${prefix}_${timePart}${randomPart}`
}
