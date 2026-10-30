// The machine's end of the Pi device relay: one outbound WebSocket to Adea, over which Adea sends
// the Control Plane lead calls for this machine's workspace. Each request frame is forwarded to
// the loopback Pi host and its answer returned. Nothing listens on the network.
//
// End-to-end frames carry a sealed envelope from one of the user's approved sessions, or the
// primary device's signed sender keyring. The client hands each to the Pi host unchanged: it never
// decrypts an envelope or judges a keyring. The Pi host verifies both.
//
// The socket is opened with a connect assertion signed by the node key and lives only until that
// assertion expires, so the client opens the next socket before then; Adea replaces the old one.
// A dropped socket reconnects with capped backoff. The client enforces the relay's own surface
// (paths, headers, body bound) a second time, never logs a frame, and holds nothing after a frame
// is answered. The Pi host still verifies Adea's signed credential on every call.
import {
  PI_DEVICE_RELAY_AUDIENCE,
  PI_DEVICE_RELAY_CONNECT_PATH,
  PI_DEVICE_RELAY_HOST_ENVELOPES_PATH,
  PI_DEVICE_RELAY_HOST_KEYRING_PATH,
  PI_DEVICE_RELAY_MAX_BODY,
  PI_DEVICE_RELAY_MAX_ENVELOPE,
  PI_DEVICE_RELAY_TIMEOUT_MS,
  parsePiDeviceRelayFrame,
  type PiDeviceRelayFrame,
  type PiDeviceRelayRequest,
  type PiDeviceRelayResponse,
} from '../../../../../packages/types/src/pi-device-relay'
import { signPiDeviceAssertion } from './assertion'
import type { PiDeviceIdentity } from './identity'
import type { PiDevicePairing } from './pairing'

/** Connect assertions live four minutes; the next socket opens a minute before expiry. */
export const RELAY_ASSERTION_LIFETIME_MS = 240_000
export const RELAY_ROTATE_BEFORE_MS = 60_000
export const RELAY_MAX_IN_FLIGHT = 32
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const

/** The part of a WebSocket the client uses, so a test can stand in for the network. */
export type RelaySocket = {
  send(text: string): void
  close(code?: number): void
  addEventListener(type: 'open' | 'close', listener: () => void): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
}

export type RelayClientOptions = Readonly<{
  cloudOrigin: string
  pairing: PiDevicePairing
  identity: PiDeviceIdentity
  /** The loopback Pi host, e.g. `http://127.0.0.1:3210`. */
  hostOrigin: string
  now?: () => number
  fetchImpl?: typeof fetch
  open?: (url: string, headers: Record<string, string>) => RelaySocket
  setTimer?: (callback: () => void, ms: number) => unknown
  clearTimer?: (timer: unknown) => void
  /** Connection state only, never a frame. */
  onState?: (state: 'connected' | 'disconnected') => void
}>

function defaultOpen(url: string, headers: Record<string, string>): RelaySocket {
  // Bun's WebSocket client takes upgrade request headers.
  const Socket = WebSocket as unknown as new (
    url: string,
    options: { headers: Record<string, string> }
  ) => RelaySocket
  return new Socket(url, { headers })
}

export function relayConnectUrl(cloudOrigin: string, workspaceId: string): string {
  const url = new URL(PI_DEVICE_RELAY_CONNECT_PATH, cloudOrigin)
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:'
  url.search = new URLSearchParams({ workspaceId }).toString()
  return url.toString()
}

/** Answers one request frame from the loopback Pi host. Never throws. */
export async function answerRelayRequest(
  request: PiDeviceRelayRequest,
  hostOrigin: string,
  fetchImpl: typeof fetch = fetch
): Promise<PiDeviceRelayResponse> {
  const failed = (status: number): PiDeviceRelayResponse => ({
    type: 'response',
    id: request.id,
    status,
    body: '',
  })
  try {
    const response = await fetchImpl(new URL(request.path, hostOrigin), {
      method: 'POST',
      headers: { ...request.headers, 'content-type': 'application/json' },
      body: request.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(PI_DEVICE_RELAY_TIMEOUT_MS - 500),
    })
    const body = await response.text()
    if (body.length > PI_DEVICE_RELAY_MAX_BODY || response.status < 200 || response.status > 599)
      return failed(502)
    return { type: 'response', id: request.id, status: response.status, body }
  } catch {
    return failed(502)
  }
}

