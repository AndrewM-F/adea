import {
  parsePiDeviceRelayFrame,
  parsePiDeviceRelayRequest,
  parsePiDeviceRelayResponse,
  PI_DEVICE_RELAY_HEADERS,
  PI_DEVICE_RELAY_MAX_BODY,
  PI_DEVICE_RELAY_PATHS,
  PI_DEVICE_RELAY_TIMEOUT_MS,
  type PiDeviceRelayFrame,
  type PiDeviceRelayPath,
  type PiDeviceRelayRequest,
} from '@adea-ai/types/pi-device-relay'

/**
 * The Pi device relay's routing core (see `@adea-ai/types/pi-device-relay`). One relay object per
 * Control Plane workspace holds the socket of the machine that serves that workspace's Pi turns.
 * It forwards one request frame at a time per id and resolves it with the machine's response frame.
 * Nothing here stores or logs a frame: frames live only in memory until answered.
 */

/** The parts of a hibernatable WebSocket the relay uses. */
export interface RelaySocket {
  send(message: string): void
  close(code?: number, reason?: string): void
  serializeAttachment(value: unknown): void
  deserializeAttachment(): unknown
}

/** The parts of a Durable Object's state the relay uses. */
export interface RelayState<Socket extends RelaySocket = RelaySocket> {
  getWebSockets(): Socket[]
  acceptWebSocket(socket: Socket, tags?: string[]): void
  /**
   * Holds only the newest sender keyring the primary device published: public keys and their
   * approvals, signed by that device. A machine that connects later receives it then.
   */
  storage?: {
    get(key: string): Promise<unknown>
    put(key: string, value: unknown): Promise<void>
  }
}

const KEYRING_KEY = 'sender-keyring'

/** Close code sent to a machine whose socket was replaced or whose authority expired. */
export const RELAY_REPLACED_CLOSE_CODE = 4000

export class PiDeviceRelayHub<Socket extends RelaySocket = RelaySocket> {
  readonly #pending = new Map<
    string,
    { socket: Socket; settle: (frame: { status: number; body: string } | null) => void }
  >()

  constructor(
    readonly state: RelayState<Socket>,
    readonly timeoutMs: number = PI_DEVICE_RELAY_TIMEOUT_MS,
    readonly now: () => number = Date.now
  ) {}

  /**
   * Accepts a machine's socket until its connect assertion expires. One machine serves a workspace,
   * and a newer connection replaces it. The machine reconnects with a fresh assertion before then,
   * so revoking the node or rotating its key ends its relay within one assertion lifetime.
   */
  connect(socket: Socket, runtimeNodeRefId: string, expiresAt: number): void {
    for (const previous of this.state.getWebSockets()) this.#close(previous, 'replaced')
    socket.serializeAttachment({ runtimeNodeRefId, expiresAt })
    this.state.acceptWebSocket(socket, [runtimeNodeRefId])
  }

  /** Hands a newly connected machine the newest keyring, without waiting for its answer. */
  async sendStoredKeyring(socket: Socket): Promise<void> {
    const keyring = await this.state.storage?.get(KEYRING_KEY)
    if (typeof keyring !== 'string') return
    try {
      socket.send(JSON.stringify({ type: 'keyring', id: frameId(), keyring }))
    } catch {
      // The socket closed; the next connection receives it.
    }
  }

  /**
   * Keeps the newest keyring and hands it to the connected machine. Returns the machine's answer,
   * or undefined when no machine is connected (it receives the keyring when it connects). The
   * machine verifies the primary device's signature; the relay never decides what a keyring says.
   */
  async publishKeyring(
    keyring: string,
    revision: number
  ): Promise<{ status: number; body: string } | null | undefined> {
    const stored = await this.state.storage?.get(KEYRING_KEY)
    if (typeof stored !== 'string' || keyringRevision(stored) <= revision)
      await this.state.storage?.put(KEYRING_KEY, keyring)
    return this.forward({ type: 'keyring', id: frameId(), keyring })
  }

  /** The machine connected now, as its Control Plane runtime node reference. */
  connectedDevice(): string | undefined {
    const socket = this.current()
    const attachment = socket?.deserializeAttachment() as { runtimeNodeRefId?: unknown } | null
    return typeof attachment?.runtimeNodeRefId === 'string'
      ? attachment.runtimeNodeRefId
      : undefined
  }

  /** The socket that serves this workspace now, closing any whose authority has expired. */
  current(): Socket | undefined {
    let live: Socket | undefined
    for (const socket of this.state.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as { expiresAt?: unknown } | null
      const expiresAt = attachment?.expiresAt
      if (typeof expiresAt !== 'number' || !(this.now() < expiresAt)) this.#close(socket, 'expired')
      else live = socket
    }
    return live
  }

