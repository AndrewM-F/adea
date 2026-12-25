import {
  encodeBase64Url,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import type { createRelaySession, RelayKeptCommand } from './relay-session.js'

/** Why a sealed request did not reach the machine or came back unusable. */
export class RelayDeviceError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    /**
     * Present when the machine may not have answered this exact command: Adea failed, the machine
     * was offline or not ready, or its answer was lost. It posts the same sealed envelope again, so
     * a machine that already ran it answers from its replay store instead of running it twice.
     * Retry with this, never by calling again, which seals a new command. It works until the
     * envelope expires.
     */
    readonly resend?: () => Promise<RelayDeviceAnswer>,
    /**
     * For a rate-limited call, how long the relay asked it to wait. `resend` waits this long
     * itself before it sends again.
     */
    readonly retryAfterMs?: number
  ) {
    super(code)
    this.name = 'RelayDeviceError'
  }
}

const DEVICE_PATH = /^\/v[0-9]+\/[A-Za-z0-9/_.:%?=&-]*$/
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])

/** Where a session's sealed calls go: its approved session, the trusted keyring and the machine. */
export type RelayDeviceOptions = Readonly<{
  session: Pick<ReturnType<typeof createRelaySession>, 'sealCommand'>
  /** The trusted keyring, from the session's `approval()`; `urgent` as the request says. */
  keyring: (urgent?: boolean) => AuthorizedSenderKeyring | Promise<AuthorizedSenderKeyring>
  /**
   * The keyring the session already has (its `keptKeyring()`), or null to read it with `keyring`.
   * A call sealed under it names its revision, and the relay refuses it, unsent, unless that is
   * still the newest keyring. A first post refused so reads the keyring and seals once more; an
   * envelope posted again names the same revision, and is never sealed anew.
   */
  keptKeyring?: () => Promise<AuthorizedSenderKeyring | null>
  /** Posts one envelope to Adea and returns its raw answer. */
  post: (path: string, envelope: unknown) => Promise<Response>
  /** The Adea workspace and runtime node that route the envelope. */
  workspaceId: string
  runtimeNodeId: string
  /** The machine's relay device id, as its keyring entry names it. */
  deviceId: string
  /** Attempt one POST. The caller must reconcile an ambiguous result before sending again. */
  singleAttempt?: boolean
  /** Waits before a rate-limited call is sent again; a timer by default. */
  sleep?: (ms: number) => Promise<void>
  /** How long each sealed command stays valid; the session's default when left out. */
  lifetimeMs?: number
  /**
   * The signed header's `payloadSchemaVersion`; 1 (a Pi host request) when left out. A Dev request
   * for another machine's Dev Runtime names PEER_DEV_RELAY_SCHEMA_VERSION (@adea-ai/types/peer-dev).
   */
  payloadSchemaVersion?: number
}>

/** The machine's answer, and what lets Adea attest it: its signed result and the opened plaintext. */
export type RelayDeviceAnswer = Readonly<{
  status: number
  body: unknown
  attestation: Readonly<{ result: unknown; plaintext: string }>
}>

type DeviceRequest = Readonly<{
  method: string
  path: string
  body?: unknown
  /** Something a person did waits for this call, so the reads it needs are never held back. */
  urgent?: boolean
  /** The machine may take tens of seconds over it (a commit, an agent's start). */
  long?: boolean
}>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The relay code in a refusal body, or the generic one. Adea names it at the top level; the
 * machine's relay routes name it in the error envelope (`error.code`).
 */
function relayCode(answered: unknown): string {
  if (!isRecord(answered)) return 'RELAY_UNAVAILABLE'
  if (typeof answered.code === 'string') return answered.code
  return isRecord(answered.error) && typeof answered.error.code === 'string'
    ? answered.error.code
    : 'RELAY_UNAVAILABLE'
}

/** The relay's code for a call sealed under a keyring that is no longer the newest; it was not sent. */
const RELAY_KEYRING_STALE = 'RELAY_KEYRING_STALE'

/** The machine's code for an envelope it already took once (HTTP 409). */
const RELAY_ENVELOPE_REPLAYED = 'RELAY_ENVELOPE_REPLAYED'

