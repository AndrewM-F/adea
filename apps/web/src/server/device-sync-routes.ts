import 'server-only'

import { listRuntimeNodesForUser, type AgentHqDatabase } from '@adea-ai/db'
import { SYNC_REQUEST_HEADER } from '@adea-ai/runtime-gateway-protocol/device-sync'
import { Effect } from 'effect'

import { readBoundedRequestBytes } from './bounded-request-body'
import {
  adminCorrelation,
  commandEnvelope,
  ControlPlaneProxyError,
  postControlPlane,
  readEnvelope,
  scopedAdminCredential,
  type ControlPlaneHopDependencies,
} from './control-plane-client'
import { provideRequestDatabase } from './database'
import { RequestDatabase, requestDatabaseOpener } from './effect/database'
import { RuntimeConfig } from './effect/runtime-config'
import {
  authorizeSyncRequest,
  MAX_SYNC_REQUEST_BYTES,
  SYNC_ACTIONS,
  syncReaderKeyIdOnLog,
} from './device-sync-authorization'
import {
  relayAccess,
  type RelayAccess,
  type RelayRouteDependencies,
} from './pi-device-relay-routes'
import { relayKeyringAnchor, type RelayPrimaryDevice } from './pi-device-relay-primary'
import { relayObject } from './pi-device-relay'
import { runWriteRequest } from './effect/boundary'
import {
  type WorkspaceRouteFailure,
  workspaceRouteCommandStep,
  workspaceRouteResponse,
} from './effect/workspace-route'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from './workspace-response'

/**
 * `POST /api/v1/workspaces/:workspaceId/sync/:action` (adea-ai/adea#1864): checks the sign-in and
 * the request's keyring signature, then forwards the ciphertext metadata to the Control API under
 * a scoped service credential. See device-sync-authorization.ts for the checks.
 */

export type DeviceSyncRouteDependencies = RelayRouteDependencies &
  Readonly<{
    now?: () => number
    /** The workspace's signed keyring as the relay keeps it, or null when none is published. */
    readKeyring?: (access: RelayAccess) => Promise<unknown>
    /** The keyring's anchor (genesis) device, or null before a machine pairs. */
    readPrimary?: (workspaceId: string) => Promise<RelayPrimaryDevice | null>
    hop?: Omit<ControlPlaneHopDependencies, 'resolveControlPlaneScope'>
    /** Draws one call from the account's per-workspace budget (device-sync-rate-limit.ts). */
    takeRateToken?: (
      access: RelayAccess
    ) => Promise<Readonly<{ retryAfterSeconds?: number }> | null>
  }>

/** null when the call fits the budget, else how long to wait. */
async function relayRateToken(
  access: RelayAccess
): Promise<Readonly<{ retryAfterSeconds?: number }> | null> {
  const answer = await relayObject(
    access.namespace,
    access.workspaceId,
    `/sync-rate?principal=${encodeURIComponent(access.principalId)}`,
    { method: 'POST' }
  )
  if (answer.status === 204) return null
  if (answer.status === 429)
    return { retryAfterSeconds: Number(answer.headers.get('retry-after')) || 60 }
  throw new Error('Relay rate limit unavailable')
}

async function storedKeyring(access: RelayAccess): Promise<unknown> {
  const stored = await relayObject(access.namespace, access.workspaceId, '/keyring')
  if (stored.status === 404) return null
  if (stored.status !== 200) throw new Error('Relay keyring unavailable')
  return JSON.parse(await stored.text()) as unknown
}

async function primaryDevice(
  openDatabase: () => AgentHqDatabase,
  workspaceId: string,
  keyring: unknown
): Promise<RelayPrimaryDevice | null> {
  return relayKeyringAnchor(await listRuntimeNodesForUser(openDatabase(), workspaceId), keyring)
}

/**
 * `POST /api/v1/workspaces/:workspaceId/sync/:action`. The sync route writes (it forwards
 * commands to the Control Plane), so it runs on {@link runWriteRequest}: a client that goes away
 * does not interrupt the forward, as the Promise handler it replaces did.
 */
