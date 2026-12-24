/**
 * External agents in a signed-in workspace (#387): the routes that bind one of the person's links
 * to a workspace agent, mark the provider's side set up, and post the provider's replies as the
 * agent in its direct chat or in a group that asked it (#388).
 *
 * The desktop that made the link carries the agent: it reads the person's messages (it holds the
 * workspace content key), hands them to the provider, and posts each reply sealed under that key.
 * The server only checks who may do that and stores the sealed body. Each handler answers its own
 * refusals; any other store failure is rethrown for the route's conversation error table. The store
 * is passed in so tests run without a database.
 */
import {
  EXTERNAL_AGENT_LABEL_MAX_CHARS,
  EXTERNAL_AGENT_REPLY_ID,
} from '@adea-ai/api-client/external-agents'
import type { ExternalAgentReplyPost } from '@adea-ai/db'
import {
  isSealedMessageBody,
  type AgentSummary,
  type SealedMessageBody,
  type UserPrincipalRef,
} from '@adea-ai/types'

import { withAgentProfileAvailability } from './agent-profile-availability'
import { isConversationUuid } from './conversation-request'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import { workspaceJsonResponse } from './workspace-response'

/** The store calls the handlers make, already bound to the request's database. */
export type ExternalAgentBindingStore = Readonly<{
  bind(
    principal: UserPrincipalRef,
    workspaceId: string,
    input: Readonly<{ connectionId: string; name: string }>
  ): Promise<AgentSummary>
  setUp(principal: UserPrincipalRef, workspaceId: string, agentId: string): Promise<AgentSummary>
  reply(
    principal: UserPrincipalRef,
    workspaceId: string,
    channelId: string,
    input: Readonly<{
      agentId: string
      replyId: string
      id: string
      bodySealed: SealedMessageBody
    }>
  ): Promise<ExternalAgentReplyPost>
}>

const BIND_BODY_MAX_BYTES = 4_096
const SETUP_BODY_MAX_BYTES = 512
// A reply is at most 32,000 characters before it is sealed; this leaves room for the seal and the
// base64url encoding of any of them.
const REPLY_BODY_MAX_BYTES = 262_144
const NO_STORE = { 'cache-control': 'private, no-store' }

/** Thrown by the store for a refusal the handler answers itself (`code` names it). */
const BINDING_REFUSED = 'ExternalAgentBindingError'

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

async function readBody(request: Request, max: number): Promise<unknown> {
  if (Number(request.headers.get('content-length') ?? 0) > max) throw new RangeError()
  const text = await request.text()
  if (text.length > max) throw new RangeError()
  return JSON.parse(text)
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key))

/** The binding refusal a store threw, if that is what it threw. */
function refusalOf(error: unknown): 'not_found' | 'already_bound' | 'turn_ended' | undefined {
  if (!(error instanceof Error) || error.name !== BINDING_REFUSED) return undefined
  const code = (error as Error & { code?: unknown }).code
  return code === 'not_found' || code === 'already_bound' || code === 'turn_ended'
    ? code
    : undefined
}

function refused(
  error: unknown,
  resolution: WorkspacePrincipalResolution,
  request: Request
): Response {
  const code = refusalOf(error)
  if (code === 'not_found') return missing(resolution, request)
  if (code === 'already_bound')
    return answer(resolution, request, 409, {
      code: 'already_bound',
      message: 'This agent is already in a workspace',
    })
  if (code === 'turn_ended')
    return answer(resolution, request, 409, {
      code: 'turn_ended',
      message: 'This answer is no longer wanted in the group',
    })
  throw error
}

/** The agent as the agent routes answer it, with this response's profile check. */
function agentView(agent: AgentSummary, now: number): AgentSummary {
  return withAgentProfileAvailability([agent], now)[0]!
}

/**
 * POST /api/v1/workspaces/:workspaceId/external-agent-bindings `{connectionId, name}`: makes a
 * workspace agent for the caller's own link. 201 `{agent}`; 404 `not_found` for a link that is not
 * the caller's or is revoked; 409 `already_bound` for a link that already has its agent.
 */