/** The relay's code for a call refused by its rate limit (HTTP 429). */
const RELAY_RATE_LIMITED_CODE = 'RATE_LIMITED'
/** The longest a relay call waits on its own for a rate limit before it returns the refusal. */
export const RELAY_RATE_LIMIT_MAX_WAIT_MS = 10_000
/** How often a rate-limited call is sent again on its own before the refusal is returned. */
const RELAY_RATE_LIMIT_RETRIES = 2
/** The first wait when the refusal names none; it doubles with each further attempt. */
const RELAY_RATE_LIMIT_FIRST_WAIT_MS = 1_000

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * How long a rate-limited answer asks the caller to wait, in milliseconds: its `Retry-After` header
 * (seconds or an HTTP date), or else `error.details.retryAfterSeconds` in the body, which is all
 * that survives when a machine's answer is forwarded without its headers. Undefined when neither
 * names a wait.
 */
export function relayRetryAfterMs(
  headers: Headers | undefined,
  body: unknown,
  now: number = Date.now()
): number | undefined {
  const header = headers?.get('retry-after')?.trim()
  if (header) {
    if (/^[0-9]+$/.test(header)) return Number(header) * 1_000
    const at = Date.parse(header)
    if (Number.isFinite(at)) return Math.max(0, at - now)
  }
  const details = isRecord(body) && isRecord(body.error) ? body.error.details : undefined
  const seconds = isRecord(details) ? details.retryAfterSeconds : undefined
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0
    ? Math.ceil(seconds * 1_000)
    : undefined
}

/** Whether an answer is a rate-limit refusal. */
function relayRateLimited(status: number, body: unknown): boolean {
  return status === 429 || relayCode(body) === RELAY_RATE_LIMITED_CODE
}

/**
 * How long to wait before attempt `attempt + 1` of a rate-limited call: never sooner than the
 * refusal asks, and with doubling waits from one second when it names none.
 */
function relayRateLimitWaitMs(
  headers: Headers | undefined,
  body: unknown,
  attempt: number
): number {
  return relayRetryAfterMs(headers, body) ?? RELAY_RATE_LIMIT_FIRST_WAIT_MS * 2 ** attempt
}

/** Seals one device request to the machine; the returned `open` accepts only its own answer. */
async function sealRequest(
  options: Pick<RelayDeviceOptions, 'deviceId' | 'keyring' | 'payloadSchemaVersion'> & {
    session: Pick<ReturnType<typeof createRelaySession>, 'sealCommand'>
  },
  request: DeviceRequest,
  lifetimeMs?: number
) {
  const method = request.method.toUpperCase()
  if (!DEVICE_PATH.test(request.path) || !METHODS.has(method))
    throw new RelayDeviceError('RELAY_REQUEST_INVALID', 0)
  const commandId = `cmd_${crypto.randomUUID().replaceAll('-', '')}`
  const sealed = await options.session.sealCommand({
    keyring: await options.keyring(request.urgent),
    targetDeviceId: options.deviceId,
    commandId,
    payloadType: 'device_request',
    payloadSchemaVersion: options.payloadSchemaVersion ?? 1,
    plaintext: new TextEncoder().encode(
      JSON.stringify({
        method,
        path: request.path,
        ...(request.body === undefined ? {} : { body: request.body }),
      })
    ),
    ...(lifetimeMs === undefined ? {} : { lifetimeMs }),
  })
  return { commandId, envelope: sealed.envelope, open: sealed.open, keep: sealed.keep }
}

/** Opens the machine's sealed answer to exactly this command. */
async function openAnswer(
  open: (result: unknown) => Promise<Uint8Array>,
  answered: unknown,
  status: number
): Promise<RelayDeviceAnswer> {
  try {
    const plaintext = await open(answered)
    const value = JSON.parse(new TextDecoder().decode(plaintext)) as {
      status?: unknown
      body?: unknown
    } | null
    if (
      !value ||
      typeof value.status !== 'number' ||
      !Number.isInteger(value.status) ||
      value.status < 100 ||
      value.status > 599
    )
      throw new Error('invalid')
    return {
      status: value.status,
      body: value.body ?? null,
      attestation: { result: answered, plaintext: encodeBase64Url(plaintext) },
    }
  } catch {
    throw new RelayDeviceError('RELAY_RESULT_INVALID', status)
  }
}

