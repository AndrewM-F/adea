import { RequestAuthority } from './effect/request-authority'
import 'server-only'
import {
  RetentionCleanupError,
  recordRuntimeNodeRetentionReceipt,
  RuntimeNodeReceiptError,
} from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from './database'
import { RequestDatabase } from './effect/database'
import { withDesktopWorkspaceCors } from './desktop-workspace'
import { readBoundedJsonEffect } from './bounded-request-body'
import { runWriteRequest } from './effect/boundary'
import {
  routeFailureResponse,
  type WorkspaceRouteFailure,
  WorkspaceRouteGuardRefused,
  WorkspaceRouteJsonFailure,
} from './effect/error-catalogue'
import { isUuidV1ToV8 } from './uuid-input'

/** Opaque ids here are UUIDs. Local to keep the handler free of the principal import chain. */
function isUuid(value: unknown): value is string {
  return isUuidV1ToV8(value)
}

/** A receipt body is a signed envelope plus a few short fields: 4 KiB is generous. */
const RECEIPT_BODY_LIMIT = 4096

type Refusal = Readonly<{ code: string; status: number }>

/**
 * Typed refusals. Unknown, unpaired, revoked, or unsigned nodes all answer as
 * `runtime_node_unavailable`. Retention refusals keep their code under the
 * `retention_` prefix, so a caller can act on them.
 */
function refusalFor(error: unknown): Refusal {
  if (error instanceof RuntimeNodeReceiptError) {
    return { code: 'runtime_node_unavailable', status: 404 }
  }
  if (error instanceof RetentionCleanupError) {
    if (error.code === 'invalid_input') return { code: 'invalid_request', status: 400 }
    if (error.code === 'receipt_untrusted') return { code: 'runtime_node_unavailable', status: 404 }
    return { code: `retention_${error.code}`, status: 409 }
  }
  return { code: 'runtime_node_unavailable', status: 503 }
}

/** The receipt routes' no-store answers: the shared catalogue carries the status, code and body. */
const RECEIPT_HEADERS = { 'cache-control': 'private, no-store' }

/** The node id is not a UUID: 404 runtime_node_unavailable. */
const unavailable = () =>
  new WorkspaceRouteJsonFailure({
    status: 404,
    body: { code: 'runtime_node_unavailable' },
    headers: RECEIPT_HEADERS,
    cors: true,
  })

/** The body is missing, oversized or malformed: 400 invalid_request, nothing recorded. */
const invalidRequest = () =>
  new WorkspaceRouteJsonFailure({
    status: 400,
    body: { code: 'invalid_request' },
    headers: RECEIPT_HEADERS,
    cors: true,
  })

/** The one HTTP mapping of the receipt route: the shared catalogue, no session (the caller is a node). */
const receiptMapping =
  (request: Request) =>
  (error: WorkspaceRouteFailure): Response =>
    routeFailureResponse(error, request)

/** A JSON answer with the route's private no-store caching and the desktop CORS headers. */
function receiptResponse(request: Request, body: unknown, status = 200): Response {
  return withDesktopWorkspaceCors(
    Response.json(body, { status, headers: RECEIPT_HEADERS }),
    request
  )
}

/**
 * Node-authenticated trusted cleanup receipt. The caller is the runtime node
 * itself, with no user session. Authority comes only from the node's signed,
 * windowed envelope. Nothing here deletes data: the only effect is an
 * append-only receipt, and only under a live deletion request.
 */
export function handleRuntimeNodeRetentionReceipt(
  request: Request,
  params: Readonly<{ workspaceId: string; runtimeNodeId: string }>
): Promise<Response> {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const authority = yield* RequestAuthority
        const rejected = authority.guardDesktop(request)
        if (rejected) {
          rejected.headers.set('cache-control', 'private, no-store')
          return yield* Effect.fail(new WorkspaceRouteGuardRefused({ response: rejected }))
        }
        if (!isUuid(params.workspaceId) || !isUuid(params.runtimeNodeId))
          return yield* Effect.fail(unavailable())
        const read = yield* readBoundedJsonEffect(request, RECEIPT_BODY_LIMIT)
        const value = read.ok ? read.value : null
        if (value === null) return yield* Effect.fail(invalidRequest())
        const database = yield* (yield* RequestDatabase).client
        return yield* Effect.tryPromise({
          try: async () => {
            const result = await recordRuntimeNodeRetentionReceipt(
              database,
              { runtimeNodeId: params.runtimeNodeId, workspaceId: params.workspaceId },
              value
            )
            return receiptResponse(request, {
              outcome: result.outcome,
              receiptId: result.receipt.id,
            })
          },
          // The store call's failure is answered as the node's refusal, whatever the error is.
          catch: (cause) => {
            const refusal = refusalFor(cause)
            return new WorkspaceRouteJsonFailure({
              status: refusal.status,
              body: { code: refusal.code },
              headers: RECEIPT_HEADERS,
              cors: true,
            })
          },
        })
      })
    ),
    { request, mapping: receiptMapping(request) }
  )
}
