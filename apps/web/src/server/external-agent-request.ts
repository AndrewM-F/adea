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
  type ApiExternalAgentSubscription,
  EXTERNAL_AGENT_ACCESS_TOKEN,
  EXTERNAL_AGENT_ANSWER_WITHIN_MAX_SECONDS,
  EXTERNAL_AGENT_CLAIM,
  EXTERNAL_AGENT_CLAIM_LIFETIME_MS,
  EXTERNAL_AGENT_CONVERSATION_REF,
  EXTERNAL_AGENT_DELIVERY_KEY,
  EXTERNAL_AGENT_EVENT,
  EXTERNAL_AGENT_EVENT_NAME,
  EXTERNAL_AGENT_LABEL_MAX_CHARS,
  EXTERNAL_AGENT_LINK_POST_DELIVERY_KEY,
  EXTERNAL_AGENT_POST_TOOL,
  EXTERNAL_AGENT_RECEIPTS_MAX,
  EXTERNAL_AGENT_RECEIPTS_TOOL,
  EXTERNAL_AGENT_STATUS_MAX_CHARS,
  EXTERNAL_AGENT_STATUS_TOOL,
  EXTERNAL_AGENT_STATUS_TTL_MS,
  sealExternalAgentStatus,
  EXTERNAL_AGENT_REPLY_ID,
  EXTERNAL_AGENT_REPLY_MAX_CHARS,
  EXTERNAL_AGENT_REPLY_TOOL,
  EXTERNAL_AGENT_SUBSCRIPTION_TTL_MS,
  EXTERNAL_AGENT_TOKEN,
  isExternalAgentPostRole,
  parseExternalAgentAttachments,
  parseExternalAgentSequence,
  isExternalAgentProvider,
  isExternalAgentRecipientKey,
  isSha256Hex,
  isWebhookSigningSecret,
  mcpEventHeaders,
  newExternalAgentToken,
  sealExternalAgentReply,
  sealExternalAgentSubscription,
  sha256Hex,
} from '@adea-ai/api-client/external-agents'
import type {
  ExternalAgentBearerLink,
  ExternalAgentConnectionRecord,
  ExternalAgentDeliveryRecord,
  ExternalAgentReplyRecord,
  ExternalAgentReplyRefusal,
  ExternalAgentReplyTarget,
  ExternalAgentSeal,
  ExternalAgentSubscriptionRecord,
} from '@adea-ai/db'
import type { UserPrincipalRef } from '@adea-ai/types'

import { readBoundedRequestBytes } from './bounded-request-body'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import { workspaceJsonResponse } from './workspace-response'
import { isRecord } from './is-record'
import { repeatableToken } from './repeatable-token'
import { onlyKeys, readLimitedJson } from './strict-json-body'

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
  renewToken(
    principal: UserPrincipalRef,
    connectionId: string,
    tokenDigest: string
  ): Promise<ExternalAgentConnectionRecord | undefined>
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
  subscriptions(
    principal: UserPrincipalRef,
    connectionId: string,
    now: Date
  ): Promise<ExternalAgentSubscriptionRecord[] | undefined>
  /** The link a bearer names: its connector token, or an unexpired OAuth access token. */
  link(digest: string, now: Date): Promise<ExternalAgentBearerLink | undefined>
  target(
    input: Readonly<{ connectionId: string; claimDigest: string; now: Date }>
  ): Promise<ExternalAgentReplyTarget | { refused: ExternalAgentReplyRefusal }>
  store(
    target: ExternalAgentReplyTarget,
    input: Readonly<{ replyId: string; sealed: ExternalAgentSeal }>
  ): Promise<'stored' | 'duplicate' | { refused: ExternalAgentReplyRefusal }>
  storePost?(
    input: Readonly<{
      connectionId: string
      replyId: string
      sealed: ExternalAgentSeal
      claimDigest: string
    }>
  ): Promise<'stored' | 'duplicate' | { refused: ExternalAgentReplyRefusal }>
  receipts?(
    connectionId: string,
    replyIds: readonly string[]
  ): Promise<ReadonlyArray<Readonly<{ id: string; state: 'waiting' | 'delivered' | 'unknown' }>>>
  callbackVerified(
    input: Readonly<{ connectionId: string; callbackDigest: string; since: Date }>
  ): Promise<boolean>
  saveSubscription(
    input: Readonly<{
      id: string
      connectionId: string
      eventName: string
      callbackDigest: string
      sealed: ExternalAgentSeal
      refreshBefore: Date
      verifiedAt: Date
      now: Date
    }>
  ): Promise<ExternalAgentSubscriptionRecord>
  deleteSubscription(input: Readonly<{ connectionId: string; id: string }>): Promise<void>
}>