function envelopeRoute(options: RelayDeviceOptions) {
  return `/v1/workspaces/${encodeURIComponent(options.workspaceId)}/runtime-nodes/${encodeURIComponent(options.runtimeNodeId)}/relay`
}

/** The waits before a command whose answer was lost is posted again; one more post after each. */
export const RELAY_LOST_ANSWER_WAITS_MS: readonly number[] = [1_000, 2_000]

/** Adea sent the machine the command and got no answer back (502), so it may have run. */
const answerLost = (error: unknown): error is RelayDeviceError =>
  error instanceof RelayDeviceError && error.status === 502 && error.resend !== undefined

/**
 * Posts a command whose answer was lost again, most often because the machine's connection was
 * replaced meanwhile: a machine that ran it answers with the first result. If a later post is
 * refused instead (the machine went offline, the keyring moved on), the first one may still have
 * run, so the caller gets the lost answer, never a refusal that reads as "nothing ran".
 */
async function askAgain(error: unknown, sleep: (ms: number) => Promise<void>) {
  if (!answerLost(error)) throw error
  for (const waitMs of RELAY_LOST_ANSWER_WAITS_MS) {
    await sleep(waitMs)
    try {
      return await error.resend!()
    } catch (again) {
      if (!answerLost(again)) break
    }
  }
  throw error
}

/**
 * Carries one call to one of the workspace's machines as a sealed, signed `device_request`. Adea
 * forwards the opaque envelope and never sees the path, the body or the answer. Only the machine's
 * sealed answer to this exact command is accepted. A machine that is offline refuses the call with
 * `RELAY_DEVICE_OFFLINE`; it is never carried to another machine.
 */
