// Provider keys for this machine's Pi host never leave the machine. The shell answers the cloud
// connection calls for those providers itself, against the loopback Pi host's vault, before the
// request would reach the cloud proxy: a key the user enters goes from the window to the host and
// nowhere else. Every other connection call, and every call while no Pi host runs for the
// workspace, still goes to the cloud unchanged.
//
// The caller must present this machine's own desktop session, and the cloud must say that
// session may manage the workspace's connections (the metadata read the window makes anyway), so
// the cloud keeps deciding who may manage connections even though it never sees the key. The host
// is reached with a short-lived service credential signed by this machine's local key, which only
// this machine's host trusts. Responses are rebuilt from allow-listed metadata; the key is in one
// outbound request body and never in a response, a log or an error.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

import type { DesktopSessionCredential } from '../dev-runtime/channel/identity'
import { signPiDeviceAssertion } from './assertion'
import type { PiDeviceIdentity } from './identity'
import type { PiDevicePairing } from './pairing'

/** Providers whose keys the Pi host selects, so they live in its vault on this machine. */
export const PI_DEVICE_CREDENTIAL_PROVIDERS: ReadonlySet<string> = new Set(['openai'])
/** The `kid` of the local service key; the host trusts it beside Adea's own. */
export const PI_DEVICE_LOCAL_KEY_ID = 'pi-device-local-v1'

const CONTROL_PLANE_AUDIENCE = 'control-plane'
const CONTRACT_VERSION = Object.freeze({ major: 3, minor: 0 })
const CREDENTIAL_LIFETIME_MS = 60_000
const HOST_TIMEOUT_MS = 10_000
const MAX_BODY_BYTES = 128 * 1024
const PAGE_LIMIT = 100
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const CREDENTIAL_ID = /^crd_[0-9A-HJKMNP-TV-Z]{26}$/
const PROVIDER = /^[a-z][a-z0-9.-]{0,127}$/
const CONNECTOR_REF = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{16,96}$/
const STATUSES = new Set(['active', 'expired', 'revoked', 'secret_required'])
const ROUTE =
  /^\/api\/workspaces\/([0-9a-f-]{36})\/cloud-connections(?:\/([A-Za-z0-9_]{1,64})\/(rotate|revoke))?$/

/** The Pi host this machine runs for one workspace, while it runs. */
export type PiDeviceLocalHost = Readonly<{
  workspaceId: string
  hostOrigin: string
  pairing: PiDevicePairing
  identity: PiDeviceIdentity
}>

export type LocalCredentialContext = Readonly<{
  host: () => PiDeviceLocalHost | undefined
  session: () => DesktopSessionCredential | undefined
  /** Forwards a request to the cloud unchanged: the cloud proxy. */
  cloud: (request: Request) => Promise<Response>
  fetchImpl?: typeof fetch
  now?: () => number
}>

type Connection = Readonly<Record<string, string | number>>

/**
 * Answers the request when it is a cloud connection call this machine's Pi host owns; otherwise
 * returns undefined and the caller forwards it to the cloud.
 */
export async function handlePiDeviceCredentialRequest(
  request: Request,
  context: LocalCredentialContext
): Promise<Response | undefined> {
  const url = new URL(request.url)
  const route = ROUTE.exec(url.pathname)
  if (!route) return undefined
  const [, workspaceId, credentialId, action] = route
  const host = context.host()
  if (!host || host.workspaceId !== workspaceId || !UUID.test(workspaceId!)) return undefined
  const client = hostClient(host, context)

  if (request.method === 'GET' && !credentialId) return listWithDevice(request, client, context)
  if (request.method !== 'POST') return undefined

  if (!credentialId) {
    const text = await boundedText(request)
    if (text === null) return failure(413, 'request_too_large')
    const body = parseJson(text)
    if (!isRecord(body) || typeof body.provider !== 'string') return forward(request, text, context)
    if (!PI_DEVICE_CREDENTIAL_PROVIDERS.has(body.provider)) return forward(request, text, context)
    const input = parseCreate(body, context.now?.() ?? Date.now())
    if (!input) return failure(400, 'invalid_request')
    const denied = await authorize(request, context)
    if (denied) return denied
    const metadata = {
      connectorRef: input.connectorRef,
      provider: input.provider,
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
    }
    return client.command(
      '/v1/credentials/create',
      'credential.create',
      `cloud-connection-create:${input.idempotencyKey}`,
      metadata,
      { ...metadata, secret: input.secret },
      201
    )
  }

  // Rotation and revocation of a key this host holds stay here; any other id is the cloud's.
  if (!CREDENTIAL_ID.test(credentialId)) return undefined
  const text = await boundedText(request)
  if (text === null) return failure(413, 'request_too_large')
  let held: boolean
  try {
    held = await client.holds(credentialId)
  } catch {
    return failure(503, 'pi_device_unavailable')
  }
  if (!held) return forward(request, text, context)
  const body = parseJson(text)
  const denied = await authorize(request, context)
  if (denied) return denied
  if (action === 'rotate') {
    const input = parseRotate(body)
    if (!input) return failure(400, 'invalid_request')
    const target = { credentialId, expectedRevision: input.expectedRevision }
    return client.command(
      '/v1/credentials/rotate',
      'credential.rotate',
      `cloud-connection-rotate:${input.idempotencyKey}`,
      target,
      { ...target, secret: input.secret },
      200
    )
  }
  if (!isRecord(body) || Object.keys(body).join(',') !== 'idempotencyKey') {
    return failure(400, 'invalid_request')
  }
  if (typeof body.idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(body.idempotencyKey))
    return failure(400, 'invalid_request')
  const target = { credentialId }
  return client.command(
    '/v1/credentials/revoke',
    'credential.revoke',
    `cloud-connection-revoke:${body.idempotencyKey}`,
    target,
    target,
    200
  )
}

