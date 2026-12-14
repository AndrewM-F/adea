/**
 * External durable agents (#387) on Adea's relay: the person's links (`/api/v1/account/external-agents`)
 * and the MCP endpoint the provider's agent answers on (`/api/mcp/external-agents`).
 *
 * The relay is the only part of Adea a provider can reach, so it keeps as little as it can: a link
 * (its connector token only as a hash, and the device key replies are sealed to), one claim hash per
 * message the device sends, and each reply sealed to the device at the moment it arrives, until the
 * device takes it. It never keeps message or reply text readable and never holds a provider key.
 * Every handler answers its own errors; the store functions are passed in so tests run without a
 * database.
 */
import {
  type ApiExternalAgentConnection,
  type ApiExternalAgentConnectionCreated,
  type ApiExternalAgentDelivery,
  type ApiExternalAgentReply,
  EXTERNAL_AGENT_ANSWER_WITHIN_MAX_SECONDS,
  EXTERNAL_AGENT_CLAIM,
  EXTERNAL_AGENT_CLAIM_LIFETIME_MS,
  EXTERNAL_AGENT_CONVERSATION_REF,
  EXTERNAL_AGENT_DELIVERY_KEY,
  EXTERNAL_AGENT_LABEL_MAX_CHARS,
  EXTERNAL_AGENT_REPLY_ID,
  EXTERNAL_AGENT_REPLY_MAX_CHARS,
  EXTERNAL_AGENT_REPLY_TOOL,
  EXTERNAL_AGENT_TOKEN,
  isExternalAgentProvider,
  isExternalAgentRecipientKey,
  isSha256Hex,
  newExternalAgentToken,
  sealExternalAgentReply,
  sha256Hex,
} from '@adea-ai/api-client/external-agents'
import type {
  ExternalAgentConnectionRecord,
  ExternalAgentDeliveryRecord,
  ExternalAgentReplyRecord,
  ExternalAgentReplyRefusal,
  ExternalAgentReplyTarget,
  ExternalAgentSeal,
} from '@adea-ai/db'
import type { UserPrincipalRef } from '@adea-ai/types'

import type { WorkspacePrincipalResolution } from './workspace-principal'
import { workspaceJsonResponse } from './workspace-response'

/** The store calls the handlers make, already bound to the request's database. */
export type ExternalAgentStore = Readonly<{
  create(
    principal: UserPrincipalRef,
    input: Readonly<{
      provider: 'grok_bot' | 'openai_dot'
      tokenDigest: string
      recipientKey: string
      label: string
    }>
  ): Promise<ExternalAgentConnectionRecord>
  list(principal: UserPrincipalRef): Promise<ExternalAgentConnectionRecord[]>
  revoke(
    principal: UserPrincipalRef,
    connectionId: string
  ): Promise<ExternalAgentConnectionRecord | undefined>
  record(
    principal: UserPrincipalRef,
    connectionId: string,
    input: Readonly<{
      deliveryKey: string
      purpose: 'message' | 'ping'
      conversationRef: string
      claimDigest: string
      answerDueAt: Date
      claimExpiresAt: Date
    }>
  ): Promise<ExternalAgentDeliveryRecord | undefined>
  settle(
    principal: UserPrincipalRef,
    connectionId: string,
    deliveryKey: string,
    outcome: Readonly<
      { state: 'sent' } | { state: 'failed'; failureCode: string } | { state: 'cancelled' }
    >
  ): Promise<ExternalAgentDeliveryRecord | undefined>
  replies(
    principal: UserPrincipalRef,
    connectionId: string
  ): Promise<ExternalAgentReplyRecord[] | undefined>
  acknowledge(
    principal: UserPrincipalRef,
    connectionId: string,
    replyIds: readonly string[]
  ): Promise<number | undefined>
  connection(
    tokenDigest: string
  ): Promise<Readonly<{ id: string; state: 'pending' | 'ready' | 'revoked' }> | undefined>
  target(
    input: Readonly<{ tokenDigest: string; claimDigest: string; now: Date }>
  ): Promise<ExternalAgentReplyTarget | { refused: ExternalAgentReplyRefusal }>
  store(
    target: ExternalAgentReplyTarget,
    input: Readonly<{ replyId: string; sealed: ExternalAgentSeal }>
  ): Promise<'stored' | 'duplicate'>
}>

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const BODY_MAX_BYTES = 65_536
const MCP_BODY_MAX_BYTES = 262_144
const FAILURE_CODE = /^[A-Z][A-Z0-9_]{1,63}$/
const NO_STORE = { 'cache-control': 'private, no-store' }

