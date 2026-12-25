// No `server-only` marker: Bun-run unit tests import this pure module directly (same pattern as
// conversation-response). It parses and projects; it grants nothing.
import { isSealedMessageBody, type SealedMessageBody } from '@adea-ai/types'

import { isConversationUuid } from './conversation-request'
import { conversationErrorResponse } from './conversation-response'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import { workspaceJsonResponse, workspaceUnavailableResponse } from './workspace-response'

/**
 * The most a turn request can legitimately weigh; anything larger is refused unread. It may carry the
 * message's prompt sealed again for the Agent it asks, so it is held to a message's own limit.
 */
export const ADDRESSED_TURN_BODY_LIMIT = 2 * 1024 * 1024
/** A cancel carries no input at all. */
export const ADDRESSED_TURN_CANCEL_BODY_LIMIT = 1024

type RequestedFundingSource = 'byo_api' | 'external_subscription' | 'hq_managed'

export type AddressedTurnRequestBody = Readonly<{
  agentId: string
  dispatchRevision: number
  parentTurnId: string | null
  /** The message's prompt sealed again for this Agent, unopened here; the database checks it fits. */
  promptSealed?: SealedMessageBody
  /** The addresser's payer pick for the lead turn this admits; the database stores and enforces it. */
  requestedPayer?: Readonly<{ fundingSource: RequestedFundingSource }>
  triggerMessageId: string
}>

const BODY_KEYS = new Set([
  'agentId',
  'dispatchRevision',
  'parentTurnId',
  'promptSealed',
  'requestedPayer',
  'triggerMessageId',
])
const FUNDING_SOURCES: readonly string[] = ['byo_api', 'external_subscription', 'hq_managed']

/** The same strict shape as a direct lead turn's `requestedPayer`: exactly `{ fundingSource }`. */
function parseRequestedPayer(value: unknown): AddressedTurnRequestBody['requestedPayer'] | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const payer = value as Record<string, unknown>
  if (Object.keys(payer).join(',') !== 'fundingSource') return null
  return typeof payer.fundingSource === 'string' && FUNDING_SOURCES.includes(payer.fundingSource)
    ? { fundingSource: payer.fundingSource as RequestedFundingSource }
    : null
}

/**
 * Strict wire parser. The addresser is always the authenticated principal and the budget is always the
 * coordinator's own, so a body naming either (or anything else) is refused rather than ignored.
 */
export function parseAddressedTurnBody(value: unknown): AddressedTurnRequestBody | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const body = value as Record<string, unknown>
  if (Object.keys(body).some((key) => !BODY_KEYS.has(key))) return null
  if (!isConversationUuid(body.triggerMessageId) || !isConversationUuid(body.agentId)) return null
  if (
    typeof body.dispatchRevision !== 'number' ||
    !Number.isSafeInteger(body.dispatchRevision) ||
    body.dispatchRevision < 1
  )
    return null
  if (
    body.parentTurnId !== undefined &&
    body.parentTurnId !== null &&
    !isConversationUuid(body.parentTurnId)
  )
    return null
  const requestedPayer =
    body.requestedPayer === undefined ? undefined : parseRequestedPayer(body.requestedPayer)
  if (requestedPayer === null) return null
  const promptSealed = body.promptSealed
  if (
    promptSealed !== undefined &&
    (!isSealedMessageBody(promptSealed) ||
      promptSealed.field !== 'prompt' ||
      !isConversationUuid(promptSealed.messageId))
  )
    return null
  return {
    agentId: body.agentId,
    dispatchRevision: body.dispatchRevision,
    parentTurnId: typeof body.parentTurnId === 'string' ? body.parentTurnId : null,
    ...(promptSealed ? { promptSealed } : {}),
    ...(requestedPayer ? { requestedPayer } : {}),
    triggerMessageId: body.triggerMessageId,
  }
}

export type AddressedTurnQuery = Readonly<{ after?: string; limit?: number }>

/** `after` is a turn id from a previous page; `limit` is 1-200. Unknown parameters are refused. */
export function parseAddressedTurnQuery(url: URL): AddressedTurnQuery | null {
  for (const key of url.searchParams.keys()) if (key !== 'after' && key !== 'limit') return null
  const after = url.searchParams.get('after')
  const rawLimit = url.searchParams.get('limit')
  if (after !== null && !isConversationUuid(after)) return null
  let limit: number | undefined
  if (rawLimit !== null) {
    if (!/^\d{1,3}$/.test(rawLimit)) return null
    limit = Number(rawLimit)
    if (limit < 1 || limit > 200) return null
  }
  return { ...(after === null ? null : { after }), ...(limit === undefined ? null : { limit }) }
}

