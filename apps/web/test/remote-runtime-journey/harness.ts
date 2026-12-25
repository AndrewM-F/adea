// A reproducible, in-process composition of the desktop-to-remote-runtime journey (#475).
//
// Every part that ships is the real code: the browser or phone session that seals each command
// (`createRelaySession`, `createRelayDeviceCall`, `createRelayQueuedDeviceCall`), machine choice
// (`relayMachines`, `chooseRelayMachine`), the workspace relay object (`PiDeviceRelayHub` behind
// `handleRelayObjectRequest`), and each machine's outbound relay client (`startPiDeviceRelay`).
//
// Three parts are fixtures, each kept as thin as the real one allows:
// - `MachineEndpoint` mirrors the Control Plane pi-host relay endpoint
//   (`apps/local-control-plane/src/pi-host/relay-endpoint.ts` and `device-relay.ts`): it opens
//   envelopes with the published protocol package, keeps a replay store that survives a restart
//   (SQLite there) and a result cache that does not, and replaces its keyring only with a newer one
//   the pinned primary device signed. Behind it, a fixture Octy records every run.
// - `worker` stands in for the Adea worker routes in `pi-device-relay-routes.ts`: it checks only
//   what they check (the node is paired, the envelope names this workspace and this machine) and
//   maps the relay object's answers the same way. Sign-in and Postgres are not modelled.
// - The network: an in-memory socket pair per connection that can drop, and a refusal to connect
//   while a machine is offline or its node was revoked.
//
// One clock drives everything. Timers the relay client schedules (reconnect backoff, assertion
// rotation) fire only when a test advances the clock, so each run is the same run.
import { PI_DEVICE_RELAY_HANDOVER_HEADER } from '@adea-ai/types/pi-device-relay'
import {
  generateRelayEncryptionKeyPair,
  generateRelaySigningKeyPair,
  InMemoryRelayReplayStore,
  openAuthenticatedRelayCommand,
  sealAuthenticatedRelayResult,
  signAuthorizedSenderKeyring,
  verifyAuthorizedSenderKeyring,
  AuthenticatedRelayError,
  DeviceRelayRequestSchema,
  type AuthorizedSenderKey,
  type AuthorizedSenderKeyring,
  type RelayEncryptionKeyPair,
  type RelaySigningKeyPair,
  type RelayRejectionCode,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  createRelayDeviceCall,
  createRelayQueuedDeviceCall,
  type RelayQueuedRecord,
  type RelayQueuedStore,
} from '../../../../packages/api-client/src/relay-device-fetch'
import {
  chooseRelayMachine,
  relayMachines,
} from '../../../../packages/api-client/src/relay-machines'
import {
  createRelaySession,
  type RelaySessionRecord,
  type RelaySessionStore,
} from '../../../../packages/api-client/src/relay-session'
import {
  startPiDeviceRelay,
  RELAY_ASSERTION_LIFETIME_MS,
} from '../../../desktop/shell/src/pi-device/relay-client'
import type { PiDeviceIdentity } from '../../../desktop/shell/src/pi-device/identity'
import type { PiDevicePairing } from '../../../desktop/shell/src/pi-device/pairing'
import {
  handleRelayObjectRequest,
  PiDeviceRelayHub,
  relayEnvelope,
  relayObject,
  type RelayNamespace,
  type RelaySocket as HubSocket,
} from '../../src/server/pi-device-relay'

export const ADEA_WORKSPACE_ID = '6f1c2b8e-1d2a-4c3b-9a8d-7e6f5a4b3c2d'
export const CP_WORKSPACE_ID = `wsp_${'0'.repeat(26)}`
export const PRINCIPAL_ID = 'user:alice'
const HOST_ORIGIN = 'http://127.0.0.1:3210'
const CLOUD_ORIGIN = 'https://octy.test'

