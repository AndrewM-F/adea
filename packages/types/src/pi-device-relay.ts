/**
 * The Pi device relay: how Adea's server reaches the Pi host running on a user's machine.
 *
 * The machine dials out to Adea over one WebSocket, so nothing on the user's network is exposed.
 * Adea sends each Control Plane lead call down that socket as a request frame, and the machine
 * forwards it to its loopback Pi host and returns the response frame. The relay only routes: it
 * keeps no copy of a frame, and neither side logs a frame's body or authorization.
 *
 * Both ends enforce the same narrow surface. Only these POST paths cross, only these request
 * headers cross, and every body is bounded. The Pi host still verifies Adea's own signed Control
 * Plane credential on each call, so the relay adds reach, never authority.
 */

/** Audience of the machine's connect assertion, signed with its runtime node signing key. */
export const PI_DEVICE_RELAY_AUDIENCE = 'adea-pi-relay'

/** The worker route a machine opens its relay socket on. */
export const PI_DEVICE_RELAY_CONNECT_PATH = '/api/v1/pi-relay/connect'

/**
 * End-to-end relay (device relay v2). A browser, phone or another of the user's devices seals each
 * command to the target machine's own key and signs it; the machine verifies, opens and answers it
 * with a result only the sender can open. Adea forwards the envelope text and the primary device's
 * signed sender keyring unchanged and reads only the routing fields: it cannot read, forge, replay
 * or redirect a command. The Pi host serves both at these loopback paths.
 */
export const PI_DEVICE_RELAY_HOST_ENVELOPES_PATH = '/v1/relay/envelopes'
export const PI_DEVICE_RELAY_HOST_KEYRING_PATH = '/v1/relay/keyring'

/** Largest envelope or keyring text a frame carries: a 1 MiB sealed payload in base64url, plus header. */
export const PI_DEVICE_RELAY_MAX_ENVELOPE = 1_441_792

/**
 * The Control Plane SDK paths a relayed request may name: the lead calls, and the machine's model
 * connections and defaults, which carry references only. Credential calls never cross: keys are
 * entered on the machine itself. Nothing else crosses.
 */
export const PI_DEVICE_RELAY_PATHS = Object.freeze([
  '/v3/pi-durable/lead-dispatches/prepare',
  '/v3/pi-durable/lead-dispatches/lookup',
  '/v3/pi-durable/lead-dispatches/dispatch',
  '/v3/pi-durable/lead-dispatches/status',
  '/v3/pi-durable/lead-dispatches/progress',
  '/v3/pi-durable/lead-dispatches/cancel',
  '/v3/pi-durable/lead-dispatches/children',
  '/v3/pi-durable/lead-dispatches/child-target',
  '/v1/pi-durable/lead-publication/current',
  '/v1/pi-durable/child-publication/current',
  '/v1/model-connections/selection/funding/get',
  '/v1/model-connections/create',
  '/v1/model-connections/revoke',
  '/v1/model-connections/list',
  '/v1/model-connections/defaults/get',
  '/v1/model-connections/defaults/set',
  '/v1/model-connections/selection/resolve',
] as const)

export type PiDeviceRelayPath = (typeof PI_DEVICE_RELAY_PATHS)[number]

/** The request headers that cross, lower-cased. The SDK sets exactly these. */
export const PI_DEVICE_RELAY_HEADERS = Object.freeze([
  'authorization',
  'x-correlation-id',
  'x-request-id',
] as const)

/** Largest request or response body a frame carries, in UTF-16 code units of the JSON text. */
export const PI_DEVICE_RELAY_MAX_BODY = 1_048_576

/** How long Adea waits for the machine to answer one request. */
export const PI_DEVICE_RELAY_TIMEOUT_MS = 10_000

export type PiDeviceRelayRequest = Readonly<{
  type: 'request'
  id: string
  path: PiDeviceRelayPath
  headers: Readonly<Partial<Record<(typeof PI_DEVICE_RELAY_HEADERS)[number], string>>>
  body: string
}>