/** What the MCP endpoint needs of the store. */
export type ExternalAgentMcpStore = Pick<
  ExternalAgentStore,
  | 'link'
  | 'target'
  | 'store'
  | 'storePost'
  | 'receipts'
  | 'callbackVerified'
  | 'saveSubscription'
  | 'deleteSubscription'
>

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const BODY_MAX_BYTES = 65_536
const MCP_BODY_MAX_BYTES = 262_144
const FAILURE_CODE = /^[A-Z][A-Z0-9_]{1,63}$/
const NO_STORE = { 'cache-control': 'private, no-store' }

/** Thrown by a store whose person already has the most links allowed. */
const CONNECTION_LIMIT = 'ExternalAgentConnectionLimitError'
/** Thrown by a store whose link already has the most live subscriptions allowed. */
const SUBSCRIPTION_LIMIT = 'ExternalAgentSubscriptionLimitError'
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

const readBody = (request: Request, max = BODY_MAX_BYTES) => readLimitedJson(request, max)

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
 * answered once for the person to paste into the provider, and kept only as its hash. The same
 * request sent again under its `Idempotency-Key` is answered with the link it made.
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
  const prefix = 'xat_'
  const secret = repeatableToken(request, newExternalAgentToken().slice(prefix.length), [
    'external-agent',
    resolution.principal.userId,
    body.provider,
    body.label.trim(),
    body.recipientKey,
  ])
  if (!secret) return invalid(resolution, request)
  const token = `${prefix}${secret}`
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

/**
 * POST /api/v1/account/external-agents/:connectionId/token: a new connector token for a link whose
 * token the person no longer has. The old one stops working and signs its agent out.
 */
export async function externalAgentRenewTokenResponse(
  request: Request,
  store: ExternalAgentStore,
  resolution: WorkspacePrincipalResolution,
  connectionId: string
): Promise<Response> {
  if (!UUID.test(connectionId)) return missing(resolution, request)
  const token = newExternalAgentToken()
  const row = await store.renewToken(resolution.principal, connectionId, await sha256Hex(token))
  if (!row) return missing(resolution, request)
  const renewed: ApiExternalAgentConnectionCreated = {
    connection: connectionView(row),
    token,
    mcpUrl: externalAgentMcpUrl(request),
  }
  return answer(resolution, request, 200, renewed)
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

/** POST /api/v1/account/external-agents/:connectionId/replies/ack: the device has them; erase the ciphertext. */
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

/**
 * GET /api/v1/account/external-agents/:connectionId/subscriptions: an OpenAI dot's live MCP Events
 * subscriptions, each only as the relay's seal of its callback and signing key to the device.
 */
export async function externalAgentSubscriptionsResponse(
  request: Request,
  store: ExternalAgentStore,
  resolution: WorkspacePrincipalResolution,
  connectionId: string,
  now: Date = new Date()
): Promise<Response> {
  if (!UUID.test(connectionId)) return missing(resolution, request)
  const rows = await store.subscriptions(resolution.principal, connectionId, now)
  if (!rows) return missing(resolution, request)
  const subscriptions: ApiExternalAgentSubscription[] = rows.map((row) => ({
    id: row.id,
    eventName: row.eventName,
    sealed: row.sealed,
    refreshBefore: row.refreshBefore.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }))
  return answer(resolution, request, 200, { subscriptions })
}

// ---- MCP (Streamable HTTP, JSON responses) -------------------------------------------------

const MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const MCP_MODERN_VERSION = '2026-07-28'
const MCP_SUPPORTED_VERSIONS = [MCP_MODERN_VERSION, ...MCP_PROTOCOL_VERSIONS]
const MCP_SERVER_INFO = { name: 'adea', title: 'ADEA', version: '1.0.0' }
const MCP_INSTRUCTIONS =
  'ADEA is a chat app. When a message from ADEA reaches you, it comes with a claim (xac_...). ' +
  'Answer it by calling the reply tool with that claim, your full answer, and a unique reply_id. ' +
  'You can also call the post tool at any time without a claim to post directly into your linked ' +
  'ADEA chat (role "assistant" for your own message, or role "user" to mirror a message the person ' +
  'sent you outside ADEA). Each claim belongs to one ADEA chat; never reuse it for another ' +
  `conversation. Agents reached by events subscribe to ${EXTERNAL_AGENT_EVENT_NAME}.`
/** A callback that answered a challenge is trusted again for this long. */
const CALLBACK_VERIFIED_FOR_MS = 24 * 60 * 60 * 1000
const CALLBACK_TIMEOUT_MS = 10_000
const CALLBACK_ANSWER_MAX_BYTES = 4096
const SUBSCRIPTION_MIN_TTL_MS = 60_000
const CALLBACK_URL_MAX_CHARS = 2048

type JsonRpcId = string | number | null

function rpc(id: JsonRpcId, result: Record<string, unknown>, modern = false, cacheable = false) {
  const body = modern
    ? {
        ...result,
        resultType: 'complete',
        ...(cacheable ? { ttlMs: 0, cacheScope: 'private' } : {}),
        _meta: { 'io.modelcontextprotocol/serverInfo': MCP_SERVER_INFO },
      }
    : result
  return Response.json(
    { jsonrpc: '2.0', id, result: body },
    { headers: { 'cache-control': 'no-store' } }
  )
}

function rpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  status = 200,
  data?: Record<string, unknown>
) {
  return Response.json(
    { jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } },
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
  connection_unknown: 'This connector is not linked to ADEA.',
  connection_revoked: 'The person disconnected this agent in ADEA; replies are no longer accepted.',
  claim_unknown:
    'That claim does not belong to a message sent to you. Pass it exactly as received.',
  claim_expired:
    'That claim has expired. Use the post tool (role "assistant") with a new message_id to deliver your answer instead.',
  delivery_cancelled: 'The person withdrew that message.',
  reply_id_conflict: 'That reply id already belongs to a different message.',
  reply_limit: 'That message already has as many replies as ADEA takes for one.',
}

