import { DurableObject } from 'cloudflare:workers'

import { handleRelayObjectRequestEffect, PiDeviceRelayHub } from '../server/pi-device-relay'
import { runEffectPromise } from '../server/effect/promise-boundary'

/**
 * One per Control Plane workspace: the hibernatable socket of the machine serving that workspace's
 * Pi turns, and the requests waiting on it. Beyond the socket's node and expiry it stores only the
 * primary device's newest signed sender keyring (public keys), and it never logs a frame.
 */
export class PiDeviceRelay extends DurableObject {
  readonly #hub = new PiDeviceRelayHub(this.ctx)

  override fetch(request: Request): Promise<Response> {
    return runEffectPromise(
      handleRelayObjectRequestEffect(this.#hub, request, () => {
        const pair = new WebSocketPair()
        return { client: pair[0], server: pair[1] }
      }),
      request.signal
    )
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