/** An opaque sealed command for the machine's Pi host. */
export type PiDeviceRelayEnvelopeFrame = Readonly<{
  type: 'envelope'
  id: string
  envelope: string
}>

/** The primary device's newest signed sender keyring, for the machine's Pi host to verify. */
export type PiDeviceRelayKeyringFrame = Readonly<{ type: 'keyring'; id: string; keyring: string }>

export type PiDeviceRelayFrame =
  | PiDeviceRelayRequest
  | PiDeviceRelayEnvelopeFrame
  | PiDeviceRelayKeyringFrame

export type PiDeviceRelayResponse = Readonly<{
  type: 'response'
  id: string
  status: number
  body: string
}>

const ID = /^[A-Za-z0-9_-]{16,64}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value)
  return actual.length === keys.length && actual.every((key) => keys.includes(key))
}

/** Parses a request frame, or returns null for anything outside the relay's surface. */
export function parsePiDeviceRelayRequest(text: unknown): PiDeviceRelayRequest | null {
  const value = parseFrame(text)
  if (
    !value ||
    !exactKeys(value, ['type', 'id', 'path', 'headers', 'body']) ||
    value.type !== 'request' ||
    typeof value.id !== 'string' ||
    !ID.test(value.id) ||
    typeof value.path !== 'string' ||
    !(PI_DEVICE_RELAY_PATHS as readonly string[]).includes(value.path) ||
    !isRecord(value.headers) ||
    typeof value.body !== 'string' ||
    value.body.length > PI_DEVICE_RELAY_MAX_BODY
  )
    return null
  const headers: Record<string, string> = {}
  for (const [name, header] of Object.entries(value.headers)) {
    if (
      !(PI_DEVICE_RELAY_HEADERS as readonly string[]).includes(name) ||
      typeof header !== 'string' ||
      header.length > 8_192 ||
      /[\r\n]/.test(header)
    )
      return null
    headers[name] = header
  }
  return {
    type: 'request',
    id: value.id,
    path: value.path as PiDeviceRelayPath,
    headers,
    body: value.body,
  }
}

/** Parses any frame Adea sends a machine, or returns null for anything outside the surface. */
export function parsePiDeviceRelayFrame(text: unknown): PiDeviceRelayFrame | null {
  const value = parseFrame(text)
  if (!value) return null
  if (value.type === 'request') return parsePiDeviceRelayRequest(text)
  const field = value.type === 'envelope' ? 'envelope' : value.type === 'keyring' ? 'keyring' : null
  if (
    !field ||
    !exactKeys(value, ['type', 'id', field]) ||
    typeof value.id !== 'string' ||
    !ID.test(value.id) ||
    typeof value[field] !== 'string' ||
    value[field].length > PI_DEVICE_RELAY_MAX_ENVELOPE
  )
    return null
  return field === 'envelope'
    ? { type: 'envelope', id: value.id, envelope: value[field] }
    : { type: 'keyring', id: value.id, keyring: value[field] }
}

/** Parses a response frame, or returns null for anything outside the relay's surface. */
export function parsePiDeviceRelayResponse(text: unknown): PiDeviceRelayResponse | null {
  const value = parseFrame(text)
  if (
    !value ||
    !exactKeys(value, ['type', 'id', 'status', 'body']) ||
    value.type !== 'response' ||
    typeof value.id !== 'string' ||
    !ID.test(value.id) ||
    typeof value.status !== 'number' ||
    !Number.isInteger(value.status) ||
    value.status < 200 ||
    value.status > 599 ||
    typeof value.body !== 'string' ||
    value.body.length > PI_DEVICE_RELAY_MAX_ENVELOPE
  )
    return null
  return { type: 'response', id: value.id, status: value.status, body: value.body }
}