  /**
   * Sends one request to the connected machine. Returns undefined when no machine is connected, so
   * the request was never delivered, and null when it was sent but no valid answer came back.
   */
  async forward(
    request: PiDeviceRelayFrame
  ): Promise<{ status: number; body: string } | null | undefined> {
    const socket = this.current()
    if (!socket) return undefined
    if (this.#pending.has(request.id)) return null
    return new Promise((resolve) => {
      const timer = setTimeout(() => settle(null), this.timeoutMs)
      const settle = (frame: { status: number; body: string } | null) => {
        clearTimeout(timer)
        if (this.#pending.get(request.id)?.socket === socket) this.#pending.delete(request.id)
        resolve(frame)
      }
      this.#pending.set(request.id, { socket, settle })
      try {
        socket.send(JSON.stringify(request))
      } catch {
        settle(null)
      }
    })
  }

  /** A frame from a machine. Only a well-formed answer to a request sent on that socket counts. */
  message(socket: Socket, message: unknown): void {
    const frame = parsePiDeviceRelayResponse(message)
    const pending = frame ? this.#pending.get(frame.id) : undefined
    if (!frame || !pending || pending.socket !== socket) return
    pending.settle({ status: frame.status, body: frame.body })
  }

  /** A machine's socket closed or failed: its unanswered requests fail now. */
  closed(socket: Socket): void {
    this.#drop(socket)
  }

  #close(socket: Socket, reason: string): void {
    this.#drop(socket)
    try {
      socket.close(RELAY_REPLACED_CLOSE_CODE, reason)
    } catch {
      // Already closed.
    }
  }

  #drop(socket: Socket): void {
    for (const pending of this.#pending.values())
      if (pending.socket === socket) pending.settle(null)
  }
}

/** The relay was never handed the request: no machine serves this workspace right now. */
export class PiDeviceOffline extends Error {
  constructor() {
    super('PI_DEVICE_OFFLINE')
    this.name = 'PiDeviceOffline'
  }
}

/** The parts of a Durable Object namespace the worker uses. */
export interface RelayNamespace {
  idFromName(name: string): unknown
  get(id: never): { fetch(request: Request): Promise<Response> }
}

const RELAY_ORIGIN = 'https://pi-device-relay.invalid'

/** The relay object for one workspace. */
export function relayStub(namespace: RelayNamespace, workspaceId: string) {
  return namespace.get(namespace.idFromName(workspaceId) as never)
}

/**
 * A `fetch` for the Control Plane SDK that carries each call to the workspace's machine. It throws
 * `PiDeviceOffline` only when nothing was delivered; any other failure is an ordinary error.
 */
export function piDeviceRelayFetch(namespace: RelayNamespace, workspaceId: string): typeof fetch {
  const relayFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
    const path = url.pathname as PiDeviceRelayPath
    if (method !== 'POST' || url.search || !PI_DEVICE_RELAY_PATHS.includes(path))
      throw new Error('PI_DEVICE_RELAY_REQUEST_REFUSED')
    const source = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}))
    const headers: Record<string, string> = {}
    for (const name of PI_DEVICE_RELAY_HEADERS) {
      const value = source.get(name)
      if (value !== null) headers[name] = value
    }
    const body = typeof init?.body === 'string' ? init.body : ''
    if (body.length > PI_DEVICE_RELAY_MAX_BODY) throw new Error('PI_DEVICE_RELAY_REQUEST_REFUSED')
    const frame: PiDeviceRelayRequest = {
      type: 'request',
      id: crypto.randomUUID().replaceAll('-', ''),
      path,
      headers,
      body,
    }
    const response = await relayStub(namespace, workspaceId).fetch(
      new Request(`${RELAY_ORIGIN}/forward`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(frame),
        ...(init?.signal ? { signal: init.signal } : {}),
      })
    )
    if (response.status === 409) throw new PiDeviceOffline()
    if (response.status !== 200) throw new Error('PI_DEVICE_RELAY_UNAVAILABLE')
    const answer = parsePiDeviceRelayResponse(await response.text())
    if (!answer || answer.id !== frame.id) throw new Error('PI_DEVICE_RELAY_UNAVAILABLE')
    return new Response(answer.body, {
      status: answer.status,
      headers: { 'content-type': 'application/json' },
    })
  }
  return relayFetch as typeof fetch
}

/** The base URL the SDK addresses when calls go through the relay; it is never resolved. */
export const PI_DEVICE_RELAY_BASE_URL = `${RELAY_ORIGIN}/`

/**
 * The relay object's HTTP surface. `/connect` accepts a machine's socket (the worker has already
 * verified the machine); `/forward` sends one request frame and answers with the response frame,
 * or 409 when no machine is connected and nothing was sent.
 */
