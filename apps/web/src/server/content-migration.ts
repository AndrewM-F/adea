import 'server-only'

import {
  completeContentMigration,
  ContentMigrationSealError,
  listRuntimeNodesForUser,
  listUnsealedMessageBodies,
  readContentMigrationState,
  readRuntimeNodeOwner,
  sealUnsealedMessageBodies,
  type MessageBodySealEntry,
} from '@adea-ai/db'
import type {
  PiRelaySealedBodyBatchResult,
  PiRelayUnsealedBodyPage,
} from '@adea-ai/types/pi-device-relay'

import { applicationDatabase } from './database'
import { guardDesktopWorkspaceRequest, withDesktopWorkspaceCors } from './desktop-workspace'
import { relayPrimaryDevice } from './pi-device-relay-primary'
import { verifyPrimaryDeviceRequest } from './primary-device-request'
import { authorizeWorkspace } from './workspace-authorization'
import { resolveWorkspacePrincipal } from './workspace-principal'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from './workspace-response'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const CURSOR = /^(0|[1-9][0-9]{0,15})$/
/** A batch of seals; the device sends at most this much at once, and always one seal. */
const MAX_SEAL_BATCH_BYTES = 8 * 1024 * 1024

/** The bodies hold conversation text, so no cache along the way may keep them. */
const PRIVATE = { 'cache-control': 'private, no-store' }

function migratedResponse(request: Request) {
  return withDesktopWorkspaceCors(
    Response.json({ code: 'CONTENT_MIGRATED' }, { status: 410, headers: PRIVATE }),
    request
  )
}

/**
 * Admits only the workspace's primary device, through the desktop shell of the member who paired
 * it: the member's desktop session must be able to run work in the workspace, the device must be
 * the current primary, and the request must carry its signature. A migrated workspace answers 410.
 */
async function primaryDeviceAccess(request: Request, workspaceId: string, body: string) {
  if (request.headers.get('x-adea-client') !== 'desktop')
    return workspaceUnavailableResponse(request, 403)
  const rejected = guardDesktopWorkspaceRequest(request)
  if (rejected) return rejected
  if (!UUID.test(workspaceId)) return workspaceUnavailableResponse(request)
  const resolution = await resolveWorkspacePrincipal(request)
  if (!resolution) return workspaceUnavailableResponse(request, 401)
  if (!(await authorizeWorkspace(resolution.principal, 'runtime.invoke', workspaceId)).allowed)
    return workspaceUnavailableResponse(request)
  const database = applicationDatabase()
  const state = await readContentMigrationState(database, workspaceId)
  if (!state) return workspaceUnavailableResponse(request)
  if (state.migratedAt) return migratedResponse(request)
  const nodes = await listRuntimeNodesForUser(database, workspaceId)
  const primary = relayPrimaryDevice(nodes)
  const node =
    primary &&
    nodes.find((candidate) => candidate.controlPlaneRuntimeNodeRefId === primary.primaryDeviceId)
  if (!primary || !node || !(await verifyPrimaryDeviceRequest(request, body, primary, Date.now())))
    return workspaceUnavailableResponse(request, 403)
  if ((await readRuntimeNodeOwner(database, workspaceId, node.id)) !== resolution.principal.userId)
    return workspaceUnavailableResponse(request, 403)
  return { resolution, database }
}

/**
 * One page of the bodies Adea still stores as text, for the primary device to seal. This is the
 * one answer that carries conversation text: those bodies already sit here readable, and the
 * device must read them once to seal them. It goes only to the primary device, over TLS, and is
 * neither cached nor logged. A workspace with nothing left is marked migrated and answers 410.
 */
export async function handleContentMigrationPending(
  request: Request,
  params: Readonly<{ workspaceId: string }>
): Promise<Response> {
  const access = await primaryDeviceAccess(request, params.workspaceId, '')
  if (access instanceof Response) return access
  const query = new URL(request.url).searchParams
  const after = query.get('after') ?? '0'
  if (
    [...query.keys()].some((key) => key !== 'after') ||
    !CURSOR.test(after) ||
    !Number.isSafeInteger(Number(after))
  )
    return workspaceInvalidRequestResponse(request)
  const page = await listUnsealedMessageBodies(access.database, params.workspaceId, {
    afterSequence: Number(after),
  })
  if (
    page.bodies.length === 0 &&
    page.nextAfterSequence === null &&
    (await completeContentMigration(access.database, params.workspaceId))
  )
    return migratedResponse(request)
  const payload: PiRelayUnsealedBodyPage = {
    bodies: page.bodies.map((body) => ({ ...body, createdAt: body.createdAt.toISOString() })),
    nextAfterSequence: page.nextAfterSequence,
  }
  return workspaceJsonResponse(payload, access.resolution, request, { headers: PRIVATE })
}

/**
 * Replaces bodies stored as text with the seals the primary device made for them. Each seal must
 * be a body seal bound to this workspace and its own message, or the batch is refused whole; a
 * body already sealed, or edited since the device read it, is left as it is, so a retried batch
 * is harmless.
 */
export async function handleContentMigrationSeal(
  request: Request,
  params: Readonly<{ workspaceId: string }>
): Promise<Response> {
  const text = await request.text()
  if (text.length < 1 || text.length > MAX_SEAL_BATCH_BYTES)
    return workspaceInvalidRequestResponse(request)
  const access = await primaryDeviceAccess(request, params.workspaceId, text)
  if (access instanceof Response) return access
  let seals: unknown
  try {
    seals = (JSON.parse(text) as { seals?: unknown } | null)?.seals
  } catch {
    return workspaceInvalidRequestResponse(request)
  }
  if (!Array.isArray(seals)) return workspaceInvalidRequestResponse(request)
  try {
    const batch = await sealUnsealedMessageBodies(
      access.database,
      params.workspaceId,
      seals as MessageBodySealEntry[]
    )
    const payload: PiRelaySealedBodyBatchResult = {
      sealed: batch.sealed,
      migrated: batch.migratedAt !== null,
    }
    return workspaceJsonResponse(payload, access.resolution, request, { headers: PRIVATE })
  } catch (error) {
    if (error instanceof ContentMigrationSealError) return workspaceInvalidRequestResponse(request)
    throw error
  }
}