/** Where an MCP client finds how to sign in to this endpoint (RFC 9728). */
function externalAgentResourceMetadataUrl(origin: string): string {
  return `${origin}/.well-known/oauth-protected-resource/api/mcp/external-agents`
}

function unauthorized(request: Request) {
  const metadata = externalAgentResourceMetadataUrl(new URL(request.url).origin)
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } }),
    {
      status: 401,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'www-authenticate': `Bearer realm="adea", resource_metadata="${metadata}"`,
      },
    }
  )
}

const BEARER = /^Bearer ((?:xat|xoa)_[A-Za-z0-9_-]{43})$/

/** A callback ChatGPT may name: https, no credentials, not a loopback or private literal. */
export function isPublicCallbackUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > CALLBACK_URL_MAX_CHARS) return false
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) return false
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal'))
    return false
  if (host.endsWith('.local') || (!host.includes('.') && !host.includes(':'))) return false
  // IP literals: only public ranges. Names are resolved by the platform, which reaches only
  // public addresses (Workers' `global_fetch_strictly_public`).
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    )
      return false
  }
  if (host.includes(':')) return false
  return true
}

function constantTimeEqual(left: string, right: string): boolean {
  const a = new TextEncoder().encode(left)
  const b = new TextEncoder().encode(right)
  let difference = a.length ^ b.length
  for (let index = 0; index < Math.max(a.length, b.length); index += 1)
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0)
  return difference === 0
}

function randomId(bytes = 16): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

type CallbackOutcome = 'verified' | 'challenge_failed' | 'timeout' | 'unreachable'

/**
 * MCP Events' callback check: a single-use challenge, signed with the subscription's secret, that
 * the callback must echo. Redirects are refused.
 */
async function verifyCallback(
  input: Readonly<{ url: string; secret: string; subscriptionId: string }>,
  fetchImpl: typeof fetch
): Promise<CallbackOutcome> {
  const challenge = randomId(32)
  const body = JSON.stringify({ type: 'verification', challenge })
  let response: Response
  try {
    response = await fetchImpl(input.url, {
      method: 'POST',
      headers: await mcpEventHeaders({
        secret: input.secret,
        id: `msg_verification_${randomId()}`,
        subscriptionId: input.subscriptionId,
        body,
      }),
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
    })
  } catch (error) {
    return error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'unreachable'
  }
  if (response.status < 200 || response.status >= 300) {
    await response.body?.cancel().catch(() => undefined)
    return 'challenge_failed'
  }
  try {
    // The answer comes from an address the caller chose, so it is cut off while it arrives.
    const received = await readBoundedRequestBytes(response, CALLBACK_ANSWER_MAX_BYTES)
    if (!received) return 'challenge_failed'
    const parsed: unknown = JSON.parse(new TextDecoder().decode(received))
    return isRecord(parsed) &&
      typeof parsed.challenge === 'string' &&
      constantTimeEqual(parsed.challenge, challenge)
      ? 'verified'
      : 'challenge_failed'
  } catch {
    return 'challenge_failed'
  }
}

