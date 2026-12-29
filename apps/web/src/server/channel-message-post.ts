import type { ApiMessageResponse } from '@adea-ai/api-client'
import {
  isSealedMessageBody,
  octyProactiveIdempotencyKey,
  octyProactiveSenderId,
  parseOctyProactive,
  type SealedMessageBody,
} from '@adea-ai/types'
import {
  createLeadTurn,
  createMessage,
  getChannelForUser,
  parseHandoffTarget,
  parseRequestedPayer,
  parseRequestedRoleModelSelections,
  postGroupChannelMessage,
  readChannelKind,
  readGroupAddressRequest,
} from '@adea-ai/db'
import { Effect } from 'effect'
import { parseLeadTurnMode } from './lead-turn-request'

import { readJsonRequest } from './bounded-request-body'
import { isConversationUuid, parseConversationParticipant } from './conversation-request'
import { provideRequestDatabase } from './database'
import { RequestDatabase } from './effect/database'
import { runWriteRequest } from './effect/boundary'
import { settledStep } from './effect/promise-boundary'
import { admitConversationWriteRoute, channelRouteMapping } from './effect/channel-route'
import {
  WorkspaceRouteInvalidRequest,
  workspaceRouteCommandEffect,
  workspaceRouteCommandStep,
} from './effect/workspace-route'
import { refreshGlancesAfterResponse } from './push/notify'
import { workspaceJsonResponse } from './workspace-response'

export type ChannelMessagePostParams = Readonly<{
  channelId: string
  workspaceId: string
}>

/** One sealed message body (at most 1,400,000 characters) and the fields around it. */
const MESSAGE_BODY_LIMIT = 2 * 1024 * 1024

const invalidRequest = () => Effect.fail(new WorkspaceRouteInvalidRequest())