function parseFrame(text: unknown): Record<string, unknown> | null {
  if (typeof text !== 'string' || text.length > PI_DEVICE_RELAY_MAX_ENVELOPE + 16_384) return null
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

/** How long a session's approval request waits for the primary device. */
export const PI_RELAY_SESSION_APPROVAL_TTL_MS = 10 * 60_000

/** Approval requests the relay holds for one workspace at a time. */
export const PI_RELAY_SESSION_APPROVAL_LIMIT = 16

/**
 * A signed-in session asking the workspace's primary device to add its relay signing key to the
 * sender keyring. Adea stamps the principal and the times; the session supplies only a label and
 * its public key. The relay holds it until the primary device answers or it expires, and nothing
 * in it is secret.
 */
export type PiRelaySessionApproval = Readonly<{
  requestId: string
  principalId: string
  label: string
  signingPublicKey: string
  requestedAt: string
  expiresAt: string
}>

/** A raw Ed25519 public key, base64url without padding. */
const RAW_PUBLIC_KEY = /^[A-Za-z0-9_-]{43}$/
const REQUEST_ID = /^[0-9a-f]{32}$/
const USER_PRINCIPAL = /^user:[A-Za-z0-9_-]{1,128}$/

/** Parses what a session sends to ask for approval, or returns null. */
export function parsePiRelaySessionApprovalRequest(
  text: unknown
): Readonly<{ label: string; signingPublicKey: string }> | null {
  const value = parseFrame(text)
  if (
    !value ||
    !exactKeys(value, ['label', 'signingPublicKey']) ||
    typeof value.label !== 'string' ||
    value.label.trim().length < 1 ||
    value.label.length > 64 ||
    [...value.label].some((character) => character < ' ' || character === '\u007f') ||
    typeof value.signingPublicKey !== 'string' ||
    !RAW_PUBLIC_KEY.test(value.signingPublicKey)
  )
    return null
  return { label: value.label.trim(), signingPublicKey: value.signingPublicKey }
}

/** Parses one stored approval request, or returns null. */
export function parsePiRelaySessionApproval(value: unknown): PiRelaySessionApproval | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'requestId',
      'principalId',
      'label',
      'signingPublicKey',
      'requestedAt',
      'expiresAt',
    ]) ||
    typeof value.requestId !== 'string' ||
    !REQUEST_ID.test(value.requestId) ||
    typeof value.principalId !== 'string' ||
    !USER_PRINCIPAL.test(value.principalId) ||
    typeof value.requestedAt !== 'string' ||
    !Number.isFinite(Date.parse(value.requestedAt)) ||
    typeof value.expiresAt !== 'string' ||
    !Number.isFinite(Date.parse(value.expiresAt))
  )
    return null
  const request = parsePiRelaySessionApprovalRequest(
    JSON.stringify({ label: value.label, signingPublicKey: value.signingPublicKey })
  )
  if (!request || request.label !== value.label) return null
  return {
    requestId: value.requestId,
    principalId: value.principalId,
    label: request.label,
    signingPublicKey: request.signingPublicKey,
    requestedAt: value.requestedAt,
    expiresAt: value.expiresAt,
  }
}

const FINGERPRINT_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/**
 * The fingerprint a person compares between the session and the primary device before approving:
 * 80 bits of the key's SHA-256, as four groups of four Crockford base32 characters. Adea sees the
 * key, so the fingerprint is long enough that it cannot find another key that shows the same one.
 */
export async function piRelayKeyFingerprint(signingPublicKey: string): Promise<string> {
  if (!RAW_PUBLIC_KEY.test(signingPublicKey)) throw new Error('PI_RELAY_KEY_INVALID')
  const raw = Uint8Array.from(
    atob(signingPublicKey.replaceAll('-', '+').replaceAll('_', '/') + '='),
    (character) => character.charCodeAt(0)
  )
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', raw))
  let bits = 0
  let buffer = 0
  let text = ''
  for (const byte of digest.subarray(0, 10)) {
    buffer = ((buffer << 8) | byte) & 0xffff
    bits += 8
    while (bits >= 5) {
      bits -= 5
      text += FINGERPRINT_ALPHABET[(buffer >> bits) & 31]
    }
  }
  return text.match(/.{4}/g)!.join('-')
}