/** Thrown by a store whose person already has the most links allowed. */
const CONNECTION_LIMIT = 'ExternalAgentConnectionLimitError'
/** Thrown by a store when a delivery key comes back with another claim. */
const DELIVERY_CONFLICT = 'ExternalAgentDeliveryConflictError'

const errorName = (error: unknown) => (error instanceof Error ? error.name : '')

function answer(
  resolution: WorkspacePrincipalResolution,
  request: Request,
  status: number,
  body: unknown
) {
  return workspaceJsonResponse(body, resolution, request, { status, headers: NO_STORE })
}

const invalid = (resolution: WorkspacePrincipalResolution, request: Request) =>
  answer(resolution, request, 400, { code: 'invalid_request', message: 'Invalid request' })
const missing = (resolution: WorkspacePrincipalResolution, request: Request) =>
  answer(resolution, request, 404, { code: 'not_found', message: 'Not found' })

async function readBody(request: Request, max = BODY_MAX_BYTES): Promise<unknown> {
  if (Number(request.headers.get('content-length') ?? 0) > max) throw new RangeError()
  const text = await request.text()
  if (text.length > max) throw new RangeError()
  return JSON.parse(text)
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key))

function connectionView(row: ExternalAgentConnectionRecord): ApiExternalAgentConnection {
  return {
    id: row.id,
    provider: row.provider,
    state: row.state,
    label: row.label,
    createdAt: row.createdAt.toISOString(),
    readyAt: row.readyAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
  }
}

function deliveryView(row: ExternalAgentDeliveryRecord): ApiExternalAgentDelivery {
  return {
    deliveryKey: row.deliveryKey,
    purpose: row.purpose,
    conversationRef: row.conversationRef,
    state: row.state,
    failureCode: row.failureCode,
    answerDueAt: row.answerDueAt.toISOString(),
    claimExpiresAt: row.claimExpiresAt.toISOString(),
  }
}

function replyView(row: ExternalAgentReplyRecord): ApiExternalAgentReply {
  return {
    id: row.id,
    deliveryKey: row.deliveryKey,
    purpose: row.purpose,
    conversationRef: row.conversationRef,
    replyId: row.replyId,
    sealed: row.sealed,
    late: row.late,
    createdAt: row.createdAt.toISOString(),
  }
}

/** The MCP URL the person gives the provider: this relay's own origin. */
function externalAgentMcpUrl(request: Request): string {
  return `${new URL(request.url).origin}/api/mcp/external-agents`
}

/** GET /api/v1/account/external-agents */
export async function externalAgentListResponse(
  request: Request,
  store: ExternalAgentStore,
  resolution: WorkspacePrincipalResolution
): Promise<Response> {
  const rows = await store.list(resolution.principal)
  return answer(resolution, request, 200, { connections: rows.map(connectionView) })
}

/**
 * POST /api/v1/account/external-agents: links a provider's agent. The connector token is made here,
 * answered once for the person to paste into the provider, and kept only as its hash.
 */
export async function externalAgentCreateResponse(
  request: Request,
  store: ExternalAgentStore,
  resolution: WorkspacePrincipalResolution
): Promise<Response> {
  let body: unknown
  try {
    body = await readBody(request)
  } catch {
    return invalid(resolution, request)
  }
  if (
    !isRecord(body) ||
    !onlyKeys(body, ['provider', 'label', 'recipientKey']) ||
    !isExternalAgentProvider(body.provider) ||
    typeof body.label !== 'string' ||
    !body.label.trim() ||
    body.label.trim().length > EXTERNAL_AGENT_LABEL_MAX_CHARS ||
    !isExternalAgentRecipientKey(body.recipientKey)
  )
    return invalid(resolution, request)
  const token = newExternalAgentToken()
  try {
    const row = await store.create(resolution.principal, {
      provider: body.provider,
      label: body.label.trim(),
      recipientKey: body.recipientKey,
      tokenDigest: await sha256Hex(token),
    })
    const created: ApiExternalAgentConnectionCreated = {
      connection: connectionView(row),
      token,
      mcpUrl: externalAgentMcpUrl(request),
    }
    return answer(resolution, request, 201, created)
  } catch (error) {
    if (errorName(error) === CONNECTION_LIMIT)
      return answer(resolution, request, 409, {
        code: 'external_agent_limit',
        message: 'Too many connected agents',
      })
    throw error
  }
}