/** The cloud's list, with this machine's Pi keys after its last page. */
async function listWithDevice(
  request: Request,
  client: HostClient,
  context: LocalCredentialContext
): Promise<Response> {
  const response = await context.cloud(request)
  if (response.status !== 200) return response
  const listed: unknown = await response
    .clone()
    .json()
    .catch(() => null)
  if (!isRecord(listed) || !Array.isArray(listed.connections) || listed.nextCursor) return response
  let device: Connection[]
  try {
    device = await client.list()
  } catch {
    // The cloud's own connections still list; this machine's are missing until the host answers.
    return response
  }
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  headers.set('cache-control', 'private, no-store')
  return new Response(
    JSON.stringify({ ...listed, connections: [...listed.connections, ...device] }),
    { status: 200, headers }
  )
}

/**
 * The caller holds this machine's own session, and the cloud says that session may manage the
 * workspace's connections. Anything else is refused before the host is called.
 */
async function authorize(
  request: Request,
  context: LocalCredentialContext
): Promise<Response | undefined> {
  const session = context.session()
  const presented = request.headers.get('authorization') ?? ''
  if (
    !session ||
    !sameText(presented, `Desktop ${session.credential}`) ||
    !sameText(request.headers.get('x-adea-desktop-session') ?? '', session.sessionId)
  )
    return failure(401, 'unauthenticated')
  const url = new URL(request.url)
  url.pathname = url.pathname.replace(/\/cloud-connections(?:\/.*)?$/, '/cloud-connections')
  url.search = ''
  const headers = new Headers()
  for (const name of ['authorization', 'x-adea-desktop-session', 'x-adea-client', 'accept'])
    if (request.headers.has(name)) headers.set(name, request.headers.get(name)!)
  let canManage = false
  try {
    const response = await context.cloud(new Request(url, { method: 'GET', headers }))
    const body: unknown = response.ok ? await response.json() : null
    canManage = isRecord(body) && body.canManage === true
  } catch {
    return failure(503, 'cloud_unreachable')
  }
  return canManage ? undefined : failure(403, 'forbidden')
}

type HostClient = ReturnType<typeof hostClient>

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
      issuer: host.pairing.serviceTrust.issuer,
      controlPlaneWorkspaceId: workspaceId,
      signingKey: host.identity.localServiceKey,
      scopes: [scope],
      now: now(),
      lifetimeMs: CREDENTIAL_LIFETIME_MS,
    })
    const response = await doFetch(new URL(path, host.hostOrigin), {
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
    async holds(credentialId: string): Promise<boolean> {
      return (await list()).some((value) => value.credentialId === credentialId)
    },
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
      ['connectorRef', 'expiresAt', 'idempotencyKey', 'provider', 'secret'].includes(key)
    )
  )
    return null
  const { connectorRef, idempotencyKey, provider, secret } = body
  if (
    typeof provider !== 'string' ||
    !PROVIDER.test(provider) ||
    typeof connectorRef !== 'string' ||
    !CONNECTOR_REF.test(connectorRef) ||
    typeof idempotencyKey !== 'string' ||
    !IDEMPOTENCY_KEY.test(idempotencyKey) ||
    !isSecret(secret)
  )
    return null
  let expiresAt: string | undefined
  if (body.expiresAt !== undefined) {
    if (typeof body.expiresAt !== 'string' || body.expiresAt.length > 64) return null
    const time = Date.parse(body.expiresAt)
    if (!Number.isFinite(time) || time <= now) return null
    expiresAt = new Date(time).toISOString()
  }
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

/** The body once, bounded, so it can be read here and still forwarded. Null when too large. */
async function boundedText(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get('content-length') ?? '0')
  if (declared > MAX_BODY_BYTES) return null
  const bytes = await request.arrayBuffer()
  return bytes.byteLength > MAX_BODY_BYTES ? null : new TextDecoder().decode(bytes)
}

function forward(request: Request, text: string, context: LocalCredentialContext) {
  return context.cloud(
    new Request(request.url, { method: request.method, headers: request.headers, body: text })
  )
}

function failure(status: number, code: string): Response {
  return Response.json(
    { code, message: 'This machine could not complete the request' },
    { status, headers: { 'cache-control': 'private, no-store' } }
  )
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function sameText(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}

function isRecord(value: unknown): value is Record<string, unknown> {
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
function opaqueId(prefix: string, now: number): string {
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
