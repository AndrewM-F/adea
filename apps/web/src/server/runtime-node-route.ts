// What every RuntimeNode route shares: the mapping of RuntimeNode errors to answers and a JSON
// body read that never throws.
import type { AgentHqDatabase } from '@adea-ai/db'
import { controlPlaneScopeIds, RuntimeNodeError } from '@adea-ai/db'

import { withDesktopWorkspaceCors } from './desktop-workspace'
import { disconnectRelayDevice, type RelayNamespace } from './pi-device-relay'
import { workerBindings } from './worker-bindings'
import { workspaceUnavailableResponse } from './workspace-response'
import { readJsonRequest } from './bounded-request-body'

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
export async function readJsonBody(request: Request): Promise<unknown | undefined> {
  try {
    return await readJsonRequest(request)
  } catch {
    return undefined
  }
}

/**
 * Ends a just-revoked machine's relay socket at once, so the machine hears it was revoked now
 * instead of when its connect assertion expires. Commands to it are already refused by the worker
 * once the node is revoked; this only tells the machine. Best effort: a relay that cannot be
 * reached changes nothing, and the machine still learns at its next reconnect or pairing check.
 */
export async function endRevokedMachineRelay(
  database: AgentHqDatabase,
  input: Readonly<{ workspaceId: string; runtimeNodeRefId: string | null | undefined }>,
  namespace: RelayNamespace | undefined = workerBindings()?.PI_DEVICE_RELAY
): Promise<void> {
  if (!namespace || !input.runtimeNodeRefId) return
  try {
    const scope = await controlPlaneScopeIds(database, { workspaceId: input.workspaceId })
    if (!scope) return
    await disconnectRelayDevice(namespace, scope.workspaceId, input.runtimeNodeRefId)
  } catch {
    // The revoke stands either way.
  }
}