/** The one clock, and the timers the relay clients scheduled on it. */
export class Clock {
  at = Date.parse('2026-11-07T12:00:00.000Z')
  #timers = new Map<number, { due: number; run: () => void }>()
  #next = 1
  now = () => this.at
  date = () => new Date(this.at)
  setTimer = (run: () => void, ms: number) => {
    const id = this.#next++
    this.#timers.set(id, { due: this.at + ms, run })
    return id
  }
  clearTimer = (id: unknown) => {
    this.#timers.delete(id as number)
  }
  /** Moves the clock and fires each timer that came due, in order. */
  async advance(ms: number): Promise<void> {
    const until = this.at + ms
    for (;;) {
      const due = [...this.#timers.entries()]
        .filter(([, timer]) => timer.due <= until)
        .toSorted(([, left], [, right]) => left.due - right.due)[0]
      if (!due) break
      this.#timers.delete(due[0])
      this.at = Math.max(this.at, due[1].due)
      due[1].run()
      await settle()
    }
    this.at = until
    await settle()
  }
}

/** Lets queued promise chains and zero-delay callbacks run. */
export async function settle(rounds = 25): Promise<void> {
  for (let round = 0; round < rounds; round++)
    await new Promise((resolve) => setTimeout(resolve, 0))
}

/** Everything that crossed Adea: every frame on a relay socket and every route body. */
export class Wire {
  readonly frames: string[] = []
  record(text: string) {
    this.frames.push(text)
  }
}

/** The relay object's side of one machine connection. */
class ServerSocket implements HubSocket {
  #attachment: unknown = null
  closed = false
  constructor(readonly link: Link) {}
  send(message: string) {
    if (this.closed) throw new Error('closed')
    this.link.wire.record(message)
    this.link.toClient(message)
  }
  close() {
    this.link.drop()
  }
  serializeAttachment(value: unknown) {
    this.#attachment = structuredClone(value)
  }
  deserializeAttachment() {
    return this.#attachment
  }
}

type Listener = (event?: { data: unknown }) => void

/** One machine connection: the relay client's socket and the relay object's socket. */
class Link {
  readonly server: ServerSocket
  readonly #listeners = new Map<string, Listener[]>()
  #open = false
  #buffer: string[] = []
  down = false
  constructor(
    readonly hub: PiDeviceRelayHub<ServerSocket>,
    readonly wire: Wire
  ) {
    this.server = new ServerSocket(this)
  }
  readonly client = {
    send: (text: string) => {
      if (this.down) return
      this.wire.record(text)
      this.hub.message(this.server, text)
    },
    close: () => this.drop(),
    addEventListener: (type: string, listener: Listener) => {
      this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener])
    },
  }
  #emit(type: string, event?: { data: unknown }) {
    for (const listener of this.#listeners.get(type) ?? []) listener(event)
  }
  opened() {
    this.#open = true
    this.#emit('open')
    for (const message of this.#buffer.splice(0)) this.toClient(message)
  }
  toClient(message: string) {
    if (this.down) return
    if (!this.#open) {
      this.#buffer.push(message)
      return
    }
    setTimeout(() => {
      if (!this.down) this.#emit('message', { data: message })
    }, 0)
  }
  /** The connection ends, from either side or from the network. */
  drop() {
    if (this.down) return
    this.down = true
    this.server.closed = true
    this.hub.closed(this.server)
    setTimeout(() => this.#emit('close'), 0)
  }
  /** A connection the network or Adea refused before it opened. */
  refuse() {
    this.down = true
    this.server.closed = true
    setTimeout(() => this.#emit('close'), 0)
  }
}

/** What the fixture Octy behind a machine was asked to do. */
export type Run = Readonly<{ machine: string; method: string; path: string; body: unknown }>

/** The fixture pi-host relay endpoint and the Octy behind it, for one machine. */
export class MachineEndpoint {
  #keyring: AuthorizedSenderKeyring | undefined
  /** SQLite on a real machine: it survives a host restart. */
  readonly replay = new InMemoryRelayReplayStore()
  /** In memory on a real machine: a restart forgets it. */
  #results = new Map<string, unknown>()
  ready = true
  readonly runs: Run[] = []
  /** Called right after a run, before its answer leaves the machine. */
  onRun: (() => void | Promise<void>) | undefined
  constructor(
    readonly name: string,
    readonly deviceId: string,
    readonly signing: RelaySigningKeyPair,
    readonly encryption: RelayEncryptionKeyPair,
    readonly pinned: Readonly<{ primaryDeviceId: string; keyId: string; publicKey: string }>,
    readonly clock: Clock
  ) {}

  keyringRevision(): number | undefined {
    return this.#keyring?.revision
  }

  /** The host process restarts: the result cache is gone; keyring and replay store are on disk. */
  restart() {
    this.#results = new Map()
  }

  async replaceKeyring(candidate: unknown): Promise<{ status: number; body: unknown }> {
    try {
      this.#keyring = await verifyAuthorizedSenderKeyring({
        keyring: candidate,
        pinned: this.pinned,
        workspaceId: CP_WORKSPACE_ID,
        minimumRevision: this.#keyring?.revision ?? 1,
      })
      return { status: 200, body: { revision: this.#keyring.revision } }
    } catch (error) {
      if (!(error instanceof AuthenticatedRelayError)) throw error
      return { status: 400, body: { code: error.code } }
    }
  }

  async handleEnvelope(envelope: unknown): Promise<{ status: number; body: unknown }> {
    if (!this.#keyring) return refuse(400, 'RELAY_KEYRING_INVALID')
    let opened
    try {
      opened = await openAuthenticatedRelayCommand({
        envelope,
        recipient: this.encryption,
        deviceId: this.deviceId,
        workspaceId: CP_WORKSPACE_ID,
        keyring: this.#keyring,
        replay: this.replay,
        now: this.clock.date(),
      })
    } catch (error) {
      if (!(error instanceof AuthenticatedRelayError)) throw error
      const code = error.code
      if (
        code === 'RELAY_SENDER_UNAUTHENTICATED' ||
        code === 'RELAY_SENDER_REVOKED' ||
        code === 'RELAY_SIGNATURE_INVALID'
      )
        return refuse(401, code)
      if (code === 'RELAY_SENDER_CONTENT_ONLY') return refuse(403, code)
      if (code === 'RELAY_ENVELOPE_REPLAYED') return refuse(409, code)
      return refuse(400, code)
    }
    if (opened.delivery === 'duplicate') {
      const previous = this.#results.get(opened.header.commandId)
      return previous === undefined
        ? refuse(409, 'RELAY_ENVELOPE_REPLAYED')
        : { status: 200, body: previous }
    }
    const request = DeviceRelayRequestSchema.parse(
      JSON.parse(new TextDecoder().decode(opened.plaintext))
    )
    this.runs.push({
      machine: this.name,
      method: request.method,
      path: request.path,
      body: request.body,
    })
    await this.onRun?.()
    const result = await sealAuthenticatedRelayResult({
      command: opened.header,
      payloadType: 'device_response',
      payloadSchemaVersion: 1,
      plaintext: new TextEncoder().encode(
        JSON.stringify({
          status: 200,
          body: { machine: this.name, path: request.path, ran: this.runs.length },
        })
      ),
      device: {
        keyId: this.signing.keyId,
        principalId: PRINCIPAL_ID,
        privateKey: this.signing.privateKey,
      },
      issuedAt: this.clock.date().toISOString(),
      expiresAt: new Date(this.clock.at + 60 * 60_000).toISOString(),
    })
    this.#results.set(opened.header.commandId, result)
    return { status: 200, body: result }
  }

  /** The loopback host as the relay client's `fetch` reaches it. */
  fetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    const text = typeof init?.body === 'string' ? init.body : ''
    const answer =
      url.pathname === '/v1/relay/keyring'
        ? await this.replaceKeyring(JSON.parse(text))
        : await this.handleEnvelope(JSON.parse(text))
    return new Response(JSON.stringify(answer.body), { status: answer.status })
  }) as typeof fetch
}

function refuse(status: number, code: RelayRejectionCode) {
  return { status, body: { code } }
}

/** One of the person's machines: its keys, its pi-host and its relay client. */
export class Machine {
  online = true
  revoked = false
  #client: { stop(): void } | undefined
  links: Link[] = []
  constructor(
    readonly harness: Harness,
    readonly name: string,
    readonly deviceId: string,
    readonly runtimeNodeId: string,
    readonly endpoint: MachineEndpoint
  ) {}

  get connected(): boolean {
    return this.harness.hub.connectedDevices().includes(this.deviceId)
  }

  /** Starts the desktop shell's relay client (app launch, or `adea serve` on a VPS). */
  start() {
    const pairing = {
      keyId: 'node-key',
      assertionIssuer: 'https://cp.test',
      controlPlaneWorkspaceId: CP_WORKSPACE_ID,
    } as unknown as PiDevicePairing
    const identity = { signingKey: this.harness.nodeKey } as unknown as PiDeviceIdentity
    this.#client = startPiDeviceRelay({
      cloudOrigin: CLOUD_ORIGIN,
      pairing,
      identity,
      hostOrigin: HOST_ORIGIN,
      hostReady: () => this.endpoint.ready,
      now: this.harness.clock.now,
      fetchImpl: this.endpoint.fetch,
      open: (_url, headers) => this.#open(headers),
      setTimer: this.harness.clock.setTimer,
      clearTimer: this.harness.clock.clearTimer,
    })
  }

  /** Quits the app, or stops the service. */
  stop() {
    this.#client?.stop()
    this.#client = undefined
  }

  /** The machine loses its network: its socket drops and it cannot reconnect until it is back. */
  goOffline() {
    this.online = false
    for (const link of this.links) link.drop()
  }

  goOnline() {
    this.online = true
  }

  /** The socket drops once, as on a network flap; the machine stays reachable. */
  flap() {
    for (const link of this.links) link.drop()
  }

  #open(headers: Record<string, string>) {
    const link = new Link(this.harness.hub, this.harness.wire)
    this.links = [...this.links.filter((previous) => !previous.down), link]
    // The worker verifies the node's connect assertion; a revoked node or a dead network fails.
    if (!this.online || this.revoked) {
      link.refuse()
      return link.client
    }
    setTimeout(async () => {
      const response = await handleRelayObjectRequest(
        this.harness.hub,
        new Request('https://pi-device-relay.invalid/connect', {
          headers: {
            upgrade: 'websocket',
            'x-pi-relay-node': this.deviceId,
            'x-pi-relay-expires': new Date(
              this.harness.clock.at + RELAY_ASSERTION_LIFETIME_MS
            ).toISOString(),
            ...(headers[PI_DEVICE_RELAY_HANDOVER_HEADER] === '1'
              ? { 'x-pi-relay-handover': '1' }
              : {}),
          },
        }),
        () => ({ client: link.client, server: link.server })
      )
      if (response.status === 101) link.opened()
      else link.refuse()
    }, 0)
    return link.client
  }
}

