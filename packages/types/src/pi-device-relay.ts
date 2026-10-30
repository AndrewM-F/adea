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
    value.body.length > PI_DEVICE_RELAY_MAX_BODY
  )
    return null
  return { type: 'response', id: value.id, status: value.status, body: value.body }
}

function parseFrame(text: unknown): Record<string, unknown> | null {
  if (typeof text !== 'string' || text.length > PI_DEVICE_RELAY_MAX_BODY + 16_384) return null
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}
