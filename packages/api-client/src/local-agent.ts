// The personal workspace's Agent view, served by the user's own machine instead of Adea.
//
// A desktop with no sign-in keeps its conversations in a store on the machine and runs each turn
// on its own Pi host, so nothing here needs an account or a network. The desktop shell exposes
// that over an authenticated bridge; this module is the client's side of it: a port the client
// asks first for the workspace routes it owns, and the few machine drivers (content, lead turns,
// events, model connections) as thin proxies to the same shell. No key and no plaintext lives in
// the renderer beyond what the person is reading.
import { rememberOpened } from './opened-bodies.js'
import type { createRelayContent } from './relay-content.js'
import type { createRelayLeadTurn } from './relay-lead-turn.js'
import type { AgentHqModelConnectionsClient } from './model-connections.js'
import type {
  LeadChildMessageRequest,
  LeadChildMessageResult,
  LeadMessageRequest,
  LeadMessageResult,
  LeadSessionEventsPage,
  LeadSessionEventsRequest,
  LeadTurnEventsPage,
  LeadTurnEventsRequest,
} from './relay-lead.js'

/** One workspace request, as the client would send it to Adea. */
export type LocalAgentRequest = Readonly<{
  method: string
  /** Under `/v1/workspaces/<id>/...`, with any query. */
  path: string
  headers?: Readonly<Record<string, string>>
  body?: unknown
}>

/** `handled: false` leaves the request to the network; any other answer is the machine's. */
export type LocalAgentResponse =
  | Readonly<{ handled: false }>
  | Readonly<{ handled: true; status: number; body: unknown }>

export type LocalAgentContentOp = 'seal' | 'open' | 'sealField' | 'openField'
export type LocalAgentArea = 'turns' | 'events' | 'models'

/** The bridge to the user's machine, as the desktop shell implements it. */
export interface LocalAgentPort {
  request(request: LocalAgentRequest): Promise<LocalAgentResponse>
  content(op: LocalAgentContentOp, args: readonly unknown[]): Promise<unknown>
  call(area: LocalAgentArea, method: string, args: readonly unknown[]): Promise<unknown>
  /** Calls `listener` when an agent's message joins a conversation; returns the unsubscribe. */
  onConversationChanged?(listener: (channelId: string) => void): () => void
}