function memorySessionStore(): RelaySessionStore & { record?: RelaySessionRecord } {
  const store: RelaySessionStore & { record?: RelaySessionRecord } = {
    load: async () => store.record,
    save: async (record) => {
      store.record = record
    },
  }
  return store
}

/** This browser's IndexedDB of queued commands, kept across a reload. */
export function memoryQueuedStore(): RelayQueuedStore & { kept: Map<string, RelayQueuedRecord> } {
  const kept = new Map<string, RelayQueuedRecord>()
  return {
    kept,
    get: async (tag) => kept.get(tag),
    put: async (tag, record) => {
      kept.set(tag, record)
    },
    delete: async (tag) => {
      kept.delete(tag)
    },
  }
}

/** One signed-in browser or phone: its own relay session key. */
export class Client {
  readonly store = memorySessionStore()
  readonly queuedStore = memoryQueuedStore()
  session
  constructor(
    readonly harness: Harness,
    readonly label: string
  ) {
    this.session = this.#create()
  }

  #create() {
    return createRelaySession({
      request: this.harness.worker.request,
      workspaceId: ADEA_WORKSPACE_ID,
      store: this.store,
      now: this.harness.clock.date,
    })
  }

  /** The browser reloads, or the phone app restarts: the page state is gone, storage is not. */
  restart() {
    this.session = this.#create()
  }

  async keyring(): Promise<AuthorizedSenderKeyring> {
    const approval = await this.session.approval()
    if (approval.state !== 'approved') throw new Error(`session ${approval.state}`)
    return approval.keyring
  }

  /** The machines this session can pick from, with the relay's presence. */
  async machines() {
    const keyring = await this.keyring()
    const listed = (await (
      await relayObject(this.harness.namespace, CP_WORKSPACE_ID, '/presence')
    ).json()) as { machines: never[] }
    return relayMachines({
      nodes: this.harness.machines.map((machine) => ({
        id: machine.runtimeNodeId,
        controlPlaneRuntimeNodeRefId: machine.deviceId,
        displayName: machine.name,
        pairingState: machine.revoked ? 'revoked' : 'paired',
      })),
      keyring,
      presence: listed.machines,
      now: this.harness.clock.date(),
    })
  }

  async choose(chosenDeviceId: string | null) {
    return chooseRelayMachine(await this.machines(), chosenDeviceId)
  }

  /** A call that runs now on the machine, or fails with the reason. */
  call(machine: Machine) {
    return createRelayDeviceCall({
      session: this.session,
      keyring: () => this.keyring(),
      post: this.harness.worker.post,
      workspaceId: ADEA_WORKSPACE_ID,
      runtimeNodeId: machine.runtimeNodeId,
      deviceId: machine.deviceId,
    })
  }

  /** A call that waits up to 15 minutes for its machine when the machine is offline. */
  queued(machine: Machine) {
    return createRelayQueuedDeviceCall({
      session: this.session,
      keyring: () => this.keyring(),
      post: this.harness.worker.post,
      respond: this.harness.worker.respond,
      store: this.queuedStore,
      workspaceId: ADEA_WORKSPACE_ID,
      runtimeNodeId: machine.runtimeNodeId,
      deviceId: machine.deviceId,
    })
  }
}