/** A subscription's id: from the link, its callback, the event and its (empty) arguments. */
async function subscriptionIdOf(connectionId: string, url: string, name: string) {
  return `sub_${(await sha256Hex(`${connectionId}\n${url}\n${name}\n{}`)).slice(0, 40)}`
}

const isEmptyArguments = (value: unknown) =>
  value === undefined || value === null || (isRecord(value) && Object.keys(value).length === 0)

async function subscribe(
  id: JsonRpcId,
  params: Record<string, unknown>,
  link: ExternalAgentBearerLink,
  store: ExternalAgentMcpStore,
  at: Date,
  fetchImpl: typeof fetch,
  modern: boolean
): Promise<Response> {
  const delivery = isRecord(params.delivery) ? params.delivery : {}
  if (params.name !== EXTERNAL_AGENT_EVENT_NAME)
    return rpcError(id, -32602, `Unknown event; ADEA offers ${EXTERNAL_AGENT_EVENT_NAME}`)
  if (!isEmptyArguments(params.arguments))
    return rpcError(id, -32602, `${EXTERNAL_AGENT_EVENT_NAME} takes no arguments`)
  if (delivery.mode !== 'webhook') return rpcError(id, -32602, 'Only webhook delivery is offered')
  if (!isPublicCallbackUrl(delivery.url))
    return rpcError(id, -32602, 'The callback must be a public https URL')
  if (!isWebhookSigningSecret(delivery.secret))
    return rpcError(id, -32602, 'The secret must be whsec_ and 24 to 64 bytes of base64')
  if (link.provider !== 'openai_dot')
    return rpcError(id, -32602, 'This connector reaches its agent by webhook, not events')
  const url = delivery.url
  const subscriptionId = await subscriptionIdOf(link.id, url, EXTERNAL_AGENT_EVENT_NAME)
  const callbackDigest = await sha256Hex(url)
  const known = await store.callbackVerified({
    connectionId: link.id,
    callbackDigest,
    since: new Date(at.getTime() - CALLBACK_VERIFIED_FOR_MS),
  })
  if (!known) {
    const outcome = await verifyCallback(
      { url, secret: delivery.secret, subscriptionId },
      fetchImpl
    )
    if (outcome !== 'verified')
      return Response.json(
        {
          jsonrpc: '2.0',
          id,
          error: { code: -32015, message: 'CallbackEndpointError', data: { reason: outcome } },
        },
        { headers: { 'cache-control': 'no-store' } }
      )
  }
  const asked = params.ttlMs
  const ttl =
    typeof asked === 'number' && Number.isFinite(asked)
      ? Math.min(Math.max(asked, SUBSCRIPTION_MIN_TTL_MS), EXTERNAL_AGENT_SUBSCRIPTION_TTL_MS)
      : EXTERNAL_AGENT_SUBSCRIPTION_TTL_MS
  const refreshBefore = new Date(at.getTime() + ttl)
  const sealed = await sealExternalAgentSubscription({
    recipientKey: link.recipientKey,
    connectionId: link.id,
    subscription: {
      schemaVersion: 'external-agent-subscription/v1',
      subscriptionId,
      eventName: EXTERNAL_AGENT_EVENT_NAME,
      url,
      secret: delivery.secret,
    },
  })
  try {
    await store.saveSubscription({
      id: subscriptionId,
      connectionId: link.id,
      eventName: EXTERNAL_AGENT_EVENT_NAME,
      callbackDigest,
      sealed,
      refreshBefore,
      // A callback trusted from the cache keeps the time it was last checked.
      verifiedAt: known ? new Date(0) : at,
      now: at,
    })
  } catch (error) {
    if (errorName(error) === SUBSCRIPTION_LIMIT)
      return rpcError(
        id,
        -32000,
        'Too many live subscriptions; unsubscribe one or let one expire first'
      )
    throw error
  }
  return rpc(
    id,
    {
      id: subscriptionId,
      refreshBefore: refreshBefore.toISOString(),
      cursor: null,
      truncated: false,
    },
    modern
  )
}

