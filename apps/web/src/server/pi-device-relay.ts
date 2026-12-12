import { createSyncRateLimiter } from './device-sync-rate-limit'
import {
  isPiDeviceOctyHostChoice,
  parsePiDeviceOctyHost,
  parsePiDeviceRelayFrame,
  parsePiDeviceRelayResponse,
  PI_DEVICE_RELAY_TIMEOUT_MS,
  PI_RELAY_CONTENT_KEY_VERSIONS,
  PI_RELAY_SESSION_APPROVAL_LIMIT,
  PI_RELAY_SESSION_APPROVAL_TTL_MS,
  isPiRelaySenderKeyId,
  isPiRelayDeviceDenialSignature,
  parsePiRelayContentKeyWraps,
  parsePiRelaySessionApproval,
  parsePiRelaySessionApprovalRequest,
  PI_DEVICE_RELAY_QUEUE_BYTES,
  PI_DEVICE_RELAY_QUEUE_LIMIT,
  PI_DEVICE_RELAY_QUEUE_MAX_LIFETIME_MS,
  PI_DEVICE_RELAY_RESULT_TTL_MS,
  type PiDeviceOctyHost,
  type PiDeviceRelayEnvelopeFrame,
  type PiDeviceRelayFrame,
  type PiDeviceRelayPresence,
  type PiDeviceRelayQueuedResult,
  type PiRelayContentKeyWrap,
  type PiRelaySessionApproval,
} from '@adea-ai/types/pi-device-relay'

/**
 * The Pi device relay's routing core (see `@adea-ai/types/pi-device-relay`). One relay object per
 * Control Plane workspace holds the socket of each of that workspace's machines that is online now.
 * It forwards one sealed envelope or keyring frame at a time per id to the machine it names and
 * resolves it with that machine's response frame. An envelope for a machine that is offline is
 * refused, or, when its session asks, kept sealed for that machine alone until it reconnects or
 * the envelope expires. The relay never moves a command to another machine, never opens a frame
 * and never logs one.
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
   * Holds public material (the newest sender keyring a manager device published, the sessions'
   * approval requests, each machine's last-seen time) and opaque sealed frames: commands queued for
   * an offline machine, and that machine's sealed answers until their session collects them.
   */
  storage?: {
    get(key: string): Promise<unknown>
    put(key: string, value: unknown): Promise<void>
    delete(key: string): Promise<boolean>
    list(options: { prefix: string }): Promise<Map<string, unknown>>
  }
}

const KEYRING_KEY = 'sender-keyring'
/**
 * Every keyring revision published since the relay started keeping them, one key each
 * (CP190-F46). A machine or manager device that skipped revisions walks them, so each step's
 * `previousKeyringDigest` link is checked. Keyrings hold public keys only.
 */
const KEYRING_REVISION_PREFIX = 'sender-keyring-revision:'
/** The revisions kept: as many as one keyring may jump (MAX_KEYRING_REVISION_STEP). */
export const KEYRING_REVISIONS_KEPT = 1_000
/** The most revisions one read hands back. */
export const KEYRING_REVISIONS_PAGE = 64
/** What a Pi host answers to a keyring more than one revision past the one it holds. */
const KEYRING_PATH_REQUIRED = 'RELAY_KEYRING_PATH_REQUIRED'

function keyringRevisionKey(revision: number): string {
  return `${KEYRING_REVISION_PREFIX}${String(revision).padStart(12, '0')}`
}

/** The revision a machine holds, when it answered that it must be walked from there. */
function keyringPathFrom(answer: { status: number; body: string } | null | undefined) {
  if (answer?.status !== 409) return undefined
  try {
    const body = JSON.parse(answer.body) as { code?: unknown; revision?: unknown } | null
    return body?.code === KEYRING_PATH_REQUIRED &&
      typeof body.revision === 'number' &&
      Number.isSafeInteger(body.revision) &&
      body.revision >= 0
      ? body.revision
      : undefined
  } catch {
    return undefined
  }
}
const APPROVALS_KEY = 'session-approvals'
const CONTENT_KEYS_KEY = 'content-key-wraps'
const PRESENCE_KEY = 'machine-presence'
/** The workspace's Octy host choice (Settings › Octy, "Runs on"): {@link PiDeviceOctyHost}. */
const OCTY_HOST_KEY = 'octy-host'
const QUEUE_PREFIX = 'queue:'
const RESULT_PREFIX = 'result:'
/** A queued command that is out to its machine now, by command id, until its answer is kept. */
const FLIGHT_PREFIX = 'flight:'
/** How long past the answer wait a marker still stands, while its command goes back in the queue. */
const FLIGHT_GRACE_MS = 60_000
const USER_PRINCIPAL = /^user:[A-Za-z0-9_-]{1,128}$/
const DEVICE_ID = /^rnr_[0-9A-HJKMNP-TV-Z]{26}$/
const COMMAND_ID = /^cmd_[A-Za-z0-9_-]{8,64}$/

/** Close code sent to a machine whose socket was replaced or whose authority expired. */
export const RELAY_REPLACED_CLOSE_CODE = 4000
/** Close code sent to a machine revoked from the workspace: it asks Adea about its pairing now. */
export const RELAY_REVOKED_CLOSE_CODE = 4403

/** A sealed command kept for an offline machine. Only routing fields are read from it. */
type QueuedCommand = Readonly<{
  frameId: string
  envelope: string
  principalId: string
  commandId: string
  expiresAt: number
}>

/** A queued command out to its machine now: it still reads as queued to its session. */
type FlightCommand = Readonly<{
  deviceId: string
  principalId: string
  expiresAt: number
  /** When it went out; a marker well past the relay's answer wait is stale (the object restarted). */
  sentAt: number
}>

/** A machine's sealed answer to a queued command, kept for the session that sent it. */
type QueuedResult = Readonly<{
  principalId: string
  deviceId: string
  status: number
  body: string
  expiresAt: number
}>