export function createRelayDeviceCall(options: RelayDeviceOptions) {
  const route = envelopeRoute(options)
  const sleep = options.sleep ?? delay
  // An envelope sealed under the kept keyring names its revision on every post, so none goes out
  // after a revocation. Only its first post, which reached no machine, may be sealed anew: a
  // machine may already have run one posted again, so that refusal is the caller's to reconcile.
  const send = async (
    sealed: Awaited<ReturnType<typeof sealRequest>>,
    long: boolean | undefined,
    keyringRevision?: number,
    attempt = 0,
    onStale?: () => Promise<RelayDeviceAnswer>,
    reseal?: (attempt: number) => Promise<RelayDeviceAnswer>
  ): Promise<RelayDeviceAnswer> => {
    const resend = () => send(sealed, long, keyringRevision)
    const asked = [
      ...(keyringRevision === undefined ? [] : [`keyring=${keyringRevision}`]),
      ...(long ? ['wait=long'] : []),
    ]
    let answer: Response
    try {
      answer = await options.post(
        asked.length === 0 ? route : `${route}?${asked.join('&')}`,
        sealed.envelope
      )
    } catch (error) {
      if (options.singleAttempt) throw error
      throw new RelayDeviceError('RELAY_UNAVAILABLE', 0, resend)
    }
    const answered: unknown = await answer.json().catch(() => null)
    if (answer.status !== 200) {
      const code = relayCode(answered)
      if (onStale && code === RELAY_KEYRING_STALE) return onStale()
      // A machine that answers as busy remembers the envelope it did not run, and refuses the copy
      // sent after the wait as a repeat. Only busy answers came before, so nothing ran.
      if (reseal && attempt > 0 && code === RELAY_ENVELOPE_REPLAYED) return reseal(attempt)
      if (options.singleAttempt)
        throw new RelayDeviceError(
          code,
          answer.status,
          undefined,
          relayRateLimited(answer.status, answered)
            ? relayRateLimitWaitMs(answer.headers, answered, attempt)
            : undefined
        )
      // A rate limit is waited out, a bounded number of times and never sooner than it asks, with
      // the same sealed envelope; a wait longer than the cap is the caller's to schedule.
      if (relayRateLimited(answer.status, answered)) {
        const waitMs = relayRateLimitWaitMs(answer.headers, answered, attempt)
        if (attempt < RELAY_RATE_LIMIT_RETRIES && waitMs <= RELAY_RATE_LIMIT_MAX_WAIT_MS) {
          await sleep(waitMs)
          return send(sealed, long, keyringRevision, attempt + 1, undefined, reseal)
        }
        // Timers clamp overflowing delays to a few milliseconds. For those waits the caller
        // must handle the refusal rather than accidentally retrying before the limit.
        const delayedResend =
          Number.isFinite(waitMs) && waitMs <= 2_147_483_647
            ? () => sleep(waitMs).then(resend)
            : undefined
        throw new RelayDeviceError(code, answer.status, delayedResend, waitMs)
      }
      // A machine's own refusal of this command is final; anything else may be retried as is.
      const retriable = answer.status >= 500 || code === 'RELAY_DEVICE_OFFLINE'
      throw new RelayDeviceError(code, answer.status, retriable ? resend : undefined)
    }
    try {
      return await openAnswer(sealed.open, answered, answer.status)
    } catch (error) {
      if (options.singleAttempt) throw new RelayDeviceError('RELAY_OUTCOME_UNKNOWN', answer.status)
      throw error
    }
  }
  const once = async (request: DeviceRequest): Promise<RelayDeviceAnswer> => {
    const fresh = async (attempt = 0): Promise<RelayDeviceAnswer> =>
      send(
        await sealRequest(options, request, options.lifetimeMs),
        request.long,
        undefined,
        attempt,
        undefined,
        fresh
      )
    const kept = await options.keptKeyring?.()
    if (!kept) return fresh()
    // Another window may have seen a newer keyring since: then this one no longer seals.
    const underKept = { ...options, keyring: () => kept }
    const sealed = await sealRequest(underKept, request, options.lifetimeMs).catch(() => null)
    return sealed ? send(sealed, request.long, kept.revision, 0, fresh, fresh) : fresh()
  }
  return (request: DeviceRequest): Promise<RelayDeviceAnswer> =>
    once(request).catch((error: unknown) => askAgain(error, sleep))
}

/** The longest a queued command waits for its machine; the relay refuses anything longer. */
export const RELAY_QUEUED_COMMAND_LIFETIME_MS = 15 * 60_000

/** A queued command as this browser keeps it, under a caller's tag, until it is answered. */
export type RelayQueuedRecord = RelayKeptCommand & Readonly<{ expiresAt: string }>

/** Where this browser keeps its queued commands. Only ciphertext and wrapped keys go in. */
export interface RelayQueuedStore {
  get(tag: string): Promise<RelayQueuedRecord | undefined>
  put(tag: string, record: RelayQueuedRecord): Promise<void>
  delete(tag: string): Promise<void>
}

/** The machine's answer to a queued command, and when the machine gave it. */
export type RelayQueuedAnswer = RelayDeviceAnswer &
  Readonly<{
    /** When the machine answered, from its signed result: what an answer's freshness counts from. */
    answeredAt: string
    /** What the caller kept with the command, opened with it. */
    context: Record<string, unknown>
  }>

/** A queued command this browser waits on, found again by its tag after a reload too. */
export type RelayQueuedCommand = Readonly<{
  commandId: string
  /** When the relay drops the command if the machine has not come back. */
  expiresAt: string
  /**
   * The machine's answer once it came back and ran the command; null while it still waits. The
   * command is forgotten once answered. Throws `RELAY_COMMAND_EXPIRED` once the relay no longer
   * holds the command or its answer.
   */
  collect(): Promise<RelayQueuedAnswer | null>
  /** Takes the command back while it still waits; false when it already ran or expired. */
  withdraw(): Promise<boolean>
}>

/** A command that ran at once, or that waits for its offline machine. */
export type RelayQueuedCall =
  | Readonly<{ state: 'answered'; answer: RelayDeviceAnswer }>
  | (Readonly<{ state: 'queued' }> & RelayQueuedCommand)