/** DELETE /api/v1/account/external-agents/:connectionId */
export async function externalAgentRevokeResponse(
  request: Request,
  store: ExternalAgentStore,
  resolution: WorkspacePrincipalResolution,
  connectionId: string
): Promise<Response> {
  if (!UUID.test(connectionId)) return missing(resolution, request)
  const row = await store.revoke(resolution.principal, connectionId)
  if (!row) return missing(resolution, request)
  return answer(resolution, request, 200, { connection: connectionView(row) })
}

/**
 * POST /api/v1/account/external-agents/:connectionId/deliveries: what the device is about to send,
 * recorded before it sends it. The device keeps the claim; the relay gets only its hash.
 */
export async function externalAgentDeliveryResponse(
  request: Request,
  store: ExternalAgentStore,
  resolution: WorkspacePrincipalResolution,
  connectionId: string,
  now: Date = new Date()
): Promise<Response> {
  if (!UUID.test(connectionId)) return missing(resolution, request)
  let body: unknown
  try {
    body = await readBody(request)
  } catch {
    return invalid(resolution, request)
  }
  if (
    !isRecord(body) ||
    !onlyKeys(body, [
      'deliveryKey',
      'purpose',
      'conversationRef',
      'claimDigest',
      'answerWithinSeconds',
    ]) ||
    typeof body.deliveryKey !== 'string' ||
    !EXTERNAL_AGENT_DELIVERY_KEY.test(body.deliveryKey) ||
    (body.purpose !== 'message' && body.purpose !== 'ping') ||
    typeof body.conversationRef !== 'string' ||
    !EXTERNAL_AGENT_CONVERSATION_REF.test(body.conversationRef) ||
    !isSha256Hex(body.claimDigest) ||
    typeof body.answerWithinSeconds !== 'number' ||
    !Number.isSafeInteger(body.answerWithinSeconds) ||
    body.answerWithinSeconds < 1 ||
    body.answerWithinSeconds > EXTERNAL_AGENT_ANSWER_WITHIN_MAX_SECONDS
  )
    return invalid(resolution, request)
  try {
    const row = await store.record(resolution.principal, connectionId, {
      deliveryKey: body.deliveryKey,
      purpose: body.purpose,
      conversationRef: body.conversationRef,
      claimDigest: body.claimDigest,
      answerDueAt: new Date(now.getTime() + body.answerWithinSeconds * 1000),
      claimExpiresAt: new Date(now.getTime() + EXTERNAL_AGENT_CLAIM_LIFETIME_MS),
    })
    if (!row) return missing(resolution, request)
    return answer(resolution, request, 200, { delivery: deliveryView(row) })
  } catch (error) {
    if (errorName(error) === DELIVERY_CONFLICT)
      return answer(resolution, request, 409, {
        code: 'external_agent_delivery_conflict',
        message: 'Delivery already recorded with another claim',
      })
    throw error
  }
}