/** Why the relay did not keep a command for an offline machine. */
export type RelayQueueRefusal =
  | 'RELAY_ENVELOPE_LIFETIME_INVALID'
  | 'RELAY_QUEUE_FULL'
  | 'RELAY_ENVELOPE_INVALID'

export class PiDeviceRelayHub<Socket extends RelaySocket = RelaySocket> {
  readonly #pending = new Map<
    string,
    { socket: Socket; settle: (frame: { status: number; body: string } | null) => void }
  >()
  /** Each machine's delivery of its queued commands, one at a time, so none runs twice or early. */
  readonly #drains = new Map<string, Promise<number>>()

  constructor(
    readonly state: RelayState<Socket>,
    readonly timeoutMs: number = PI_DEVICE_RELAY_TIMEOUT_MS,
    readonly now: () => number = Date.now
  ) {}

  /**
   * Accepts a machine's socket until its connect assertion expires. Each of the workspace's
   * machines holds its own socket, and a newer connection from the same machine replaces only that
   * machine's. The machine reconnects with a fresh assertion before then, so revoking the node or
   * rotating its key ends its relay within one assertion lifetime.
   */
  connect(socket: Socket, runtimeNodeRefId: string, expiresAt: number): void {
    for (const previous of this.state.getWebSockets())
      if (deviceOf(previous) === runtimeNodeRefId) this.#close(previous, 'replaced')
    socket.serializeAttachment({ runtimeNodeRefId, expiresAt })
    this.state.acceptWebSocket(socket, [runtimeNodeRefId])
    void this.#seen(runtimeNodeRefId)
  }

  /**
   * Hands a newly connected machine the newest keyring and waits for its answer. True when the
   * machine took it, or when there is no keyring to hand over; false when it refused it, failed or
   * did not answer in time.
   */
  async sendStoredKeyring(socket: Socket): Promise<boolean> {
    const keyring = await this.state.storage?.get(KEYRING_KEY)
    if (typeof keyring !== 'string') return true
    const answer = await this.#handOverKeyring(keyring, (frame) => this.#send(socket, frame))
    return answer !== null && answer !== undefined && answer.status >= 200 && answer.status < 300
  }

