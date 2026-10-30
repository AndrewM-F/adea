/**
 * Cloud connections proxy (ADR 0013): connector credentials stored in the
 * Control Plane credential vault under the workspace's own signed scope.
 * Reads ask for `credential:read`; create, rotate and revoke for
 * `credential:write`.
 *
 * The secret is write-only. It is accepted on create and rotate, placed in
 * the one outbound request body and nowhere else: it is excluded from the
 * payload hash (the Control Plane excludes it too), never logged, never
 * stored in Adea, and never part of a response — responses are rebuilt from
 * an allow-list of metadata fields, so even an upstream echo cannot reach the
 * browser.
 *
 * When `CONTROL_PLANE_PI_ORIGIN` names a separate Pi Control Plane, the vault is split by
 * provider: new model-provider credentials (`PI_MODEL_CREDENTIAL_PROVIDERS`) are created there,
 * because the Pi model connections select them; every other credential, and every credential
 * that already exists in the general vault, stays where it is and keeps resolving. Listing reads
 * the general vault and then the Pi vault; rotation and revocation go to whichever vault holds
 * the id, so a secret is only ever sent to the Control Plane that owns it.
 *
 * No `server-only` marker: Bun-run unit tests import this module directly.
 */
import type { ApiCloudConnection, ApiCloudConnectionStatus } from '@adea-ai/api-client'

import {
  ControlPlaneProxyError,
  commandEnvelope,
  isRecord,
  postControlPlane,
  readEnvelope,
  scopedAdminCredential,
  type AdminCorrelation,
  type ControlPlaneHopDependencies,
} from './control-plane-client'
import { PI_MODEL_CREDENTIAL_PROVIDERS, separatePiControlPlane } from './control-plane-origin'

/** Request fields that carry write-only secret material; never log or echo. */
export const CLOUD_CONNECTION_SECRET_FIELDS = Object.freeze(['secret'] as const)

const STATUSES = new Set<ApiCloudConnectionStatus>([
  'active',
  'expired',
  'revoked',
  'secret_required',
])
const CREDENTIAL_PAGE_LIMIT = 100
/** Pi vault cursors are marked so a page never resumes on the wrong vault. */
const PI_CURSOR_PREFIX = 'pi:'
/** Locating an id in the Pi vault reads at most this many pages before failing closed. */
const PI_LOOKUP_PAGE_LIMIT = 20

type Surface = 'general' | 'pi'
type CredentialPage = Readonly<{ connections: ApiCloudConnection[]; nextCursor?: string }>

export async function listCloudConnections(
  input: Readonly<{ cursor?: string }>,
  correlation: AdminCorrelation,
  dependencies: ControlPlaneHopDependencies
): Promise<CredentialPage> {
  const credential = await scopedAdminCredential(['credential:read'], dependencies)
  const environment = dependencies.environment ?? process.env
  if (!separatePiControlPlane(environment))
    return listPage(credential, correlation, dependencies, 'general', input.cursor)
  if (input.cursor?.startsWith(PI_CURSOR_PREFIX))
    return piPage(
      credential,
      correlation,
      dependencies,
      input.cursor.slice(PI_CURSOR_PREFIX.length) || undefined
    )
  const general = await listPage(credential, correlation, dependencies, 'general', input.cursor)
  if (general.nextCursor) {
    if (general.nextCursor.startsWith(PI_CURSOR_PREFIX)) throw invalidResponse()
    return general
  }
  const pi = await piPage(credential, correlation, dependencies, undefined)
  return {
    connections: [...general.connections, ...pi.connections],
    ...(pi.nextCursor ? { nextCursor: pi.nextCursor } : {}),
  }
}

async function piPage(
  credential: ScopedCredential,
  correlation: AdminCorrelation,
  dependencies: ControlPlaneHopDependencies,
  cursor: string | undefined
): Promise<CredentialPage> {
  const page = await listPage(credential, correlation, dependencies, 'pi', cursor)
  return {
    connections: page.connections,
    ...(page.nextCursor ? { nextCursor: `${PI_CURSOR_PREFIX}${page.nextCursor}` } : {}),
  }
}