const WORKSPACE_PATH = /^\/v1\/workspaces\/([^/?#]+)(?:\/|[?#]|$)/
const WORKSPACE_SUMMARY_PATH = /^\/workspaces\/([^/?#]+)\/?(?:[?#]|$)/
const HOST_SWITCH_PATH = /^\/workspaces\/([^/?#]+)\/provider-keys\/host(?:[?#]|$)/

/** The workspace a client path belongs to, or undefined for a route outside any workspace. */
export function localAgentWorkspace(path: string): string | undefined {
  const match =
    WORKSPACE_PATH.exec(path) ?? HOST_SWITCH_PATH.exec(path) ?? WORKSPACE_SUMMARY_PATH.exec(path)
  return match ? decodeURIComponent(match[1]!) : undefined
}

/** A `Response` for an answer the machine gave, so the client reads it like Adea's. */
export function localAgentResponse(answer: Extract<LocalAgentResponse, { handled: true }>) {
  return new Response(answer.status === 204 ? null : JSON.stringify(answer.body), {
    status: answer.status,
    headers: { 'content-type': 'application/json' },
  })
}

// The qualification pilot is local-only. It deliberately bypasses the general
// network-fallback client so a disabled or disconnected pilot never sends the
// workspace id or SDK query to Adea's hosted API.
/** @public */
export async function readLocalRoamPilotPage(
  port: Pick<LocalAgentPort, 'request'>,
  workspaceId: string,
  query: unknown
): Promise<Response> {
  return requestLocalRoamPilotPage(port, workspaceId, query)
}

/** @public Read a discovered native session through the local-only pilot. */
export async function readLocalRoamPilotSessionPage(
  port: Pick<LocalAgentPort, 'request'>,
  workspaceId: string,
  session: string,
  query: unknown
): Promise<Response> {
  if (!session || session.length > 256) {
    return localAgentResponse({ handled: true, status: 400, body: { code: 'invalid_request' } })
  }
  return requestLocalRoamPilotPage(port, workspaceId, query, session)
}

async function requestLocalRoamPilotPage(
  port: Pick<LocalAgentPort, 'request'>,
  workspaceId: string,
  query: unknown,
  session?: string
): Promise<Response> {
  let json: string | undefined
  try {
    json = JSON.stringify(query)
  } catch {
    return localAgentResponse({ handled: true, status: 400, body: { code: 'invalid_request' } })
  }
  if (json === undefined || json.length > 512) {
    return localAgentResponse({ handled: true, status: 400, body: { code: 'invalid_request' } })
  }
  const prefix = `/v1/workspaces/${encodeURIComponent(workspaceId)}/roam-pilot`
  const encoded = `query=${encodeURIComponent(json)}`
  const path =
    session === undefined
      ? `${prefix}?${encoded}`
      : `${prefix}/session?session=${encodeURIComponent(session)}&${encoded}`
  return requestLocalRoamPilot(port, path)
}

/** @public Read the opt-in local Roam session list without any cloud fallback. */
export async function readLocalRoamPilotSessions(
  port: Pick<LocalAgentPort, 'request'>,
  workspaceId: string
): Promise<Response> {
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/roam-pilot/sessions`
  return requestLocalRoamPilot(port, path)
}

async function requestLocalRoamPilot(
  port: Pick<LocalAgentPort, 'request'>,
  path: string
): Promise<Response> {
  const answer = await port
    .request({ method: 'GET', path })
    .catch(() => ({ handled: false as const }))
  return localAgentResponse(
    answer.handled
      ? answer
      : { handled: true, status: 503, body: { code: 'workspace_unavailable' } }
  )
}

type Content = ReturnType<typeof createRelayContent>
type Turns = ReturnType<typeof createRelayLeadTurn>
type Events = Readonly<{
  leadTurnEvents(request: LeadTurnEventsRequest): Promise<LeadTurnEventsPage>
  sessionEvents(request: LeadSessionEventsRequest): Promise<LeadSessionEventsPage>
  messageChild(request: LeadChildMessageRequest): Promise<LeadChildMessageResult>
  messageLead(request: LeadMessageRequest): Promise<LeadMessageResult>
  answerQuestion(request: unknown): Promise<never>
  answerApproval(request: unknown): Promise<never>
}>

export type LocalAgentDrivers = Readonly<{
  content: Content
  turns: Turns
  events: Events
  models: AgentHqModelConnectionsClient
}>

/** The machine drivers the client registers for a workspace whose turns run on this machine. */
export function localAgentDrivers(port: LocalAgentPort): LocalAgentDrivers {
  const turn =
    (method: string) =>
    (...args: unknown[]) =>
      port.call('turns', method, args)
  const content = {
    seal: (messageId: string, field: 'body' | 'prompt', text: string) =>
      port.content('seal', [messageId, field, text]),
    sealField: (messageId: string, field: string, plaintext: string) =>
      port.content('sealField', [messageId, field, plaintext]),
    // Every open is a request to the shell, and each refresh lists the same messages again.
    open: rememberOpened((body) => port.content('open', [body]) as Promise<string>),
    openField: (messageId: string, field: string, seal: unknown) =>
      port.content('openField', [messageId, field, seal]),
    openRecord: (recordId: string, field: string, seal: unknown) =>
      port.content('openField', [recordId, field, seal]),
  }
  const events = {
    leadTurnEvents: (request: LeadTurnEventsRequest) =>
      port.call('events', 'leadTurnEvents', [request]),
    sessionEvents: (request: LeadSessionEventsRequest) =>
      port.call('events', 'sessionEvents', [request]),
    messageChild: (request: LeadChildMessageRequest) =>
      port.call('events', 'messageChild', [request]),
    messageLead: (request: LeadMessageRequest) => port.call('events', 'messageLead', [request]),
    answerQuestion: (request: unknown) => port.call('events', 'answerQuestion', [request]),
    answerApproval: (request: unknown) => port.call('events', 'answerApproval', [request]),
  }
  // Every model-connection call names its workspace first, as the client's own calls do.
  const models = new Proxy(
    {},
    {
      get:
        (_target, method) =>
        (...args: unknown[]) =>
          typeof method === 'string'
            ? port.call('models', method, args)
            : Promise.reject(new Error('local_agent_invalid')),
    }
  )
  return {
    content: content as unknown as Content,
    turns: {
      prepare: turn('prepare'),
      queued: turn('queued'),
      start: turn('start'),
      status: turn('status'),
      cancel: turn('cancel'),
      progress: turn('progress'),
      childTarget: turn('childTarget'),
      publishChildren: turn('publishChildren'),
      children: turn('children'),
      childCancel: turn('childCancel'),
    } as unknown as Turns,
    events: events as unknown as Events,
    models: models as AgentHqModelConnectionsClient,
  }
}

/**
 * The desktop's links to agents that live with a provider (#387) in a signed-in workspace: the
 * shell carries each link and delivers messages, and the window hands it message text and posts
 * the answers it opened. Every call names its workspace first.
 */
export type SignedInExternalAgentPort = Readonly<{
  call: (
    method: string,
    args: readonly unknown[]
  ) => Promise<
    Readonly<{ ok: true; value: unknown }> | Readonly<{ ok: false; status: number; code: string }>
  >
  /** Fires when this machine opened a reply or link post waiting for the window to post. */
  onRepliesWaiting?: (listener: (workspaceId: string) => void) => () => void
}>