  /**
   * Hands a machine a keyring. When the machine answers that it holds an older one it must walk
   * from (409 RELAY_KEYRING_PATH_REQUIRED, CP190-F46), it is handed each kept revision after that
   * one in turn, oldest first, and then the keyring again: the machine checks every step's digest
   * link. A revision the relay does not keep ends the walk with the machine's refusal.
   */
  async #handOverKeyring(
    keyring: string,
    send: (
      frame: PiDeviceRelayFrame
    ) => Promise<{ status: number; body: string } | null | undefined>
  ): Promise<{ status: number; body: string } | null | undefined> {
    const answer = await send({ type: 'keyring', id: frameId(), keyring })
    const from = keyringPathFrom(answer)
    const newest = keyringRevision(keyring)
    if (from === undefined || newest - from > KEYRING_REVISIONS_KEPT) return answer
    for (let revision = from + 1; revision < newest; revision += 1) {
      const step = await this.storedKeyringRevision(revision)
      if (step === undefined) return answer
      const stepAnswer = await send({ type: 'keyring', id: frameId(), keyring: step })
      if (!stepAnswer || stepAnswer.status < 200 || stepAnswer.status >= 300) return stepAnswer
    }
    return send({ type: 'keyring', id: frameId(), keyring })
  }

  /**
   * Brings a machine that just connected up to date: first the newest keyring, then the commands
   * kept for it. A command kept while the machine was offline goes out only after the machine took
   * the keyring, so a session revoked in the meantime is refused by the machine instead of being
   * checked against the keyring the machine held before. When the machine does not take the
   * keyring, the commands stay queued for its next connection or until they expire. The keyring
   * hand-over counts as part of the delivery, so a command sent meanwhile waits behind the kept ones.
   */
  catchUp(socket: Socket, deviceId: string): Promise<number> {
    return this.#serial(deviceId, async () => {
      if (!(await this.sendStoredKeyring(socket))) return 0
      if (this.current(deviceId) !== socket) return 0
      return this.#drain(deviceId)
    })
  }

  /**
   * Resolves once the machine's queued commands have gone out, so a command sent now cannot pass
   * one that was kept earlier. It follows the current delivery, not the one running when it was
   * called: when a newer socket replaces the machine's connection meanwhile, that socket's keyring
   * hand-over and catch-up are chained behind the old delivery and must finish first too.
   */
  async drained(deviceId: string): Promise<void> {
    let current = this.#drains.get(deviceId)
    while (current) {
      await current.catch(() => 0)
      const next = this.#drains.get(deviceId)
      if (next === current) return
      current = next
    }
  }

  /**
   * Keeps the newest keyring and hands it to every connected machine. Returns the answer of the
   * manager device that signed it, or another machine's when that one is offline, or undefined
   * when no machine is connected (each receives the keyring when it connects). Each machine
   * verifies the keyring along its manager chain; the relay never decides what a keyring says.
   *
   * `ifRevision` is the revision of the stored keyring the worker verified this one against: when
   * another manager published in between, nothing is kept and the answer is `conflict`, so two
   * managers never overwrite each other's revision.
   */
  async publishKeyring(
    keyring: string,
    revision: number,
    ifRevision?: number
  ): Promise<{ status: number; body: string } | null | undefined | 'conflict'> {
    const stored = await this.state.storage?.get(KEYRING_KEY)
    const storedRevision = typeof stored === 'string' ? keyringRevision(stored) : 0
    // Only a newer revision replaces the stored one, and only when the worker verified it against
    // exactly the stored one: never a lower revision, nor a second keyring at the same revision
    // (which machines refuse as equivocation). The very keyring stored is handed over again.
    if (stored !== keyring) {
      if (revision <= storedRevision) return 'conflict'
      if (ifRevision !== undefined && storedRevision !== ifRevision) return 'conflict'
      // The revision it replaces is kept too: one stored before revisions were kept is not lost.
      if (typeof stored === 'string' && storedRevision > 0)
        await this.state.storage?.put(keyringRevisionKey(storedRevision), stored)
      await this.state.storage?.put(keyringRevisionKey(revision), keyring)
      await this.state.storage?.put(KEYRING_KEY, keyring)
      if (revision > KEYRING_REVISIONS_KEPT)
        await this.state.storage?.delete(keyringRevisionKey(revision - KEYRING_REVISIONS_KEPT))
    }
    const devices = this.connectedDevices()
    if (devices.length === 0) return undefined
    // Every connected machine gets it; the signer's answer is the publisher's, when it is on.
    const answers = await Promise.all(
      devices.map((deviceId) =>
        this.#handOverKeyring(keyring, (frame) => this.forward(frame, deviceId))
      )
    )
    const signer = devices.indexOf(keyringSignerDevice(keyring) ?? '')
    return answers[signer >= 0 ? signer : 0]
  }

  /** The newest keyring a manager device published, or undefined before the first one. */
  async storedKeyring(): Promise<string | undefined> {
    const keyring = await this.state.storage?.get(KEYRING_KEY)
    return typeof keyring === 'string' ? keyring : undefined
  }

  /** One kept keyring revision, or undefined when the relay does not keep it. */
  async storedKeyringRevision(revision: number): Promise<string | undefined> {
    const kept = await this.state.storage?.get(keyringRevisionKey(revision))
    if (typeof kept === 'string') return kept
    const newest = await this.storedKeyring()
    return newest !== undefined && keyringRevision(newest) === revision ? newest : undefined
  }

  /**
   * The kept revisions after `after` and before the newest, oldest first, at most
   * KEYRING_REVISIONS_PAGE of them: what a device that holds revision `after` walks through to
   * reach the newest. It stops at the first revision the relay does not keep.
   */
  async storedKeyringRevisions(after: number): Promise<string[]> {
    const newest = await this.storedKeyring()
    if (newest === undefined) return []
    const end = Math.min(keyringRevision(newest), after + 1 + KEYRING_REVISIONS_PAGE)
    const revisions: string[] = []
    for (let revision = after + 1; revision < end; revision += 1) {
      const kept = await this.storedKeyringRevision(revision)
      if (kept === undefined) break
      revisions.push(kept)
    }
    return revisions
  }

  /**
   * Keeps the wraps of the workspace content key the manager devices published, the newest
   * versions for each recipient. Each wrap is sealed to its recipient and signed by a manager,
   * which the recipient checks; the relay can neither open one nor make one.
   */
  async publishContentKeyWraps(
    wraps: readonly PiRelayContentKeyWrap[],
    creates?: number
  ): Promise<boolean> {
    const stored = await this.#contentKeyWraps()
    // A manager that starts a new version names it: only the first to start a version above every
    // one kept may, so two managers never hand out two different keys under one version number.
    // Once the keyring has several managers (version 2), a new version is taken only so named.
    const newest = Math.max(
      0,
      ...Object.values(stored).flatMap((kept) => kept.map((entry) => Number(entry.ckv)))
    )
    if (creates !== undefined) {
      if (creates <= newest || wraps.some((wrap) => wrap.ckv > creates)) return false
    } else if (wraps.some((wrap) => wrap.ckv > newest)) {
      const keyring = await this.storedKeyring()
      if (keyring !== undefined && keyringVersion(keyring) === 2) return false
    }
    for (const { recipientKeyId, ckv, wrap } of wraps) {
      const kept = (stored[recipientKeyId] ?? []).filter((entry) => entry.ckv !== ckv)
      stored[recipientKeyId] = [wrap, ...kept]
        .toSorted((left, right) => Number(right.ckv) - Number(left.ckv))
        .slice(0, PI_RELAY_CONTENT_KEY_VERSIONS)
    }
    await this.state.storage?.put(CONTENT_KEYS_KEY, stored)
    return true
  }

  /** One recipient's wraps, newest version first. */
  async contentKeyWraps(recipientKeyId: string): Promise<readonly Record<string, unknown>[]> {
    return (await this.#contentKeyWraps())[recipientKeyId] ?? []
  }

  async #contentKeyWraps(): Promise<Record<string, Record<string, unknown>[]>> {
    const stored = await this.state.storage?.get(CONTENT_KEYS_KEY)
    return stored !== null && typeof stored === 'object' && !Array.isArray(stored)
      ? { ...(stored as Record<string, Record<string, unknown>[]>) }
      : {}
  }

  /**
   * Holds one session's request for a manager device to approve its signing key. Returns null
   * when the workspace already has as many unexpired requests as the relay holds. Approving is a
   * manager device's alone: it signs the key into the keyring after its person compares the key.
   */
  async requestSessionApproval(
    input: Omit<
      PiRelaySessionApproval,
      'requestId' | 'requestedAt' | 'expiresAt' | 'denialSignature'
    >,
    retryRequestId?: string
  ): Promise<PiRelaySessionApproval | null> {
    let waiting = await this.#approvals()
    const previous =
      input.deviceId === undefined
        ? undefined
        : waiting.find(
            (approval) =>
              approval.principalId === input.principalId &&
              approval.deviceId === input.deviceId &&
              approval.signingPublicKey === input.signingPublicKey &&
              approval.encryptionPublicKey === input.encryptionPublicKey
          )
    if (previous) {
      if (!previous.denialSignature || previous.requestId !== retryRequestId) return previous
      waiting = waiting.filter((approval) => approval !== previous)
    }
    if (
      waiting.filter((approval) => !approval.denialSignature).length >=
      PI_RELAY_SESSION_APPROVAL_LIMIT
    )
      return null
    const at = this.now()
    const approval = {
      requestId: frameId(),
      ...input,
      requestedAt: new Date(at).toISOString(),
      expiresAt: new Date(at + PI_RELAY_SESSION_APPROVAL_TTL_MS).toISOString(),
    }
    await this.state.storage?.put(APPROVALS_KEY, [...waiting, approval])
    return approval
  }

  /** One principal's unexpired approval requests and verified denials. */
  async sessionApprovals(principalId: string): Promise<PiRelaySessionApproval[]> {
    return (await this.#approvals()).filter((approval) => approval.principalId === principalId)
  }

  /** Every member's unanswered requests, oldest first, for the manager devices. */
  async allSessionApprovals(): Promise<PiRelaySessionApproval[]> {
    return (await this.#approvals()).filter((approval) => !approval.denialSignature)
  }

  /** Removes one of a principal's waiting requests once it is answered. */
  async closeSessionApproval(principalId: string, requestId: string): Promise<boolean> {
    const waiting = await this.#approvals()
    const kept = waiting.filter(
      (approval) =>
        approval.principalId !== principalId ||
        approval.requestId !== requestId ||
        approval.denialSignature !== undefined
    )
    if (kept.length === waiting.length) return false
    await this.state.storage?.put(APPROVALS_KEY, kept)
    return true
  }

  /** The workspace route has verified this decision with a manager device's key. */
  async denySessionApproval(
    principalId: string,
    requestId: string,
    denialSignature: string
  ): Promise<boolean> {
    const all = await this.#approvals()
    const target = all.find(
      (approval) =>
        approval.principalId === principalId &&
        approval.requestId === requestId &&
        approval.deviceId !== undefined
    )
    if (!target) return false
    if (target.denialSignature) return target.denialSignature === denialSignature
    const expiresAt = new Date(this.now() + PI_RELAY_SESSION_APPROVAL_TTL_MS).toISOString()
    const pending = all.filter((approval) => approval !== target && !approval.denialSignature)
    const denials = [
      ...all.filter((approval) => approval.denialSignature),
      { ...target, denialSignature, expiresAt },
    ].slice(-PI_RELAY_SESSION_APPROVAL_LIMIT)
    await this.state.storage?.put(APPROVALS_KEY, [...pending, ...denials])
    return true
  }

  async #approvals(): Promise<PiRelaySessionApproval[]> {
    const stored = await this.state.storage?.get(APPROVALS_KEY)
    const at = this.now()
    return (Array.isArray(stored) ? stored : [])
      .map(parsePiRelaySessionApproval)
      .filter(
        (approval): approval is PiRelaySessionApproval =>
          approval !== null && at < Date.parse(approval.expiresAt)
      )
  }

  /** The machines connected now, as their Control Plane runtime node references. */
  connectedDevices(): string[] {
    return this.#live().map(({ deviceId }) => deviceId)
  }

  /** The socket that serves one machine now, closing any whose authority has expired. */
  current(deviceId: string): Socket | undefined {
    return this.#live().find((live) => live.deviceId === deviceId)?.socket
  }

  #live(): { socket: Socket; deviceId: string }[] {
    const live: { socket: Socket; deviceId: string }[] = []
    for (const socket of this.state.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as { expiresAt?: unknown } | null
      const expiresAt = attachment?.expiresAt
      const deviceId = deviceOf(socket)
      if (typeof expiresAt !== 'number' || !(this.now() < expiresAt) || !deviceId)
        this.#close(socket, 'expired')
      else live.push({ socket, deviceId })
    }
    return live
  }

  /**
   * Each machine the relay has seen: online while it holds a live socket, with the time it last
   * connected or disconnected. The relay records only that time; it is routing metadata.
   */
  async presence(): Promise<PiDeviceRelayPresence[]> {
    const seen = await this.#presence()
    const online = new Set(this.connectedDevices())
    for (const deviceId of online) seen[deviceId] ??= new Date(this.now()).toISOString()
    return Object.entries(seen)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([deviceId, lastSeenAt]) => ({ deviceId, online: online.has(deviceId), lastSeenAt }))
  }

  /** Which machine runs Octy for the workspace; null host before anyone chose. */
  async octyHost(): Promise<PiDeviceOctyHost> {
    return (
      parsePiDeviceOctyHost(await this.state.storage?.get(OCTY_HOST_KEY)) ?? {
        host: null,
        updatedAt: null,
      }
    )
  }

  /** Keeps the workspace's Octy host choice. The worker has checked the machine and the member. */
  async setOctyHost(host: string | 'off' | null): Promise<PiDeviceOctyHost> {
    const chosen: PiDeviceOctyHost = { host, updatedAt: new Date(this.now()).toISOString() }
    await this.state.storage?.put(OCTY_HOST_KEY, chosen)
    return chosen
  }

  async #presence(): Promise<Record<string, string>> {
    const stored = await this.state.storage?.get(PRESENCE_KEY)
    return stored !== null && typeof stored === 'object' && !Array.isArray(stored)
      ? { ...(stored as Record<string, string>) }
      : {}
  }

  async #seen(deviceId: string): Promise<void> {
    if (!this.state.storage) return
    const seen = await this.#presence()
    seen[deviceId] = new Date(this.now()).toISOString()
    await this.state.storage.put(PRESENCE_KEY, seen)
  }

  /**
   * Sends one request to the machine it names. Returns undefined when that machine is not
   * connected, so the request was never delivered, and null when it was sent but no valid answer
   * came back.
   */
  async forward(
    request: PiDeviceRelayFrame,
    deviceId: string
  ): Promise<{ status: number; body: string } | null | undefined> {
    const socket = this.current(deviceId)
    if (!socket) return undefined
    return this.#send(socket, request)
  }

  #send(socket: Socket, request: PiDeviceRelayFrame) {
    if (this.#pending.has(request.id)) return Promise.resolve(null)
    return new Promise<{ status: number; body: string } | null>((resolve) => {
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

  /**
   * Keeps one sealed command for a machine that is offline, for that machine only. The command
   * must name its own expiry, at most 15 minutes after it was issued, and the machine's queue holds at most 32
   * commands and 1 MiB. Returns why it was not kept, or the expiry it is kept until.
   */
  async enqueue(input: {
    deviceId: string
    principalId: string
    frame: PiDeviceRelayEnvelopeFrame
  }): Promise<{ expiresAt: number } | RelayQueueRefusal> {
    const storage = this.state.storage
    const fields = routingFields(input.frame.envelope)
    const commandId = fields?.commandId
    const expiresAt = typeof fields?.expiresAt === 'string' ? Date.parse(fields.expiresAt) : NaN
    const issuedAt = typeof fields?.issuedAt === 'string' ? Date.parse(fields.issuedAt) : NaN
    if (!storage || typeof commandId !== 'string' || !COMMAND_ID.test(commandId))
      return 'RELAY_ENVELOPE_INVALID'
    const at = this.now()
    // The lifetime is the sender's, measured on its own clock as the machine measures it.
    if (!(expiresAt > at && expiresAt - issuedAt <= PI_DEVICE_RELAY_QUEUE_MAX_LIFETIME_MS))
      return 'RELAY_ENVELOPE_LIFETIME_INVALID'
    const queued = await this.#queue(input.deviceId)
    const bytes = queued.reduce((sum, [, entry]) => sum + entry.envelope.length, 0)
    if (
      queued.length >= PI_DEVICE_RELAY_QUEUE_LIMIT ||
      bytes + input.frame.envelope.length > PI_DEVICE_RELAY_QUEUE_BYTES ||
      (await this.#waiting(commandId)) !== undefined ||
      (await this.#flight(commandId)) !== undefined ||
      (await this.#result(commandId)) !== undefined
    )
      return 'RELAY_QUEUE_FULL'
    const entry: QueuedCommand = {
      frameId: input.frame.id,
      envelope: input.frame.envelope,
      principalId: input.principalId,
      commandId,
      expiresAt,
    }
    // Keys sort in arrival order, so the machine receives its commands in the order they came. A
    // command kept in the same millisecond as the last one still sorts after it.
    const last = queued.at(-1)?.[0].split(':')[2]
    const position = Math.max(at, last === undefined ? 0 : Number(last) + 1)
    await storage.put(
      `${QUEUE_PREFIX}${input.deviceId}:${String(position).padStart(15, '0')}:${input.frame.id}`,
      entry
    )
    return { expiresAt }
  }

  /** One machine's unexpired queued commands, oldest first, dropping each one that expired. */
  async #queue(deviceId: string): Promise<[string, QueuedCommand][]> {
    const storage = this.state.storage
    if (!storage) return []
    const kept: [string, QueuedCommand][] = []
    for (const [key, value] of await storage.list({ prefix: `${QUEUE_PREFIX}${deviceId}:` })) {
      const entry = value as QueuedCommand
      if (!(this.now() < entry.expiresAt)) await storage.delete(key)
      else kept.push([key, entry])
    }
    return kept.toSorted(([left], [right]) => left.localeCompare(right))
  }

  /**
   * Hands a machine that just connected the commands queued for it, one at a time in order. Each
   * leaves the queue while it is out (its session still reads it as queued), and goes back in its
   * place when no answer came, so a dropped socket never loses its result; the machine's replay
   * store answers a resent copy without running it again. Its sealed answer waits for the sending
   * session for 24 hours. Only one delivery runs per machine: a second call waits for the first and
   * then delivers whatever was kept since, so two quick reconnects never send one command twice or
   * out of order.
   */
  deliverQueued(deviceId: string): Promise<number> {
    return this.#serial(deviceId, () => this.#drain(deviceId))
  }

  /** Runs one delivery for a machine after the one before it, and lets `drained` wait for it. */
  #serial(deviceId: string, deliver: () => Promise<number>): Promise<number> {
    const previous = this.#drains.get(deviceId)
    const run = previous ? previous.catch(() => 0).then(deliver) : deliver()
    this.#drains.set(deviceId, run)
    const forget = () => {
      if (this.#drains.get(deviceId) === run) this.#drains.delete(deviceId)
    }
    run.then(forget, forget)
    return run
  }

  async #drain(deviceId: string): Promise<number> {
    const storage = this.state.storage
    if (!storage) return 0
    let delivered = 0
    // Read the queue again after each command, so one kept during delivery still goes out in turn.
    for (;;) {
      const [next] = await this.#queue(deviceId)
      if (!next) break
      const [key, entry] = next
      const socket = this.current(deviceId)
      if (!socket) break
      // While it is out, the command still reads as queued to its session: without this marker a
      // session that asked during the machine's run found nothing, read the command as expired and
      // forgot it, so the answer was never collected until a reload (Dec 3 VPS run, adea#31).
      const flight = `${FLIGHT_PREFIX}${entry.commandId}`
      const marker: FlightCommand = {
        deviceId,
        principalId: entry.principalId,
        expiresAt: entry.expiresAt,
        sentAt: this.now(),
      }
      await storage.put(flight, marker)
      await storage.delete(key)
      const answer = await this.#send(socket, {
        type: 'envelope',
        id: entry.frameId,
        envelope: entry.envelope,
      })
      if (answer === null || answer.status === 503) {
        // No answer: the socket dropped or the machine did not answer in time, and it may have run
        // the command. Or 503: the machine's Pi host was not ready (an upgrade or restart), so the
        // command never reached it. Keep it under the same key and expiry, so the next connection
        // sends it again in its turn; the machine's replay store answers a copy of one that ran
        // instead of running it twice.
        if (this.now() < entry.expiresAt) await storage.put(key, entry)
        await storage.delete(flight)
        break
      }
      delivered += 1
      const result: QueuedResult = {
        principalId: entry.principalId,
        deviceId,
        status: answer.status,
        body: answer.body,
        expiresAt: this.now() + PI_DEVICE_RELAY_RESULT_TTL_MS,
      }
      await storage.put(`${RESULT_PREFIX}${entry.commandId}`, result)
      await storage.delete(flight)
    }
    return delivered
  }

  /**
   * What became of one of a principal's queued commands: still queued for its machine, answered
   * with the machine's sealed result, or undefined when the relay holds nothing of that
   * principal's under that id (never sent here, expired, or another principal's).
   */
  async queuedResult(
    principalId: string,
    commandId: string
  ): Promise<PiDeviceRelayQueuedResult | undefined> {
    const result = await this.#result(commandId)
    if (result) {
      if (result.principalId !== principalId) return undefined
      return {
        state: 'answered',
        deviceId: result.deviceId,
        status: result.status,
        body: result.body,
      }
    }
    const waiting = await this.#waiting(commandId)
    if (waiting) {
      if (waiting.entry.principalId !== principalId) return undefined
      return {
        state: 'queued',
        deviceId: waiting.deviceId,
        expiresAt: new Date(waiting.entry.expiresAt).toISOString(),
      }
    }
    // Out to its machine now: its answer is kept here in a moment, or it goes back in the queue.
    const flight = await this.#flight(commandId)
    if (!flight || flight.principalId !== principalId) return undefined
    return {
      state: 'queued',
      deviceId: flight.deviceId,
      expiresAt: new Date(flight.expiresAt).toISOString(),
    }
  }

  /**
   * Withdraws one of a principal's commands that is still queued, so a person who chose another
   * machine instead never has it run later on the first one. False when it is not waiting.
   */
  async withdraw(principalId: string, commandId: string): Promise<boolean> {
    const waiting = await this.#waiting(commandId)
    if (!waiting || waiting.entry.principalId !== principalId || !this.state.storage) return false
    await this.state.storage.delete(waiting.key)
    return true
  }

  async #waiting(commandId: string) {
    const storage = this.state.storage
    if (!storage) return undefined
    for (const [key, value] of await storage.list({ prefix: QUEUE_PREFIX })) {
      const entry = value as QueuedCommand
      if (entry.commandId !== commandId) continue
      if (!(this.now() < entry.expiresAt)) {
        await storage.delete(key)
        return undefined
      }
      return { key, entry, deviceId: key.slice(QUEUE_PREFIX.length).split(':')[0]! }
    }
    return undefined
  }

  /** A queued command out to its machine now; a marker left by an object that restarted is dropped. */
  async #flight(commandId: string): Promise<FlightCommand | undefined> {
    const storage = this.state.storage
    const key = `${FLIGHT_PREFIX}${commandId}`
    const flight = (await storage?.get(key)) as FlightCommand | undefined
    if (!flight) return undefined
    if (!(this.now() < flight.sentAt + this.timeoutMs + FLIGHT_GRACE_MS)) {
      await storage?.delete(key)
      return undefined
    }
    return flight
  }

  async #result(commandId: string): Promise<QueuedResult | undefined> {
    const storage = this.state.storage
    const key = `${RESULT_PREFIX}${commandId}`
    const result = (await storage?.get(key)) as QueuedResult | undefined
    if (!result) return undefined
    if (!(this.now() < result.expiresAt)) {
      await storage?.delete(key)
      return undefined
    }
    return result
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
    const deviceId = deviceOf(socket)
    if (deviceId) void this.#seen(deviceId)
  }

  /**
   * Ends a revoked machine's relay at once instead of at its assertion's expiry, and tells it why,
   * so it asks Adea about its pairing now. The worker already refuses commands to it.
   */
  disconnect(runtimeNodeRefId: string): number {
    let closed = 0
    for (const socket of this.state.getWebSockets())
      if (deviceOf(socket) === runtimeNodeRefId) {
        this.#close(socket, 'revoked', RELAY_REVOKED_CLOSE_CODE)
        closed += 1
      }
    return closed
  }

  #close(socket: Socket, reason: string, code: number = RELAY_REPLACED_CLOSE_CODE): void {
    this.#drop(socket)
    try {
      socket.close(code, reason)
    } catch {
      // Already closed.
    }
  }

  #drop(socket: Socket): void {
    for (const pending of this.#pending.values())
      if (pending.socket === socket) pending.settle(null)
  }
}