export async function externalAgentBindResponse(
  request: Request,
  store: ExternalAgentBindingStore,
  resolution: WorkspacePrincipalResolution,
  workspaceId: string,
  now: number = Date.now()
): Promise<Response> {
  let body: unknown
  try {
    body = await readBody(request, BIND_BODY_MAX_BYTES)
  } catch {
    return invalid(resolution, request)
  }
  if (
    !isRecord(body) ||
    !onlyKeys(body, ['connectionId', 'name']) ||
    !isConversationUuid(body.connectionId) ||
    typeof body.name !== 'string' ||
    !body.name.trim() ||
    body.name.trim().length > EXTERNAL_AGENT_LABEL_MAX_CHARS
  )
    return invalid(resolution, request)
  try {
    const agent = await store.bind(resolution.principal, workspaceId, {
      connectionId: body.connectionId.toLowerCase(),
      name: body.name.trim(),
    })
    return answer(resolution, request, 201, { agent: agentView(agent, now) })
  } catch (error) {
    return refused(error, resolution, request)
  }
}

/**
 * POST /api/v1/workspaces/:workspaceId/external-agent-bindings/:agentId/setup `{}`: the person
 * finished the provider's side. 200 `{agent}`; 404 `not_found` unless the caller owns the agent's
 * unrevoked link.
 */
export async function externalAgentSetupResponse(
  request: Request,
  store: ExternalAgentBindingStore,
  resolution: WorkspacePrincipalResolution,
  workspaceId: string,
  agentId: string,
  now: number = Date.now()
): Promise<Response> {
  if (!isConversationUuid(agentId)) return missing(resolution, request)
  let body: unknown
  try {
    body = await readBody(request, SETUP_BODY_MAX_BYTES)
  } catch {
    return invalid(resolution, request)
  }
  if (!isRecord(body) || Object.keys(body).length !== 0) return invalid(resolution, request)
  try {
    const agent = await store.setUp(resolution.principal, workspaceId, agentId.toLowerCase())
    return answer(resolution, request, 200, { agent: agentView(agent, now) })
  } catch (error) {
    return refused(error, resolution, request)
  }
}

/**
 * POST /api/v1/workspaces/:workspaceId/channels/:channelId/external-replies
 * `{agentId, replyId, id, bodySealed}`: the provider's reply, sealed by the person's desktop for
 * message `id`, posted as the agent in its direct chat. 201 `{message}`, or 200 with the message
 * written the first time when the reply id was posted before; 404 `not_found` unless the caller
 * owns the agent's unrevoked link and the channel is that agent's direct chat, or a group where
 * the reply answers the agent's turn. 409 `turn_ended` for a group turn that was cancelled or
 * answered, or whose agent left the group since: the desktop drops the reply.
 */
export async function externalAgentReplyResponse(
  request: Request,
  store: ExternalAgentBindingStore,
  resolution: WorkspacePrincipalResolution,
  workspaceId: string,
  channelId: string
): Promise<Response> {
  if (!isConversationUuid(channelId)) return missing(resolution, request)
  let body: unknown
  try {
    body = await readBody(request, REPLY_BODY_MAX_BYTES)
  } catch {
    return invalid(resolution, request)
  }
  if (
    !isRecord(body) ||
    !onlyKeys(body, ['agentId', 'replyId', 'id', 'bodySealed']) ||
    !isConversationUuid(body.agentId) ||
    typeof body.replyId !== 'string' ||
    !EXTERNAL_AGENT_REPLY_ID.test(body.replyId) ||
    !isConversationUuid(body.id) ||
    !isSealedMessageBody(body.bodySealed) ||
    // A reply is a message body the desktop sealed for the message id it chose.
    body.bodySealed.field !== 'body' ||
    body.bodySealed.messageId !== body.id
  )
    return invalid(resolution, request)
  try {
    const posted = await store.reply(resolution.principal, workspaceId, channelId.toLowerCase(), {
      agentId: body.agentId.toLowerCase(),
      replyId: body.replyId,
      id: body.id,
      bodySealed: body.bodySealed,
    })
    return answer(resolution, request, posted.created ? 201 : 200, { message: posted.message })
  } catch (error) {
    return refused(error, resolution, request)
  }
}