async function listPage(
  credential: ScopedCredential,
  correlation: AdminCorrelation,
  dependencies: ControlPlaneHopDependencies,
  surface: Surface,
  cursor: string | undefined
): Promise<CredentialPage> {
  const now = dependencies.now?.() ?? Date.now()
  const data = await postControlPlane(
    credential,
    '/v1/credentials/list',
    readEnvelope(
      credential,
      correlation,
      'credential.list',
      { limit: CREDENTIAL_PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
      now
    ),
    dependencies,
    'credential.list',
    surface
  )
  if (!isRecord(data) || !Array.isArray(data.credentials)) throw invalidResponse()
  const connections = data.credentials.map((value) =>
    cloudConnection(value, credential.workspaceId)
  )
  return {
    connections,
    ...(typeof data.nextCursor === 'string' && data.nextCursor
      ? { nextCursor: data.nextCursor }
      : {}),
  }
}

/** The vault that holds an existing credential: the Pi vault if it lists the id, else general. */
async function credentialSurface(
  credentialId: string,
  correlation: AdminCorrelation,
  dependencies: ControlPlaneHopDependencies
): Promise<Surface> {
  if (!separatePiControlPlane(dependencies.environment ?? process.env)) return 'general'
  const reader = await scopedAdminCredential(['credential:read'], dependencies)
  let cursor: string | undefined
  for (let page = 0; page < PI_LOOKUP_PAGE_LIMIT; page += 1) {
    const listed = await listPage(reader, correlation, dependencies, 'pi', cursor)
    if (listed.connections.some((connection) => connection.credentialId === credentialId))
      return 'pi'
    if (!listed.nextCursor) return 'general'
    cursor = listed.nextCursor
  }
  throw invalidResponse()
}

export async function createCloudConnection(
  input: Readonly<{
    idempotencyKey: string
    provider: string
    connectorRef: string
    secret: string
    expiresAt?: string
  }>,
  correlation: AdminCorrelation,
  dependencies: ControlPlaneHopDependencies
): Promise<ApiCloudConnection> {
  const credential = await scopedAdminCredential(['credential:write'], dependencies)
  const now = dependencies.now?.() ?? Date.now()
  const metadata = {
    connectorRef: input.connectorRef,
    provider: input.provider,
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
  }
  const data = await postControlPlane(
    credential,
    '/v1/credentials/create',
    commandEnvelope(credential, correlation, {
      hashedPayload: metadata,
      idempotencyKey: `cloud-connection-create:${input.idempotencyKey}`,
      now,
      operation: 'credential.create',
      payload: { ...metadata, secret: input.secret },
    }),
    dependencies,
    'credential.create',
    PI_MODEL_CREDENTIAL_PROVIDERS.has(input.provider) ? 'pi' : 'general'
  )
  return credentialFrom(data, credential.workspaceId)
}

export async function rotateCloudConnection(
  input: Readonly<{
    credentialId: string
    expectedRevision: number
    idempotencyKey: string
    secret: string
  }>,
  correlation: AdminCorrelation,
  dependencies: ControlPlaneHopDependencies
): Promise<ApiCloudConnection> {
  const surface = await credentialSurface(input.credentialId, correlation, dependencies)
  const credential = await scopedAdminCredential(['credential:write'], dependencies)
  const now = dependencies.now?.() ?? Date.now()
  const target = { credentialId: input.credentialId, expectedRevision: input.expectedRevision }
  const data = await postControlPlane(
    credential,
    '/v1/credentials/rotate',
    commandEnvelope(credential, correlation, {
      hashedPayload: target,
      idempotencyKey: `cloud-connection-rotate:${input.idempotencyKey}`,
      now,
      operation: 'credential.rotate',
      payload: { ...target, secret: input.secret },
    }),
    dependencies,
    'credential.rotate',
    surface
  )
  return credentialFrom(data, credential.workspaceId)
}

export async function revokeCloudConnection(
  input: Readonly<{ credentialId: string; idempotencyKey: string }>,
  correlation: AdminCorrelation,
  dependencies: ControlPlaneHopDependencies
): Promise<ApiCloudConnection> {
  const surface = await credentialSurface(input.credentialId, correlation, dependencies)
  const credential = await scopedAdminCredential(['credential:write'], dependencies)
  const now = dependencies.now?.() ?? Date.now()
  const data = await postControlPlane(
    credential,
    '/v1/credentials/revoke',
    commandEnvelope(credential, correlation, {
      idempotencyKey: `cloud-connection-revoke:${input.idempotencyKey}`,
      now,
      operation: 'credential.revoke',
      payload: { credentialId: input.credentialId },
    }),
    dependencies,
    'credential.revoke',
    surface
  )
  return credentialFrom(data, credential.workspaceId)
}

type ScopedCredential = Awaited<ReturnType<typeof scopedAdminCredential>>

function credentialFrom(data: unknown, workspaceId: string): ApiCloudConnection {
  if (!isRecord(data)) throw invalidResponse()
  return cloudConnection(data.credential, workspaceId)
}

/** Allow-listed metadata only; anything else the upstream sends is dropped. */
function cloudConnection(value: unknown, workspaceId: string): ApiCloudConnection {
  if (!isRecord(value)) throw invalidResponse()
  const { connectorRef, createdAt, credentialId, provider, revision, status } = value
  if (
    value.workspaceId !== workspaceId ||
    typeof credentialId !== 'string' ||
    typeof provider !== 'string' ||
    typeof connectorRef !== 'string' ||
    typeof revision !== 'number' ||
    typeof createdAt !== 'string' ||
    typeof status !== 'string' ||
    !STATUSES.has(status as ApiCloudConnectionStatus)
  )
    throw invalidResponse()
  const optional = (key: 'expiresAt' | 'revokedAt' | 'rotatedAt') =>
    typeof value[key] === 'string' ? { [key]: value[key] } : {}
  return {
    connectorRef,
    createdAt,
    credentialId,
    provider,
    revision,
    status: status as ApiCloudConnectionStatus,
    ...optional('rotatedAt'),
    ...optional('expiresAt'),
    ...optional('revokedAt'),
  }
}

function invalidResponse() {
  return new ControlPlaneProxyError(
    'CONTROL_PLANE_UNAVAILABLE',
    'Control Plane returned an invalid response'
  )
}