/** The machine a socket belongs to, from the attachment the relay gave it on connect. */
function deviceOf(socket: RelaySocket): string | undefined {
  const attachment = socket.deserializeAttachment() as { runtimeNodeRefId?: unknown } | null
  return typeof attachment?.runtimeNodeRefId === 'string' &&
    DEVICE_ID.test(attachment.runtimeNodeRefId)
    ? attachment.runtimeNodeRefId
    : undefined
}

/** The routing fields of a sealed envelope or keyring. Nothing else in it is read. */
function routingFields(text: string): Readonly<Record<string, unknown>> | null {
  try {
    const value: unknown = JSON.parse(text)
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/** The parts of a Durable Object namespace the worker uses. */
export interface RelayNamespace {
  idFromName(name: string): unknown
  get(id: never): { fetch(request: Request): Promise<Response> }
}

const RELAY_ORIGIN = 'https://pi-device-relay.invalid'

/** One device-sync request budget per relay object, so per workspace (device-sync-rate-limit.ts). */
const syncRateLimiters = new WeakMap<object, ReturnType<typeof createSyncRateLimiter>>()

/** The relay object for one workspace. */
export function relayStub(namespace: RelayNamespace, workspaceId: string) {
  return namespace.get(namespace.idFromName(workspaceId) as never)
}

/**
 * The relay object's HTTP surface. `/connect` accepts a machine's socket (the worker has already
 * verified the machine); `/envelope` sends one sealed envelope to the machine it names and answers
 * with the response frame, or, when that machine is offline, 409 with nothing sent, or 202 when the
 * session asked and the envelope is kept for that machine. `/queued` reads or withdraws one queued
 * command, `/presence` lists each machine's online state. `/keyring` and `/session-approvals` keep
 * the public sender keyring and the sessions' approval requests; the worker names the principal,
 * having already checked who is asking.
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
    // The keyring goes first, and commands kept while the machine was offline follow it in order
    // once the machine has taken it. Neither can be awaited here: the socket opens only once this
    // answer is returned.
    hub.catchUp(server, runtimeNodeRefId).catch(() => undefined)
    return new Response(null, { status: 101, webSocket: client } as ResponseInit)
  }
  if (url.pathname === '/envelope' && request.method === 'POST') {
    const frame = parsePiDeviceRelayFrame(await request.text())
    const device = request.headers.get('x-pi-relay-device') ?? ''
    const principalId = request.headers.get('x-pi-relay-principal') ?? ''
    if (
      !frame ||
      frame.type !== 'envelope' ||
      !DEVICE_ID.test(device) ||
      !USER_PRINCIPAL.test(principalId)
    )
      return new Response(null, { status: 400 })
    // An envelope goes to the machine it names, or nowhere: never to another machine. It waits
    // for the commands kept for that machine to go out first, so it cannot overtake them.
    await hub.drained(device)
    const answer = await hub.forward(frame, device)
    if (answer !== undefined || request.headers.get('x-pi-relay-queue') !== '1')
      return answered(frame.id, answer)
    const kept = await hub.enqueue({ deviceId: device, principalId, frame })
    if (typeof kept === 'string') return Response.json({ code: kept }, { status: 409 })
    return Response.json(
      { queued: true, expiresAt: new Date(kept.expiresAt).toISOString() },
      { status: 202 }
    )
  }
  if (url.pathname === '/sync-rate' && request.method === 'POST') {
    const principalId = url.searchParams.get('principal') ?? ''
    if (!principalId) return new Response(null, { status: 400 })
    let limiter = syncRateLimiters.get(hub)
    if (!limiter) syncRateLimiters.set(hub, (limiter = createSyncRateLimiter()))
    const decision = limiter.take(principalId, Date.now())
    return decision.allowed
      ? new Response(null, { status: 204 })
      : new Response(null, {
          status: 429,
          headers: { 'retry-after': String(decision.retryAfterSeconds) },
        })
  }
  if (url.pathname === '/disconnect' && request.method === 'POST') {
    const device = request.headers.get('x-pi-relay-device') ?? ''
    if (!DEVICE_ID.test(device)) return new Response(null, { status: 400 })
    return Response.json({ closed: hub.disconnect(device) })
  }
  if (url.pathname === '/presence' && request.method === 'GET')
    return Response.json({ machines: await hub.presence() })
  if (url.pathname === '/octy-host' && request.method === 'GET')
    return Response.json(await hub.octyHost())
  if (url.pathname === '/octy-host' && request.method === 'PUT') {
    let asked: unknown
    try {
      asked = JSON.parse(await request.text())
    } catch {
      return new Response(null, { status: 400 })
    }
    const host =
      asked !== null && typeof asked === 'object' && !Array.isArray(asked)
        ? (asked as { host?: unknown }).host
        : undefined
    if (!isPiDeviceOctyHostChoice(host)) return new Response(null, { status: 400 })
    return Response.json(await hub.setOctyHost(host))
  }
  if (url.pathname === '/queued') {
    const principalId = url.searchParams.get('principal') ?? ''
    const commandId = url.searchParams.get('command') ?? ''
    if (!USER_PRINCIPAL.test(principalId) || !COMMAND_ID.test(commandId))
      return new Response(null, { status: 400 })
    if (request.method === 'GET') {
      const result = await hub.queuedResult(principalId, commandId)
      return result ? Response.json(result) : new Response(null, { status: 404 })
    }
    if (request.method === 'DELETE')
      return new Response(null, {
        status: (await hub.withdraw(principalId, commandId)) ? 204 : 404,
      })
  }
  if (url.pathname === '/keyring' && request.method === 'POST') {
    const frame = parsePiDeviceRelayFrame(await request.text())
    const revision = frame?.type === 'keyring' ? keyringRevision(frame.keyring) : 0
    if (!frame || frame.type !== 'keyring' || revision < 1)
      return new Response(null, { status: 400 })
    const expected = url.searchParams.get('ifRevision')
    const ifRevision = expected === null ? undefined : Number(expected)
    if (ifRevision !== undefined && !(Number.isSafeInteger(ifRevision) && ifRevision >= 0))
      return new Response(null, { status: 400 })
    const published = await hub.publishKeyring(frame.keyring, revision, ifRevision)
    if (published === 'conflict') return new Response(null, { status: 412 })
    return answered(frame.id, published)
  }
  if (url.pathname === '/keyring/revisions' && request.method === 'GET') {
    const after = Number(url.searchParams.get('after') ?? '')
    if (!Number.isSafeInteger(after) || after < 0) return new Response(null, { status: 400 })
    return Response.json({ keyrings: await hub.storedKeyringRevisions(after) })
  }
  if (url.pathname === '/keyring' && request.method === 'GET') {
    const keyring = await hub.storedKeyring()
    return keyring === undefined
      ? new Response(null, { status: 404 })
      : new Response(keyring, { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (url.pathname === '/content-keys' && request.method === 'POST') {
    const wraps = parsePiRelayContentKeyWraps(
      await request.text(),
      url.searchParams.get('workspace') ?? ''
    )
    if (!wraps) return new Response(null, { status: 400 })
    const asked = url.searchParams.get('creates')
    const creates = asked === null ? undefined : Number(asked)
    if (creates !== undefined && !(Number.isSafeInteger(creates) && creates >= 1))
      return new Response(null, { status: 400 })
    return new Response(null, {
      status: (await hub.publishContentKeyWraps(wraps, creates)) ? 204 : 412,
    })
  }
  if (url.pathname === '/content-keys' && request.method === 'GET') {
    const recipient = url.searchParams.get('recipient')
    if (!isPiRelaySenderKeyId(recipient)) return new Response(null, { status: 400 })
    return Response.json({ wraps: await hub.contentKeyWraps(recipient) })
  }
  if (url.pathname === '/session-approvals') {
    if (request.method === 'GET' && url.searchParams.get('all') === '1')
      return Response.json({ approvals: await hub.allSessionApprovals() })
    const principalId = url.searchParams.get('principal') ?? ''
    if (!USER_PRINCIPAL.test(principalId)) return new Response(null, { status: 400 })
    if (request.method === 'GET') {
      const approvals = await hub.sessionApprovals(principalId)
      const requestId = url.searchParams.get('request')
      if (requestId === null) return Response.json({ approvals })
      const match = approvals.find((approval) => approval.requestId === requestId)
      return match ? Response.json(match) : new Response(null, { status: 404 })
    }
    if (request.method === 'PUT') {
      const requestId = url.searchParams.get('request') ?? ''
      const signature = await request.text()
      if (!isPiRelayDeviceDenialSignature(signature)) return new Response(null, { status: 400 })
      return new Response(null, {
        status: (await hub.denySessionApproval(principalId, requestId, signature)) ? 204 : 404,
      })
    }
    if (request.method === 'POST') {
      const asked = parsePiRelaySessionApprovalRequest(await request.text())
      if (!asked) return new Response(null, { status: 400 })
      const approval = await hub.requestSessionApproval(
        { principalId, ...asked },
        url.searchParams.get('retry') ?? undefined
      )
      return approval
        ? Response.json(approval, { status: 201 })
        : new Response(null, { status: 429 })
    }
    if (request.method === 'DELETE') {
      const requestId = url.searchParams.get('request') ?? ''
      return new Response(null, {
        status: (await hub.closeSessionApproval(principalId, requestId)) ? 204 : 404,
      })
    }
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

/** The device whose key signed a keyring, read for routing its answer only. */
function keyringSignerDevice(text: string): string | undefined {
  const fields = routingFields(text)
  if (typeof fields?.primaryDeviceId === 'string') return fields.primaryDeviceId
  const signer = fields?.signerKeyId
  const entries = Array.isArray(fields?.entries) ? (fields.entries as unknown[]) : []
  for (const entry of entries) {
    const { senderKeyId, deviceId } = (entry ?? {}) as { senderKeyId?: unknown; deviceId?: unknown }
    if (senderKeyId === signer && typeof deviceId === 'string') return deviceId
  }
  return undefined
}

/** A keyring's revision, read for ordering only; 0 when the text is not a keyring. */
/** The stored keyring's version (1 for one signer, 2 for managers); 0 when it has none. */
function keyringVersion(text: string): number {
  try {
    const value = JSON.parse(text) as { keyringVersion?: unknown } | null
    return typeof value?.keyringVersion === 'number' ? value.keyringVersion : 0
  } catch {
    return 0
  }
}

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

/** What became of one sealed envelope the worker handed to the relay. */
export type RelayEnvelopeOutcome =
  | Readonly<{ kind: 'answered'; status: number; body: string }>
  | Readonly<{ kind: 'offline' }>
  | Readonly<{ kind: 'queued'; expiresAt: string }>
  | Readonly<{ kind: 'not_queued'; code: string }>

/**
 * Hands one sealed envelope to the machine it names and returns that machine's answer: the sealed
 * result, or the Pi host's rejection code. When that machine is offline the envelope is not
 * delivered, and, only when the session asked, kept for that machine until it reconnects.
 */
export async function relayEnvelope(
  namespace: RelayNamespace,
  workspaceId: string,
  input: Readonly<{
    targetDeviceId: string
    principalId: string
    envelope: string
    queue: boolean
  }>
): Promise<RelayEnvelopeOutcome> {
  const frame: PiDeviceRelayFrame = { type: 'envelope', id: frameId(), envelope: input.envelope }
  const response = await relayObject(namespace, workspaceId, '/envelope', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-pi-relay-device': input.targetDeviceId,
      'x-pi-relay-principal': input.principalId,
      ...(input.queue ? { 'x-pi-relay-queue': '1' } : {}),
    },
    body: JSON.stringify(frame),
  })
  if (response.status === 202) {
    const kept = (await response.json()) as { expiresAt: string }
    return { kind: 'queued', expiresAt: kept.expiresAt }
  }
  if (response.status === 409) {
    const refused = (await response.json().catch(() => null)) as { code?: unknown } | null
    return typeof refused?.code === 'string'
      ? { kind: 'not_queued', code: refused.code }
      : { kind: 'offline' }
  }
  if (response.status !== 200) throw new Error('PI_DEVICE_RELAY_UNAVAILABLE')
  const answer = parsePiDeviceRelayResponse(await response.text())
  if (!answer || answer.id !== frame.id) throw new Error('PI_DEVICE_RELAY_UNAVAILABLE')
  return { kind: 'answered', status: answer.status, body: answer.body }
}

