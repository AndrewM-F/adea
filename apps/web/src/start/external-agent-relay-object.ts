import { DurableObject } from 'cloudflare:workers'

import {
  ExternalAgentRelayHub,
  handleExternalAgentRelayRequest,
} from '../server/external-agent-relay'

/**
 * One per external agent connection: holds the owner's hibernatable desktop WebSocket(s) and sends
 * content-free `replies_waiting` nudges when a new sealed reply or link post is stored.
 */
export class ExternalAgentRelay extends DurableObject {
  readonly #hub = new ExternalAgentRelayHub(this.ctx)

  constructor(ctx: DurableObjectState, env: CloudflareEnv) {
    super(ctx, env)
    // Answer keepalive pings at the edge without waking this Durable Object from hibernation.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
  }

  override fetch(request: Request): Promise<Response> {
    return handleExternalAgentRelayRequest(this.#hub, request, () => {
      const pair = new WebSocketPair()
      return { client: pair[0], server: pair[1] }
    })
  }

  override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    this.#hub.message(socket, message)
  }

  override webSocketClose(socket: WebSocket): void {
    this.#hub.closed(socket)
  }

  override webSocketError(socket: WebSocket): void {
    this.#hub.closed(socket)
  }
}
