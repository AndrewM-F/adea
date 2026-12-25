// The machine's end of the Pi device relay: one outbound WebSocket to Adea. Nothing listens on the
// network.
//
// Each frame carries a sealed envelope from one of the user's approved sessions, or the sender
// keyring a manager device signed. The client hands each to the loopback Pi host unchanged and
// returns its answer: it never decrypts an envelope or judges a keyring. The Pi host verifies both.
// Before a command reaches the host, this machine's grant store may refuse it (`gate`): it reads
// only the envelope's public header.
//
// The socket is opened with a connect assertion signed by the node key and lives only until that
// assertion expires, so the client opens the next socket before then; Adea replaces the old one.
// A dropped socket reconnects with capped backoff, and so does one whose handshake neither opens
// nor fails within RELAY_CONNECT_TIMEOUT_MS. Adea fails every frame still pending on a socket it
// replaces, so an answer that arrives after the replacement is dropped. A keyring frame is a barrier: frames that
// arrive after it reach the host only once the host has answered it, so a command that follows a
// revocation is always checked against the keyring that carries the revocation. The client bounds each answer a second time,
// never logs a frame, and holds nothing after a frame is answered. While the host is not ready
// (its GET /ready does not answer 200) every frame is refused with 503 without reaching it.
import {
  PI_DEVICE_RELAY_AUDIENCE,
  PI_DEVICE_RELAY_CONNECT_PATH,
  PI_DEVICE_RELAY_HANDOVER_HEADER,
  PI_DEVICE_RELAY_HOST_ENVELOPES_PATH,
  PI_DEVICE_RELAY_HOST_KEYRING_PATH,
  PI_DEVICE_RELAY_MAX_ENVELOPE,
  PI_DEVICE_RELAY_TIMEOUT_MS,
  parsePiDeviceRelayFrame,
  type PiDeviceRelayFrame,
  type PiDeviceRelayResponse,
} from '../../../../../packages/types/src/pi-device-relay'
import {
  PEER_DEV_OCTY_RELAY_SCHEMA_VERSION,
  PEER_DEV_RELAY_SCHEMA_VERSION,
} from '../../../../../packages/types/src/peer-dev'
import { signPiDeviceAssertion } from './assertion'
import type { PiDeviceIdentity } from './identity'
import type { PiDevicePairing } from './pairing'
import type { RoamRelay } from './roam-relay'

/** Connect assertions live four minutes; the next socket opens a minute before expiry. */
export const RELAY_ASSERTION_LIFETIME_MS = 240_000
export const RELAY_ROTATE_BEFORE_MS = 60_000
/**
 * How often a machine that refused a frame because its host was not ready yet checks the host
 * again. Once it is ready the machine reconnects, so Adea hands it the keyring and the commands
 * kept for it again instead of holding them until the next assertion rotation.
 */
export const RELAY_HOST_READY_POLL_MS = 1_000
/** Adea closes a revoked machine's socket with this code (apps/web pi-device-relay.ts). */
export const RELAY_REVOKED_CLOSE_CODE = 4403
export const RELAY_MAX_IN_FLIGHT = 32
/** A handshake that has neither opened nor failed by then is abandoned and retried. */
export const RELAY_CONNECT_TIMEOUT_MS = 15_000
/** A gap between ticks (at most a minute apart) that means the machine slept. */
export const RELAY_SLEPT_MS = 90_000
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const

/** The part of a WebSocket the client uses, so a test can stand in for the network. */
export type RelaySocket = {
  send(text: string): void
  close(code?: number): void
  addEventListener(type: 'open', listener: () => void): void
  addEventListener(type: 'close', listener: (event?: { code?: number }) => void): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
}

export type RelayClientOptions = Readonly<{
  cloudOrigin: string
  pairing: PiDevicePairing
  identity: PiDeviceIdentity
  /** The loopback Pi host, e.g. `http://127.0.0.1:3210`. */
  hostOrigin: string
  /** Whether the loopback host is ready; frames reach it only while it is. */
  hostReady: () => boolean
  /** Asks for the host's readiness again after a frame it could not answer. */
  recheckHost?: () => void
  now?: () => number
  fetchImpl?: typeof fetch
  open?: (url: string, headers: Record<string, string>) => RelaySocket
  setTimer?: (callback: () => void, ms: number) => unknown
  clearTimer?: (timer: unknown) => void
  /** Connection state only, never a frame. */
  onState?: (state: 'connected' | 'disconnected') => void
  /**
   * Adea refused this machine's socket, or closed it because the machine was revoked: the caller
   * asks Adea about its pairing now instead of at its next periodic check.
   */
  onRefused?: () => void
  /**
   * This machine's own check of a command envelope before the host sees it (account-control-gate.ts):
   * a refusal is answered as is, with its code, and never reaches the host.
   */
  gate?: (envelope: string) => Promise<Readonly<{ status: number; code: string }> | undefined>
  /**
   * Dev work another of the person's machines asks of this app (adea#315), for an envelope whose
   * signed header names PEER_DEV_RELAY_SCHEMA_VERSION: it goes to this app's Dev Runtime, never to
   * the host, and is answered sealed (direct-dev.ts). The gate runs first; a view-only grant still
   * reaches it, since a view grant may read there. Without it such an envelope goes to the host,
   * which does not know the request.
   */
  peerDev?: (envelope: string) => Promise<Readonly<{ status: number; body: unknown }>>
  /**
   * The turns of signed-in groups that run in this computer's Pi Roam (roam-relay.ts). It answers an
   * envelope about one of them, and leaves every other one (`undefined`) to the Pi host.
   */
  roam?: RoamRelay
}>

