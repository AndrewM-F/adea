import 'server-only'
import {
  RetentionCleanupError,
  recordRuntimeNodeRetentionReceipt,
  RuntimeNodeReceiptError,
  type AgentHqDatabase,
} from '@adea-ai/db'
import { Data, Effect } from 'effect'

import { applicationDatabase } from './database'
import { guardDesktopWorkspaceRequest, withDesktopWorkspaceCors } from './desktop-workspace'
import { readBoundedJsonBody } from './bounded-request-body'
import { runWriteRequest } from './effect/boundary'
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

/** The desktop origin guard refused the request; the guard's own response is the answer. */
class ReceiptGuardRefused extends Data.TaggedError('ReceiptGuardRefused')<{
  readonly response: Response
}> {}
/** The ids are not UUIDs: 404 runtime_node_unavailable. */
class ReceiptUnavailable extends Data.TaggedError('ReceiptUnavailable')<{}> {}
/** The body is missing, oversized or malformed: 400 invalid_request, nothing recorded. */
class ReceiptInvalidRequest extends Data.TaggedError('ReceiptInvalidRequest')<{}> {}
/**
 * The store call threw. {@link refusalFor} answers every error, so the store step is wrapped in
 * `Effect.tryPromise` and the refusal is classified from its cause in the mapping.
 */
class ReceiptCommandFailed extends Data.TaggedError('ReceiptCommandFailed')<{
  readonly cause: unknown
}> {}

type ReceiptRouteError =
  | ReceiptGuardRefused
  | ReceiptUnavailable
  | ReceiptInvalidRequest
  | ReceiptCommandFailed

/** A JSON answer with the route's private no-store caching and the desktop CORS headers. */
function receiptResponse(request: Request, body: unknown, status = 200): Response {
  return withDesktopWorkspaceCors(
    Response.json(body, { status, headers: { 'cache-control': 'private, no-store' } }),
    request
  )
}

/** The one HTTP mapping of the receipt route. Each case reproduces the response the handler gave. */
const receiptMapping =
  (request: Request) =>
  (error: ReceiptRouteError): Response => {
    // oxlint-disable-next-line no-underscore-dangle -- Data.TaggedError's own discriminant
    switch (error._tag) {
      case 'ReceiptGuardRefused':
        return error.response
      case 'ReceiptUnavailable':
        return receiptResponse(request, { code: 'runtime_node_unavailable' }, 404)
      case 'ReceiptInvalidRequest':
        return receiptResponse(request, { code: 'invalid_request' }, 400)
      case 'ReceiptCommandFailed': {
        const refusal = refusalFor(error.cause)
        return receiptResponse(request, { code: refusal.code }, refusal.status)
      }
    }
  }

/**
 * Node-authenticated trusted cleanup receipt. The caller is the runtime node
 * itself, with no user session. Authority comes only from the node's signed,
 * windowed envelope. Nothing here deletes data: the only effect is an
 * append-only receipt, and only under a live deletion request.
 */
export function handleRuntimeNodeRetentionReceipt(
  request: Request,
  params: Readonly<{ workspaceId: string; runtimeNodeId: string }>,
  dependencies: Readonly<{ database?: () => AgentHqDatabase }> = {}
): Promise<Response> {
  return runWriteRequest(
    Effect.gen(function* () {
      const rejected = guardDesktopWorkspaceRequest(request)
      if (rejected) {
        rejected.headers.set('cache-control', 'private, no-store')
        return yield* Effect.fail(new ReceiptGuardRefused({ response: rejected }))
      }
      if (!isUuid(params.workspaceId) || !isUuid(params.runtimeNodeId))
        return yield* Effect.fail(new ReceiptUnavailable())
      const value = yield* Effect.promise(() => readBoundedJsonBody(request, RECEIPT_BODY_LIMIT))
      if (value === null) return yield* Effect.fail(new ReceiptInvalidRequest())
      return yield* Effect.tryPromise({
        try: async () => {
          const database = (dependencies.database ?? applicationDatabase)()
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
        catch: (cause) => new ReceiptCommandFailed({ cause }),
      })
    }),
    { request, mapping: receiptMapping(request) }
  )
}
