// What every RuntimeNode route shares: the mapping of RuntimeNode errors to answers and a JSON
// body read that never throws.
import { RuntimeNodeError } from '@adea-ai/db'

import { withDesktopWorkspaceCors } from './desktop-workspace'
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