/** The person's primary device, which signs the workspace's sender keyring. */
type Primary = Readonly<{ signing: RelaySigningKeyPair; encryption: RelayEncryptionKeyPair }>

export class Harness {
  readonly clock = new Clock()
  readonly wire = new Wire()
  readonly stored = new Map<string, unknown>()
  readonly hub: PiDeviceRelayHub<ServerSocket>
  readonly namespace: RelayNamespace
  readonly machines: Machine[] = []
  /** Every body that crossed the Adea worker routes, both ways. */
  readonly routeBodies: string[] = []
  /** Every sealed envelope a session posted, so a test can send one again as an attacker would. */
  readonly envelopes: unknown[] = []
  revision = 0
  entries: AuthorizedSenderKey[] = []
  primary!: Primary
  nodeKey!: CryptoKey

  constructor() {
    const sockets: ServerSocket[] = []
    const stored = this.stored
    this.hub = new PiDeviceRelayHub<ServerSocket>(
      {
        getWebSockets: () => sockets.filter((socket) => !socket.closed),
        acceptWebSocket: (socket) => {
          sockets.push(socket)
        },
        storage: {
          get: async (key) => structuredClone(stored.get(key)),
          put: async (key, value) => {
            stored.set(key, structuredClone(value))
          },
          delete: async (key) => stored.delete(key),
          list: async ({ prefix }) =>
            new Map(
              [...stored.entries()]
                .filter(([key]) => key.startsWith(prefix))
                .toSorted(([left], [right]) => left.localeCompare(right))
                .map(([key, value]) => [key, structuredClone(value)])
            ),
        },
      },
      1_500,
      this.clock.now
    )
    const hub = this.hub
    this.namespace = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (request: Request) =>
          handleRelayObjectRequest(hub, request, () => {
            throw new Error('connect goes through Machine')
          }),
      }),
    }
  }

  /** A desktop as primary device and a VPS, both enrolled, approved and online. */
  static async create(): Promise<Harness> {
    const harness = new Harness()
    const { privateKey } = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair
    harness.nodeKey = privateKey
    const desktop = await harness.#machine('Desktop', '2', '00000000-0000-4000-8000-000000000002')
    harness.primary = { signing: desktop.signing, encryption: desktop.encryption }
    const vps = await harness.#machine('VPS', '3', '00000000-0000-4000-8000-000000000003')
    harness.entries = [desktop.entry, vps.entry]
    for (const { machine } of [desktop, vps]) harness.machines.push(machine)
    // The primary device holds its own keyring from the start; every other machine gets it
    // from the relay when it connects.
    await harness.publishKeyring()
    await desktop.machine.endpoint.replaceKeyring(await harness.storedKeyring())
    for (const machine of harness.machines) machine.start()
    await harness.clock.advance(0)
    await harness.until(() =>
      harness.machines.every(
        (machine) => machine.connected && machine.endpoint.keyringRevision() === harness.revision
      )
    )
    return harness
  }

  get desktop(): Machine {
    return this.machines[0]!
  }

  get vps(): Machine {
    return this.machines[1]!
  }

  async #machine(name: string, digit: string, runtimeNodeId: string) {
    const deviceId = `rnr_${digit.repeat(26)}`
    const signing = await generateRelaySigningKeyPair('device')
    const encryption = await generateRelayEncryptionKeyPair()
    const pinned = this.primary
      ? {
          primaryDeviceId: `rnr_${'2'.repeat(26)}`,
          keyId: this.primary.signing.keyId,
          publicKey: this.primary.signing.publicKey,
        }
      : { primaryDeviceId: deviceId, keyId: signing.keyId, publicKey: signing.publicKey }
    const endpoint = new MachineEndpoint(name, deviceId, signing, encryption, pinned, this.clock)
    const machine = new Machine(this, name, deviceId, runtimeNodeId, endpoint)
    const entry: AuthorizedSenderKey = {
      senderKeyId: signing.keyId,
      kind: 'device',
      principalId: PRINCIPAL_ID,
      deviceId,
      signingPublicKey: signing.publicKey,
      encryptionKeyId: encryption.keyId,
      encryptionPublicKey: encryption.publicKey,
      approvedAt: new Date(this.clock.at).toISOString(),
    }
    return { machine, signing, encryption, entry }
  }

  /** The primary device signs the next keyring revision and publishes it through the relay. */
  async publishKeyring(): Promise<void> {
    this.revision += 1
    const keyring = await signAuthorizedSenderKeyring(
      {
        keyringVersion: 1,
        workspaceId: CP_WORKSPACE_ID,
        revision: this.revision,
        issuedAt: new Date(this.clock.at).toISOString(),
        primaryDeviceId: this.desktop?.deviceId ?? `rnr_${'2'.repeat(26)}`,
        primarySigningKeyId: this.primary.signing.keyId,
        entries: this.entries,
      },
      this.primary.signing
    )
    await this.publishRaw(JSON.stringify(keyring))
  }

  /** Puts any keyring text in front of the relay, as a compromised server could. */
  async publishRaw(keyring: string): Promise<Response> {
    const response = await relayObject(this.namespace, CP_WORKSPACE_ID, '/keyring', {
      method: 'POST',
      body: JSON.stringify({
        type: 'keyring',
        id: crypto.randomUUID().replaceAll('-', ''),
        keyring,
      }),
    })
    await settle()
    return response
  }

  async storedKeyring(): Promise<unknown> {
    return JSON.parse(String(this.stored.get('sender-keyring')))
  }

  /** A new browser or phone signs in, asks for approval, and is approved on the primary device. */
  async approveClient(label: string): Promise<Client> {
    const client = new Client(this, label)
    const asked = await client.session.requestApproval(label)
    const identity = await client.session.identity()
    // The person compares the fingerprint on the primary device and approves the key.
    const approval = (await (
      await relayObject(this.namespace, CP_WORKSPACE_ID, '/session-approvals?all=1')
    ).json()) as { approvals: { requestId: string; encryptionPublicKey: string }[] }
    const request = approval.approvals.find((entry) => entry.requestId === asked.requestId)!
    const encryptionKeyId = await (
      await import('@adea-ai/runtime-gateway-protocol/device-relay')
    ).relayEncryptionKeyId(request.encryptionPublicKey)
    this.entries = [
      ...this.entries,
      {
        senderKeyId: identity.keyId,
        kind: 'session',
        principalId: PRINCIPAL_ID,
        signingPublicKey: identity.publicKey,
        encryptionKeyId,
        encryptionPublicKey: request.encryptionPublicKey,
        approvedAt: new Date(this.clock.at).toISOString(),
      },
    ]
    await this.publishKeyring()
    // The person compares the primary device's fingerprint in the browser and pins it.
    const pending = await client.session.approval()
    if (pending.state !== 'confirm_primary') throw new Error(`approval ${pending.state}`)
    await client.session.trustPrimary(pending.keyring)
    return client
  }

  /** The primary device revokes a session key or a machine, effective now. */
  async revoke(senderKeyId: string): Promise<void> {
    const at = new Date(this.clock.at).toISOString()
    this.entries = this.entries.map((entry) =>
      entry.senderKeyId === senderKeyId ? { ...entry, revokedAt: at } : entry
    )
    await this.publishKeyring()
  }

  /** The Adea worker routes the relay uses, reduced to the checks they make. */
  readonly worker = {
    request: async <T>(path: string, init: RequestInit): Promise<T> => {
      const base = `/v1/workspaces/${ADEA_WORKSPACE_ID}/relay`
      if (path === `${base}/keyring` && init.method === 'GET') {
        const read = await relayObject(this.namespace, CP_WORKSPACE_ID, '/keyring')
        const keyring = read.status === 200 ? await read.json() : null
        this.routeBodies.push(JSON.stringify(keyring))
        return { keyring } as T
      }
      if (path === `${base}/session-approvals` && init.method === 'POST') {
        this.routeBodies.push(String(init.body))
        const asked = await relayObject(
          this.namespace,
          CP_WORKSPACE_ID,
          `/session-approvals?principal=${PRINCIPAL_ID}`,
          { method: 'POST', body: String(init.body) }
        )
        return (await asked.json()) as T
      }
      throw new Error(`unexpected ${init.method} ${path}`)
    },
    post: async (path: string, envelope: unknown): Promise<Response> => {
      const text = JSON.stringify(envelope)
      this.routeBodies.push(text)
      this.envelopes.push(envelope)
      const match = /runtime-nodes\/([^/]+)\/relay(\?queue=1)?$/.exec(path)
      const machine = this.machines.find((candidate) => candidate.runtimeNodeId === match?.[1])
      const fields = envelope as { workspaceId?: unknown; targetDeviceId?: unknown }
      if (
        !machine ||
        machine.revoked ||
        fields.workspaceId !== CP_WORKSPACE_ID ||
        fields.targetDeviceId !== machine.deviceId
      )
        return this.#answer({ code: 'WORKSPACE_INVALID_REQUEST' }, 400)
      let outcome
      try {
        outcome = await relayEnvelope(this.namespace, CP_WORKSPACE_ID, {
          targetDeviceId: machine.deviceId,
          principalId: PRINCIPAL_ID,
          envelope: text,
          queue: match?.[2] !== undefined,
        })
      } catch {
        // As the route: sent, but no answer came back, so the session may resend it.
        return this.#answer({ code: 'RELAY_UNAVAILABLE' }, 502)
      }
      if (outcome.kind === 'answered')
        return this.#answer(outcome.body === '' ? null : JSON.parse(outcome.body), outcome.status)
      if (outcome.kind === 'queued')
        return this.#answer(
          { code: 'RELAY_DEVICE_OFFLINE', queued: true, expiresAt: outcome.expiresAt },
          202
        )
      return this.#answer(
        {
          code: 'RELAY_DEVICE_OFFLINE',
          queued: false,
          ...(outcome.kind === 'not_queued' ? { reason: outcome.code } : {}),
        },
        409
      )
    },
    respond: async (path: string, init: RequestInit): Promise<Response> => {
      const commandId = path.split('/').at(-1)!
      const route = `/queued?principal=${PRINCIPAL_ID}&command=${commandId}`
      if (init.method === 'DELETE') {
        const withdrawn = await relayObject(this.namespace, CP_WORKSPACE_ID, route, {
          method: 'DELETE',
        })
        return withdrawn.status === 204
          ? this.#answer({ withdrawn: true }, 200)
          : this.#answer({ code: 'WORKSPACE_UNAVAILABLE' }, withdrawn.status)
      }
      const read = await relayObject(this.namespace, CP_WORKSPACE_ID, route)
      if (read.status !== 200) return this.#answer({ code: 'WORKSPACE_UNAVAILABLE' }, read.status)
      const queued = (await read.json()) as {
        state: string
        deviceId: string
        status?: number
        body?: string
      }
      return this.#answer(
        queued.state === 'answered'
          ? {
              state: 'answered',
              deviceId: queued.deviceId,
              status: queued.status,
              result: queued.body ? JSON.parse(queued.body) : null,
            }
          : queued,
        200
      )
    },
  }

  #answer(body: unknown, status: number): Response {
    const text = JSON.stringify(body)
    this.routeBodies.push(text)
    return new Response(text, { status, headers: { 'content-type': 'application/json' } })
  }

  /** Waits, letting the in-memory network run, until the condition holds. */
  async until(condition: () => boolean, rounds = 200): Promise<void> {
    for (let round = 0; round < rounds; round++) {
      if (condition()) return
      await settle(1)
    }
    throw new Error('condition never held')
  }

  /** Every run on every machine. */
  runs(): Run[] {
    return this.machines.flatMap((machine) => machine.endpoint.runs)
  }

  /** Everything Adea held or carried, as text: relay storage, socket frames and route bodies. */
  adeaSaw(): string {
    return (
      JSON.stringify([...this.stored.entries()]) +
      this.wire.frames.join('\n') +
      this.routeBodies.join('\n')
    )
  }
}