/**
 * POST /api/mcp/external-agents: one JSON-RPC message per request, answered as JSON. The bearer is
 * the link's connector token; it only lets an agent answer the messages that link sent it.
 */
export async function externalAgentMcpResponse(
  request: Request,
  store: ExternalAgentMcpStore,
  now: () => Date = () => new Date(),
  fetchImpl: typeof fetch = fetch,
  nudge?: (connectionId: string) => Promise<void> | void,
  pushStatus?: (connectionId: string, frame: string) => Promise<void> | void
): Promise<Response> {
  const bearer = BEARER.exec(request.headers.get('authorization') ?? '')?.[1]
  if (!bearer || !(EXTERNAL_AGENT_TOKEN.test(bearer) || EXTERNAL_AGENT_ACCESS_TOKEN.test(bearer)))
    return unauthorized(request)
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
  // Every call is the bearer's link's own: an unknown or expired one signs in again. A revoked
  // link's reply gets the typed refusal, so its agent can tell the person why.
  const link = await store.link(tokenDigest, now())
  if (!link || (link.state === 'revoked' && message.method !== 'tools/call'))
    return unauthorized(request)
  // A modern request carries its protocol version on each call; do not infer it from a
  // previous authenticated request. Discovery also supports a versionless capability probe.
  const metadata = params['_meta']
  const meta = isRecord(metadata) ? metadata : {}
  const version = meta['io.modelcontextprotocol/protocolVersion']
  const headerVersion = request.headers.get('mcp-protocol-version')
  const discovery = message.method === 'server/discover'
  const modern = discovery || version !== undefined || headerVersion === MCP_MODERN_VERSION
  if (modern && (!discovery || version !== undefined || headerVersion !== null)) {
    if (
      typeof version !== 'string' ||
      !isRecord(meta['io.modelcontextprotocol/clientCapabilities'])
    )
      return rpcError(id, -32602, 'Missing per-request MCP protocol metadata', 400)
    if (version !== MCP_MODERN_VERSION)
      return rpcError(id, -32022, 'UnsupportedProtocolVersion', 400, {
        supported: MCP_SUPPORTED_VERSIONS,
      })
    if (
      headerVersion !== version ||
      request.headers.get('mcp-method') !== message.method ||
      (message.method === 'tools/call' && request.headers.get('mcp-name') !== params.name)
    )
      return rpcError(id, -32020, 'HeaderMismatch', 400)
  } else if (
    discovery &&
    request.headers.has('mcp-method') &&
    request.headers.get('mcp-method') !== message.method
  ) {
    return rpcError(id, -32020, 'HeaderMismatch', 400)
  }
  const respond = (result: Record<string, unknown>, cacheable = false) =>
    rpc(id, result, modern, cacheable)
  switch (message.method) {
    case 'server/discover':
      return respond(
        {
          supportedVersions: MCP_SUPPORTED_VERSIONS,
          capabilities: { tools: {}, ...(link.provider === 'openai_dot' ? { events: {} } : {}) },
          instructions: MCP_INSTRUCTIONS,
        },
        true
      )
    case 'initialize': {
      const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
      return respond({
        protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false }, events: {} },
        serverInfo: MCP_SERVER_INFO,
        instructions: MCP_INSTRUCTIONS,
      })
    }
    case 'ping':
      return respond({})
    case 'tools/list':
      return respond(
        {
          tools: [
            EXTERNAL_AGENT_REPLY_TOOL,
            EXTERNAL_AGENT_POST_TOOL,
            EXTERNAL_AGENT_STATUS_TOOL,
            EXTERNAL_AGENT_RECEIPTS_TOOL,
          ],
        },
        true
      )
    case 'events/list':
      return respond({ events: link.provider === 'openai_dot' ? [EXTERNAL_AGENT_EVENT] : [] })
    case 'events/subscribe':
      return subscribe(id, params, link, store, now(), fetchImpl, modern)
    case 'events/unsubscribe': {
      const delivery = isRecord(params.delivery) ? params.delivery : {}
      if (typeof params.name === 'string' && typeof delivery.url === 'string')
        await store.deleteSubscription({
          connectionId: link.id,
          id: await subscriptionIdOf(link.id, delivery.url, params.name),
        })
      return respond({})
    }
    case 'tools/call': {
      const args = isRecord(params.arguments) ? params.arguments : {}
      if (params.name === EXTERNAL_AGENT_STATUS_TOOL.name) {
        if (link.state === 'revoked')
          return respond(
            toolText(REFUSAL_TEXT.connection_revoked, true, { refused: 'connection_revoked' })
          )
        const text = typeof args.text === 'string' ? args.text.trim() : ''
        if (!text || text.length > EXTERNAL_AGENT_STATUS_MAX_CHARS)
          return respond(
            toolText(
              `Status text must be 1 to ${EXTERNAL_AGENT_STATUS_MAX_CHARS} characters.`,
              true,
              { refused: 'text_invalid' }
            )
          )
        const at = now()
        const statusId = crypto.randomUUID()
        const expiresAt = new Date(at.getTime() + EXTERNAL_AGENT_STATUS_TTL_MS).toISOString()
        const sealed = await sealExternalAgentStatus({
          recipientKey: link.recipientKey,
          connectionId: link.id,
          status: {
            schemaVersion: 'external-agent-status/v1',
            statusId,
            text,
            at: at.toISOString(),
            expiresAt,
          },
        })
        if (pushStatus) {
          try {
            await pushStatus(
              link.id,
              JSON.stringify({ type: 'status', statusId, sealed, expiresAt })
            )
          } catch {
            // Working status is transient; never fail the tool call.
          }
        }
        return respond(
          toolText('Working status sent to ADEA.', false, {
            outcome: 'sent',
            expiresAt,
          })
        )
      }
      if (params.name === EXTERNAL_AGENT_RECEIPTS_TOOL.name) {
        if (link.state === 'revoked')
          return respond(
            toolText(REFUSAL_TEXT.connection_revoked, true, { refused: 'connection_revoked' })
          )
        const ids = args.ids
        if (
          !Array.isArray(ids) ||
          ids.length < 1 ||
          ids.length > EXTERNAL_AGENT_RECEIPTS_MAX ||
          ids.some((value) => typeof value !== 'string' || !EXTERNAL_AGENT_REPLY_ID.test(value))
        )
          return respond(
            toolText(
              `ids must be 1 to ${EXTERNAL_AGENT_RECEIPTS_MAX} reply_id or message_id values.`,
              true,
              { refused: 'ids_invalid' }
            )
          )
        if (!store.receipts) return rpcError(id, -32603, 'Receipts are not configured')
        const receipts = await store.receipts(link.id, ids as string[])
        return respond(
          toolText('Delivery receipts for this link.', false, {
            receipts,
            seen: 'unavailable',
          })
        )
      }
      if (params.name === EXTERNAL_AGENT_POST_TOOL.name) {
        if (link.state === 'revoked')
          return respond(
            toolText(REFUSAL_TEXT.connection_revoked, true, { refused: 'connection_revoked' })
          )
        const role = args.role
        const text = typeof args.text === 'string' ? args.text : ''
        const messageId = typeof args.message_id === 'string' ? args.message_id.trim() : ''
        if (!isExternalAgentPostRole(role))
          return respond(
            toolText('role must be "assistant" or "user".', true, { refused: 'role_invalid' })
          )
        if (!text.trim() || text.length > EXTERNAL_AGENT_REPLY_MAX_CHARS)
          return respond(
            toolText(
              `The message must be 1 to ${EXTERNAL_AGENT_REPLY_MAX_CHARS} characters.`,
              true,
              { refused: 'text_invalid' }
            )
          )
        if (!EXTERNAL_AGENT_REPLY_ID.test(messageId))
          return respond(
            toolText(
              'message_id must be 1 to 128 letters, digits, dot, dash, colon or underscore.',
              true,
              { refused: 'message_id_invalid' }
            )
          )
        const parsedAttachments = parseExternalAgentAttachments(args.attachments)
        if (!parsedAttachments.ok)
          return respond(
            toolText(parsedAttachments.reason, true, { refused: 'attachments_invalid' })
          )
        const parsedSequence = parseExternalAgentSequence(args)
        if (!parsedSequence.ok)
          return respond(toolText(parsedSequence.reason, true, { refused: 'sequence_invalid' }))
        if (!store.storePost) return rpcError(id, -32603, 'Post storage is not configured')
        const at = now()
        const sealed = await sealExternalAgentReply({
          recipientKey: link.recipientKey,
          connectionId: link.id,
          deliveryKey: EXTERNAL_AGENT_LINK_POST_DELIVERY_KEY,
          reply: {
            schemaVersion: 'external-agent-reply/v1',
            text,
            replyId: messageId,
            receivedAt: at.toISOString(),
            role,
            ...(parsedAttachments.attachments
              ? { attachments: parsedAttachments.attachments }
              : {}),
            ...parsedSequence.sequence,
          },
        })
        const stored = await store.storePost({
          connectionId: link.id,
          replyId: messageId,
          sealed,
          claimDigest: await sha256Hex(`link-post:${link.id}`),
        })
        if (typeof stored !== 'string') {
          if (stored.refused === 'connection_unknown') return unauthorized(request)
          return respond(toolText(REFUSAL_TEXT[stored.refused], true, { refused: stored.refused }))
        }
        if (stored === 'stored' && nudge) {
          try {
            await nudge(link.id)
          } catch {
            // Post is already durably stored; desktop fallback poll collects it.
          }
        }
        return respond(
          toolText(stored === 'duplicate' ? 'Already posted to ADEA.' : 'Posted to ADEA.', false, {
            outcome: stored === 'duplicate' ? 'already_posted' : 'posted',
            role,
          })
        )
      }
      if (params.name !== EXTERNAL_AGENT_REPLY_TOOL.name)
        return rpcError(id, -32602, 'Unknown tool')
      const claim = typeof args.claim === 'string' ? args.claim.trim() : ''
      const text = typeof args.text === 'string' ? args.text : ''
      const replyId = typeof args.reply_id === 'string' ? args.reply_id.trim() : ''
      if (!EXTERNAL_AGENT_CLAIM.test(claim))
        return respond(toolText(REFUSAL_TEXT.claim_unknown, true, { refused: 'claim_unknown' }))
      if (!text.trim() || text.length > EXTERNAL_AGENT_REPLY_MAX_CHARS)
        return respond(
          toolText(`The answer must be 1 to ${EXTERNAL_AGENT_REPLY_MAX_CHARS} characters.`, true, {
            refused: 'text_invalid',
          })
        )
      if (!EXTERNAL_AGENT_REPLY_ID.test(replyId))
        return respond(
          toolText(
            'reply_id must be 1 to 128 letters, digits, dot, dash, colon or underscore.',
            true,
            {
              refused: 'reply_id_invalid',
            }
          )
        )
      const parsedAttachments = parseExternalAgentAttachments(args.attachments)
      if (!parsedAttachments.ok)
        return respond(toolText(parsedAttachments.reason, true, { refused: 'attachments_invalid' }))
      const parsedSequence = parseExternalAgentSequence(args)
      if (!parsedSequence.ok)
        return respond(toolText(parsedSequence.reason, true, { refused: 'sequence_invalid' }))
      const at = now()
      const target = await store.target({
        connectionId: link.id,
        claimDigest: await sha256Hex(claim),
        now: at,
      })
      if ('refused' in target) {
        if (target.refused === 'connection_unknown') return unauthorized(request)
        return respond(toolText(REFUSAL_TEXT[target.refused], true, { refused: target.refused }))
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
          ...(parsedAttachments.attachments ? { attachments: parsedAttachments.attachments } : {}),
          ...parsedSequence.sequence,
        },
      })
      const stored = await store.store(target, { replyId, sealed })
      if (typeof stored !== 'string') {
        if (stored.refused === 'connection_unknown') return unauthorized(request)
        return respond(toolText(REFUSAL_TEXT[stored.refused], true, { refused: stored.refused }))
      }
      if (stored === 'stored' && nudge) {
        try {
          await nudge(target.connectionId)
        } catch {
          // Reply is already durably stored; desktop fallback poll collects it.
        }
      }
      return respond(
        toolText(
          stored === 'duplicate'
            ? 'Already delivered to ADEA.'
            : target.late
              ? 'Delivered to ADEA (after the person stopped waiting; it shows as a late answer).'
              : 'Delivered to ADEA.',
          false,
          {
            outcome: stored === 'duplicate' ? 'already_delivered' : 'delivered',
            late: target.late,
          }
        )
      )
    }
    default:
      return rpcError(id, -32601, 'Method not found')
  }
}