/**
 * Keeps a manager device's newest signed keyring for the workspace and hands it to each connected
 * machine. Undefined means no machine is connected now; each receives the keyring when it connects.
 * `conflict` means another manager published on top of the revision `ifRevision` names.
 */
export async function publishRelayKeyring(
  namespace: RelayNamespace,
  workspaceId: string,
  keyring: string,
  ifRevision?: number
): Promise<{ status: number; body: string } | undefined | 'conflict'> {
  const frame: PiDeviceRelayFrame = { type: 'keyring', id: frameId(), keyring }
  const query = ifRevision === undefined ? '' : `?ifRevision=${ifRevision}`
  const response = await relayObject(namespace, workspaceId, `/keyring${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(frame),
  })
  if (response.status === 412) return 'conflict'
  if (response.status === 409) return undefined
  if (response.status !== 200) throw new Error('PI_DEVICE_RELAY_UNAVAILABLE')
  const answer = parsePiDeviceRelayResponse(await response.text())
  if (!answer || answer.id !== frame.id) throw new Error('PI_DEVICE_RELAY_UNAVAILABLE')
  return { status: answer.status, body: answer.body }
}

/** Closes a revoked machine's relay socket now; it is refused when it reconnects. */
export async function disconnectRelayDevice(
  namespace: RelayNamespace,
  workspaceId: string,
  runtimeNodeRefId: string
): Promise<void> {
  const response = await relayObject(namespace, workspaceId, '/disconnect', {
    method: 'POST',
    headers: { 'x-pi-relay-device': runtimeNodeRefId },
  })
  if (response.status !== 200) throw new Error('PI_DEVICE_RELAY_UNAVAILABLE')
}

/** Calls the workspace's relay object directly; the worker has already authorized the caller. */
export function relayObject(
  namespace: RelayNamespace,
  workspaceId: string,
  path: string,
  init: RequestInit = {}
): Promise<Response> {
  return relayStub(namespace, workspaceId).fetch(new Request(`${RELAY_ORIGIN}${path}`, init))
}
