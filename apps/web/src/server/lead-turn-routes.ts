import 'server-only'
import { MAX_RECENT_LEAD_TURNS } from '@adea-ai/db'
import { applicationDatabase } from './database'
import { isConversationUuid } from './conversation-request'
import { guardDesktopWorkspaceRequest } from './desktop-workspace'
import { authorizeWorkspace } from './workspace-authorization'
import { resolveWorkspacePrincipal } from './workspace-principal'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from './workspace-response'
import { createLeadTurnProduct } from './lead-turn-product'

export type LeadTurnOperation = 'status' | 'latest' | 'recent'
/**
 * Adea's record of a lead turn, a channel's latest, or a channel's most recent turns. The member's
 * machine runs the turn; its sessions drive it over the relay, so Adea itself never calls the machine.
 */
export async function handleLeadTurnRequest(
  request: Request,
  params: Readonly<{ workspaceId: string; intentId?: string; channelId?: string }>,
  operation: LeadTurnOperation
) {
  const rejected = guardDesktopWorkspaceRequest(request)
  if (rejected) return rejected
  if (
    !isConversationUuid(params.workspaceId) ||
    (operation === 'status'
      ? !isConversationUuid(params.intentId)
      : !isConversationUuid(params.channelId))
  )
    return workspaceUnavailableResponse(request)
  const resolution = await resolveWorkspacePrincipal(request)
  if (!resolution) return workspaceUnavailableResponse(request, 401)
  if (
    !(await authorizeWorkspace(resolution.principal, 'workspace.read', params.workspaceId)).allowed
  )
    return workspaceUnavailableResponse(request)
  const url = new URL(request.url)
  const targetSessionId = url.searchParams.get('targetSessionId') ?? undefined
  const limitParam = url.searchParams.get('limit')
  const limit = limitParam === null ? MAX_RECENT_LEAD_TURNS : Number(limitParam)
  const allowed = operation === 'latest' ? 'targetSessionId' : operation === 'recent' ? 'limit' : ''
  if (
    [...url.searchParams.keys()].some((key) => key !== allowed) ||
    (targetSessionId !== undefined &&
      (!targetSessionId.trim() || targetSessionId.trim().length > 256)) ||
    (limitParam !== null && !/^[1-9][0-9]?$/.test(limitParam)) ||
    limit > MAX_RECENT_LEAD_TURNS
  )
    return workspaceInvalidRequestResponse(request)
  try {
    const service = createLeadTurnProduct(applicationDatabase())
    const userId = resolution.principal.userId
    if (operation === 'recent')
      return workspaceJsonResponse(
        {
          leadTurns: await service.recent(params.workspaceId, params.channelId!, userId, limit),
        },
        resolution,
        request,
        { headers: { 'cache-control': 'private, no-store' } }
      )
    const payload = {
      leadTurn:
        operation === 'status'
          ? await service.status({
              workspaceId: params.workspaceId,
              intentId: params.intentId!,
              userId,
            })
          : targetSessionId === undefined
            ? await service.latest(params.workspaceId, params.channelId!, userId)
            : await service.latestForTarget(
                params.workspaceId,
                params.channelId!,
                targetSessionId.trim(),
                userId
              ),
    }
    return workspaceJsonResponse(payload, resolution, request, {
      headers: { 'cache-control': 'private, no-store' },
    })
  } catch {
    // No canonical body or query detail enters the public error.
    return workspaceUnavailableResponse(request)
  }
}
