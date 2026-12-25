import { createHash } from 'node:crypto'
import {
  decodeFollowUpQueueEventPayload,
  decodeFollowUpQueueRequest,
  decodeFollowUpQueueSnapshot,
  FOLLOW_UP_ATTACHMENT_BYTES_MAX,
  FOLLOW_UP_QUEUE_MAX_BYTES,
  FOLLOW_UP_QUEUE_MAX_ITEMS,
  type FollowUpQueueEventPayload,
  type FollowUpQueueItem,
  type FollowUpQueueRequest,
  type FollowUpQueueSnapshot,
  type FollowUpDeliveryReceipt,
} from '../../../../../../packages/types/src/dev-runtime-follow-ups'
import type { HarnessRunState, Scope } from '../../../../../../packages/types/src/dev-runtime'
import type { DevErrorCode } from '../../../../../../packages/types/src/dev-runtime-errors'
import { createFollowUpStorage } from './follow-up-storage'

export type FollowUpLiveState = Readonly<{
  generation: number
  archived: boolean
  runId?: string
  runVersion?: number
  state?: HarnessRunState
  deliverySupported: boolean
  /** Actual structured connection identity/generation, when one is bound. */
  deliveryBinding?: string
  /** The bound harness declared it takes image content with a prompt. */
  imageDelivery?: boolean
}>
type State = {
  schemaVersion: 1
  runtimeSessionId: string
  generation: number
  version: number
  items: FollowUpQueueItem[]
  seenIds: string[]
  operations: { key: string; digest: string }[]
  lastWindow?: { runId: string; version: number }
  lastDelivery?: FollowUpDeliveryReceipt
  outbox?: FollowUpQueueEventPayload
  outboxPublication?: 'prepared' | 'attempted' | 'delivered'
  stopped: boolean
}
/** One stored attachment's authorized text, as the attachment store opened it just now. */
export type FollowUpAttachmentText = Readonly<{ name: string; text: string }>
/** One stored image, as the attachment store opened it just now: inert raster bytes. */
export type FollowUpAttachmentImage = Readonly<{
  name: string
  image: Readonly<{
    mediaType: 'image/png' | 'image/jpeg' | 'image/webp'
    contentBase64: string
    byteLength: number
  }>
}>
export type FollowUpAttachment = FollowUpAttachmentText | FollowUpAttachmentImage
/** An image handed to the harness beside the prompt text, in the order the message named it. */
export type FollowUpPromptImage = FollowUpAttachmentImage['image'] & Readonly<{ name: string }>
/**
 * Opens a message's attachments for this exact session generation. Throws the store's own
 * refusal (for example `not_found` once a file was removed); never returns a partial list.
 */
export type FollowUpAttachmentReader = (
  binding: Readonly<{ runtimeSessionId: string; generation: number }>,
  attachmentIds: readonly string[]
) => readonly FollowUpAttachment[]

function isImage(attachment: FollowUpAttachment): attachment is FollowUpAttachmentImage {
  return 'image' in attachment
}

/**
 * The prompt a message with attachments becomes: the typed text, then each text file as a fenced
 * text block under its display name. The fence is longer than any backtick run in the file, so
 * file content cannot close it; the content is inert text and is never interpreted here. An
 * image is named by a line in its place and travels beside the text (`followUpPromptImages`).
 */
