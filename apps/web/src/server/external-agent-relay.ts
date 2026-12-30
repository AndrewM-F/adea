/**
 * Per-link push relay for external durable agents (#387): one Durable Object per external agent
 * connection holds the hibernatable WebSocket(s) of the owner's connected desktop(s).
 *
 * It never stores or sends reply contents (replies stay sealed in Postgres until the desktop
 * collects them) and makes no database or storage calls in the socket loop. When the MCP `reply`
 * or `post` handler stores a new sealed entry, it wakes this object to send a tiny
 * `{"type":"replies_waiting"}` nudge.
 */
import { EXTERNAL_AGENT_NUDGE_FRAME } from '@adea-ai/api-client/external-agents'

/** Maximum concurrent desktop sockets per link; oldest is replaced if exceeded. */
export const EXTERNAL_AGENT_RELAY_MAX_SOCKETS = 8
/** Close code when an older socket is evicted by too many concurrent sockets. */
export const EXTERNAL_AGENT_RELAY_REPLACED_CLOSE_CODE = 4000
/** Close code when the external agent link is revoked. */
export const EXTERNAL_AGENT_RELAY_REVOKED_CLOSE_CODE = 4403

const STREAM_PATH =
  /^\/api\/v1\/account\/external-agents\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/replies\/stream$/i

/** Returns the lowercased connectionId if `pathname` is a link's push stream path, else null. */
export function matchExternalAgentStreamPath(pathname: string): string | null {
  const match = STREAM_PATH.exec(pathname)
  return match?.[1] ? match[1].toLowerCase() : null
}

/** The parts of a hibernatable WebSocket this relay uses. */
export interface ExternalAgentRelaySocket {
  send(message: string): void
  close(code?: number, reason?: string): void
}

/** The parts of a Durable Object's state this relay uses. */
export interface ExternalAgentRelayState<
  Socket extends ExternalAgentRelaySocket = ExternalAgentRelaySocket,
> {
  getWebSockets(): Socket[]
  acceptWebSocket(socket: Socket, tags?: string[]): void
}

export interface ExternalAgentRelayStub {
  fetch(request: Request): Promise<Response>
}

export interface ExternalAgentRelayNamespace {
  idFromName(name: string): unknown
  get(id: never): ExternalAgentRelayStub
}

export class ExternalAgentRelayHub<
  Socket extends ExternalAgentRelaySocket = ExternalAgentRelaySocket,
> {
  readonly #state: ExternalAgentRelayState<Socket>

  constructor(state: ExternalAgentRelayState<Socket>) {
    this.#state = state
  }

  /** Accepts a desktop's hibernatable WebSocket, evicting the oldest if over the cap. */
  connect(server: Socket): void {
    const existing = this.#state.getWebSockets()
    if (existing.length >= EXTERNAL_AGENT_RELAY_MAX_SOCKETS) {
      const overflow = existing.length - EXTERNAL_AGENT_RELAY_MAX_SOCKETS + 1
      for (const socket of existing.slice(0, overflow)) {
        try {
          socket.close(EXTERNAL_AGENT_RELAY_REPLACED_CLOSE_CODE, 'replaced')
        } catch {
          // Socket already closed.
        }
      }
    }
    this.#state.acceptWebSocket(server)
  }

  /** Sends a frame to every connected desktop socket; returns how many received it. */
  broadcast(frame: string): number {
    let sent = 0
    for (const socket of this.#state.getWebSockets()) {
      try {
        socket.send(frame)
        sent += 1
      } catch {
        try {
          socket.close(1011, 'send_failed')
        } catch {
          // Already closed.
        }
      }
    }
    return sent
  }

  /** Sends a content-free nudge to every connected desktop socket; returns how many were nudged. */
  nudge(): number {
    return this.broadcast(EXTERNAL_AGENT_NUDGE_FRAME)
  }

  /** Closes every connected desktop socket because the link was revoked. */
  revoke(): number {
    let closed = 0
    for (const socket of this.#state.getWebSockets()) {
      try {
        socket.close(EXTERNAL_AGENT_RELAY_REVOKED_CLOSE_CODE, 'revoked')
        closed += 1
      } catch {
        // Already closed.
      }
    }
    return closed
  }

  /** Fallback ping handler (in production, Cloudflare WebSocket auto-response answers without waking). */
  message(socket: Socket, data: string | ArrayBuffer): void {
    if (data === 'ping') {
      try {
        socket.send('pong')
      } catch {
        this.closed(socket)
      }
    }
  }

  closed(socket: Socket): void {
    try {
      socket.close(1000, 'closed')
    } catch {
      // Already closed.
    }
  }
}

export async function handleExternalAgentRelayRequest<Socket extends ExternalAgentRelaySocket>(
  hub: ExternalAgentRelayHub<Socket>,
  request: Request,
  makePair: () => Readonly<{ client: WebSocket; server: Socket }>
): Promise<Response> {
  const { pathname } = new URL(request.url)
  if (request.method === 'GET' && pathname === '/connect') {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Upgrade Required', { status: 426, headers: { upgrade: 'websocket' } })
    }
    const pair = makePair()
    hub.connect(pair.server)
    return new Response(null, { status: 101, webSocket: pair.client } as ResponseInit)
  }
  if (request.method === 'POST' && pathname === '/nudge') {
    const nudged = hub.nudge()
    return Response.json({ nudged }, { status: 200, headers: { 'cache-control': 'no-store' } })
  }
  if (request.method === 'POST' && pathname === '/status') {
    const frame = await request.text()
    if (!frame || frame.length > 8192) return new Response('Invalid status frame', { status: 400 })
    const sent = hub.broadcast(frame)
    return Response.json({ sent }, { status: 200, headers: { 'cache-control': 'no-store' } })
  }
  if (request.method === 'POST' && pathname === '/revoke') {
    const closed = hub.revoke()
    return Response.json({ closed }, { status: 200, headers: { 'cache-control': 'no-store' } })
  }
  return new Response('Not Found', { status: 404 })
}

/** Pushes a sealed transient working-status frame to a link's connected desktop(s). Best-effort. */
export async function pushExternalAgentRelayStatus(
  namespace: ExternalAgentRelayNamespace | undefined,
  connectionId: string,
  frame: string
): Promise<void> {
  if (!namespace) return
  try {
    const stub = namespace.get(namespace.idFromName(connectionId) as never)
    await stub.fetch(
      new Request('https://external-agent-relay/status', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: frame,
      })
    )
  } catch {
    // Working status is transient; ignore delivery failures.
  }
}

/** Wakes a link's relay object after storing a reply or post. Best-effort: never throws. */
export async function nudgeExternalAgentRelay(
  namespace: ExternalAgentRelayNamespace | undefined,
  connectionId: string
): Promise<void> {
  if (!namespace) return
  try {
    const stub = namespace.get(namespace.idFromName(connectionId) as never)
    await stub.fetch(new Request('https://external-agent-relay/nudge', { method: 'POST' }))
  } catch {
    // Reply is already durably stored; the desktop's fallback poll or next reconnect collects it.
  }
}

/** Closes any open sockets on a revoked link's relay object. Best-effort: never throws. */
export async function revokeExternalAgentRelay(
  namespace: ExternalAgentRelayNamespace | undefined,
  connectionId: string
): Promise<void> {
  if (!namespace) return
  try {
    const stub = namespace.get(namespace.idFromName(connectionId) as never)
    await stub.fetch(new Request('https://external-agent-relay/revoke', { method: 'POST' }))
  } catch {
    // Best-effort cleanup.
  }
}