export function postChannelMessage(
  request: Request,
  params: ChannelMessagePostParams
): Promise<Response> {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const { channelId, workspaceId } = params
        const resolution = yield* admitConversationWriteRoute(request, workspaceId, { channelId })
        const database = yield* RequestDatabase
        const idempotencyKey = request.headers.get('idempotency-key')?.trim()
        // Host-mediated channel: a validated Desktop credential proves the request
        // rode the authenticated desktop-host channel (vault-held, PKCE-issued,
        // revocable). Validity is already established above by principal
        // resolution (anything else 401s before admission); this flag only
        // records which validated channel carried it, so target-bearing
        // admissions can require host mediation.
        const hostMediatedChannel =
          request.headers.get('authorization')?.startsWith('Desktop ') ?? false
        const body = yield* Effect.tryPromise({
          try: async () =>
            (await readJsonRequest(request, MESSAGE_BODY_LIMIT)) as Record<string, unknown>,
          catch: () => new WorkspaceRouteInvalidRequest(),
        })
        const leadTurnMode = body && !Array.isArray(body) ? parseLeadTurnMode(body) : null
        const handoffTarget = yield* Effect.try({
          try: () => parseHandoffTarget(body?.handoffTarget),
          catch: () => new WorkspaceRouteInvalidRequest(),
        })
        // Unverifiable target claims never reach retention: without host
        // mediation the cloud cannot prove session binding, currency, or
        // control, so the request fails closed here (the database enforces
        // the same rule for any other caller).
        if (handoffTarget !== undefined && !hostMediatedChannel) return yield* invalidRequest()
        const { requestedModelSelections, requestedPayer } = yield* Effect.try({
          try: () => ({
            requestedModelSelections: parseRequestedRoleModelSelections(
              body?.requestedModelSelections
            ),
            requestedPayer: parseRequestedPayer(body?.requestedPayer),
          }),
          catch: () => new WorkspaceRouteInvalidRequest(),
        })
        const hasBodyRef = isConversationUuid(body?.bodyContentRefId)
        // A sealed body names the message id it was sealed for: an Octy prompt for a lead turn, a
        // body for any other message. A group message that addresses an Agent is that Agent's
        // prompt, the only field a machine opens; an older app still seals it as a body.
        const hasBodySealed = body?.bodySealed !== undefined
        if (
          hasBodySealed &&
          (!isConversationUuid(body.messageId) ||
            !isSealedMessageBody(body.bodySealed) ||
            (body.bodySealed.field !== (leadTurnMode === 'lead' ? 'prompt' : 'body') &&
              !(body.groupAddressRequest !== undefined && body.bodySealed.field === 'prompt')) ||
            body.bodySealed.messageId !== body.messageId)
        )
          return yield* invalidRequest()
        if (!hasBodySealed && body?.messageId !== undefined) return yield* invalidRequest()
        // Adea stores chat bodies only sealed; plain text is refused, never stored.
        if (body?.bodyText !== undefined) return yield* invalidRequest()
        const mentions = Array.isArray(body?.mentions)
          ? body.mentions.map(parseConversationParticipant)
          : []
        let groupAddressRequest:
          | {
              schemaVersion: 'group-address/v1'
              agentIds: string[]
              requestedPayer?: NonNullable<ReturnType<typeof parseRequestedPayer>>
            }
          | undefined
        if (body?.groupAddressRequest !== undefined) {
          const input = body.groupAddressRequest
          if (!input || typeof input !== 'object' || Array.isArray(input))
            return yield* invalidRequest()
          const candidate = input as Record<string, unknown>
          if (
            Object.keys(candidate).some(
              (key) => key !== 'schemaVersion' && key !== 'agentIds' && key !== 'requestedPayer'
            ) ||
            candidate.schemaVersion !== 'group-address/v1' ||
            !Array.isArray(candidate.agentIds) ||
            candidate.agentIds.length < 1 ||
            candidate.agentIds.length > 64 ||
            !candidate.agentIds.every(isConversationUuid) ||
            new Set(candidate.agentIds.map((id) => id.toLowerCase())).size !==
              candidate.agentIds.length
          )
            return yield* invalidRequest()
          // "Who pays" for the group lead's turn: retained with the request so a retry keeps it.
          const addressPayer = yield* Effect.try({
            try: () => parseRequestedPayer(candidate.requestedPayer),
            catch: () => new WorkspaceRouteInvalidRequest(),
          })
          groupAddressRequest = {
            schemaVersion: 'group-address/v1',
            agentIds: candidate.agentIds.map((id) => id.toLowerCase()),
            ...(addressPayer ? { requestedPayer: addressPayer } : {}),
          }
        }
        if (
          !body ||
          leadTurnMode === null ||
          !idempotencyKey ||
          idempotencyKey.length > 128 ||
          [hasBodyRef, hasBodySealed].filter(Boolean).length !== 1 ||
          (body.mentions !== undefined &&
            (!Array.isArray(body.mentions) ||
              body.mentions.length > 64 ||
              mentions.some((value) => !value))) ||
          (body.artifactIds !== undefined &&
            (!Array.isArray(body.artifactIds) ||
              body.artifactIds.length > 64 ||
              !body.artifactIds.every(isConversationUuid))) ||
          [body.taskId, body.replyToMessageId, body.threadRootMessageId]
            .filter((value) => value !== undefined)
            .some((value) => !isConversationUuid(value)) ||
          [body.executionRef, body.externalSessionRef]
            .filter((value) => value !== undefined)
            .some((value) => typeof value !== 'string' || !value.trim() || value.length > 256)
        )
          return yield* invalidRequest()
        const db = yield* database.client
        // The kind only picks the writer. Each writer below proves the caller's access itself, inside
        // its own transaction, and answers a refusal like a missing channel.
        const kind = yield* workspaceRouteCommandStep(resolution, () =>
          readChannelKind(db, workspaceId, channelId)
        )
        // A request no writer takes is refused only after the full access check, so a channel the
        // caller cannot read still answers as a missing one.
        const refuseReadable = workspaceRouteCommandStep(resolution, () =>
          getChannelForUser(db, workspaceId, channelId, resolution.principal)
        ).pipe(Effect.andThen(invalidRequest()))
        if (body.proactive !== undefined) {
          // Octy's own brief, check-in or suggested task (adea#446), posted by the person's client
          // from the agent's automation output: a sealed body from the `octy.*` product sender in
          // that agent's own conversation, one per occurrence (the key names it).
          const proactive = parseOctyProactive(body.proactive)
          if (
            !proactive ||
            kind !== 'direct_agent' ||
            leadTurnMode !== 'history' ||
            !hasBodySealed ||
            idempotencyKey !== octyProactiveIdempotencyKey(proactive) ||
            mentions.length > 0 ||
            groupAddressRequest ||
            handoffTarget !== undefined ||
            requestedModelSelections ||
            requestedPayer ||
            [
              body.artifactIds,
              body.taskId,
              body.replyToMessageId,
              body.threadRootMessageId,
              body.executionRef,
              body.externalSessionRef,
            ].some((value) => value !== undefined)
          )
            return yield* refuseReadable
          return yield* workspaceRouteCommandStep(resolution, async () => {
            const payload: ApiMessageResponse = {
              message: await createMessage(db, workspaceId, channelId, resolution.principal, {
                id: body.messageId as string,
                bodySealed: body.bodySealed as SealedMessageBody,
                idempotencyKey,
                sender: { kind: 'system', systemId: octyProactiveSenderId(proactive.kind) },
              }),
            }
            return workspaceJsonResponse(payload, resolution, request, { status: 201 })
          })
        }
        // What every message carries, whichever store call takes it.
        const content = {
          ...(Array.isArray(body.artifactIds) ? { artifactIds: body.artifactIds as string[] } : {}),
          ...(hasBodyRef ? { bodyContentRefId: body.bodyContentRefId as string } : {}),
          ...(hasBodySealed
            ? { id: body.messageId as string, bodySealed: body.bodySealed as SealedMessageBody }
            : {}),
        }
        // What a message that is not a lead turn may also point at.
        const links = {
          ...(typeof body.executionRef === 'string' ? { executionRef: body.executionRef } : {}),
          ...(typeof body.externalSessionRef === 'string'
            ? { externalSessionRef: body.externalSessionRef }
            : {}),
          ...(isConversationUuid(body.replyToMessageId)
            ? { replyToMessageId: body.replyToMessageId }
            : {}),
          ...(isConversationUuid(body.taskId) ? { taskId: body.taskId } : {}),
          ...(isConversationUuid(body.threadRootMessageId)
            ? { threadRootMessageId: body.threadRootMessageId }
            : {}),
        }
        if (kind === 'group') {
          // ONE shared transaction/fence: the current admission/grant check and
          // the actual message/turn write commit together, so a revocation
          // landing between a separate check and write cannot slip a forbidden
          // turn through. Dispatch and orchestration stay with the turn
          // coordinator; this fence only gates.
          if (leadTurnMode === 'lead') {
            // A lead turn is not also an address request; addressing names its payer per turn.
            if (groupAddressRequest) return yield* refuseReadable
            return yield* workspaceRouteCommandStep(resolution, async () => {
              const payload: ApiMessageResponse = await postGroupChannelMessage(
                db,
                workspaceId,
                channelId,
                resolution.principal,
                resolution.principal,
                {
                  lead: {
                    ...content,
                    idempotencyKey,
                    // SAME explicit lead/child choices and payer as the non-group lead path:
                    // parsed strictly above, forwarded verbatim, never defaulted.
                    ...(requestedModelSelections ? { requestedModelSelections } : {}),
                    ...(requestedPayer ? { requestedPayer } : {}),
                    mentions: mentions as never,
                  },
                  mode: 'lead',
                }
              )
              return workspaceJsonResponse(payload, resolution, request, { status: 201 })
            })
          }
          return yield* workspaceRouteCommandEffect(
            resolution,
            Effect.gen(function* () {
              const message = yield* settledStep(() =>
                postGroupChannelMessage(
                  db,
                  workspaceId,
                  channelId,
                  resolution.principal,
                  resolution.principal,
                  {
                    message: {
                      ...content,
                      ...links,
                      idempotencyKey,
                      ...(groupAddressRequest ? { groupAddressRequest } : {}),
                      mentions: mentions as never,
                    },
                    mode: 'direct',
                  }
                )
              )
              const payload: ApiMessageResponse = {
                message: groupAddressRequest
                  ? { ...message, hasGroupAddressRequest: true }
                  : message,
                ...(groupAddressRequest
                  ? {
                      groupAddressRequest:
                        (yield* settledStep(() =>
                          readGroupAddressRequest(
                            db,
                            workspaceId,
                            channelId,
                            message.id,
                            resolution.principal
                          )
                        )) ?? undefined,
                    }
                  : {}),
              }
              return workspaceJsonResponse(payload, resolution, request, { status: 201 })
            })
          )
        }
        if (groupAddressRequest) return yield* refuseReadable
        if (leadTurnMode === 'lead') {
          return yield* workspaceRouteCommandStep(resolution, async () => {
            const payload: ApiMessageResponse = await createLeadTurn(
              db,
              workspaceId,
              channelId,
              resolution.principal,
              {
                ...content,
                ...(handoffTarget ? { handoffTarget } : {}),
                idempotencyKey,
                ...(requestedModelSelections ? { requestedModelSelections } : {}),
                ...(requestedPayer ? { requestedPayer } : {}),
                mentions: mentions as never,
              },
              { hostMediated: hostMediatedChannel }
            )
            refreshGlancesAfterResponse(resolution.principal.userId)
            return workspaceJsonResponse(payload, resolution, request, { status: 201 })
          })
        }
        return yield* workspaceRouteCommandStep(resolution, async () => {
          const payload: ApiMessageResponse = {
            message: await createMessage(db, workspaceId, channelId, resolution.principal, {
              ...content,
              ...links,
              idempotencyKey,
              mentions: mentions as never,
              sender: resolution.principal,
            }),
          }
          return workspaceJsonResponse(payload, resolution, request, { status: 201 })
        })
      })
    ),
    { request, mapping: channelRouteMapping(request) }
  )
}