/** POST /api/v1/account/external-agents/:connectionId/deliveries/:deliveryKey */
export async function externalAgentDeliverySettleResponse(
  request: Request,
  store: ExternalAgentStore,
  resolution: WorkspacePrincipalResolution,
  connectionId: string,
  deliveryKey: string
): Promise<Response> {
  if (!UUID.test(connectionId) || !EXTERNAL_AGENT_DELIVERY_KEY.test(deliveryKey))
    return missing(resolution, request)
  let body: unknown
  try {
    body = await readBody(request)
  } catch {
    return invalid(resolution, request)
  }
  const outcome =
    isRecord(body) && body.state === 'sent' && onlyKeys(body, ['state'])
      ? ({ state: 'sent' } as const)
      : isRecord(body) && body.state === 'cancelled' && onlyKeys(body, ['state'])
        ? ({ state: 'cancelled' } as const)
        : isRecord(body) &&
            body.state === 'failed' &&
            onlyKeys(body, ['state', 'failureCode']) &&
            typeof body.failureCode === 'string' &&
            FAILURE_CODE.test(body.failureCode)
          ? ({ state: 'failed', failureCode: body.failureCode } as const)
          : undefined
  if (!outcome) return invalid(resolution, request)
  const row = await store.settle(resolution.principal, connectionId, deliveryKey, outcome)
  if (!row) return missing(resolution, request)
  return answer(resolution, request, 200, { delivery: deliveryView(row) })
}

/** GET /api/v1/account/external-agents/:connectionId/replies: sealed replies waiting for the device. */
export async function externalAgentRepliesResponse(
  request: Request,
  store: ExternalAgentStore,
  resolution: WorkspacePrincipalResolution,
  connectionId: string
): Promise<Response> {
  if (!UUID.test(connectionId)) return missing(resolution, request)
  const rows = await store.replies(resolution.principal, connectionId)
  if (!rows) return missing(resolution, request)
  return answer(resolution, request, 200, { replies: rows.map(replyView) })
}

/** POST /api/v1/account/external-agents/:connectionId/replies/ack: the device has them; they go. */
export async function externalAgentAcknowledgeResponse(
  request: Request,
  store: ExternalAgentStore,
  resolution: WorkspacePrincipalResolution,
  connectionId: string
): Promise<Response> {
  if (!UUID.test(connectionId)) return missing(resolution, request)
  let body: unknown
  try {
    body = await readBody(request)
  } catch {
    return invalid(resolution, request)
  }
  if (
    !isRecord(body) ||
    !onlyKeys(body, ['replyIds']) ||
    !Array.isArray(body.replyIds) ||
    body.replyIds.length > 100 ||
    !body.replyIds.every((id) => typeof id === 'string' && UUID.test(id))
  )
    return invalid(resolution, request)
  const removed = await store.acknowledge(
    resolution.principal,
    connectionId,
    body.replyIds as string[]
  )
  if (removed === undefined) return missing(resolution, request)
  return answer(resolution, request, 200, { removed })
}

// ---- MCP (Streamable HTTP, JSON responses) -------------------------------------------------

const MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const MCP_INSTRUCTIONS =
  'Adea is a chat app. When a message from Adea reaches you, it comes with a claim (xac_...). ' +
  'Answer it by calling the reply tool with that claim, your full answer, and a unique reply_id. ' +
  'Each claim belongs to one Adea chat; never reuse it for another conversation.'

type JsonRpcId = string | number | null

function rpc(id: JsonRpcId, result: unknown) {
  return Response.json({ jsonrpc: '2.0', id, result }, { headers: { 'cache-control': 'no-store' } })
}

function rpcError(id: JsonRpcId, code: number, message: string, status = 200) {
  return Response.json(
    { jsonrpc: '2.0', id, error: { code, message } },
    { status, headers: { 'cache-control': 'no-store' } }
  )
}

function toolText(text: string, isError = false, structured?: Record<string, unknown>) {
  return {
    content: [{ type: 'text', text }],
    ...(structured ? { structuredContent: structured } : {}),
    ...(isError ? { isError: true } : {}),
  }
}

const REFUSAL_TEXT: Record<ExternalAgentReplyRefusal, string> = {
  connection_unknown: 'This connector is not linked to Adea.',
  connection_revoked: 'The person disconnected this agent in Adea; replies are no longer accepted.',
  claim_unknown:
    'That claim does not belong to a message sent to you. Pass it exactly as received.',
  claim_expired: 'That message is too old to answer; the person can send it again.',
  delivery_cancelled: 'The person withdrew that message.',
}

function unauthorized() {
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } }),
    {
      status: 401,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'www-authenticate': 'Bearer realm="adea"',
      },
    }
  )
}

/**
 * POST /api/mcp/external-agents: one JSON-RPC message per request, answered as JSON. The bearer is
 * the link's connector token; it only lets an agent answer the messages that link sent it.
 */