/** What a queued call needs beyond a device call: the session's kept commands, and the store. */
export type RelayQueuedOptions = Omit<RelayDeviceOptions, 'session'> &
  Readonly<{
    session: Pick<ReturnType<typeof createRelaySession>, 'sealCommand' | 'openKept'>
    /** Reads and withdraws a queued command over Adea's relay routes, raw. */
    respond: (path: string, init: RequestInit) => Promise<Response>
    store: RelayQueuedStore
  }>

/**
 * Like `createRelayDeviceCall`, but a machine that is offline keeps the sealed command for up to
 * 15 minutes and runs it when it reconnects, on that machine only. Its sealed answer waits for this
 * session for 24 hours. This browser keeps the command under the caller's tag, sealed and with its
 * return key wrapped by the session's key, so the answer still opens here after a reload.
 */
export function createRelayQueuedDeviceCall(options: RelayQueuedOptions) {
  const route = `${envelopeRoute(options)}?queue=1`
  const sleep = options.sleep ?? delay
  const queuedPath = (commandId: string) =>
    `/v1/workspaces/${encodeURIComponent(options.workspaceId)}/relay/queued/${commandId}`

  function waiting(tag: string, kept: RelayQueuedRecord): RelayQueuedCommand {
    const path = queuedPath(kept.envelope.commandId)
    return {
      commandId: kept.envelope.commandId,
      expiresAt: kept.expiresAt,
      async collect() {
        const read = await options.respond(path, { method: 'GET' })
        if (read.status === 404) {
          await options.store.delete(tag)
          throw new RelayDeviceError('RELAY_COMMAND_EXPIRED', 404)
        }
        if (read.status !== 200) throw new RelayDeviceError('RELAY_UNAVAILABLE', read.status)
        const value = (await read.json()) as { state?: unknown; status?: unknown; result?: unknown }
        if (value.state === 'queued') return null
        if (value.state !== 'answered' || value.status !== 200) {
          await options.store.delete(tag)
          throw new RelayDeviceError(relayCode(value.result), Number(value.status) || 502)
        }
        let opened: Awaited<ReturnType<RelayQueuedOptions['session']['openKept']>>
        try {
          opened = await options.session.openKept(kept, value.result)
        } catch (error) {
          // The relay holds the answer for a day: one the network kept closed is collected again.
          if (isRecord(error) && error.code === 'RELAY_KEYRING_UNAVAILABLE')
            throw new RelayDeviceError('RELAY_UNAVAILABLE', 0)
          await options.store.delete(tag)
          throw new RelayDeviceError('RELAY_RESULT_INVALID', 200)
        }
        await options.store.delete(tag)
        const answer = await openAnswer(async () => opened.plaintext, value.result, 200)
        return { ...answer, answeredAt: opened.answeredAt, context: opened.context }
      },
      async withdraw() {
        const withdrawn = await options.respond(path, { method: 'DELETE' })
        await options.store.delete(tag)
        return withdrawn.status === 200
      },
    }
  }

  return {
    /**
     * Sends one request, queued while its machine is offline. `tag` names the kept command, and
     * `context` is kept wrapped beside it; `lifetimeMs` shortens how long it may wait.
     */
    async call(
      request: DeviceRequest,
      keep: Readonly<{ tag: string; context?: Record<string, unknown>; lifetimeMs?: number }>
    ): Promise<RelayQueuedCall> {
      const lifetimeMs = Math.min(
        keep.lifetimeMs ?? RELAY_QUEUED_COMMAND_LIFETIME_MS,
        RELAY_QUEUED_COMMAND_LIFETIME_MS
      )
      const sealed = await sealRequest(options, request, lifetimeMs)
      let answer = await options.post(route, sealed.envelope)
      let answered: unknown = await answer.json().catch(() => null)
      // A rate limit is waited out as a plain call's is, with the same sealed envelope.
      for (
        let attempt = 0;
        attempt < RELAY_RATE_LIMIT_RETRIES && relayRateLimited(answer.status, answered);
        attempt += 1
      ) {
        const waitMs = relayRateLimitWaitMs(answer.headers, answered, attempt)
        if (waitMs > RELAY_RATE_LIMIT_MAX_WAIT_MS) break
        await sleep(waitMs)
        answer = await options.post(route, sealed.envelope)
        answered = await answer.json().catch(() => null)
      }
      if (relayRateLimited(answer.status, answered))
        throw new RelayDeviceError(
          relayCode(answered),
          answer.status,
          undefined,
          relayRateLimitWaitMs(answer.headers, answered, RELAY_RATE_LIMIT_RETRIES)
        )
      if (answer.status === 200)
        return { state: 'answered', answer: await openAnswer(sealed.open, answered, 200) }
      const kept = answered as { queued?: unknown; expiresAt?: unknown } | null
      if (answer.status !== 202 || kept?.queued !== true || typeof kept.expiresAt !== 'string')
        throw new RelayDeviceError(relayCode(answered), answer.status)
      const record = { ...(await sealed.keep(keep.context ?? {})), expiresAt: kept.expiresAt }
      await options.store.put(keep.tag, record)
      return { state: 'queued', ...waiting(keep.tag, record) }
    },

    /** The command kept under `tag`, if one still waits or has an answer to collect. */
    async resume(tag: string): Promise<RelayQueuedCommand | null> {
      const kept = await options.store.get(tag)
      return kept ? waiting(tag, kept) : null
    },
  }
}

