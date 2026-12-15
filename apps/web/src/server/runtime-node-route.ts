// What every RuntimeNode route shares: the mapping of RuntimeNode errors to answers and a JSON
// body read that never throws.
import type { AgentHqDatabase } from '@adea-ai/db'
import { controlPlaneScopeIds, RuntimeNodeError } from '@adea-ai/db'
import { Effect } from 'effect'

import { withDesktopWorkspaceCors } from './desktop-workspace'
import { disconnectRelayDeviceEffect, type RelayNamespace } from './pi-device-relay'
import { workerBindings } from './worker-bindings'
import { workspaceUnavailableResponse } from './workspace-response'
import { readJsonRequestEffect } from './bounded-request-body'
import { settledStep } from './effect/promise-boundary'

export function runtimeNodeRefusalResponse(request: Request, error: unknown) {
  if (error instanceof RuntimeNodeError) {
    const status = error.code === 'not_found' ? 404 : error.code === 'unauthorized' ? 403 : 409
    return withDesktopWorkspaceCors(
      Response.json({ code: error.code, message: error.message }, { status }),
      request
    )
  }
  return workspaceUnavailableResponse(request)
}

/** The request body as JSON, or undefined when it is not JSON. */
export function readJsonBodyEffect(request: Request): Effect.Effect<unknown | undefined> {
  return readJsonRequestEffect(request).pipe(
    Effect.catch(() => Effect.succeed(undefined)),
    Effect.catchDefect(() => Effect.succeed(undefined))
  )
}

/**
 * Ends a just-revoked machine's relay socket at once, so the machine hears it was revoked now
 * instead of when its connect assertion expires. Commands to it are already refused by the worker
 * once the node is revoked; this only tells the machine. Best effort: a relay that cannot be
 * reached changes nothing, and the machine still learns at its next reconnect or pairing check.
 */
export function endRevokedMachineRelayEffect(
  database: AgentHqDatabase,
  input: Readonly<{ workspaceId: string; runtimeNodeRefId: string | null | undefined }>,
  namespace: RelayNamespace | undefined = workerBindings()?.PI_DEVICE_RELAY
): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (!namespace || !input.runtimeNodeRefId) return
    const scope = yield* settledStep(() =>
      controlPlaneScopeIds(database, { workspaceId: input.workspaceId })
    )
    if (!scope) return
    yield* disconnectRelayDeviceEffect(namespace, scope.workspaceId, input.runtimeNodeRefId)
  }).pipe(Effect.catchDefect(() => Effect.void))
}
