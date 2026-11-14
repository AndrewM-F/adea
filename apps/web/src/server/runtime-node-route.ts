// What every RuntimeNode route shares: the privileged workspace authorization, the mapping of
// RuntimeNode errors to answers, and a JSON body read that never throws.
import { RuntimeNodeError } from '@adea-ai/db'

import { withDesktopWorkspaceCors } from './desktop-workspace'
import { authorizeWorkspace } from './workspace-authorization'
import { resolveWorkspacePrincipal } from './workspace-principal'
import { workspaceUnavailableResponse } from './workspace-response'
import { readJsonRequest } from './bounded-request-body'

/**
 * Complete a RuntimeNode pairing.
 *
 * The node signs the challenge the server issued for this workspace and kind, so
 * a captured signature cannot be replayed against a different node, workspace,
 * or purpose. The proof is verified before any state changes.
 */
export async function authorizeRuntimeNodeRequest(request: Request, workspaceId: string) {
  const resolution = await resolveWorkspacePrincipal(request)
  if (!resolution) return { refusal: workspaceUnavailableResponse(request, 401) } as const
  const authorization = await authorizeWorkspace(
    resolution.principal,
    'runtime.invoke',
    workspaceId
  )
  if (!authorization.allowed) return { refusal: workspaceUnavailableResponse(request) } as const
  return { resolution } as const
}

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