export function handleDeviceSync(
  request: Request,
  params: Readonly<{ workspaceId: string; action: string }>,
  dependencies: DeviceSyncRouteDependencies = {}
): Promise<Response> {
  return runWriteRequest(provideRequestDatabase(deviceSyncProgram(request, params, dependencies)), {
    request,
    // The only failure the program lets through is a store or relay step that threw, which the
    // route answers as unavailable (503). Every other failure stays a defect, as before.
    mapping: (error) =>
      workspaceRouteResponse(error, request, () => workspaceUnavailableResponse(request, 503)),
  })
}

export function deviceSyncProgram(
  request: Request,
  params: Readonly<{ workspaceId: string; action: string }>,
  dependencies: DeviceSyncRouteDependencies
): Effect.Effect<Response, WorkspaceRouteFailure, RequestDatabase | RuntimeConfig> {
  return Effect.gen(function* () {
    const action = Object.hasOwn(SYNC_ACTIONS, params.action)
      ? SYNC_ACTIONS[params.action]
      : undefined
    if (!action || request.method !== 'POST') return workspaceUnavailableResponse(request, 404)
    const openDatabase = yield* requestDatabaseOpener
    const { environment } = yield* RuntimeConfig
    const access = yield* Effect.promise(() =>
      relayAccess(request, params.workspaceId, dependencies, { openDatabase, environment })
    )
    if (access instanceof Response) return access
    // Before the body is read or any signature checked: a flood costs one counter step each.
    const limited = yield* workspaceRouteCommandStep(access.resolution, () =>
      (dependencies.takeRateToken ?? relayRateToken)(access)
    )
    if (limited)
      return workspaceJsonResponse({ code: 'SYNC_RATE_LIMITED' }, access.resolution, request, {
        status: 429,
        headers: { 'retry-after': String(limited.retryAfterSeconds ?? 60) },
      })
    const body = yield* Effect.promise(() =>
      readBoundedRequestBytes(request, MAX_SYNC_REQUEST_BYTES)
    )
    if (!body) return workspaceInvalidRequestResponse(request)
    const nowMs = yield* Effect.sync(() => dependencies.now?.() ?? Date.now())
    const [keyring, primary] = yield* workspaceRouteCommandStep(access.resolution, async () => {
      const stored = await (dependencies.readKeyring ?? storedKeyring)(access)
      return [
        stored,
        await (
          dependencies.readPrimary ?? ((id: string) => primaryDevice(openDatabase, id, stored))
        )(params.workspaceId),
      ] as const
    })
    const authorized = yield* Effect.promise(() =>
      authorizeSyncRequest({
        action,
        method: request.method,
        path: new URL(request.url).pathname,
        header: request.headers.get(SYNC_REQUEST_HEADER),
        body,
        keyring,
        primary,
        workspaceId: access.workspaceId,
        principalId: access.principalId,
        now: new Date(nowMs),
        readerKeyIdOnLog: syncReaderKeyIdOnLog(dependencies.hop?.environment),
      })
    )
    if (!('author' in authorized))
      return workspaceJsonResponse({ code: authorized.code }, access.resolution, request, {
        status: authorized.status,
      })
    const hop: ControlPlaneHopDependencies = {
      ...dependencies.hop,
      now: () => nowMs,
      resolveControlPlaneScope: async () => ({ workspaceId: access.workspaceId }),
    }
    // The Control Plane's own refusal is the answer; any other failure rethrows, so it stays a
    // defect exactly as the Promise handler let it propagate.
    return yield* Effect.promise(async () => {
      try {
        const credential = await scopedAdminCredential([action.scope], hop)
        const correlation = adminCorrelation(request, nowMs)
        const envelope =
          action.kind === 'read'
            ? readEnvelope(credential, correlation, action.operation, authorized.payload, nowMs)
            : await commandEnvelope(credential, correlation, {
                operation: action.operation,
                // Every sync command is idempotent in the Control Plane's own tables.
                idempotencyKey: `device-sync:${crypto.randomUUID()}`,
                payload: authorized.payload,
                now: nowMs,
              })
        const data = await postControlPlane(
          credential,
          action.controlPlanePath,
          envelope,
          hop,
          action.operation
        )
        return workspaceJsonResponse(data, access.resolution, request, {
          headers: { 'cache-control': 'private, no-store' },
        })
      } catch (error) {
        if (error instanceof ControlPlaneProxyError)
          return workspaceJsonResponse({ code: error.code }, access.resolution, request, {
            status: error.status,
          })
        throw error
      }
    })
  })
}
