import { Cause, Deferred, Effect, Exit, Fiber, Semaphore } from 'effect'
import { keepAliveUntil } from './background-task'
import { runEffectPromise, settledStep } from './effect/promise-boundary'
import { createSyncRateLimiter } from './device-sync-rate-limit'
import {
  isBackgroundAgentRef,
  isPiDeviceOctyHostChoice,
  parsePiDeviceBackgroundChange,
  parsePiDeviceBackgroundHold,
  parsePiDeviceOctyHost,
  parsePiDeviceRelayFrame,
  parsePiDeviceRelayResponse,
  PI_DEVICE_RELAY_LONG_TIMEOUT_MS,
  PI_DEVICE_RELAY_TIMEOUT_MS,
  PI_RELAY_CONTENT_KEY_VERSIONS,
  PI_RELAY_SESSION_APPROVAL_LIMIT,
  PI_RELAY_SESSION_APPROVAL_PERSON_LIMIT,
  RELAY_APPROVALS_PERSON_LIMIT_CODE,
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
  type PiDeviceBackgroundHold,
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
  /** Native Worker owner for background persistence and serialized queue delivery. */
  waitUntil?(work: Promise<unknown>): void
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
export const KEYRING_REVISIONS_KEPT = 1000
/** The most revisions one read hands back. */
export const KEYRING_REVISIONS_PAGE = 64
/** What a Pi host answers to a keyring more than one revision past the one it holds. */
const KEYRING_PATH_REQUIRED = 'RELAY_KEYRING_PATH_REQUIRED'
function keyringRevisionKey(revision: number): string {
  return `${KEYRING_REVISION_PREFIX}${String(revision).padStart(12, '0')}`
}
/** The revision a machine holds, when it answered that it must be walked from there. */
function keyringPathFrom(
  answer:
    | {
        status: number
        body: string
      }
    | null
    | undefined
) {
  if (answer?.status !== 409) return undefined
  try {
    const body = JSON.parse(answer.body) as {
      code?: unknown
      revision?: unknown
    } | null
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
/** The most machines one presence list names: what `parsePiDeviceRelayPresence` accepts. */
export const PRESENCE_MACHINES = 256
/** The workspace's Octy host choice (Settings › Octy, "Runs on"): {@link PiDeviceOctyHost}. */
const OCTY_HOST_KEY = 'octy-host'
/** One agent's background work, by its Adea id: {@link PiDeviceBackgroundHold} (adea#442). */
const BACKGROUND_PREFIX = 'background:'
const QUEUE_PREFIX = 'queue:'
const RESULT_PREFIX = 'result:'
/** When each kept answer expires, `<time>:<command id>`, so a sweep never reads the answers. */
const RESULT_EXPIRY_PREFIX = 'result-expiry:'
/** A queued command that is out to its machine now, by command id, until its answer is kept. */
const FLIGHT_PREFIX = 'flight:'
/** How long past the answer wait a marker still stands: one left by a restarted object lapses. */
const FLIGHT_GRACE_MS = 60000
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
/** Routing and size of one queued command, kept in memory so enqueue need not read every envelope. */
type QueueMeta = {
  key: string
  commandId: string
  expiresAt: number
  bytes: number
}
/** Why the relay did not keep a command for an offline machine. */
export type RelayQueueRefusal =
  | 'RELAY_ENVELOPE_LIFETIME_INVALID'
  | 'RELAY_QUEUE_FULL'
  | 'RELAY_ENVELOPE_INVALID'
type PendingRelayAnswer<Socket extends RelaySocket> = {
  socket: Socket
  settle: (
    frame: {
      status: number
      body: string
    } | null
  ) => void
}
type WrapCheckModule = typeof import('./content-key-wrap-check')
let contentKeyWrapCheckModule: WrapCheckModule | undefined
let wrapKeyringCache:
  | {
      text: string | undefined
      keyring: ReturnType<WrapCheckModule['wrapCheckKeyring']>
    }
  | undefined
function loadContentKeyWrapCheck(): Promise<WrapCheckModule> {
  if (contentKeyWrapCheckModule) return Promise.resolve(contentKeyWrapCheckModule)
  return import('./content-key-wrap-check').then((loaded) => {
    contentKeyWrapCheckModule = loaded
    return loaded
  })
}
export class PiDeviceRelayHub<Socket extends RelaySocket = RelaySocket> {
  readonly #pending = new Map<string, PendingRelayAnswer<Socket>>()
  readonly #pendingBySocket = new WeakMap<Socket, number>()
  readonly #closedSockets = new WeakSet<Socket>()
  readonly #replacedSockets = new WeakSet<Socket>()
  /** Each machine's delivery of its queued commands, one at a time, so none runs twice or early. */
  readonly #drains = new Map<string, Deferred.Deferred<number>>()
  /** Incremented whenever a hub write changes one machine's queue; lets a drain reuse its snapshot. */
  readonly #queueVersions = new Map<string, number>()
  /** Lazily built command id -> first queue key index, so one lookup does not scan every machine. */
  #queueIndex: Map<string, string> | undefined
  /** Per-machine queue summaries, invalidated on every write this hub makes. */
  readonly #queueMeta = new Map<string, QueueMeta[]>()
  /** Validated stored approvals by exact field contents, so unchanged reads skip re-parsing. */
  readonly #approvalParseCache = new Map<string, PiRelaySessionApproval | null>()
  /** Content-key publications run one at a time: each checks signatures between its read and write. */
  readonly #contentKeyPublication = Semaphore.makeUnsafe(1)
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
   *
   * With `handover` the machine says its last socket still works: that one gets nothing new, and
   * ends once the requests it already carried are answered or time out.
   */
  connect(socket: Socket, runtimeNodeRefId: string, expiresAt: number, handover = false): void {
    for (const previous of this.state.getWebSockets()) {
      const attachment = previous.deserializeAttachment() as {
        runtimeNodeRefId?: unknown
      } | null
      if (deviceIdOf(attachment) !== runtimeNodeRefId) continue
      if (handover && this.#carries(previous)) {
        previous.serializeAttachment({
          ...(attachment as object),
          replaced: true,
        })
        this.#replacedSockets.add(previous)
      } else this.#close(previous, 'replaced')
    }
    socket.serializeAttachment({ runtimeNodeRefId, expiresAt })
    this.state.acceptWebSocket(socket, [runtimeNodeRefId])
    this.#retain(runEffectPromise(this.#seenEffect(runtimeNodeRefId)))
    this.#retain(runEffectPromise(this.#sweepResultsEffect()))
  }
  /**
   * Hands a newly connected machine the newest keyring and waits for its answer. True when the
   * machine took it, or when there is no keyring to hand over; false when it refused it, failed or
   * did not answer in time.
   */
  sendStoredKeyringEffect(socket: Socket): Effect.Effect<boolean> {
    return Effect.gen({ self: this }, function* () {
      const keyring = yield* settledStep(async () => this.state.storage?.get(KEYRING_KEY))
      if (typeof keyring !== 'string') return true
      const answer = yield* this.#handOverKeyringEffect(keyring, (frame, serialized) =>
        this.#sendEffect(socket, frame, undefined, serialized)
      )
      return answer !== null && answer !== undefined && answer.status >= 200 && answer.status < 300
    })
  }
  /**
   * Hands a machine a keyring. When the machine answers that it holds an older one it must walk
   * from (409 RELAY_KEYRING_PATH_REQUIRED, CP190-F46), it is handed each kept revision after that
   * one in turn, oldest first, and then the keyring again: the machine checks every step's digest
   * link. A revision the relay does not keep ends the walk with the machine's refusal.
   */
  #handOverKeyringEffect(
    keyring: string,
    send: (
      frame: PiDeviceRelayFrame,
      serialized?: string
    ) => Effect.Effect<
      | {
          status: number
          body: string
        }
      | null
      | undefined
    >,
    resend: (
      frame: PiDeviceRelayFrame,
      serialized?: string
    ) => Effect.Effect<
      | {
          status: number
          body: string
        }
      | null
      | undefined
    > = send,
    encodedKeyring?: string
  ): Effect.Effect<
    | {
        status: number
        body: string
      }
    | null
    | undefined
  > {
    return Effect.gen({ self: this }, function* () {
      const encoded = encodedKeyring ?? JSON.stringify(keyring)
      const transmit = (
        target: (
          frame: PiDeviceRelayFrame,
          serialized?: string
        ) => Effect.Effect<
          | {
              status: number
              body: string
            }
          | null
          | undefined
        >,
        id: string,
        payload: string = keyring,
        encodedPayload: string = encoded
      ) =>
        target(
          { type: 'keyring', id, keyring: payload },
          `{"type":"keyring","id":${JSON.stringify(id)},"keyring":${encodedPayload}}`
        )
      const answer = yield* transmit(send, frameId())
      const from = keyringPathFrom(answer)
      if (from === undefined) return answer
      const newest = keyringRevision(keyring)
      if (newest - from > KEYRING_REVISIONS_KEPT) return answer
      for (let revision = from + 1; revision < newest; revision += 1) {
        const step = yield* this.storedKeyringRevisionEffect(revision)
        if (step === undefined) return answer
        const stepAnswer = yield* transmit(resend, frameId(), step, JSON.stringify(step))
        if (!stepAnswer || stepAnswer.status < 200 || stepAnswer.status >= 300) return stepAnswer
      }
      return yield* transmit(resend, frameId())
    })
  }
  /**
   * Brings a machine that just connected up to date: first the newest keyring, then the commands
   * kept for it. A command kept while the machine was offline goes out only after the machine took
   * the keyring, so a session revoked in the meantime is refused by the machine instead of being
   * checked against the keyring the machine held before. When the machine does not take the
   * keyring, the commands stay queued for its next connection or until they expire. The keyring
   * hand-over counts as part of the delivery, so a command sent meanwhile waits behind the kept ones.
   */
  catchUpEffect(socket: Socket, deviceId: string): Effect.Effect<number> {
    return Effect.gen({ self: this }, function* () {
      return yield* this.#serialEffect(deviceId, () =>
        Effect.gen({ self: this }, function* () {
          if (!(yield* this.sendStoredKeyringEffect(socket))) return 0
          if (this.current(deviceId) !== socket) return 0
          return yield* this.#drainEffect(deviceId)
        })
      )
    })
  }
  /**
   * Resolves once the machine's queued commands have gone out, so a command sent now cannot pass
   * one that was kept earlier. It follows the current delivery, not the one running when it was
   * called: when a newer socket replaces the machine's connection meanwhile, that socket's keyring
   * hand-over and catch-up are chained behind the old delivery and must finish first too.
   */
  drainedEffect(deviceId: string): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      let current = this.#drains.get(deviceId)
      while (current) {
        const completed = yield* Effect.exit(Deferred.await(current))
        if (Exit.isFailure(completed) && Cause.hasInterrupts(completed.cause))
          return yield* Effect.failCause(completed.cause)
        const next = this.#drains.get(deviceId)
        if (next === current) return
        current = next
      }
    })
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
  publishKeyringEffect(
    keyring: string,
    revision: number,
    ifRevision?: number
  ): Effect.Effect<
    | {
        status: number
        body: string
      }
    | null
    | undefined
    | 'conflict'
  > {
    return Effect.gen({ self: this }, function* () {
      const stored = yield* settledStep(async () => this.state.storage?.get(KEYRING_KEY))
      const storedRevision =
        stored === keyring ? 0 : typeof stored === 'string' ? keyringRevision(stored) : 0
      // Only a newer revision replaces the stored one, and only when the worker verified it against
      // exactly the stored one: never a lower revision, nor a second keyring at the same revision
      // (which machines refuse as equivocation). The very keyring stored is handed over again.
      if (stored !== keyring) {
        if (revision <= storedRevision) return 'conflict'
        if (ifRevision !== undefined && storedRevision !== ifRevision) return 'conflict'
        // The revision history and its head describe one accepted keyring. An interrupted
        // publisher waits until both are stored before its request scope can close.
        yield* Effect.uninterruptible(
          Effect.gen({ self: this }, function* () {
            // The revision it replaces is kept too: one stored before revisions were kept is not lost.
            if (typeof stored === 'string' && storedRevision > 0)
              yield* settledStep(async () =>
                this.state.storage?.put(keyringRevisionKey(storedRevision), stored)
              )
            yield* settledStep(async () =>
              this.state.storage?.put(keyringRevisionKey(revision), keyring)
            )
            yield* settledStep(async () => this.state.storage?.put(KEYRING_KEY, keyring))
            if (revision > KEYRING_REVISIONS_KEPT)
              yield* settledStep(async () =>
                this.state.storage?.delete(keyringRevisionKey(revision - KEYRING_REVISIONS_KEPT))
              )
          })
        )
      }
      const live = this.#live()
      if (live.length === 0) return undefined
      const devices = live.map(({ deviceId }) => deviceId)
      // Every connected machine gets it; the signer's answer is the publisher's, when it is on.
      const encodedKeyring = JSON.stringify(keyring)
      const answers = yield* Effect.all(
        live.map(({ socket, deviceId }) =>
          this.#handOverKeyringEffect(
            keyring,
            (frame, serialized) =>
              this.#sendLiveOrCurrentEffect(socket, deviceId, frame, serialized),
            (frame, serialized) => this.#forwardWithTextEffect(frame, deviceId, serialized),
            encodedKeyring
          )
        ),
        { concurrency: 'unbounded' }
      )
      const signer = devices.indexOf(keyringSignerDevice(keyring) ?? '')
      return answers[signer >= 0 ? signer : 0]
    })
  }
  /** The newest keyring a manager device published, or undefined before the first one. */
  storedKeyringEffect(): Effect.Effect<string | undefined> {
    return Effect.gen({ self: this }, function* () {
      const keyring = yield* settledStep(async () => this.state.storage?.get(KEYRING_KEY))
      return typeof keyring === 'string' ? keyring : undefined
    })
  }
  /** One kept keyring revision, or undefined when the relay does not keep it. */
  storedKeyringRevisionEffect(revision: number): Effect.Effect<string | undefined> {
    return Effect.gen({ self: this }, function* () {
      const kept = yield* settledStep(async () =>
        this.state.storage?.get(keyringRevisionKey(revision))
      )
      if (typeof kept === 'string') return kept
      const newest = yield* this.storedKeyringEffect()
      return newest !== undefined && keyringRevision(newest) === revision ? newest : undefined
    })
  }
  /**
   * The kept revisions after `after` and before the newest, oldest first, at most
   * KEYRING_REVISIONS_PAGE of them: what a device that holds revision `after` walks through to
   * reach the newest. It stops at the first revision the relay does not keep.
   */
  storedKeyringRevisionsEffect(after: number): Effect.Effect<string[]> {
    return Effect.gen({ self: this }, function* () {
      const newest = yield* this.storedKeyringEffect()
      if (newest === undefined) return []
      const end = Math.min(keyringRevision(newest), after + 1 + KEYRING_REVISIONS_PAGE)
      const revisions: string[] = []
      for (let revision = after + 1; revision < end; revision += 1) {
        const kept = yield* this.storedKeyringRevisionEffect(revision)
        if (kept === undefined) break
        revisions.push(kept)
      }
      return revisions
    })
  }
  /**
   * Keeps the wraps of the workspace content key the manager devices published, the newest
   * versions for each recipient. Each wrap is sealed to its recipient and signed by a manager;
   * the relay can neither open one nor make one, and keeps only those a current manager of the
   * stored keyring signed for a key that keyring lists. `refused` when any is not, or when there is
   * no keyring to check against; `taken` when another manager started the version first.
   */
  publishContentKeyWrapsEffect(
    wraps: readonly PiRelayContentKeyWrap[],
    creates?: number
  ): Effect.Effect<'kept' | 'taken' | 'refused'> {
    return this.#contentKeyPublication.withPermit(
      Effect.gen({ self: this }, function* () {
        // The contract schemas it checks with load here, not when the Worker starts.
        const { newestSignedVersion, publishableWraps, wrapCheckKeyring } =
          yield* settledStep(loadContentKeyWrapCheck)
        const storedKeyring = yield* this.storedKeyringEffect()
        let keyring
        if (wrapKeyringCache !== undefined && wrapKeyringCache.text === storedKeyring)
          keyring = wrapKeyringCache.keyring
        else {
          keyring = wrapCheckKeyring(storedKeyring)
          wrapKeyringCache = { text: storedKeyring, keyring }
        }
        if (!keyring) return 'refused'
        const stored = yield* this.#contentKeyWrapsEffect()
        // A wrap sent again just as it is kept changes nothing, so it is not checked again.
        const changed: PiRelayContentKeyWrap[] = []
        const serializedKept = new Map<string, Map<number, string | undefined>>()
        for (const item of wraps) {
          const { recipientKeyId, ckv, wrap } = item
          const kept = stored[recipientKeyId]?.find((entry) => entry.ckv === ckv)
          if (kept === undefined) {
            changed.push(item)
            continue
          }
          let byCkv = serializedKept.get(recipientKeyId)
          if (byCkv === undefined) serializedKept.set(recipientKeyId, (byCkv = new Map()))
          let keptJson: string | undefined
          if (byCkv.has(ckv)) keptJson = byCkv.get(ckv)
          else {
            keptJson = JSON.stringify(kept)
            byCkv.set(ckv, keptJson)
          }
          if (keptJson !== JSON.stringify(wrap)) changed.push(item)
        }
        if (changed.length > 0 && !(yield* settledStep(() => publishableWraps(changed, keyring))))
          return 'refused'
        // A manager that starts a new version names it: only the first to start a version above
        // every one kept may, so two managers never hand out two different keys under one version
        // number. Once the keyring has several managers (version 2), a new version is taken only so
        // named. A wrap no manager signed, stored before the relay checked them, takes no number.
        const newest =
          creates !== undefined || keyring.keyringVersion === 2 || changed.length > 0
            ? yield* settledStep(() =>
                newestSignedVersion(storedContentKeyWrapValues(stored), keyring)
              )
            : 0
        if (creates !== undefined) {
          if (creates <= newest || wraps.some((wrap) => wrap.ckv > creates)) return 'taken'
        } else if (keyring.keyringVersion === 2 && wraps.some((wrap) => wrap.ckv > newest))
          return 'taken'
        if (changed.length === 0) return 'kept'
        // Those unsigned newer versions would also hold the places of real ones, so they go now.
        for (const [recipientKeyId, kept] of Object.entries(stored)) {
          if (!kept.some((entry) => Number(entry.ckv) > newest)) continue
          stored[recipientKeyId] = kept.filter((entry) => Number(entry.ckv) <= newest)
        }
        for (const { recipientKeyId, ckv, wrap } of changed) {
          const kept = (stored[recipientKeyId] ?? []).filter((entry) => entry.ckv !== ckv)
          stored[recipientKeyId] = [wrap, ...kept]
            .toSorted((left, right) => Number(right.ckv) - Number(left.ckv))
            .slice(0, PI_RELAY_CONTENT_KEY_VERSIONS)
        }
        yield* settledStep(async () => this.state.storage?.put(CONTENT_KEYS_KEY, stored))
        return 'kept'
      })
    )
  }
  /** One recipient's wraps, newest version first. */
  contentKeyWrapsEffect(recipientKeyId: string): Effect.Effect<readonly Record<string, unknown>[]> {
    return Effect.gen({ self: this }, function* () {
      return (yield* this.#contentKeyWrapsEffect())[recipientKeyId] ?? []
    })
  }
  #contentKeyWrapsEffect(): Effect.Effect<Record<string, Record<string, unknown>[]>> {
    return Effect.gen({ self: this }, function* () {
      const stored = yield* settledStep(async () => this.state.storage?.get(CONTENT_KEYS_KEY))
      return stored !== null && typeof stored === 'object' && !Array.isArray(stored)
        ? { ...(stored as Record<string, Record<string, unknown>[]>) }
        : {}
    })
  }
  /**
   * Holds one session's request for a manager device to approve its signing key. Asking again with
   * the same keys answers the request that still waits. Returns null when the workspace, or this
   * person alone, already has as many unanswered requests as the relay holds. Approving is a
   * manager device's alone: it signs the key into the keyring after its person compares the key.
   */
  requestSessionApprovalEffect(
    input: Omit<
      PiRelaySessionApproval,
      'requestId' | 'requestedAt' | 'expiresAt' | 'denialSignature'
    >,
    retryRequestId?: string
  ): Effect.Effect<PiRelaySessionApproval | null> {
    return Effect.gen({ self: this }, function* () {
      const outcome = yield* this.requestSessionApprovalOutcomeEffect(input, retryRequestId)
      return 'approval' in outcome ? outcome.approval : null
    })
  }
  /** The same request, saying which limit refused it so a caller need not read approvals twice. */
  requestSessionApprovalOutcomeEffect(
    input: Omit<
      PiRelaySessionApproval,
      'requestId' | 'requestedAt' | 'expiresAt' | 'denialSignature'
    >,
    retryRequestId?: string
  ): Effect.Effect<{ approval: PiRelaySessionApproval } | { refusal: 'full' | 'person' }> {
    return Effect.gen({ self: this }, function* () {
      let waiting = yield* this.#approvalsEffect()
      let previousIndex = -1
      for (let index = 0; index < waiting.length; index += 1) {
        const approval = waiting[index]!
        if (
          approval.principalId === input.principalId &&
          approval.deviceId === input.deviceId &&
          approval.signingPublicKey === input.signingPublicKey &&
          approval.encryptionPublicKey === input.encryptionPublicKey
        ) {
          previousIndex = index
          break
        }
      }
      if (previousIndex >= 0) {
        const previous = waiting[previousIndex]!
        if (!previous.denialSignature || previous.requestId !== retryRequestId)
          return { approval: previous }
        waiting = [...waiting.slice(0, previousIndex), ...waiting.slice(previousIndex + 1)]
      }
      let unanswered = 0
      let atPersonLimit = 0
      for (const approval of waiting) {
        if (approval.denialSignature) continue
        unanswered += 1
        if (approval.principalId === input.principalId) atPersonLimit += 1
      }
      if (atPersonLimit >= PI_RELAY_SESSION_APPROVAL_PERSON_LIMIT) return { refusal: 'person' }
      if (unanswered >= PI_RELAY_SESSION_APPROVAL_LIMIT) return { refusal: 'full' }
      const at = this.now()
      const approval = {
        requestId: frameId(),
        ...input,
        requestedAt: new Date(at).toISOString(),
        expiresAt: new Date(at + PI_RELAY_SESSION_APPROVAL_TTL_MS).toISOString(),
      }
      yield* settledStep(async () => this.state.storage?.put(APPROVALS_KEY, [...waiting, approval]))
      return { approval }
    })
  }
  /** One principal's unexpired approval requests and verified denials. */
  sessionApprovalsEffect(principalId: string): Effect.Effect<PiRelaySessionApproval[]> {
    return Effect.gen({ self: this }, function* () {
      return yield* this.#approvalsEffect((raw) => raw.principalId === principalId)
    })
  }
  /** Every member's unanswered requests, oldest first, for the manager devices. */
  allSessionApprovalsEffect(): Effect.Effect<PiRelaySessionApproval[]> {
    return Effect.gen({ self: this }, function* () {
      return yield* this.#approvalsEffect((raw) => raw.denialSignature === undefined)
    })
  }
  /** Removes one of a principal's waiting requests once it is answered. */
  closeSessionApprovalEffect(principalId: string, requestId: string): Effect.Effect<boolean> {
    return Effect.gen({ self: this }, function* () {
      const waiting = yield* this.#approvalsEffect()
      const kept: PiRelaySessionApproval[] = []
      let removed = false
      for (const approval of waiting) {
        if (
          approval.principalId === principalId &&
          approval.requestId === requestId &&
          approval.denialSignature === undefined
        ) {
          removed = true
          continue
        }
        kept.push(approval)
      }
      if (!removed) return false
      yield* settledStep(async () => this.state.storage?.put(APPROVALS_KEY, kept))
      return true
    })
  }
  /** The workspace route has verified this decision with a manager device's key. */
  denySessionApprovalEffect(
    principalId: string,
    requestId: string,
    denialSignature: string
  ): Effect.Effect<boolean> {
    return Effect.gen({ self: this }, function* () {
      const all = yield* this.#approvalsEffect()
      const target = all.find(
        (approval) =>
          approval.principalId === principalId &&
          approval.requestId === requestId &&
          approval.deviceId !== undefined
      )
      if (!target) return false
      if (target.denialSignature) return target.denialSignature === denialSignature
      const expiresAt = new Date(this.now() + PI_RELAY_SESSION_APPROVAL_TTL_MS).toISOString()
      const pending: PiRelaySessionApproval[] = []
      const denials: PiRelaySessionApproval[] = []
      for (const approval of all) {
        if (approval === target) continue
        if (approval.denialSignature) denials.push(approval)
        else pending.push(approval)
      }
      denials.push({ ...target, denialSignature, expiresAt })
      const keptDenials = denials.slice(-PI_RELAY_SESSION_APPROVAL_LIMIT)
      yield* settledStep(async () =>
        this.state.storage?.put(APPROVALS_KEY, [...pending, ...keptDenials])
      )
      return true
    })
  }
  #approvalsEffect(
    filter?: (raw: Record<string, unknown>) => boolean
  ): Effect.Effect<PiRelaySessionApproval[]> {
    return Effect.gen({ self: this }, function* () {
      const stored = yield* settledStep(async () => this.state.storage?.get(APPROVALS_KEY))
      const at = this.now()
      const approvals: PiRelaySessionApproval[] = []
      for (const raw of Array.isArray(stored) ? stored : []) {
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
        const record = raw as Record<string, unknown>
        if (filter && !filter(record)) continue
        const expiresAt = record.expiresAt
        if (typeof expiresAt !== 'string') continue
        if (!(at < Date.parse(expiresAt))) continue
        const cacheKey = approvalCacheKey(record)
        let approval: PiRelaySessionApproval | null
        if (cacheKey !== null && this.#approvalParseCache.has(cacheKey)) {
          const cached = this.#approvalParseCache.get(cacheKey)!
          approval = cached === null ? null : { ...cached }
        } else {
          approval = parsePiRelaySessionApproval(record)
          if (cacheKey !== null) {
            if (this.#approvalParseCache.size >= 256) {
              const oldest = this.#approvalParseCache.keys().next().value
              if (oldest !== undefined) this.#approvalParseCache.delete(oldest)
            }
            this.#approvalParseCache.set(cacheKey, approval === null ? null : { ...approval })
          }
        }
        if (approval) approvals.push(approval)
      }
      return approvals
    })
  }
  /** The machines connected now, as their Control Plane runtime node references. */
  connectedDevices(): string[] {
    return this.#live().map(({ deviceId }) => deviceId)
  }
  /** The socket that serves one machine now, closing any whose authority has expired. */
  current(deviceId: string): Socket | undefined {
    return this.#live().find((live) => live.deviceId === deviceId)?.socket
  }
  #live(): {
    socket: Socket
    deviceId: string
  }[] {
    const live: {
      socket: Socket
      deviceId: string
    }[] = []
    for (const socket of this.state.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as {
        expiresAt?: unknown
        replaced?: unknown
        runtimeNodeRefId?: unknown
      } | null
      const expiresAt = attachment?.expiresAt
      const deviceId = deviceIdOf(attachment)
      if (typeof expiresAt !== 'number' || !(this.now() < expiresAt) || !deviceId)
        this.#close(socket, 'expired')
      else if (attachment?.replaced === true) {
        this.#replacedSockets.add(socket)
        this.#endReplaced(socket, attachment)
      } else live.push({ socket, deviceId })
    }
    return live
  }
  #carries(socket: Socket): boolean {
    return (this.#pendingBySocket.get(socket) ?? 0) > 0
  }
  #deletePending(requestId: string, owned: PendingRelayAnswer<Socket>): void {
    if (this.#pending.get(requestId) !== owned) return
    this.#pending.delete(requestId)
    const count = this.#pendingBySocket.get(owned.socket)
    if (count === undefined || count <= 1) this.#pendingBySocket.delete(owned.socket)
    else this.#pendingBySocket.set(owned.socket, count - 1)
  }
  /** Closes a socket a newer one took over from, once nothing it carried is still unanswered. */
  #endReplaced(socket: Socket, attachment?: { replaced?: unknown } | null): void {
    const state = attachment ?? (socket.deserializeAttachment() as { replaced?: unknown } | null)
    if (state?.replaced === true && !this.#carries(socket)) this.#close(socket, 'replaced')
  }
  /**
   * Each machine the relay has seen: online while it holds a live socket, with the time it last
   * connected or disconnected. The relay records only that time; it is routing metadata. The list
   * is bounded: machines online now come first, then those seen most recently.
   */
  presenceEffect(): Effect.Effect<PiDeviceRelayPresence[]> {
    return Effect.gen({ self: this }, function* () {
      const seen = yield* this.#presenceEffect()
      const online = new Set(this.connectedDevices())
      let nowIso: string | undefined
      for (const deviceId of online) {
        if (seen[deviceId] !== undefined) continue
        nowIso ??= new Date(this.now()).toISOString()
        seen[deviceId] = nowIso
      }
      const entries = Object.entries(seen) as [string, string, number?, number?][]
      // Below the bound every entry is kept, and the final sort by device id makes the
      // online/last-seen ordering irrelevant: skip parsing timestamps and sorting twice.
      if (entries.length > PRESENCE_MACHINES) {
        for (const entry of entries) {
          entry[2] = online.has(entry[0]) ? 1 : 0
          entry[3] = Date.parse(entry[1])
        }
        entries.sort((left, right) => right[2]! - left[2]! || right[3]! - left[3]!)
        entries.length = PRESENCE_MACHINES
      }
      entries.sort((left, right) => left[0].localeCompare(right[0]))
      return entries.map(([deviceId, lastSeenAt]) => ({
        deviceId,
        online: online.has(deviceId),
        lastSeenAt,
      }))
    })
  }
  /** Which machine runs Octy for the workspace; null host before anyone chose. */
  octyHostEffect(): Effect.Effect<PiDeviceOctyHost> {
    return Effect.gen({ self: this }, function* () {
      return (
        parsePiDeviceOctyHost(
          yield* settledStep(async () => this.state.storage?.get(OCTY_HOST_KEY))
        ) ?? {
          host: null,
          updatedAt: null,
        }
      )
    })
  }
  /** Keeps the workspace's Octy host choice. The worker has checked the machine and the member. */
  setOctyHostEffect(host: string | 'off' | null): Effect.Effect<PiDeviceOctyHost> {
    return Effect.gen({ self: this }, function* () {
      const chosen: PiDeviceOctyHost = { host, updatedAt: new Date(this.now()).toISOString() }
      yield* settledStep(async () => this.state.storage?.put(OCTY_HOST_KEY, chosen))
      return chosen
    })
  }
  /** Whether one agent's background work is on across the workspace; revision 0 before any change. */
  backgroundEffect(agentId: string): Effect.Effect<PiDeviceBackgroundHold> {
    return Effect.gen({ self: this }, function* () {
      return (
        parsePiDeviceBackgroundHold(
          yield* settledStep(async () => this.state.storage?.get(BACKGROUND_PREFIX + agentId))
        ) ?? { state: 'running', revision: 0, changedAt: null }
      )
    })
  }
  /**
   * Pauses or resumes it against the revision the person saw; undefined when it has moved on. The
   * first change takes any revision: until then the person saw their own machine's hold, which
   * counts separately, and the count goes on from there.
   */
  setBackgroundEffect(
    agentId: string,
    state: 'running' | 'paused',
    expectedRevision: number
  ): Effect.Effect<PiDeviceBackgroundHold | undefined> {
    return Effect.gen({ self: this }, function* () {
      const kept = yield* this.backgroundEffect(agentId)
      if (kept.revision > 0 && kept.revision !== expectedRevision) return undefined
      const next: PiDeviceBackgroundHold = {
        state,
        revision: expectedRevision + 1,
        changedAt: new Date(this.now()).toISOString(),
      }
      yield* settledStep(async () => this.state.storage?.put(BACKGROUND_PREFIX + agentId, next))
      return next
    })
  }
  #presenceEffect(): Effect.Effect<Record<string, string>> {
    return Effect.gen({ self: this }, function* () {
      const stored = yield* settledStep(async () => this.state.storage?.get(PRESENCE_KEY))
      return stored !== null && typeof stored === 'object' && !Array.isArray(stored)
        ? { ...(stored as Record<string, string>) }
        : {}
    })
  }
  #seenEffect(deviceId: string): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const storage = this.state.storage
      if (!storage) return
      const seen = yield* this.#presenceEffect()
      seen[deviceId] = new Date(this.now()).toISOString()
      const entries = Object.entries(seen) as [string, string, number?][]
      for (const entry of entries) entry[2] = Date.parse(entry[1])
      entries.sort((left, right) => right[2]! - left[2]!)
      const kept = entries.slice(0, PRESENCE_MACHINES)
      yield* settledStep(async () => storage.put(PRESENCE_KEY, Object.fromEntries(kept)))
    })
  }
  /**
   * Sends one request to the machine it names. Returns undefined when that machine is not
   * connected, so the request was never delivered, and null when it was sent but no valid answer
   * came back.
   */
  forwardEffect(
    request: PiDeviceRelayFrame,
    deviceId: string,
    waitMs?: number
  ): Effect.Effect<
    | {
        status: number
        body: string
      }
    | null
    | undefined
  > {
    return Effect.gen({ self: this }, function* () {
      const socket = this.current(deviceId)
      if (!socket) return undefined
      return yield* this.#sendEffect(socket, request, waitMs)
    })
  }
  #forwardWithTextEffect(
    request: PiDeviceRelayFrame,
    deviceId: string,
    serialized?: string
  ): Effect.Effect<
    | {
        status: number
        body: string
      }
    | null
    | undefined
  > {
    return Effect.gen({ self: this }, function* () {
      const socket = this.current(deviceId)
      if (!socket) return undefined
      return yield* this.#sendEffect(socket, request, undefined, serialized)
    })
  }
  /** Sends to the connection a batch already saw live, revalidating only that socket. */
  #sendLiveOrCurrentEffect(
    socket: Socket,
    deviceId: string,
    request: PiDeviceRelayFrame,
    serialized?: string
  ): Effect.Effect<
    | {
        status: number
        body: string
      }
    | null
    | undefined
  > {
    return Effect.gen({ self: this }, function* () {
      const attachment = socket.deserializeAttachment() as {
        expiresAt?: unknown
        replaced?: unknown
        runtimeNodeRefId?: unknown
      } | null
      const expiresAt = attachment?.expiresAt
      if (
        this.#closedSockets.has(socket) ||
        attachment?.replaced === true ||
        typeof expiresAt !== 'number' ||
        !(this.now() < expiresAt) ||
        deviceIdOf(attachment) !== deviceId
      )
        return yield* this.#forwardWithTextEffect(request, deviceId, serialized)
      return yield* this.#sendEffect(socket, request, undefined, serialized)
    })
  }
  #sendEffect(
    socket: Socket,
    request: PiDeviceRelayFrame,
    waitMs: number = this.timeoutMs,
    serialized?: string
  ): Effect.Effect<{ status: number; body: string } | null> {
    return Effect.scoped(
      Effect.gen({ self: this }, function* () {
        if (this.#pending.has(request.id)) return null
        const answer = yield* Deferred.make<{ status: number; body: string } | null>()
        const lease = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const owned: PendingRelayAnswer<Socket> = {
              socket,
              settle: (frame: { status: number; body: string } | null) => {
                this.#deletePending(request.id, owned)
                // WebSocket callbacks are the native completion boundary for this scoped wait.
                // Native socket callbacks may replace a connection and start its catch-up in
                // one turn. Resume waiters afterward, once that new delivery is registered.
                queueMicrotask(() => Deferred.doneUnsafe(answer, Effect.succeed(frame)))
              },
            }
            this.#pending.set(request.id, owned)
            this.#pendingBySocket.set(socket, (this.#pendingBySocket.get(socket) ?? 0) + 1)
            return owned
          }),
          (owned) =>
            Effect.sync(() => {
              this.#deletePending(request.id, owned)
              if (this.#replacedSockets.has(socket)) this.#endReplaced(socket)
            })
        )
        yield* Effect.sync(() => {
          try {
            socket.send(serialized ?? JSON.stringify(request))
          } catch {
            lease.settle(null)
          }
        })
        return yield* Deferred.await(answer).pipe(
          Effect.timeoutOrElse({
            duration: waitMs,
            orElse: () => Effect.succeed(null),
          })
        )
      })
    )
  }

  /**
   * Keeps one sealed command for a machine that is offline, for that machine only. The command
   * must name its own expiry, at most 15 minutes after it was issued, and the machine's queue holds at most 32
   * commands and 1 MiB. Returns why it was not kept, or the expiry it is kept until.
   */
  enqueueEffect(input: {
    deviceId: string
    principalId: string
    frame: PiDeviceRelayEnvelopeFrame
  }): Effect.Effect<
    | {
        expiresAt: number
      }
    | RelayQueueRefusal
  > {
    return Effect.gen({ self: this }, function* () {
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
      const queued = yield* this.#queueMetaEffect(input.deviceId)
      const bytes = queued.reduce((sum, entry) => sum + entry.bytes, 0)
      if (
        queued.length >= PI_DEVICE_RELAY_QUEUE_LIMIT ||
        bytes + input.frame.envelope.length > PI_DEVICE_RELAY_QUEUE_BYTES ||
        (yield* this.#waitingEffect(commandId)) !== undefined ||
        (yield* this.#flightEffect(commandId)) !== undefined ||
        (yield* this.#resultEffect(commandId)) !== undefined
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
      const last = queued.at(-1)?.key.split(':')[2]
      const position = Math.max(at, last === undefined ? 0 : Number(last) + 1)
      const queueKey = `${QUEUE_PREFIX}${input.deviceId}:${String(position).padStart(15, '0')}:${input.frame.id}`
      yield* this.#commitQueueWriteEffect(
        input.deviceId,
        () => storage.put(queueKey, entry),
        () => {
          const meta = { key: queueKey, commandId, expiresAt, bytes: input.frame.envelope.length }
          const cached = this.#queueMeta.get(input.deviceId)
          if (cached === queued) cached.push(meta)
          else this.#queueMeta.set(input.deviceId, [...queued, meta])
          if (this.#queueIndex !== undefined && !this.#queueIndex.has(commandId))
            this.#queueIndex.set(commandId, queueKey)
        }
      )
      return { expiresAt }
    })
  }
  /** A storage mutation and its in-memory bookkeeping settle together even if its HTTP waiter
   * is cancelled. A failed write has uncertain disposition; reload durable truth before reuse. */
  #commitQueueWriteEffect<A>(
    deviceId: string,
    write: () => PromiseLike<A>,
    applied: () => void
  ): Effect.Effect<A> {
    return Effect.uninterruptible(
      Effect.gen({ self: this }, function* () {
        const outcome = yield* Effect.exit(settledStep(write))
        this.#markQueueChanged(deviceId)
        if (Exit.isFailure(outcome)) {
          this.#queueMeta.delete(deviceId)
          this.#queueIndex = undefined
          return yield* Effect.failCause(outcome.cause)
        }
        applied()
        return outcome.value
      })
    )
  }
  #markQueueChanged(deviceId: string): void {
    this.#queueVersions.set(deviceId, (this.#queueVersions.get(deviceId) ?? 0) + 1)
  }
  #sortQueueMeta(kept: QueueMeta[]): QueueMeta[] {
    let sorted = true
    for (let index = 1; index < kept.length; index += 1) {
      if (kept[index - 1]!.key.localeCompare(kept[index]!.key) > 0) {
        sorted = false
        break
      }
    }
    return sorted ? kept : kept.toSorted((left, right) => left.key.localeCompare(right.key))
  }
  #removeQueueMeta(deviceId: string, key: string): void {
    const meta = this.#queueMeta.get(deviceId)
    if (!meta) return
    const index = meta.findIndex((entry) => entry.key === key)
    if (index < 0) return
    meta.splice(index, 1)
    if (meta.length === 0) this.#queueMeta.delete(deviceId)
  }
  /** One machine's queue summary, avoiding copies of every kept envelope on each enqueue. */
  #queueMetaEffect(deviceId: string): Effect.Effect<QueueMeta[]> {
    return Effect.gen({ self: this }, function* () {
      const cached = this.#queueMeta.get(deviceId)
      if (cached !== undefined) {
        let kept = cached
        for (const item of cached) {
          if (this.now() < item.expiresAt) continue
          yield* settledStep(async () => this.state.storage?.delete(item.key))
          if (this.#queueIndex?.get(item.commandId) === item.key) this.#queueIndex = undefined
          if (kept === cached) kept = cached.slice()
          const index = kept.indexOf(item)
          if (index >= 0) kept.splice(index, 1)
        }
        const sorted = this.#sortQueueMeta(kept)
        if (sorted.length === 0) this.#queueMeta.delete(deviceId)
        else this.#queueMeta.set(deviceId, sorted)
        return sorted
      }
      const storage = this.state.storage
      if (!storage) return []
      const kept: QueueMeta[] = []
      for (const [key, value] of yield* settledStep(async () =>
        storage.list({ prefix: `${QUEUE_PREFIX}${deviceId}:` })
      )) {
        const entry = value as QueuedCommand
        if (!(this.now() < entry.expiresAt)) {
          yield* settledStep(async () => storage.delete(key))
          if (this.#queueIndex?.get(entry.commandId) === key) this.#queueIndex = undefined
        } else
          kept.push({
            key,
            commandId: entry.commandId,
            expiresAt: entry.expiresAt,
            bytes: entry.envelope.length,
          })
      }
      const sorted = this.#sortQueueMeta(kept)
      if (sorted.length === 0) this.#queueMeta.delete(deviceId)
      else this.#queueMeta.set(deviceId, sorted)
      return sorted
    })
  }
  /** One machine's unexpired queued commands, oldest first, dropping each one that expired. */
  #queueEffect(deviceId: string): Effect.Effect<[string, QueuedCommand][]> {
    return Effect.gen({ self: this }, function* () {
      const storage = this.state.storage
      if (!storage) return []
      const kept: [string, QueuedCommand][] = []
      for (const [key, value] of yield* settledStep(async () =>
        storage.list({ prefix: `${QUEUE_PREFIX}${deviceId}:` })
      )) {
        const entry = value as QueuedCommand
        if (!(this.now() < entry.expiresAt)) {
          yield* settledStep(async () => storage.delete(key))
          if (this.#queueIndex?.get(entry.commandId) === key) this.#queueIndex = undefined
        } else kept.push([key, entry])
      }
      let sorted = true
      for (let index = 1; index < kept.length; index += 1) {
        if (kept[index - 1]![0].localeCompare(kept[index]![0]) > 0) {
          sorted = false
          break
        }
      }
      const ordered = sorted ? kept : kept.toSorted(([left], [right]) => left.localeCompare(right))
      if (ordered.length === 0) this.#queueMeta.delete(deviceId)
      else
        this.#queueMeta.set(
          deviceId,
          ordered.map(([key, entry]) => ({
            key,
            commandId: entry.commandId,
            expiresAt: entry.expiresAt,
            bytes: entry.envelope.length,
          }))
        )
      return ordered
    })
  }
  /**
   * Hands a machine that just connected the commands queued for it, one at a time in order. Each
   * leaves the queue only once its answer is stored, so neither a dropped socket nor a restart of
   * this object loses it; the machine's replay store answers a resent copy without running it
   * again. Its sealed answer waits for the sending
   * session for 24 hours. Only one delivery runs per machine: a second call waits for the first and
   * then delivers whatever was kept since, so two quick reconnects never send one command twice or
   * out of order.
   */
  deliverQueuedEffect(deviceId: string): Effect.Effect<number> {
    return Effect.gen({ self: this }, function* () {
      return yield* this.#serialEffect(deviceId, () => this.#drainEffect(deviceId))
    })
  }
  /** Runs one delivery for a machine after the one before it, and lets `drained` wait for it. */
  #serialEffect(deviceId: string, deliver: () => Effect.Effect<number>): Effect.Effect<number> {
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen({ self: this }, function* () {
        const previous = this.#drains.get(deviceId)
        const completed = yield* Deferred.make<number>()
        this.#drains.set(deviceId, completed)
        const work = Effect.gen(function* () {
          if (previous) yield* Effect.exit(Deferred.await(previous))
          return yield* deliver()
        }).pipe(
          Effect.exit,
          Effect.flatMap((exit) => Deferred.done(completed, exit)),
          Effect.ensuring(
            Effect.sync(() => {
              if (this.#drains.get(deviceId) === completed) this.#drains.delete(deviceId)
            })
          )
        )
        // A reconnect or HTTP waiter does not own durable delivery. The object does, and keeps
        // the runner alive until its queued command has an answer or is safely requeued.
        const worker = yield* Effect.forkDetach(work, { startImmediately: true })
        this.#retain(Effect.runPromise(Fiber.await(worker)))
        return yield* restore(Deferred.await(completed))
      })
    )
  }

  /** Starts the post-handshake catch-up in the Durable Object's background lifetime. */
  startCatchUp(socket: Socket, deviceId: string): void {
    this.#retain(runEffectPromise(this.catchUpEffect(socket, deviceId)))
  }

  #retain(work: Promise<unknown>): void {
    const settled = work.then(
      () => undefined,
      () => undefined
    )
    try {
      if (this.state.waitUntil) this.state.waitUntil(settled)
      else keepAliveUntil(settled)
    } catch {
      keepAliveUntil(settled)
    }
  }

  #drainEffect(deviceId: string): Effect.Effect<number> {
    return Effect.gen({ self: this }, function* () {
      const storage = this.state.storage
      if (!storage) return 0
      let delivered = 0
      let snapshot: [string, QueuedCommand][] | undefined
      let version = this.#queueVersions.get(deviceId) ?? 0
      // Reuse the queue snapshot while no hub write changes this machine's queue, and re-read it
      // as soon as one kept during delivery must go out in turn.
      for (;;) {
        if (snapshot !== undefined && (this.#queueVersions.get(deviceId) ?? 0) !== version) {
          snapshot = undefined
        }
        if (snapshot === undefined) {
          version = this.#queueVersions.get(deviceId) ?? 0
          snapshot = yield* this.#queueEffect(deviceId)
          if ((this.#queueVersions.get(deviceId) ?? 0) !== version) continue
        }
        if (snapshot.length === 0) break
        // Drop expired entries before sending, as a fresh list would; time can pass during a send.
        const kept: [string, QueuedCommand][] = []
        for (const item of snapshot) {
          if (this.now() < item[1].expiresAt) kept.push(item)
          else {
            yield* settledStep(async () => storage.delete(item[0]))
            this.#removeQueueMeta(deviceId, item[0])
            if (this.#queueIndex?.get(item[1].commandId) === item[0]) this.#queueIndex = undefined
          }
        }
        snapshot = kept
        if (snapshot.length === 0) {
          if ((this.#queueVersions.get(deviceId) ?? 0) !== version) continue
          break
        }
        const [key, entry] = snapshot[0]!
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
        yield* settledStep(async () => storage.put(flight, marker))
        const answer = yield* this.#sendEffect(socket, {
          type: 'envelope',
          id: entry.frameId,
          envelope: entry.envelope,
        })
        if (answer === null || answer.status === 503) {
          // No answer: the socket dropped or the machine did not answer in time, and it may have run
          // the command. Or 503: the machine's Pi host was not ready (an upgrade or restart), so the
          // command never reached it. It is still queued, so the next connection sends it again in
          // its turn; the machine's replay store answers a copy of one that ran instead of running
          // it twice.
          yield* settledStep(async () => storage.delete(flight))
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
        yield* settledStep(async () =>
          storage.put(
            `${RESULT_EXPIRY_PREFIX}${String(result.expiresAt).padStart(15, '0')}:${entry.commandId}`,
            true
          )
        )
        yield* settledStep(async () => storage.put(`${RESULT_PREFIX}${entry.commandId}`, result))
        yield* settledStep(async () => storage.delete(key))
        yield* settledStep(async () => storage.delete(flight))
        this.#removeQueueMeta(deviceId, key)
        if (this.#queueIndex?.get(entry.commandId) === key) this.#queueIndex = undefined
        snapshot.shift()
      }
      return delivered
    })
  }
  /**
   * What became of one of a principal's queued commands: still queued for its machine, answered
   * with the machine's sealed result, or undefined when the relay holds nothing of that
   * principal's under that id (never sent here, expired, or another principal's).
   */
  queuedResultEffect(
    principalId: string,
    commandId: string
  ): Effect.Effect<PiDeviceRelayQueuedResult | undefined> {
    return Effect.gen({ self: this }, function* () {
      const result = yield* this.#resultEffect(commandId)
      if (result) {
        if (result.principalId !== principalId) return undefined
        return {
          state: 'answered',
          deviceId: result.deviceId,
          status: result.status,
          body: result.body,
        }
      }
      const waiting = yield* this.#waitingEffect(commandId)
      if (waiting) {
        if (waiting.entry.principalId !== principalId) return undefined
        return {
          state: 'queued',
          deviceId: waiting.deviceId,
          expiresAt: new Date(waiting.entry.expiresAt).toISOString(),
        }
      }
      // Out to its machine now: its answer is kept here in a moment, or it goes back in the queue.
      const flight = yield* this.#flightEffect(commandId)
      if (!flight || flight.principalId !== principalId) return undefined
      return {
        state: 'queued',
        deviceId: flight.deviceId,
        expiresAt: new Date(flight.expiresAt).toISOString(),
      }
    })
  }
  /**
   * Withdraws one of a principal's commands that is still queued, so a person who chose another
   * machine instead never has it run later on the first one. False when it is not waiting.
   */
  withdrawEffect(principalId: string, commandId: string): Effect.Effect<boolean> {
    return Effect.gen({ self: this }, function* () {
      const waiting = yield* this.#waitingEffect(commandId)
      const storage = this.state.storage
      if (!waiting || waiting.entry.principalId !== principalId || !storage) return false
      // Out to its machine, it keeps its place in the queue but may already be running.
      if (yield* this.#flightEffect(commandId)) return false
      yield* this.#commitQueueWriteEffect(
        waiting.deviceId,
        () => storage.delete(waiting.key),
        () => {
          this.#removeQueueMeta(waiting.deviceId, waiting.key)
          if (this.#queueIndex?.get(commandId) === waiting.key) this.#queueIndex.delete(commandId)
        }
      )
      return true
    })
  }
  #waitingEffect(commandId: string) {
    return Effect.gen({ self: this }, function* () {
      const storage = this.state.storage
      if (!storage) return undefined
      const index = this.#queueIndex
      if (index !== undefined) {
        const key = index.get(commandId)
        if (key === undefined) return undefined
        const entry = (yield* settledStep(async () => storage.get(key))) as
          | QueuedCommand
          | undefined
        if (!entry || entry.commandId !== commandId) {
          this.#queueIndex = undefined
          return yield* this.#scanWaitingEffect(commandId)
        }
        if (!(this.now() < entry.expiresAt)) {
          yield* settledStep(async () => storage.delete(key))
          this.#removeQueueMeta(key.slice(QUEUE_PREFIX.length).split(':')[0]!, key)
          this.#queueIndex = undefined
          return undefined
        }
        return { key, entry, deviceId: key.slice(QUEUE_PREFIX.length).split(':')[0]! }
      }
      return yield* this.#scanWaitingEffect(commandId)
    })
  }
  #scanWaitingEffect(commandId: string) {
    return Effect.gen({ self: this }, function* () {
      const storage = this.state.storage
      if (!storage) return undefined
      const index = new Map<string, string>()
      let match: { key: string; entry: QueuedCommand } | undefined
      for (const [key, value] of yield* settledStep(async () =>
        storage.list({ prefix: QUEUE_PREFIX })
      )) {
        const entry = value as QueuedCommand
        if (!index.has(entry.commandId)) index.set(entry.commandId, key)
        if (match === undefined && entry.commandId === commandId) match = { key, entry }
      }
      if (!match) {
        this.#queueIndex = index
        return undefined
      }
      if (!(this.now() < match.entry.expiresAt)) {
        yield* settledStep(async () => storage.delete(match.key))
        this.#removeQueueMeta(match.key.slice(QUEUE_PREFIX.length).split(':')[0]!, match.key)
        this.#queueIndex = undefined
        return undefined
      }
      this.#queueIndex = index
      return {
        key: match.key,
        entry: match.entry,
        deviceId: match.key.slice(QUEUE_PREFIX.length).split(':')[0]!,
      }
    })
  }
  /** A queued command out to its machine now; a marker left by an object that restarted is dropped. */
  #flightEffect(commandId: string): Effect.Effect<FlightCommand | undefined> {
    return Effect.gen({ self: this }, function* () {
      const storage = this.state.storage
      const key = `${FLIGHT_PREFIX}${commandId}`
      const flight = (yield* settledStep(async () => storage?.get(key))) as
        | FlightCommand
        | undefined
      if (!flight) return undefined
      if (!(this.now() < flight.sentAt + this.timeoutMs + FLIGHT_GRACE_MS)) {
        yield* settledStep(async () => storage?.delete(key))
        return undefined
      }
      return flight
    })
  }
  /**
   * Deletes the answers whose time is up, collected or not. It runs whenever a machine connects,
   * which each does again before its connect assertion expires, so none outlives its time by long.
   */
  #sweepResultsEffect(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const storage = this.state.storage
      if (!storage) return
      const expiries = yield* settledStep(async () =>
        storage.list({ prefix: RESULT_EXPIRY_PREFIX })
      )
      for (const key of expiries.keys()) {
        const [time, commandId] = key.slice(RESULT_EXPIRY_PREFIX.length).split(':')
        if (this.now() < Number(time)) continue
        // Reading an answer past its time deletes it; one kept later under the same id stays.
        yield* this.#resultEffect(commandId!)
        yield* settledStep(async () => storage.delete(key))
      }
    })
  }
  #resultEffect(commandId: string): Effect.Effect<QueuedResult | undefined> {
    return Effect.gen({ self: this }, function* () {
      const storage = this.state.storage
      const key = `${RESULT_PREFIX}${commandId}`
      const result = (yield* settledStep(async () => storage?.get(key))) as QueuedResult | undefined
      if (!result) return undefined
      if (!(this.now() < result.expiresAt)) {
        yield* settledStep(async () => storage?.delete(key))
        return undefined
      }
      return result
    })
  }
  /** A frame from a machine. Only a well-formed answer to a request sent on that socket counts. */
  message(socket: Socket, message: unknown): void {
    if (this.#pending.size === 0) return
    const frame = parsePiDeviceRelayResponse(message)
    const pending = frame ? this.#pending.get(frame.id) : undefined
    if (!frame || !pending || pending.socket !== socket) return
    pending.settle({ status: frame.status, body: frame.body })
  }
  /** A machine's socket closed or failed: its unanswered requests fail now. */
  closed(socket: Socket): void {
    this.#closedSockets.add(socket)
    this.#drop(socket)
    const deviceId = deviceOf(socket)
    if (deviceId) this.#retain(runEffectPromise(this.#seenEffect(deviceId)))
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
    this.#closedSockets.add(socket)
    this.#drop(socket)
    try {
      socket.close(code, reason)
    } catch {
      // Already closed.
    }
  }
  #drop(socket: Socket): void {
    if (!this.#carries(socket)) return
    for (const pending of this.#pending.values())
      if (pending.socket === socket) pending.settle(null)
  }
  sendStoredKeyring(...args: Parameters<PiDeviceRelayHub<Socket>['sendStoredKeyringEffect']>) {
    return runEffectPromise(this.sendStoredKeyringEffect(...args))
  }
  catchUp(...args: Parameters<PiDeviceRelayHub<Socket>['catchUpEffect']>) {
    return runEffectPromise(this.catchUpEffect(...args))
  }
  drained(...args: Parameters<PiDeviceRelayHub<Socket>['drainedEffect']>) {
    return runEffectPromise(this.drainedEffect(...args))
  }
  publishKeyring(...args: Parameters<PiDeviceRelayHub<Socket>['publishKeyringEffect']>) {
    return runEffectPromise(this.publishKeyringEffect(...args))
  }
  storedKeyring(...args: Parameters<PiDeviceRelayHub<Socket>['storedKeyringEffect']>) {
    return runEffectPromise(this.storedKeyringEffect(...args))
  }
  storedKeyringRevision(
    ...args: Parameters<PiDeviceRelayHub<Socket>['storedKeyringRevisionEffect']>
  ) {
    return runEffectPromise(this.storedKeyringRevisionEffect(...args))
  }
  storedKeyringRevisions(
    ...args: Parameters<PiDeviceRelayHub<Socket>['storedKeyringRevisionsEffect']>
  ) {
    return runEffectPromise(this.storedKeyringRevisionsEffect(...args))
  }
  publishContentKeyWraps(
    ...args: Parameters<PiDeviceRelayHub<Socket>['publishContentKeyWrapsEffect']>
  ) {
    return runEffectPromise(this.publishContentKeyWrapsEffect(...args))
  }
  contentKeyWraps(...args: Parameters<PiDeviceRelayHub<Socket>['contentKeyWrapsEffect']>) {
    return runEffectPromise(this.contentKeyWrapsEffect(...args))
  }
  requestSessionApproval(
    ...args: Parameters<PiDeviceRelayHub<Socket>['requestSessionApprovalEffect']>
  ) {
    return runEffectPromise(this.requestSessionApprovalEffect(...args))
  }
  sessionApprovals(...args: Parameters<PiDeviceRelayHub<Socket>['sessionApprovalsEffect']>) {
    return runEffectPromise(this.sessionApprovalsEffect(...args))
  }
  allSessionApprovals(...args: Parameters<PiDeviceRelayHub<Socket>['allSessionApprovalsEffect']>) {
    return runEffectPromise(this.allSessionApprovalsEffect(...args))
  }
  closeSessionApproval(
    ...args: Parameters<PiDeviceRelayHub<Socket>['closeSessionApprovalEffect']>
  ) {
    return runEffectPromise(this.closeSessionApprovalEffect(...args))
  }
  denySessionApproval(...args: Parameters<PiDeviceRelayHub<Socket>['denySessionApprovalEffect']>) {
    return runEffectPromise(this.denySessionApprovalEffect(...args))
  }
  presence(...args: Parameters<PiDeviceRelayHub<Socket>['presenceEffect']>) {
    return runEffectPromise(this.presenceEffect(...args))
  }
  octyHost(...args: Parameters<PiDeviceRelayHub<Socket>['octyHostEffect']>) {
    return runEffectPromise(this.octyHostEffect(...args))
  }
  setOctyHost(...args: Parameters<PiDeviceRelayHub<Socket>['setOctyHostEffect']>) {
    return runEffectPromise(this.setOctyHostEffect(...args))
  }
  forward(...args: Parameters<PiDeviceRelayHub<Socket>['forwardEffect']>) {
    return runEffectPromise(this.forwardEffect(...args))
  }
  enqueue(...args: Parameters<PiDeviceRelayHub<Socket>['enqueueEffect']>) {
    return runEffectPromise(this.enqueueEffect(...args))
  }
  deliverQueued(...args: Parameters<PiDeviceRelayHub<Socket>['deliverQueuedEffect']>) {
    return runEffectPromise(this.deliverQueuedEffect(...args))
  }
  queuedResult(...args: Parameters<PiDeviceRelayHub<Socket>['queuedResultEffect']>) {
    return runEffectPromise(this.queuedResultEffect(...args))
  }
  withdraw(...args: Parameters<PiDeviceRelayHub<Socket>['withdrawEffect']>) {
    return runEffectPromise(this.withdrawEffect(...args))
  }
}
/** The machine a socket belongs to, from the attachment the relay gave it on connect. */
function deviceIdOf(attachment: unknown): string | undefined {
  const runtimeNodeRefId = (attachment as { runtimeNodeRefId?: unknown } | null)?.runtimeNodeRefId
  return typeof runtimeNodeRefId === 'string' && DEVICE_ID.test(runtimeNodeRefId)
    ? runtimeNodeRefId
    : undefined
}
function deviceOf(socket: RelaySocket): string | undefined {
  return deviceIdOf(socket.deserializeAttachment())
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
  get(id: never): {
    fetch(request: Request): Promise<Response>
  }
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
export function handleRelayObjectRequestEffect<Socket extends RelaySocket>(
  hub: PiDeviceRelayHub<Socket>,
  request: Request,
  accept: () => {
    client: unknown
    server: Socket
  }
): Effect.Effect<Response> {
  return Effect.gen(function* () {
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
      hub.connect(
        server,
        runtimeNodeRefId,
        expiresAt,
        request.headers.get('x-pi-relay-handover') === '1'
      )
      // The keyring goes first, and commands kept while the machine was offline follow it in order
      // once the machine has taken it. Neither can be awaited here: the socket opens only once this
      // answer is returned.
      hub.startCatchUp(server, runtimeNodeRefId)
      return new Response(null, { status: 101, webSocket: client } as ResponseInit)
    }
    if (url.pathname === '/envelope' && request.method === 'POST') {
      const frame = parsePiDeviceRelayFrame(yield* settledStep(async () => request.text()))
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
      yield* hub.drainedEffect(device)
      // A session that reused the keyring it last read names its revision. Unless that is still the
      // newest one, nothing is sent or kept: the session reads the new keyring and seals again, so
      // a revocation applies to its next command exactly as if it had read the keyring first.
      const sealedUnder = request.headers.get('x-pi-relay-keyring-revision')
      if (sealedUnder !== null) {
        const newest = yield* hub.storedKeyringEffect()
        if (newest === undefined || String(keyringRevision(newest)) !== sealedUnder)
          return Response.json({ code: RELAY_KEYRING_STALE }, { status: 409 })
      }
      const answer = yield* hub.forwardEffect(
        frame,
        device,
        request.headers.get('x-pi-relay-wait') === 'long'
          ? PI_DEVICE_RELAY_LONG_TIMEOUT_MS
          : undefined
      )
      if (answer !== undefined || request.headers.get('x-pi-relay-queue') !== '1')
        return answered(frame.id, answer)
      const kept = yield* hub.enqueueEffect({ deviceId: device, principalId, frame })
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
      return Response.json({ machines: yield* hub.presenceEffect() })
    // The machine picker's three relay reads in one call (`relay/machines`, adea#292): the stored
    // keyring as its text (null before the first), presence and the Octy host, each as its own
    // path answers it.
    if (url.pathname === '/machines' && request.method === 'GET') {
      const [keyring, machines, octyHost] = yield* Effect.all([
        hub.storedKeyringEffect(),
        hub.presenceEffect(),
        hub.octyHostEffect(),
      ])
      return Response.json({ keyring: keyring ?? null, presence: { machines }, octyHost })
    }
    if (url.pathname === '/octy-host' && request.method === 'GET')
      return Response.json(yield* hub.octyHostEffect())
    if (url.pathname === '/octy-host' && request.method === 'PUT') {
      let asked: unknown
      const attempt1 = yield* Effect.exit(
        Effect.gen(function* () {
          asked = JSON.parse(yield* settledStep(async () => request.text()))
        })
      )
      if (Exit.isFailure(attempt1)) {
        if (Cause.hasInterrupts(attempt1.cause)) return yield* Effect.failCause(attempt1.cause)
        return new Response(null, { status: 400 })
      }
      const host =
        asked !== null && typeof asked === 'object' && !Array.isArray(asked)
          ? (
              asked as {
                host?: unknown
              }
            ).host
          : undefined
      if (!isPiDeviceOctyHostChoice(host)) return new Response(null, { status: 400 })
      return Response.json(yield* hub.setOctyHostEffect(host))
    }
    if (url.pathname === '/background' && request.method === 'GET') {
      const agentId = url.searchParams.get('agent')
      if (!isBackgroundAgentRef(agentId)) return new Response(null, { status: 400 })
      return Response.json(yield* hub.backgroundEffect(agentId))
    }
    if (url.pathname === '/background' && request.method === 'PUT') {
      const text = yield* settledStep(async () => request.text())
      const change = yield* Effect.sync(() => {
        try {
          return parsePiDeviceBackgroundChange(JSON.parse(text))
        } catch {
          return null
        }
      })
      if (!change) return new Response(null, { status: 400 })
      const saved = yield* hub.setBackgroundEffect(
        change.agentId,
        change.state,
        change.expectedRevision
      )
      return saved ? Response.json(saved) : new Response(null, { status: 409 })
    }
    if (url.pathname === '/queued') {
      const principalId = url.searchParams.get('principal') ?? ''
      const commandId = url.searchParams.get('command') ?? ''
      if (!USER_PRINCIPAL.test(principalId) || !COMMAND_ID.test(commandId))
        return new Response(null, { status: 400 })
      if (request.method === 'GET') {
        const result = yield* hub.queuedResultEffect(principalId, commandId)
        return result ? Response.json(result) : new Response(null, { status: 404 })
      }
      if (request.method === 'DELETE')
        return new Response(null, {
          status: (yield* hub.withdrawEffect(principalId, commandId)) ? 204 : 404,
        })
    }
    if (url.pathname === '/keyring' && request.method === 'POST') {
      const frame = parsePiDeviceRelayFrame(yield* settledStep(async () => request.text()))
      const revision = frame?.type === 'keyring' ? keyringRevision(frame.keyring) : 0
      if (!frame || frame.type !== 'keyring' || revision < 1)
        return new Response(null, { status: 400 })
      const expected = url.searchParams.get('ifRevision')
      const ifRevision = expected === null ? undefined : Number(expected)
      if (ifRevision !== undefined && !(Number.isSafeInteger(ifRevision) && ifRevision >= 0))
        return new Response(null, { status: 400 })
      const published = yield* hub.publishKeyringEffect(frame.keyring, revision, ifRevision)
      if (published === 'conflict') return new Response(null, { status: 412 })
      return answered(frame.id, published)
    }
    if (url.pathname === '/keyring/revisions' && request.method === 'GET') {
      const after = Number(url.searchParams.get('after') ?? '')
      if (!Number.isSafeInteger(after) || after < 0) return new Response(null, { status: 400 })
      return Response.json({ keyrings: yield* hub.storedKeyringRevisionsEffect(after) })
    }
    if (url.pathname === '/keyring' && request.method === 'GET') {
      const keyring = yield* hub.storedKeyringEffect()
      return keyring === undefined
        ? new Response(null, { status: 404 })
        : new Response(keyring, {
            status: 200,
            headers: { 'content-type': 'application/json', [RELAY_KEYRING_GUARD_HEADER]: '1' },
          })
    }
    if (url.pathname === '/content-keys' && request.method === 'POST') {
      const wraps = parsePiRelayContentKeyWraps(
        yield* settledStep(async () => request.text()),
        url.searchParams.get('workspace') ?? ''
      )
      if (!wraps) return new Response(null, { status: 400 })
      const asked = url.searchParams.get('creates')
      const creates = asked === null ? undefined : Number(asked)
      if (creates !== undefined && !(Number.isSafeInteger(creates) && creates >= 1))
        return new Response(null, { status: 400 })
      const outcome = yield* hub.publishContentKeyWrapsEffect(wraps, creates)
      return new Response(null, { status: { kept: 204, taken: 412, refused: 403 }[outcome] })
    }
    if (url.pathname === '/content-keys' && request.method === 'GET') {
      const recipient = url.searchParams.get('recipient')
      if (!isPiRelaySenderKeyId(recipient)) return new Response(null, { status: 400 })
      return Response.json({ wraps: yield* hub.contentKeyWrapsEffect(recipient) })
    }
    if (url.pathname === '/session-approvals') {
      if (request.method === 'GET' && url.searchParams.get('all') === '1')
        return Response.json({ approvals: yield* hub.allSessionApprovalsEffect() })
      const principalId = url.searchParams.get('principal') ?? ''
      if (!USER_PRINCIPAL.test(principalId)) return new Response(null, { status: 400 })
      if (request.method === 'GET') {
        const approvals = yield* hub.sessionApprovalsEffect(principalId)
        const requestId = url.searchParams.get('request')
        if (requestId === null) return Response.json({ approvals })
        const match = approvals.find((approval) => approval.requestId === requestId)
        return match ? Response.json(match) : new Response(null, { status: 404 })
      }
      if (request.method === 'PUT') {
        const requestId = url.searchParams.get('request') ?? ''
        const signature = yield* settledStep(async () => request.text())
        if (!isPiRelayDeviceDenialSignature(signature)) return new Response(null, { status: 400 })
        return new Response(null, {
          status: (yield* hub.denySessionApprovalEffect(principalId, requestId, signature))
            ? 204
            : 404,
        })
      }
      if (request.method === 'POST') {
        const asked = parsePiRelaySessionApprovalRequest(
          yield* settledStep(async () => request.text())
        )
        if (!asked) return new Response(null, { status: 400 })
        const outcome = yield* hub.requestSessionApprovalOutcomeEffect(
          { principalId, ...asked },
          url.searchParams.get('retry') ?? undefined
        )
        if ('approval' in outcome) return Response.json(outcome.approval, { status: 201 })
        return outcome.refusal === 'person'
          ? Response.json({ code: RELAY_APPROVALS_PERSON_LIMIT_CODE }, { status: 429 })
          : new Response(null, { status: 429 })
      }
      if (request.method === 'DELETE') {
        const requestId = url.searchParams.get('request') ?? ''
        return new Response(null, {
          status: (yield* hub.closeSessionApprovalEffect(principalId, requestId)) ? 204 : 404,
        })
      }
    }
    return new Response(null, { status: 404 })
  })
}
function answered(
  id: string,
  answer:
    | {
        status: number
        body: string
      }
    | null
    | undefined
) {
  if (answer === undefined) return new Response(null, { status: 409 })
  if (answer === null) return new Response(null, { status: 502 })
  return new Response(JSON.stringify({ type: 'response', id, ...answer }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}
/** A collision-free key over one stored approval's own primitive fields; null for exotic values. */
function approvalCacheKey(record: Record<string, unknown>): string | null {
  const prototype = Object.getPrototypeOf(record)
  if (prototype !== Object.prototype && prototype !== null) return null
  let key = ''
  for (const name of Object.keys(record)) {
    const value = record[name]
    const type = typeof value
    if (value !== null && type === 'object') return null
    if (type === 'function' || type === 'symbol' || type === 'bigint') return null
    let tagged = 'u'
    if (value === null) tagged = 'z'
    else if (typeof value === 'string') tagged = `s${value.length}:${value}`
    else if (typeof value === 'number') tagged = `n${String(value)}`
    else if (typeof value === 'boolean') tagged = `b${String(value)}`
    key += `${name.length}:${name}=${tagged};`
  }
  return key
}
function* storedContentKeyWrapValues(
  stored: Record<string, Record<string, unknown>[]>
): Generator<Readonly<Record<string, unknown>>> {
  for (const wraps of Object.values(stored)) yield* wraps
}
function frameId(): string {
  return crypto.randomUUID().replaceAll('-', '')
}
type KeyringRouting = Readonly<{
  revision: number
  signer: string | undefined
}>
/** One JSON parse of a keyring's routing fields, remembered for the same text. */
let lastKeyringRouting: { text: string; routing: KeyringRouting } | undefined
function keyringRouting(text: string): KeyringRouting {
  if (lastKeyringRouting?.text === text) return lastKeyringRouting.routing
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    value = undefined
  }
  const fields =
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  const revision = fields?.revision
  let signer: string | undefined
  if (fields) {
    if (typeof fields.primaryDeviceId === 'string') signer = fields.primaryDeviceId
    else {
      const signerKeyId = fields.signerKeyId
      const entries = Array.isArray(fields.entries) ? (fields.entries as unknown[]) : []
      for (const entry of entries) {
        const { senderKeyId, deviceId } = (entry ?? {}) as {
          senderKeyId?: unknown
          deviceId?: unknown
        }
        if (senderKeyId === signerKeyId && typeof deviceId === 'string') {
          signer = deviceId
          break
        }
      }
    }
  }
  const routing: KeyringRouting = {
    revision:
      typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 0 ? revision : 0,
    signer,
  }
  lastKeyringRouting = { text, routing }
  return routing
}
/** The device whose key signed a keyring, read for routing its answer only. */
function keyringSignerDevice(text: string): string | undefined {
  return keyringRouting(text).signer
}
/** A keyring's revision, read for ordering only; 0 when the text is not a keyring. */
export function keyringRevision(text: string): number {
  return keyringRouting(text).revision
}
/** The refusal of a command sealed under a keyring that is no longer the newest one. */
export const RELAY_KEYRING_STALE = 'RELAY_KEYRING_STALE'
/**
 * On the relay object's own answer to a keyring read: this object checks the revision a sealed
 * command names. An object can run older code than the worker for minutes after a deploy, so only
 * its own word lets a session reuse a keyring.
 */
export const RELAY_KEYRING_GUARD_HEADER = 'x-pi-relay-keyring-guard'
/** What became of one sealed envelope the worker handed to the relay. */
export type RelayEnvelopeOutcome =
  | Readonly<{
      kind: 'answered'
      status: number
      body: string
    }>
  | Readonly<{
      kind: 'offline'
    }>
  | Readonly<{
      kind: 'queued'
      expiresAt: string
    }>
  | Readonly<{
      kind: 'not_queued'
      code: string
    }>
  /** The session sealed it under an older keyring; it went nowhere. */
  | Readonly<{
      kind: 'keyring_stale'
    }>
/**
 * Hands one sealed envelope to the machine it names and returns that machine's answer: the sealed
 * result, or the Pi host's rejection code. When that machine is offline the envelope is not
 * delivered, and, only when the session asked, kept for that machine until it reconnects.
 */
export function relayEnvelopeEffect(
  namespace: RelayNamespace,
  workspaceId: string,
  input: Readonly<{
    targetDeviceId: string
    principalId: string
    envelope: string
    queue: boolean
    /** The session says the command takes long, so its answer is waited for longer. */
    long?: boolean
    /** Send it only while this is still the newest keyring's revision. */
    keyringRevision?: number
  }>
): Effect.Effect<RelayEnvelopeOutcome> {
  return Effect.scoped(
    Effect.gen(function* () {
      const frame: PiDeviceRelayFrame = {
        type: 'envelope',
        id: frameId(),
        envelope: input.envelope,
      }
      const response = yield* relayObjectResponseEffect(namespace, workspaceId, '/envelope', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pi-relay-device': input.targetDeviceId,
          'x-pi-relay-principal': input.principalId,
          ...(input.queue ? { 'x-pi-relay-queue': '1' } : {}),
          ...(input.long ? { 'x-pi-relay-wait': 'long' } : {}),
          ...(input.keyringRevision === undefined
            ? {}
            : { 'x-pi-relay-keyring-revision': String(input.keyringRevision) }),
        },
        body: JSON.stringify(frame),
      })
      if (response.status === 202) {
        const kept = (yield* settledStep(async () => response.json())) as {
          expiresAt: string
        }
        return { kind: 'queued', expiresAt: kept.expiresAt }
      }
      if (response.status === 409) {
        const refused = (yield* settledStep(async () => response.json().catch(() => null))) as {
          code?: unknown
        } | null
        if (refused?.code === RELAY_KEYRING_STALE) return { kind: 'keyring_stale' }
        return typeof refused?.code === 'string'
          ? { kind: 'not_queued', code: refused.code }
          : { kind: 'offline' }
      }
      if (response.status !== 200) throw new Error('PI_DEVICE_RELAY_UNAVAILABLE')
      const answer = parsePiDeviceRelayResponse(yield* settledStep(async () => response.text()))
      if (!answer || answer.id !== frame.id) throw new Error('PI_DEVICE_RELAY_UNAVAILABLE')
      return { kind: 'answered', status: answer.status, body: answer.body }
    })
  )
}
/**
 * Keeps a manager device's newest signed keyring for the workspace and hands it to each connected
 * machine. Undefined means no machine is connected now; each receives the keyring when it connects.
 * `conflict` means another manager published on top of the revision `ifRevision` names.
 */
export function publishRelayKeyringEffect(
  namespace: RelayNamespace,
  workspaceId: string,
  keyring: string,
  ifRevision?: number
): Effect.Effect<
  | {
      status: number
      body: string
    }
  | undefined
  | 'conflict'
> {
  return Effect.scoped(
    Effect.gen(function* () {
      const frame: PiDeviceRelayFrame = { type: 'keyring', id: frameId(), keyring }
      const query = ifRevision === undefined ? '' : `?ifRevision=${ifRevision}`
      const response = yield* relayObjectResponseEffect(
        namespace,
        workspaceId,
        `/keyring${query}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(frame),
        }
      )
      if (response.status === 412) return 'conflict'
      if (response.status === 409) return undefined
      if (response.status !== 200) throw new Error('PI_DEVICE_RELAY_UNAVAILABLE')
      const answer = parsePiDeviceRelayResponse(yield* settledStep(async () => response.text()))
      if (!answer || answer.id !== frame.id) throw new Error('PI_DEVICE_RELAY_UNAVAILABLE')
      return { status: answer.status, body: answer.body }
    })
  )
}
/** Closes a revoked machine's relay socket now; it is refused when it reconnects. */
export function disconnectRelayDeviceEffect(
  namespace: RelayNamespace,
  workspaceId: string,
  runtimeNodeRefId: string
): Effect.Effect<void> {
  return Effect.scoped(
    Effect.gen(function* () {
      const response = yield* relayObjectResponseEffect(namespace, workspaceId, '/disconnect', {
        method: 'POST',
        headers: { 'x-pi-relay-device': runtimeNodeRefId },
      })
      if (response.status !== 200) throw new Error('PI_DEVICE_RELAY_UNAVAILABLE')
    })
  )
}

/** Every response body is consumed or released before its relay request scope ends. */
export function relayObjectResponseEffect(...args: Parameters<typeof relayObject>) {
  return Effect.acquireRelease(relayObjectEffect(...args), (response) =>
    Effect.promise(async () => {
      await response.body?.cancel().catch(() => undefined)
    })
  )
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

export function relayEnvelope(...args: Parameters<typeof relayEnvelopeEffect>) {
  return runEffectPromise(relayEnvelopeEffect(...args))
}

export function publishRelayKeyring(...args: Parameters<typeof publishRelayKeyringEffect>) {
  return runEffectPromise(publishRelayKeyringEffect(...args))
}

export function handleRelayObjectRequest<Socket extends RelaySocket>(
  ...args: Parameters<typeof handleRelayObjectRequestEffect<Socket>>
) {
  return runEffectPromise(handleRelayObjectRequestEffect(...args))
}

export function relayObjectEffect(...args: Parameters<typeof relayObject>) {
  return settledStep(() => relayObject(...args))
}
