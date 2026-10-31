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
 * sender keyring. Adea stamps the principal and the times; the session supplies a label, its signing
 * key, and the X25519 key the primary device wraps the workspace content key to, signed with the
 * signing key so the relay cannot swap it. The relay holds it until the primary device answers or
 * it expires, and nothing in it is secret.
 */
export type PiRelaySessionApproval = Readonly<{
  requestId: string
  principalId: string
  label: string
  signingPublicKey: string
  encryptionPublicKey: string
  encryptionKeySignature: string
  requestedAt: string
  expiresAt: string
}>

/** A raw Ed25519 public key, base64url without padding. */
const RAW_PUBLIC_KEY = /^[A-Za-z0-9_-]{43}$/
/** A raw Ed25519 signature, base64url without padding. */
const RAW_SIGNATURE = /^[A-Za-z0-9_-]{86}$/
const ENCRYPTION_KEY_CONTEXT = 'adea-relay-session-encryption-key-v1'

type PiRelaySessionApprovalRequest = Readonly<{
  label: string
  signingPublicKey: string
  encryptionPublicKey: string
  encryptionKeySignature: string
}>

/**
 * What a session signs with its signing key to vouch for its encryption key. The primary device
 * checks it against the signing key whose fingerprint its person compared.
 */
export function piRelayEncryptionKeySigningInput(
  signingPublicKey: string,
  encryptionPublicKey: string
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    `${ENCRYPTION_KEY_CONTEXT}\n${signingPublicKey}\n${encryptionPublicKey}`
  )
}
const REQUEST_ID = /^[0-9a-f]{32}$/
const USER_PRINCIPAL = /^user:[A-Za-z0-9_-]{1,128}$/

/** Parses what a session sends to ask for approval, or returns null. */
export function parsePiRelaySessionApprovalRequest(
  text: unknown
): PiRelaySessionApprovalRequest | null {
  const value = parseFrame(text)
  if (
    !value ||
    !exactKeys(value, [
      'label',
      'signingPublicKey',
      'encryptionPublicKey',
      'encryptionKeySignature',
    ]) ||
    typeof value.label !== 'string' ||
    value.label.trim().length < 1 ||
    value.label.length > 64 ||
    [...value.label].some((character) => character < ' ' || character === '\u007f') ||
    typeof value.signingPublicKey !== 'string' ||
    !RAW_PUBLIC_KEY.test(value.signingPublicKey) ||
    typeof value.encryptionPublicKey !== 'string' ||
    !RAW_PUBLIC_KEY.test(value.encryptionPublicKey) ||
    typeof value.encryptionKeySignature !== 'string' ||
    !RAW_SIGNATURE.test(value.encryptionKeySignature)
  )
    return null
  return {
    label: value.label.trim(),
    signingPublicKey: value.signingPublicKey,
    encryptionPublicKey: value.encryptionPublicKey,
    encryptionKeySignature: value.encryptionKeySignature,
  }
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
      'encryptionPublicKey',
      'encryptionKeySignature',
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
    JSON.stringify({
      label: value.label,
      signingPublicKey: value.signingPublicKey,
      encryptionPublicKey: value.encryptionPublicKey,
      encryptionKeySignature: value.encryptionKeySignature,
    })
  )
  if (!request || request.label !== value.label) return null
  return {
    requestId: value.requestId,
    principalId: value.principalId,
    ...request,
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

/** Content-key versions the relay keeps for each recipient, newest first. */
export const PI_RELAY_CONTENT_KEY_VERSIONS = 8

/** One wrap of a workspace content key version, as the relay routes it. */
export type PiRelayContentKeyWrap = Readonly<{
  recipientKeyId: string
  ckv: number
  wrap: Readonly<Record<string, unknown>>
}>

const SENDER_KEY_ID = /^(?:spk|dpk)_[a-f0-9]{32}$/

/**
 * Parses the wraps the primary device publishes, `{ wraps: [...] }`, reading only the routing
 * fields: the workspace, the key version and the recipient. Each wrap is HPKE-sealed to its
 * recipient and signed by the primary device, so the relay stores it as it came.
 */
export function parsePiRelayContentKeyWraps(
  text: unknown,
  workspaceId: string
): PiRelayContentKeyWrap[] | null {
  const value = parseFrame(text)
  if (!value || !exactKeys(value, ['wraps']) || !Array.isArray(value.wraps)) return null
  if (value.wraps.length < 1 || value.wraps.length > 256) return null
  const parsed: PiRelayContentKeyWrap[] = []
  for (const wrap of value.wraps) {
    if (
      !isRecord(wrap) ||
      wrap.wrapVersion !== 1 ||
      wrap.workspaceId !== workspaceId ||
      !Number.isSafeInteger(wrap.ckv) ||
      (wrap.ckv as number) < 1 ||
      typeof wrap.recipientKeyId !== 'string' ||
      !SENDER_KEY_ID.test(wrap.recipientKeyId)
    )
      return null
    parsed.push({ recipientKeyId: wrap.recipientKeyId, ckv: wrap.ckv as number, wrap })
  }
  return parsed
}

/** Whether a value names a sender key, as a recipient of content-key wraps. */
export function isPiRelaySenderKeyId(value: unknown): value is string {
  return typeof value === 'string' && SENDER_KEY_ID.test(value)
}