/** A Dev request's schema version from an envelope's public header; undefined for anything else. */
function peerDevSchemaVersion(envelope: string): number | undefined {
  try {
    const header = JSON.parse(envelope) as Record<string, unknown> | null
    if (
      header === null ||
      typeof header !== 'object' ||
      header.direction !== 'command' ||
      header.payloadType !== 'device_request'
    )
      return undefined
    return header.payloadSchemaVersion === PEER_DEV_RELAY_SCHEMA_VERSION ||
      header.payloadSchemaVersion === PEER_DEV_OCTY_RELAY_SCHEMA_VERSION
      ? header.payloadSchemaVersion
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether an envelope is a Dev request for this app rather than a command for the Pi host. Only the
 * public header is read; its signature covers the field, and the handler checks it again.
 */
export function isPeerDevEnvelope(envelope: string): boolean {
  return peerDevSchemaVersion(envelope) !== undefined
}

/**
 * Whether an envelope is a Dev request from Octy (adea#313). The gate is not run for it: the
 * sending machine's grant says nothing of Octy's, which the handler checks (octy-gate.ts).
 */
export function isOctyDevEnvelope(envelope: string): boolean {
  return peerDevSchemaVersion(envelope) === PEER_DEV_OCTY_RELAY_SCHEMA_VERSION
}

/** Answers one Dev request frame from this app's Dev Runtime. Never throws. */
async function answerPeerDevEnvelope(
  frame: Extract<PiDeviceRelayFrame, { envelope: string }>,
  peerDev: NonNullable<RelayClientOptions['peerDev']>
): Promise<PiDeviceRelayResponse> {
  return answeredHere(
    frame,
    await peerDev(frame.envelope).catch(() => ({
      status: 503,
      body: { code: 'PEER_DEV_HOST_OFFLINE' },
    }))
  )
}

function answeredHere(
  frame: PiDeviceRelayFrame,
  answer: Readonly<{ status: number; body: unknown }>
): PiDeviceRelayResponse {
  const body = JSON.stringify(answer.body ?? null)
  if (body.length > PI_DEVICE_RELAY_MAX_ENVELOPE)
    return { type: 'response', id: frame.id, status: 502, body: '' }
  return { type: 'response', id: frame.id, status: answer.status, body }
}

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

/** Answers one end-to-end frame from the loopback Pi host's relay routes. Never throws. */
export async function answerRelayEnvelope(
  frame: PiDeviceRelayFrame,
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

export type PiDeviceRelay = {
  stop(): void
  /**
   * Called from a loop the app already runs. A long gap between two calls means the machine slept:
   * its socket may look open and carry nothing, so a new one takes over at once.
   */
  tick?(): void
}

export function startPiDeviceRelay(options: RelayClientOptions): PiDeviceRelay {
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
  // Frames each socket still owes an answer. A socket the next one took over from stays open until
  // it has answered them, so a rotation loses no command that was running.
  const owed = new Map<RelaySocket, number>()
  let stopped = false
  let hostWait: unknown
  let tickedAt = now()
  // Settles once every keyring frame received so far has been answered by the host.
  let keyringBarrier: Promise<unknown> = Promise.resolve()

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
      socket = open(url, {
        authorization: `Bearer ${token}`,
        ...(current ? { [PI_DEVICE_RELAY_HANDOVER_HEADER]: '1' } : {}),
      })
    } catch {
      retry()
      return
    }
    let opened = false
    let abandoned = false
    const handshake = setTimer(() => {
      if (opened || stopped) return
      abandoned = true
      socket.close(1000)
      retry()
    }, RELAY_CONNECT_TIMEOUT_MS)
    socket.addEventListener('open', () => {
      clearTimer(handshake)
      if (abandoned) return socket.close(1000)
      opened = true
      if (stopped) return socket.close(1000)
      const previous = current
      current = socket
      attempt = 0
      if (previous && !owed.has(previous)) previous.close(1000)
      options.onState?.('connected')
      schedule(connect, RELAY_ASSERTION_LIFETIME_MS - RELAY_ROTATE_BEFORE_MS)
    })
    socket.addEventListener('message', (event) => {
      if (socket !== current && !owed.has(socket)) return
      const frame = parsePiDeviceRelayFrame(event.data)
      if (!frame) return
      // A Dev request for this app does not wait for the Pi host.
      const peerDev =
        frame.type !== 'keyring' && options.peerDev && isPeerDevEnvelope(frame.envelope)
          ? options.peerDev
          : undefined
      if (inFlight >= RELAY_MAX_IN_FLIGHT || (!peerDev && !options.hostReady())) {
        socket.send(JSON.stringify({ type: 'response', id: frame.id, status: 503, body: '' }))
        // Adea keeps the commands for this machine while it refuses the keyring a new socket is
        // handed first, and hands them over on a new socket only: reconnect once the host is up.
        if (!options.hostReady()) waitForHost()
        return
      }
      inFlight += 1
      owed.set(socket, (owed.get(socket) ?? 0) + 1)
      const answering = keyringBarrier.then(async () => {
        if (
          frame.type !== 'keyring' &&
          options.gate &&
          !(peerDev && isOctyDevEnvelope(frame.envelope))
        ) {
          const refused = await options.gate(frame.envelope).catch(() => ({
            status: 503,
            code: 'CONTROL_GRANTS_UNAVAILABLE',
          }))
          if (refused && !(peerDev && refused.code === 'CONTROL_GRANT_VIEW_ONLY'))
            return {
              type: 'response' as const,
              id: frame.id,
              status: refused.status,
              body: JSON.stringify({ code: refused.code }),
              gated: true as const,
            }
        }
        if (peerDev && frame.type !== 'keyring')
          return { ...(await answerPeerDevEnvelope(frame, peerDev)), gated: true as const }
        if (options.roam && frame.type !== 'keyring') {
          // One that failed here may have started its turn, so it never goes to the host as well.
          const answer = await options.roam.answer(frame.envelope).catch(() => ({
            status: 503,
            body: { code: 'RELAY_UNAVAILABLE' },
          }))
          if (answer) return { ...answeredHere(frame, answer), gated: true as const }
        }
        const answer = await answerRelayEnvelope(frame, options.hostOrigin, options.fetchImpl)
        if (frame.type === 'keyring' && answer.status < 300) options.roam?.keyring(frame.keyring)
        return answer
      })
      if (frame.type === 'keyring') keyringBarrier = answering.catch(() => undefined)
      void answering
        .then((answer) => {
          const { gated, ...response } = { gated: false, ...answer }
          // A refusal of this machine's own grant store says nothing of the host.
          if (response.status >= 500 && !gated) options.recheckHost?.()
          // A frame answered after its socket closed is dropped: Adea has already failed it.
          if (owed.has(socket)) socket.send(JSON.stringify(response))
        })
        .catch(() => undefined)
        .finally(() => {
          inFlight -= 1
          const left = owed.get(socket)
          if (left === undefined) return
          if (left > 1) return void owed.set(socket, left - 1)
          owed.delete(socket)
          if (socket !== current) socket.close(1000)
        })
    })
    socket.addEventListener('close', (event) => {
      clearTimer(handshake)
      owed.delete(socket)
      if (abandoned) return
      if (socket === current) {
        current = undefined
        options.onState?.('disconnected')
        if (event?.code === RELAY_REVOKED_CLOSE_CODE) options.onRefused?.()
        retry()
      } else if (!opened) {
        // Refused before it opened (an expired node, a revoked key, no network): back off.
        options.onRefused?.()
        retry()
      }
    })
  }

  const waitForHost = () => {
    if (hostWait !== undefined || stopped) return
    const check = () => {
      hostWait = undefined
      if (stopped) return
      if (options.hostReady()) connect()
      else hostWait = setTimer(check, RELAY_HOST_READY_POLL_MS)
    }
    hostWait = setTimer(check, RELAY_HOST_READY_POLL_MS)
  }

  const retry = () => {
    if (stopped) return
    const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]!
    attempt += 1
    schedule(connect, delay)
  }

  connect()
  return {
    tick() {
      const gap = now() - tickedAt
      tickedAt = now()
      if (gap < RELAY_SLEPT_MS || stopped) return
      attempt = 0
      schedule(connect, 0)
    },
    stop() {
      stopped = true
      if (timer !== undefined) clearTimer(timer)
      if (hostWait !== undefined) clearTimer(hostWait)
      current?.close(1000)
      for (const socket of owed.keys()) if (socket !== current) socket.close(1000)
      current = undefined
      owed.clear()
    },
  }
}