export async function externalAgentMcpResponse(
  request: Request,
  store: Pick<ExternalAgentStore, 'connection' | 'target' | 'store'>,
  now: () => Date = () => new Date()
): Promise<Response> {
  const bearer = /^Bearer (xat_[A-Za-z0-9_-]{43})$/.exec(
    request.headers.get('authorization') ?? ''
  )?.[1]
  if (!bearer || !EXTERNAL_AGENT_TOKEN.test(bearer)) return unauthorized()
  const tokenDigest = await sha256Hex(bearer)
  let message: unknown
  try {
    message = await readBody(request, MCP_BODY_MAX_BYTES)
  } catch {
    return rpcError(null, -32700, 'Parse error', 400)
  }
  if (Array.isArray(message)) return rpcError(null, -32600, 'Batches are not supported', 400)
  if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string')
    return rpcError(null, -32600, 'Invalid request', 400)
  const id = (
    typeof message.id === 'string' || typeof message.id === 'number' ? message.id : null
  ) as JsonRpcId
  // A notification gets no answer.
  if (!('id' in message)) return new Response(null, { status: 202 })
  const params = isRecord(message.params) ? message.params : {}
  switch (message.method) {
    case 'initialize': {
      // The token is checked once here as well, so a wrong connector fails at setup, not at reply.
      const known = await store.connection(tokenDigest)
      if (!known || known.state === 'revoked') return unauthorized()
      const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
      return rpc(id, {
        protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'adea', title: 'Adea', version: '1.0.0' },
        instructions: MCP_INSTRUCTIONS,
      })
    }
    case 'ping':
      return rpc(id, {})
    case 'tools/list':
      return rpc(id, { tools: [EXTERNAL_AGENT_REPLY_TOOL] })
    case 'tools/call': {
      if (params.name !== EXTERNAL_AGENT_REPLY_TOOL.name)
        return rpcError(id, -32602, 'Unknown tool')
      const args = isRecord(params.arguments) ? params.arguments : {}
      const claim = typeof args.claim === 'string' ? args.claim.trim() : ''
      const text = typeof args.text === 'string' ? args.text : ''
      const replyId = typeof args.reply_id === 'string' ? args.reply_id.trim() : ''
      if (!EXTERNAL_AGENT_CLAIM.test(claim))
        return rpc(id, toolText(REFUSAL_TEXT.claim_unknown, true, { refused: 'claim_unknown' }))
      if (!text.trim() || text.length > EXTERNAL_AGENT_REPLY_MAX_CHARS)
        return rpc(
          id,
          toolText(`The answer must be 1 to ${EXTERNAL_AGENT_REPLY_MAX_CHARS} characters.`, true, {
            refused: 'text_invalid',
          })
        )
      if (!EXTERNAL_AGENT_REPLY_ID.test(replyId))
        return rpc(
          id,
          toolText(
            'reply_id must be 1 to 128 letters, digits, dot, dash, colon or underscore.',
            true,
            {
              refused: 'reply_id_invalid',
            }
          )
        )
      const at = now()
      const target = await store.target({
        tokenDigest,
        claimDigest: await sha256Hex(claim),
        now: at,
      })
      if ('refused' in target) {
        if (target.refused === 'connection_unknown') return unauthorized()
        return rpc(id, toolText(REFUSAL_TEXT[target.refused], true, { refused: target.refused }))
      }
      const sealed = await sealExternalAgentReply({
        recipientKey: target.recipientKey,
        connectionId: target.connectionId,
        deliveryKey: target.deliveryKey,
        reply: {
          schemaVersion: 'external-agent-reply/v1',
          text,
          replyId,
          receivedAt: at.toISOString(),
        },
      })
      const stored = await store.store(target, { replyId, sealed })
      return rpc(
        id,
        toolText(
          stored === 'duplicate'
            ? 'Already delivered to Adea.'
            : target.late
              ? 'Delivered to Adea (after the person stopped waiting; it shows as a late answer).'
              : 'Delivered to Adea.',
          false,
          { outcome: stored === 'duplicate' ? 'already_delivered' : 'delivered', late: target.late }
        )
      )
    }
    default:
      return rpcError(id, -32601, 'Method not found')
  }
}
