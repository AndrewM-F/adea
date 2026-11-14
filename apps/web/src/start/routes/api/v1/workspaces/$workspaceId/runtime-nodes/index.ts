import { createFileRoute } from '@tanstack/solid-router'
import { createRuntimeNodeChallenge, listRuntimeNodesForUser, RuntimeNodeError } from '@adea-ai/db'

import { applicationDatabase } from '../../../../../../../server/database'
import {
  guardDesktopWorkspaceRequest,
  handleDesktopWorkspacePreflight,
  withDesktopWorkspaceCors,
} from '../../../../../../../server/desktop-workspace'
import { parseRuntimeNodeChallengeRequest } from '../../../../../../../server/runtime-node-request'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from '../../../../../../../server/workspace-response'
import { authorizeRuntimeNodeRequest } from '../../../../../../../server/runtime-node-route'
import { readJsonRequest } from '../../../../../../../server/bounded-request-body'

function runtimeNodeRefusalResponse(request: Request, error: unknown) {
  if (error instanceof RuntimeNodeError) {
    return withDesktopWorkspaceCors(
      Response.json({ code: error.code, message: error.message }, { status: 409 }),
      request
    )
  }
  return workspaceUnavailableResponse(request)
}

async function get(request: Request, { params }: { params: { workspaceId: string } }) {
  const rejected = guardDesktopWorkspaceRequest(request)
  if (rejected) return rejected
  const { workspaceId } = await params
  const access = await authorizeRuntimeNodeRequest(request, workspaceId)
  if ('refusal' in access) return access.refusal

  try {
    const nodes = await listRuntimeNodesForUser(applicationDatabase(), workspaceId)
    return workspaceJsonResponse({ nodes }, access.resolution, request, {
      headers: { 'cache-control': 'private, no-store' },
    })
  } catch (error) {
    return runtimeNodeRefusalResponse(request, error)
  }
}

/** Open a pairing challenge for a machine's signed-in session. */
async function post(request: Request, { params }: { params: { workspaceId: string } }) {
  const rejected = guardDesktopWorkspaceRequest(request)
  if (rejected) return rejected
  const { workspaceId } = await params
  const access = await authorizeRuntimeNodeRequest(request, workspaceId)
  if ('refusal' in access) return access.refusal

  let body: unknown
  try {
    body = await readJsonRequest(request)
  } catch {
    return workspaceInvalidRequestResponse(request)
  }
  const parsed = parseRuntimeNodeChallengeRequest(body)
  if (!parsed) return workspaceInvalidRequestResponse(request)

  const database = applicationDatabase()
  try {
    const challenge = await createRuntimeNodeChallenge(database, {
      createdByUserId: access.resolution.principal.userId,
      kind: parsed.kind,
      nonce: crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', ''),
      purpose: 'pair',
      workspaceId,
    })

    return workspaceJsonResponse({ challenge, node: null }, access.resolution, request, {
      headers: { 'cache-control': 'private, no-store' },
    })
  } catch (error) {
    return runtimeNodeRefusalResponse(request, error)
  }
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/runtime-nodes/')({
  server: {
    handlers: {
      GET: ({ request, params }) => get(request, { params: { workspaceId: params.workspaceId } }),
      POST: ({ request, params }) => post(request, { params: { workspaceId: params.workspaceId } }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