export function composeFollowUpPrompt(
  text: string,
  attachments: readonly FollowUpAttachment[]
): string {
  if (attachments.length === 0) return text
  const blocks = attachments.map((attachment) => {
    if (isImage(attachment))
      return `Attached image: ${attachment.name} (${attachment.image.mediaType}, ${attachment.image.byteLength} bytes)`
    const { name, text: body } = attachment
    const longest = Math.max(0, ...Array.from(body.matchAll(/`+/g), (match) => match[0].length))
    const fence = '`'.repeat(Math.max(3, longest + 1))
    const bytes = new TextEncoder().encode(body).byteLength
    return `Attached file: ${name} (text/plain, ${bytes} bytes)\n${fence}text\n${body}${
      body.endsWith('\n') ? '' : '\n'
    }${fence}`
  })
  return [text, ...blocks].join('\n\n')
}

/** The images of a message, in order, for a transport that takes image content. */
export function followUpPromptImages(
  attachments: readonly FollowUpAttachment[]
): readonly FollowUpPromptImage[] {
  return attachments.filter(isImage).map((attachment) => ({
    name: attachment.name,
    ...attachment.image,
  }))
}

function attachmentBytes(attachments: readonly FollowUpAttachment[]): number {
  const encoder = new TextEncoder()
  return attachments.reduce(
    (sum, item) =>
      sum + (isImage(item) ? item.image.byteLength : encoder.encode(item.text).byteLength),
    0
  )
}

type Authorization = { idempotencyKey?: string; authorize: () => Promise<() => void> }
type Attempt = {
  attempt: true
  request: FollowUpQueueRequest
  item: FollowUpQueueItem
  /** The text handed to the transport: the message plus its attachments. */
  prompt: string
  /** The message's images, handed beside the text. */
  images: readonly FollowUpPromptImage[]
  live: FollowUpLiveState
  fence: () => void
}
function error(code: DevErrorCode, message: string): never {
  throw { code, retryable: false, message }
}
const SEEN_IDS_MAX = 256
const OPERATIONS_MAX = 1024
/**
 * Makes room for one more used message id and one more receipt, oldest first; an id still in the
 * queue stays. Forgetting a receipt cannot run its request twice: the request names the queue
 * version it was made for, and the version only rises, so its replay is refused as stale.
 */
function forgetOldest(state: State): void {
  if (state.operations.length >= OPERATIONS_MAX)
    state.operations = state.operations.slice(1 - OPERATIONS_MAX)
  while (state.seenIds.length >= SEEN_IDS_MAX) {
    const oldest = state.seenIds.findIndex((id) => !state.items.some((item) => item.id === id))
    state.seenIds.splice(oldest, 1)
  }
}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function createFollowUpQueue(input: {
  dataDir: string
  scope: Scope
  key?: () => Buffer
  resolve: (runtimeSessionId: string) => FollowUpLiveState
  /** Without a reader, a message that names attachments is refused as unavailable. */
  attachments?: FollowUpAttachmentReader
  publish: (event: FollowUpQueueEventPayload) => void
  isPublished?: (event: FollowUpQueueEventPayload) => boolean
  deliver?: (input: {
    runtimeSessionId: string
    generation: number
    runId: string
    messageId: string
    text: string
    /** Images beside the text; only sent when the live state said the harness takes them. */
    images?: readonly FollowUpPromptImage[]
    signal: AbortSignal
    deliveryBinding?: string
  }) => Promise<{ ok: boolean }>
  deliveryTimeoutMs?: number
}) {
  const storage = createFollowUpStorage(input)
  const inFlight = new Map<string, AbortController>()
  function empty(runtimeSessionId: string, generation: number): State {
    return {
      schemaVersion: 1,
      runtimeSessionId,
      generation,
      version: 0,
      items: [],
      seenIds: [],
      operations: [],
      stopped: false,
    }
  }
  function liveFor(
    request: Pick<FollowUpQueueRequest, 'runtimeSessionId' | 'expectedGeneration'>
  ): FollowUpLiveState {
    const live = input.resolve(request.runtimeSessionId)
    if (live.generation !== request.expectedGeneration)
      error('stale_generation', 'follow-up queue generation changed')
    if (
      live.runVersion !== undefined &&
      (!Number.isSafeInteger(live.runVersion) || live.runVersion < 0)
    )
      error('corrupt_state', 'follow-up run version is not valid')
    return live
  }
  function view(state: State, live: FollowUpLiveState): FollowUpQueueSnapshot {
    const alreadyUsed =
      state.lastWindow?.runId === live.runId && state.lastWindow?.version === live.runVersion
    const delivery =
      !input.deliver || !live.deliverySupported
        ? 'unavailable'
        : !state.stopped &&
            !live.archived &&
            live.state === 'awaiting_input' &&
            !alreadyUsed &&
            state.items.every((item) => item.state === 'queued')
          ? 'ready'
          : 'busy'
    return decodeFollowUpQueueSnapshot({
      schemaVersion: 1,
      runtimeSessionId: state.runtimeSessionId,
      generation: state.generation,
      version: state.version,
      delivery,
      items: state.items,
      ...(state.lastDelivery ? { lastDelivery: state.lastDelivery } : {}),
    })
  }
  function load(sessionId: string): State | undefined {
    const value = storage.load(sessionId)
    if (value === undefined) return undefined
    try {
      const state = value as State
      const allowed = new Set([
        'schemaVersion',
        'runtimeSessionId',
        'generation',
        'version',
        'items',
        'seenIds',
        'operations',
        'lastWindow',
        'lastDelivery',
        'outbox',
        'outboxPublication',
        'stopped',
      ])
      if (
        !state ||
        typeof state !== 'object' ||
        Object.keys(state).some((key) => !allowed.has(key)) ||
        state.runtimeSessionId !== sessionId ||
        typeof state.stopped !== 'boolean'
      )
        throw new Error()
      decodeFollowUpQueueSnapshot({
        schemaVersion: state.schemaVersion,
        runtimeSessionId: state.runtimeSessionId,
        generation: state.generation,
        version: state.version,
        delivery: 'unavailable',
        items: state.items,
        ...(state.lastDelivery ? { lastDelivery: state.lastDelivery } : {}),
      })
      if (
        !Array.isArray(state.seenIds) ||
        state.seenIds.length > SEEN_IDS_MAX ||
        new Set(state.seenIds).size !== state.seenIds.length ||
        state.seenIds.some((id) => typeof id !== 'string' || id.length < 1 || id.length > 128)
      )
        throw new Error()
      if (
        !Array.isArray(state.operations) ||
        state.operations.length > OPERATIONS_MAX ||
        new Set(state.operations.map((op) => op.key)).size !== state.operations.length ||
        state.operations.some(
          (op) =>
            typeof op.key !== 'string' ||
            op.key.length < 1 ||
            op.key.length > 128 ||
            typeof op.digest !== 'string' ||
            !/^[0-9a-f]{64}$/.test(op.digest)
        )
      )
        throw new Error()
      if (state.outbox) decodeFollowUpQueueEventPayload(state.outbox)
      if (
        state.outboxPublication !== undefined &&
        (!state.outbox || !['prepared', 'attempted', 'delivered'].includes(state.outboxPublication))
      )
        throw new Error()
      if (
        state.lastWindow &&
        (typeof state.lastWindow.runId !== 'string' ||
          !Number.isSafeInteger(state.lastWindow.version) ||
          state.lastWindow.version < 0)
      )
        throw new Error()
      return state
    } catch {
      return error('corrupt_state', 'follow-up queue state requires recovery')
    }
  }
  function save(state: State): void {
    storage.save(state.runtimeSessionId, state.generation, state)
  }
  function flush(state: State): void {
    if (!state.outbox) return
    // This witness is inside the authenticated sealed state. Legacy pending
    // outboxes have unknown publication status and require retained proof.
    const phase = state.outboxPublication ?? 'attempted'
    if (phase !== 'delivered') {
      const retained = input.isPublished?.(state.outbox) === true
      if (phase === 'attempted' && !retained)
        error('recovery_required', 'follow-up publication outcome is no longer retained')
      if (!retained) {
        state.outboxPublication = 'attempted'
        save(state)
        input.publish(state.outbox)
      }
      state.outboxPublication = 'delivered'
      save(state)
    }
    delete state.outbox
    delete state.outboxPublication
    save(state)
  }
  function publish(state: State, change: FollowUpQueueEventPayload['change']): void {
    state.version += 1
    state.outbox = decodeFollowUpQueueEventPayload({
      schemaVersion: 1,
      runtimeSessionId: state.runtimeSessionId,
      generation: state.generation,
      version: state.version,
      items: state.items.map(({ text: _text, attachmentIds: _attachments, ...item }) => item),
      change,
      ...(state.lastDelivery ? { lastDelivery: state.lastDelivery } : {}),
    })
    state.outboxPublication = 'prepared'
    save(state)
    flush(state)
  }
  async function execute(
    raw: FollowUpQueueRequest,
    authorization: Authorization
  ): Promise<FollowUpQueueSnapshot> {
    const request = decodeFollowUpQueueRequest(raw)
    let releaseDeliveryClaim: (() => void) | undefined
    const result = storage.locked(async (): Promise<FollowUpQueueSnapshot | Attempt> => {
      const fence = await authorization.authorize()
      fence()
      const live = liveFor(request)
      let state = load(request.runtimeSessionId)
      if (state) flush(state)
      if (state && state.generation > request.expectedGeneration)
        error('stale_generation', 'a newer follow-up generation is already retained')
      if (!state || state.generation !== request.expectedGeneration) {
        state = empty(request.runtimeSessionId, request.expectedGeneration)
        save(state)
      }
      const abandoned = state.items.findIndex((item) => item.state === 'dispatching')
      if (abandoned >= 0) {
        // Acquire rather than infer liveness from a persisted item or this
        // instance's in-memory map. A peer's real transport call holds this
        // cross-process lock until its receipt is finalized.
        const release = await storage.tryDeliveryClaim(request.runtimeSessionId)
        if (release) {
          try {
            fence()
            liveFor(request)
            const item = state.items[abandoned]!
            state.items[abandoned] = { ...item, state: 'ambiguous' }
            state.lastDelivery = { messageId: item.id, status: 'ambiguous' }
            publish(state, 'delivery_ambiguous')
          } finally {
            release()
          }
        }
      }
      if (request.action === 'read') return view(state, live)
      if (live.archived || state.stopped) error('invalid_state', 'follow-up queue is not active')
      const key = authorization.idempotencyKey
      if (!key || key.length > 128)
        error('invalid_state', 'follow-up mutation requires an idempotency key')
      const digest = hash({
        action: request.action,
        runtimeSessionId: request.runtimeSessionId,
        generation: request.expectedGeneration,
        version: request.expectedVersion,
        ...('messageId' in request ? { messageId: request.messageId } : {}),
        ...('text' in request ? { text: request.text } : {}),
        ...('attachmentIds' in request && request.attachmentIds
          ? { attachmentIds: request.attachmentIds }
          : {}),
        ...('messageIds' in request ? { messageIds: request.messageIds } : {}),
      })
      const prior = state.operations.find((entry) => entry.key === key)
      if (prior) {
        if (prior.digest !== digest)
          error('idempotency_conflict', 'follow-up idempotency key has another request')
        return view(state, live)
      }
      if (state.version !== request.expectedVersion)
        error('stale_version', 'follow-up queue version changed')
      if (request.action === 'enqueue') {
        if (!live.runId) error('invalid_state', 'follow-ups require a live harness run')
        if (state.seenIds.includes(request.messageId))
          error('idempotency_conflict', 'follow-up message identity was already used')
        const bytes = new TextEncoder().encode(request.text).byteLength
        if (
          state.items.length >= FOLLOW_UP_QUEUE_MAX_ITEMS ||
          state.items.reduce((sum, item) => sum + item.bytes, 0) + bytes > FOLLOW_UP_QUEUE_MAX_BYTES
        )
          error('limit_exceeded', 'follow-up queue limit reached')
        const ids = request.attachmentIds
        if (ids) {
          if (!input.attachments)
            error('capability_unavailable', 'this host cannot send attachments with a message')
          // Opened now only to refuse a missing, removed or oversized file before it is queued;
          // delivery opens them again and sends what is stored then.
          const files = input.attachments(
            { runtimeSessionId: request.runtimeSessionId, generation: state.generation },
            ids
          )
          if (attachmentBytes(files) > FOLLOW_UP_ATTACHMENT_BYTES_MAX)
            error('limit_exceeded', 'attachments are too large to send with one message')
          // A bound harness that said it takes no images refuses now, not at the queue's head.
          if (
            live.deliverySupported &&
            live.imageDelivery === false &&
            followUpPromptImages(files).length > 0
          )
            error('capability_unavailable', 'this harness cannot take images with a message')
        }
        state.items.push({
          id: request.messageId,
          text: request.text,
          bytes,
          state: 'queued',
          ...(ids ? { attachmentIds: [...ids] } : {}),
        })
        forgetOldest(state)
        state.seenIds.push(request.messageId)
      } else if (request.action === 'remove') {
        const removed = state.items.find((item) => item.id === request.messageId)
        if (!removed) error('not_found', 'follow-up message not found')
        if (removed.state === 'dispatching')
          error('invalid_state', 'an in-flight follow-up cannot be removed')
        state.items = state.items.filter((item) => item.id !== request.messageId)
      } else if (request.action === 'reorder') {
        if (state.items.some((item) => item.state !== 'queued'))
          error('invalid_state', 'claimed follow-ups cannot be reordered')
        if (
          request.messageIds.length !== state.items.length ||
          request.messageIds.some((id) => !state.items.some((item) => item.id === id))
        )
          error('invalid_state', 'reorder must name every queued message exactly once')
        state.items = request.messageIds.map((id) => state!.items.find((item) => item.id === id)!)
      } else {
        if (!input.deliver || !live.deliverySupported)
          error('capability_unavailable', 'structured follow-up delivery is unavailable')
        if (state.items.some((item) => item.state !== 'queued'))
          error('delivery_ambiguous', 'a prior delivery claim must be resolved without retrying it')
        if (view(state, live).delivery !== 'ready' || !live.runId || live.runVersion === undefined)
          error('invalid_state', 'follow-up delivery requires a fresh observed input boundary')
        const item = state.items[0]
        if (!item) error('not_found', 'follow-up queue is empty')
        // Re-open the attachments at use time, before any claim: a file removed since the
        // message was queued refuses delivery plainly instead of making it ambiguous.
        let prompt = item.text
        let images: readonly FollowUpPromptImage[] = []
        if (item.attachmentIds) {
          if (!input.attachments)
            error('capability_unavailable', 'this host cannot send attachments with a message')
          const files = input.attachments(
            { runtimeSessionId: request.runtimeSessionId, generation: state.generation },
            item.attachmentIds
          )
          if (attachmentBytes(files) > FOLLOW_UP_ATTACHMENT_BYTES_MAX)
            error('limit_exceeded', 'attachments are too large to send with one message')
          images = followUpPromptImages(files)
          // Refused before the claim, so the message stays queued rather than ambiguous.
          if (images.length > 0 && !live.imageDelivery)
            error('capability_unavailable', 'this harness cannot take images with a message')
          prompt = composeFollowUpPrompt(item.text, files)
        }
        releaseDeliveryClaim = await storage.tryDeliveryClaim(request.runtimeSessionId)
        if (!releaseDeliveryClaim)
          error('invalid_state', 'another follow-up delivery is still active')
        fence()
        liveFor(request)
        state.items[0] = { ...item, state: 'dispatching' }
        state.lastWindow = { runId: live.runId, version: live.runVersion }
        forgetOldest(state)
        state.operations.push({ key, digest })
        // Persist the claim before handing text to any transport. A crash here
        // is intentionally ambiguous and never causes a blind retry.
        publish(state, 'delivery_started')
        return { attempt: true, request, item, prompt, images, live, fence }
      }
      fence()
      liveFor(request)
      forgetOldest(state)
      state.operations.push({ key, digest })
      publish(state, request.action)
      return view(state, live)
    })
    return result
      .then((value) => {
        if (!('attempt' in value)) return value
        const release = releaseDeliveryClaim!
        releaseDeliveryClaim = undefined
        return finishDelivery(value, release)
      })
      .finally(() => {
        // Also release when publishing a durable claim failed before handoff.
        releaseDeliveryClaim?.()
      })
  }

  async function finishDelivery(
    attempt: Attempt,
    releaseClaim: () => void
  ): Promise<FollowUpQueueSnapshot> {
    let physical: Promise<{ ok: boolean }> | undefined
    try {
      return await performDelivery(attempt, (pending) => {
        physical = pending
      })
    } finally {
      // A deadline/abort only ends the command wait. The transport may still
      // physically write; keep its cross-process claim until actual settlement.
      if (physical) void physical.then(releaseClaim, releaseClaim)
      else releaseClaim()
    }
  }

  async function performDelivery(
    attempt: Attempt,
    retain: (pending: Promise<{ ok: boolean }>) => void
  ): Promise<FollowUpQueueSnapshot> {
    const { request, item, prompt, images, fence } = attempt
    const controller = new AbortController()
    const flightKey = `${request.runtimeSessionId}:${request.expectedGeneration}`
    inFlight.set(flightKey, controller)
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    let accepted = false
    let refusal: unknown
    try {
      fence()
      const current = liveFor(request)
      if (
        current.archived ||
        current.runId !== attempt.live.runId ||
        current.runVersion !== attempt.live.runVersion ||
        current.deliveryBinding !== attempt.live.deliveryBinding ||
        current.state !== 'awaiting_input'
      )
        error('invalid_state', 'follow-up input boundary changed before handoff')
      const interrupted = new Promise<{ ok: boolean }>((resolve) => {
        onAbort = () => resolve({ ok: false })
        controller.signal.addEventListener('abort', onAbort, { once: true })
        timer = setTimeout(() => {
          controller.abort()
        }, input.deliveryTimeoutMs ?? 5_000)
      })
      const physical = input.deliver!({
        runtimeSessionId: request.runtimeSessionId,
        generation: request.expectedGeneration,
        runId: attempt.live.runId!,
        messageId: item.id,
        text: prompt,
        ...(images.length > 0 ? { images } : {}),
        signal: controller.signal,
        deliveryBinding: attempt.live.deliveryBinding,
      })
      retain(physical)
      const verdict = await Promise.race([physical, interrupted])
      fence()
      const after = liveFor(request)
      if (
        after.archived ||
        after.runId !== attempt.live.runId ||
        after.deliveryBinding !== attempt.live.deliveryBinding
      )
        error('stale_generation', 'follow-up run identity changed during handoff')
      accepted = verdict.ok === true && !controller.signal.aborted
    } catch (cause) {
      refusal = cause
    } finally {
      if (timer) clearTimeout(timer)
      if (onAbort) controller.signal.removeEventListener('abort', onAbort)
      inFlight.delete(flightKey)
    }
    const snapshot = await storage.locked(async () => {
      try {
        fence()
        const finalLive = liveFor(request)
        if (
          finalLive.archived ||
          finalLive.runId !== attempt.live.runId ||
          finalLive.deliveryBinding !== attempt.live.deliveryBinding
        )
          error('stale_generation', 'follow-up authority changed before finalizing delivery')
      } catch (cause) {
        accepted = false
        refusal ??= cause
      }
      const state = load(request.runtimeSessionId)
      if (!state || state.generation !== request.expectedGeneration || state.stopped)
        return undefined
      flush(state)
      const claimed = state.items.findIndex(
        (entry) => entry.id === item.id && entry.state === 'dispatching'
      )
      if (claimed < 0) return undefined
      state.lastDelivery = { messageId: item.id, status: accepted ? 'accepted' : 'ambiguous' }
      if (accepted) state.items.splice(claimed, 1)
      else state.items[claimed] = { ...state.items[claimed]!, state: 'ambiguous' }
      publish(state, accepted ? 'delivery_accepted' : 'delivery_ambiguous')
      return view(state, input.resolve(request.runtimeSessionId))
    })
    if (refusal) throw refusal
    if (!snapshot)
      error('stale_generation', 'follow-up queue was cancelled or replaced during handoff')
    return snapshot
  }
  async function cancelGeneration(sessionId: string, generation: number): Promise<void> {
    inFlight.get(`${sessionId}:${generation}`)?.abort()
    await storage.locked(async () => {
      const state = load(sessionId)
      if (!state || state.generation !== generation || state.stopped) return
      flush(state)
      const claimed = state.items.find((item) => item.state !== 'queued')
      if (claimed) state.lastDelivery = { messageId: claimed.id, status: 'ambiguous' }
      state.items = []
      state.stopped = true
      publish(state, 'cancelled')
    })
  }
  return { execute, cancelGeneration, storageFile: storage.storageFile }
}