// Reasons that mean "you may not know this exists": authorization, binding and enlistment failures all
// read like an unknown group so a revoked or never-admitted caller learns nothing about turns or Agents.
const UNAVAILABLE_REASONS = new Set([
  'agent_unknown',
  'turn_agent_expired',
  'turn_agent_not_enlisted',
  'turn_agent_not_yet_issued',
  'turn_agent_revoked',
  'turn_binding_mismatch',
  'turn_cancel_unauthorized',
  'turn_channel_unavailable',
  'turn_claim_unresolved',
  'turn_not_participant',
  'turn_parent_mismatch',
  'turn_parent_unknown',
  'turn_trigger_forged',
  'turn_trigger_unknown',
])
// Only reachable after the caller re-proved authority, so naming the state is not a disclosure.
const CONFLICT_REASONS = new Set([
  'turn_already_responded',
  'turn_budget_exhausted',
  'turn_cancelled',
  'turn_depth_exceeded',
  'turn_superseded',
])
const INVALID_REASONS = new Set([
  'turn_addresser_mismatch',
  'turn_cursor_invalid',
  'turn_not_addressed',
  'turn_revision_invalid',
  'turn_trigger_mismatch',
])

/**
 * Project a replay-read failure. Known coordinator and "unavailable" outcomes keep their mapping; anything
 * else (a database or infrastructure failure) is a retryable 503, never the generic 400 of the shared
 * conversation projection, so a client never mistakes a failed read for an empty or finished page.
 */
export function addressedTurnReplayErrorResponse(
  error: unknown,
  resolution: WorkspacePrincipalResolution,
  request: Request
) {
  if (
    error instanceof Error &&
    ((error.name === 'AddressedTurnError' && 'reason' in error) ||
      /^[A-Za-z ]+ unavailable$/.test(error.message))
  )
    return addressedTurnErrorResponse(error, resolution, request)
  console.error('[addressed-turns] replay read failed', error)
  return workspaceJsonResponse(
    { code: 'turns_read_failed', message: 'Addressed turns could not be read; retry' },
    resolution,
    request,
    { headers: { 'cache-control': 'private, no-store' }, status: 503 }
  )
}

/** Project a coordinator failure. Identified by name and shape so this module needs no db import. */
export function addressedTurnErrorResponse(
  error: unknown,
  resolution: WorkspacePrincipalResolution,
  request: Request
) {
  if (error instanceof Error && error.name === 'AddressedTurnError' && 'reason' in error) {
    const reason = String((error as { reason: unknown }).reason)
    if (UNAVAILABLE_REASONS.has(reason)) return workspaceUnavailableResponse(request)
    if (CONFLICT_REASONS.has(reason))
      return workspaceJsonResponse(
        { code: 'turn_conflict', message: 'Addressed turn conflict', reason },
        resolution,
        request,
        { status: 409 }
      )
    // The caller can read the group but holds no runtime authority for it: neither `runtime.invoke`
    // in the workspace nor an admission in force in this group, which is what lets a member ask.
    if (reason === 'turn_runtime_not_permitted')
      return workspaceJsonResponse(
        {
          code: 'turn_runtime_not_permitted',
          message:
            'Only workspace owners, admins and members of this group can ask an Agent to run',
        },
        resolution,
        request,
        { status: 403 }
      )
    // An agent that lives with a provider answers on its owner's account: only they can ask it.
    if (reason === 'turn_external_not_owner')
      return workspaceJsonResponse(
        {
          code: 'turn_external_not_owner',
          message: 'Only the person who linked this agent can ask it',
        },
        resolution,
        request,
        { status: 403 }
      )
    if (INVALID_REASONS.has(reason))
      return workspaceJsonResponse(
        { code: 'invalid_request', message: 'Invalid request' },
        resolution,
        request,
        { status: 400 }
      )
  }
  // Everything else (including "Channel unavailable") takes the shared conversation projection, which
  // answers unmapped failures with a generic 400 and logs the cause server-side.
  return conversationErrorResponse(error, resolution, request)
}