export async function handleRelayObjectRequest<Socket extends RelaySocket>(
  hub: PiDeviceRelayHub<Socket>,
  request: Request,
  accept: () => { client: unknown; server: Socket }
): Promise<Response> {
  const url = new URL(request.url)
  if (url.pathname === '/connect') {
    const runtimeNodeRefId = request.headers.get('x-pi-relay-node') ?? ''
    const expiresAt = Date.parse(request.headers.get('x-pi-relay-expires') ?? '')
    if (
      request.headers.get('upgrade')?.toLowerCase() !== 'websocket' ||
      !/^rnr_[0-9A-HJKMNP-TV-Z]{26}$/.test(runtimeNodeRefId) ||
      !(hub.now() < expiresAt)
    )
      return new Response(null, { status: 400 })
    const { client, server } = accept()
    hub.connect(server, runtimeNodeRefId, expiresAt)
    await hub.sendStoredKeyring(server)
    return new Response(null, { status: 101, webSocket: client } as ResponseInit)
  }
  if (url.pathname === '/envelope' && request.method === 'POST') {
    const frame = parsePiDeviceRelayFrame(await request.text())
    const device = request.headers.get('x-pi-relay-device')
    if (!frame || frame.type !== 'envelope' || !device) return new Response(null, { status: 400 })
    // An envelope for another machine is never handed to this one.
    if (hub.connectedDevice() !== device) return new Response(null, { status: 409 })
    return answered(frame.id, await hub.forward(frame))
  }
  if (url.pathname === '/keyring' && request.method === 'POST') {
    const frame = parsePiDeviceRelayFrame(await request.text())
    const revision = frame?.type === 'keyring' ? keyringRevision(frame.keyring) : 0
    if (!frame || frame.type !== 'keyring' || revision < 1)
      return new Response(null, { status: 400 })
    return answered(frame.id, await hub.publishKeyring(frame.keyring, revision))
  }
  if (url.pathname === '/forward' && request.method === 'POST') {
    const frame = parsePiDeviceRelayRequest(await request.text())
    if (!frame) return new Response(null, { status: 400 })
    return answered(frame.id, await hub.forward(frame))
  }
  return new Response(null, { status: 404 })
}

function answered(id: string, answer: { status: number; body: string } | null | undefined) {
  if (answer === undefined) return new Response(null, { status: 409 })
  if (answer === null) return new Response(null, { status: 502 })
  return new Response(JSON.stringify({ type: 'response', id, ...answer }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function frameId(): string {
  return crypto.randomUUID().replaceAll('-', '')
}

/** A keyring's revision, read for ordering only; 0 when the text is not a keyring. */
export function keyringRevision(text: string): number {
  try {
    const value: unknown = JSON.parse(text)
    const revision =
      value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as { revision?: unknown }).revision
        : undefined
    return typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 0
      ? revision
      : 0
  } catch {
    return 0
  }
}

/** Sends one frame to the workspace's relay object and returns the machine's answer. */
async function relayFrame(
  namespace: RelayNamespace,
  workspaceId: string,
  path: '/envelope' | '/keyring',
  frame: PiDeviceRelayFrame,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: string } | undefined> {
  const response = await relayStub(namespace, workspaceId).fetch(
    new Request(`${RELAY_ORIGIN}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(frame),
    })
  )
  if (response.status === 409) return undefined
  if (response.status !== 200) throw new Error('PI_DEVICE_RELAY_UNAVAILABLE')
  const answer = parsePiDeviceRelayResponse(await response.text())
  if (!answer || answer.id !== frame.id) throw new Error('PI_DEVICE_RELAY_UNAVAILABLE')
  return { status: answer.status, body: answer.body }
}

/**
 * Hands one sealed envelope to the machine it names and returns that machine's answer: the sealed
 * result, or the Pi host's rejection code. Undefined means that machine is not connected, so the
 * envelope was not delivered.
 */
export function relayEnvelope(
  namespace: RelayNamespace,
  workspaceId: string,
  targetDeviceId: string,
  envelope: string
) {
  return relayFrame(
    namespace,
    workspaceId,
    '/envelope',
    { type: 'envelope', id: frameId(), envelope },
    { 'x-pi-relay-device': targetDeviceId }
  )
}

/**
 * Keeps the primary device's newest signed keyring for the workspace and hands it to the connected
 * machine. Undefined means no machine is connected now; it receives the keyring when it connects.
 */
export function publishRelayKeyring(
  namespace: RelayNamespace,
  workspaceId: string,
  keyring: string
) {
  return relayFrame(namespace, workspaceId, '/keyring', {
    type: 'keyring',
    id: frameId(),
    keyring,
  })
}