/** Answers one end-to-end frame from the loopback Pi host's relay routes. Never throws. */
export async function answerRelayEnvelope(
  frame: Exclude<PiDeviceRelayFrame, PiDeviceRelayRequest>,
  hostOrigin: string,
  fetchImpl: typeof fetch = fetch
): Promise<PiDeviceRelayResponse> {
  const failed: PiDeviceRelayResponse = { type: 'response', id: frame.id, status: 502, body: '' }
  try {
    const keyring = frame.type === 'keyring'
    const response = await fetchImpl(
      new URL(
        keyring ? PI_DEVICE_RELAY_HOST_KEYRING_PATH : PI_DEVICE_RELAY_HOST_ENVELOPES_PATH,
        hostOrigin
      ),
      {
        method: keyring ? 'PUT' : 'POST',
        headers: { 'content-type': 'application/json' },
        body: keyring ? frame.keyring : frame.envelope,
        redirect: 'manual',
        signal: AbortSignal.timeout(PI_DEVICE_RELAY_TIMEOUT_MS - 500),
      }
    )
    const body = await response.text()
    if (
      body.length > PI_DEVICE_RELAY_MAX_ENVELOPE ||
      response.status < 200 ||
      response.status > 599
    )
      return failed
    return { type: 'response', id: frame.id, status: response.status, body }
  } catch {
    return failed
  }
}

export function startPiDeviceRelay(options: RelayClientOptions): { stop(): void } {
  const now = options.now ?? Date.now
  const open = options.open ?? defaultOpen
  const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms))
  const clearTimer =
    options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>))
  const url = relayConnectUrl(options.cloudOrigin, options.pairing.controlPlaneWorkspaceId)
  let current: RelaySocket | undefined
  let timer: unknown
  let attempt = 0
  let inFlight = 0
  let stopped = false

  const schedule = (callback: () => void, ms: number) => {
    if (timer !== undefined) clearTimer(timer)
    timer = setTimer(() => {
      timer = undefined
      callback()
    }, ms)
  }

  const connect = () => {
    if (stopped) return
    let socket: RelaySocket
    try {
      const { token } = signPiDeviceAssertion({
        audience: PI_DEVICE_RELAY_AUDIENCE,
        keyId: options.pairing.keyId,
        issuer: options.pairing.assertionIssuer,
        controlPlaneWorkspaceId: options.pairing.controlPlaneWorkspaceId,
        signingKey: options.identity.signingKey,
        now: now(),
        lifetimeMs: RELAY_ASSERTION_LIFETIME_MS,
      })
      socket = open(url, { authorization: `Bearer ${token}` })
    } catch {
      retry()
      return
    }
    let opened = false
    socket.addEventListener('open', () => {
      opened = true
      if (stopped) return socket.close(1000)
      const previous = current
      current = socket
      attempt = 0
      previous?.close(1000)
      options.onState?.('connected')
      schedule(connect, RELAY_ASSERTION_LIFETIME_MS - RELAY_ROTATE_BEFORE_MS)
    })
    socket.addEventListener('message', (event) => {
      if (socket !== current) return
      const request = parsePiDeviceRelayFrame(event.data)
      if (!request) return
      if (inFlight >= RELAY_MAX_IN_FLIGHT) {
        socket.send(JSON.stringify({ type: 'response', id: request.id, status: 503, body: '' }))
        return
      }
      inFlight += 1
      void (
        request.type === 'request'
          ? answerRelayRequest(request, options.hostOrigin, options.fetchImpl)
          : answerRelayEnvelope(request, options.hostOrigin, options.fetchImpl)
      )
        .then((response) => {
          // A frame answered after its socket closed is dropped: Adea has already failed it.
          if (socket === current) socket.send(JSON.stringify(response))
        })
        .catch(() => undefined)
        .finally(() => {
          inFlight -= 1
        })
    })
    socket.addEventListener('close', () => {
      if (socket === current) {
        current = undefined
        options.onState?.('disconnected')
        retry()
      } else if (!opened) {
        // Refused before it opened (an expired node, a revoked key, no network): back off.
        retry()
      }
    })
  }

  const retry = () => {
    if (stopped) return
    const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]!
    attempt += 1
    schedule(connect, delay)
  }

  connect()
  return {
    stop() {
      stopped = true
      if (timer !== undefined) clearTimer(timer)
      current?.close(1000)
      current = undefined
    },
  }
}