/** Keeps a workspace's queued commands in IndexedDB, as ciphertext and wrapped keys only. */
export function indexedDbRelayQueuedStore(
  workspaceId: string,
  factory: IDBFactory = globalThis.indexedDB
): RelayQueuedStore {
  const open = () =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const opening = factory.open('adea-relay-queued', 1)
      opening.addEventListener('upgradeneeded', () => opening.result.createObjectStore('commands'))
      opening.addEventListener('success', () => resolve(opening.result))
      opening.addEventListener('error', () => reject(opening.error))
      // Another tab holding an older version open blocks the open until it closes: refused now,
      // never left waiting (adea#454).
      opening.addEventListener('blocked', () => reject(new Error('RELAY_QUEUE_STORE_BLOCKED')))
    })
  const key = (tag: string) => `${workspaceId}\n${tag}`
  const run = async <T>(mode: IDBTransactionMode, use: (store: IDBObjectStore) => IDBRequest) => {
    const database = await open()
    try {
      return await new Promise<T>((resolve, reject) => {
        const transaction = database.transaction('commands', mode)
        const request = use(transaction.objectStore('commands'))
        // A write is kept once its transaction completes: a full disk refuses it after the request
        // succeeded.
        transaction.addEventListener('complete', () => resolve(request.result as T))
        transaction.addEventListener('abort', () => reject(transaction.error ?? request.error))
      })
    } finally {
      database.close()
    }
  }
  return {
    get: (tag) => run<RelayQueuedRecord | undefined>('readonly', (store) => store.get(key(tag))),
    put: async (tag, record) => {
      await run('readwrite', (store) => store.put(record, key(tag)))
    },
    delete: async (tag) => {
      await run('readwrite', (store) => store.delete(key(tag)))
    },
  }
}

/** A `fetch` over `createRelayDeviceCall`, so the Control Plane SDK can run against the machine. */
export function createRelayDeviceFetch(options: RelayDeviceOptions): typeof fetch {
  const call = createRelayDeviceCall(options)
  const relayFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const method = request.method.toUpperCase()
    const text = method === 'GET' ? '' : await request.text()
    let body: unknown
    try {
      body = text === '' ? undefined : JSON.parse(text)
    } catch {
      throw new RelayDeviceError('RELAY_REQUEST_INVALID', 0)
    }
    const answer = await call({ method, path: `${url.pathname}${url.search}`, body })
    return new Response(
      answer.status === 204 || answer.status === 304 ? null : JSON.stringify(answer.body),
      { status: answer.status, headers: { 'content-type': 'application/json' } }
    )
  }
  return relayFetch as typeof fetch
}
