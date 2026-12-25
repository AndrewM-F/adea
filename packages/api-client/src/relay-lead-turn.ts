import type {
  ApiLeadTurnChildCancelResponse,
  ApiLeadTurnChildrenQuery,
  ApiLeadTurnChildrenResponse,
  ApiLeadTurnChildTargetResponse,
  ApiLeadTurnProgressResponse,
  ApiLeadTurnResponse,
  ApiLeadTurnMachineQueue,
  ApiLeadTurnStatus,
} from './lead-turns.js'
import {
  DEVICE_LEAD_AUTHORITY_REFUSAL_CODES,
  DEVICE_LEAD_PROFILE_REFUSAL_CODES,
  isDeviceLeadProfilePin,
  LEAD_PROFILE_NOT_ON_DEVICE,
  LEAD_TURN_MACHINE_AUTHORITY_INVALID,
  LEAD_TURN_MESSAGE_CONFLICT,
} from '@adea-ai/types'
import {
  isRelayIntentExpired,
  RelayLeadError,
  relayRequestedTarget,
  type createRelayLeadClient,
  type RelayLeadAnswer,
  type RelayIntentBeside,
  type RelayLeadIntent,
  type RelayQueuedPrepare,
} from './relay-lead.js'
import { isRecord } from './record.js'
import { jobTitles, type JobTitles } from './relay-lead-job-titles.js'
import {
  LEAD_OBSERVATION_REFRESH_MS,
  leadTurnFailureReason,
  projectLeadTurnProgress,
} from './lead-turn-observation.js'
import {
  relayPreparationIssue,
  relayPreparationRefusal,
  relayPreparationShape,
} from './relay-lead-preparation.js'

type LeadClient = ReturnType<typeof createRelayLeadClient>

/**
 * What Adea hands a session for one admitted turn: the intent the machine takes, the admission
 * instant, and the Adea project the conversation is filed in, if any. Adea keeps the project beside
 * the intent, since it cannot read which host the machine runs: the session's lead client adds it to
 * the intent as `conversationProjectId` only for a machine that advertises
 * `features.leadIntentConversationProject`, and never as the intent's `projectId`, which the Pi
 * host reads as a Control Plane scope.
 */
type RelayLeadHandover = Readonly<{
  intent: RelayLeadIntent
  admittedAt: string
  conversationProjectId?: string
  /**
   * The conversation's session reference (`conv_` and 64 hex characters). The session's lead
   * client adds it to the intent only for a machine that advertises
   * `features.leadIntentConversationSession`, so the turn runs in the conversation's durable
   * session there.
   */
  conversationRef?: string
  /** The message that asked, when the turn runs under an id of its own (a group's other Agent). */
  triggerMessageId?: string
}>
/**
 * Composes a turn's `lead-context/v1` JSON on this session, from what its person may read: for a
 * group turn, the group's recent messages and who is in it (see `composeGroupLeadContext`). The
 * message that asked names the conversation; undefined leaves the context out.
 */
export type RelayLeadContextSource = (
  turn: Readonly<{ intentId: string; messageId: string }>
) => Promise<string | undefined>

/** What Adea handed beside the intent, and this session's context, for delivery. */
const besideOf = (
  handover: RelayLeadHandover,
  leadContext?: RelayLeadContextSource
): RelayIntentBeside => {
  const messageRef: unknown = handover.intent.messageRef
  const messageId =
    typeof messageRef === 'string' && messageRef.startsWith('message:')
      ? messageRef.slice('message:'.length)
      : null
  return {
    ...(handover.conversationProjectId
      ? { conversationProjectId: handover.conversationProjectId }
      : {}),
    ...(handover.conversationRef ? { conversationRef: handover.conversationRef } : {}),
    ...(leadContext && messageId && handover.conversationRef
      ? {
          leadContext: () =>
            leadContext({
              intentId: handover.intent.intentId,
              messageId: handover.triggerMessageId ?? messageId,
            }),
        }
      : {}),
  }
}
/** Adea delivers every child of a turn from one page; a larger turn is refused there. */
const CHILD_PUBLICATION_PAGE = { limit: 256 } as const
/** Each published child takes one answer, beside the page, within Adea's limit of 16. */
const MAX_PUBLISHED_CHILDREN = 15

type SealedCalls = readonly (() => Promise<{ answer: RelayLeadAnswer }>)[]

/**
 * Runs sealed calls in order, stopping at a refusal, and keeps every signed answer with the
 * refusal's code.
 */
async function settled(calls: SealedCalls) {
  const answers: RelayLeadAnswer[] = []
  let refusal: string | undefined
  for (const call of calls) {
    try {
      answers.push((await call()).answer)
    } catch (error) {
      if (!(error instanceof RelayLeadError) || !error.answer) throw error
      answers.push(error.answer)
      refusal = error.code
      break
    }
  }
  return { answers, refusal }
}

/** The states a poll re-reads a dispatched turn in; the end of a turn is always relayed. */
const LIVE_STATES: ReadonlySet<string> = new Set([
  'starting',
  'running',
  'awaiting_input',
  'cancelling',
  'unknown',
])
const TURN_BINDING = ['dispatchId', 'executionId', 'attemptId', 'runtimeSessionId'] as const
/** The steps that only read the turn; any other may change what the next read says. */
const READ_STEPS: ReadonlySet<string> = new Set(['status', 'progress', 'children', 'child-target'])
/** How many turns' (and child pages') last relayed answers are kept; the oldest goes first. */
const MAX_RELAYED = 32

/** Whether the machine's answer is about exactly the run Adea's record names. */
const sameRun = (data: Record<string, unknown>, turn: ApiLeadTurnStatus) =>
  data.intentId === turn.intentId &&
  TURN_BINDING.every((key) => turn[key] !== undefined && turn[key] === data[key])

/** When the machine observed the state its status answer reports, or NaN when it does not say. */
const observedAtOf = (data: Record<string, unknown>) =>
  isRecord(data.status) && typeof data.status.observedAt === 'string'
    ? Date.parse(data.status.observedAt)
    : Number.NaN

const childrenKey = (intentId: string, page: ApiLeadTurnChildrenQuery) =>
  `${intentId}:${JSON.stringify(page)}`

function keepNewest<T>(held: Map<string, T>, key: string, value: T) {
  held.delete(key)
  held.set(key, value)
  for (const oldest of held.keys()) {
    if (held.size <= MAX_RELAYED) return
    held.delete(oldest)
  }
}

const answered = async (calls: SealedCalls) => (await settled(calls)).answers

/** The lead's pin is not the one profile a machine runs, so nothing is sent to it. */
function onDevice(intent: Pick<RelayLeadIntent, 'profileId' | 'profileVersion'>) {
  if (!isDeviceLeadProfilePin(intent)) throw new RelayLeadError(LEAD_PROFILE_NOT_ON_DEVICE, 0)
}

/**
 * How old a queued prepare's answer may be, counted from when the machine gave it, to be relayed as
 * it is: Adea attests a lead answer only while it is two minutes old, and this leaves room for the
 * relay itself. An older answer is asked for again, live.
 */
export const RELAY_QUEUED_ANSWER_FRESH_MS = 90_000

/**
 * The machine refused the intent because another turn already holds its prompt message (409
 * `RELAY_MESSAGE_INTENT_CONFLICT`): read as the one-turn-per-message state, never a generic failure.
 */
function messageConflict(error: unknown): RelayLeadError | undefined {
  if (!(error instanceof RelayLeadError)) return undefined
  // The machine refused this profile's machine authority (a restored copy, for example).
  if (DEVICE_LEAD_AUTHORITY_REFUSAL_CODES.includes(error.code))
    return new RelayLeadError(LEAD_TURN_MACHINE_AUTHORITY_INVALID, 0, error.answer)
  if (error.code !== 'RELAY_MESSAGE_INTENT_CONFLICT') return undefined
  return new RelayLeadError(LEAD_TURN_MESSAGE_CONFLICT, 409, error.answer)
}

/** The states of a turn that no machine is known to have started. */
const UNSTARTED_STATES: ReadonlySet<string> = new Set(['blocked', 'prepared', 'dispatch_pending'])
/**
 * Refusals of a prepare that a turn already sent gets too: its start reached the machine and the
 * answer was lost. The machine's receipt says which it is.
 */
const MAYBE_SENT_REFUSALS: ReadonlySet<string> = new Set([
  'PI_LEAD_DISPATCH_CONFLICT',
  'PI_LEAD_DEADLINE_EXPIRED',
  'PI_LEAD_UNAVAILABLE',
])

/**
 * Adea records a machine's refusal it does not know as "runtime unavailable"; the session that
 * relayed it still knows the machine's own code, so an unprepared turn can say what the machine
 * refused (adea#454) instead of a bare "model connection unavailable". A readiness refusal already
 * reads as its own reason, and a turn that went ahead needs none.
 */
function withMachineRefusal(
  recorded: ApiLeadTurnResponse,
  refusal: string | undefined
): ApiLeadTurnResponse {
  const turn = recorded.leadTurn
  if (
    refusal === undefined ||
    !/^[A-Z][A-Z0-9_]{2,63}$/.test(refusal) ||
    turn.dispatchId ||
    !UNSTARTED_STATES.has(turn.state) ||
    turn.reasonCode === 'MODEL_NOT_READY'
  )
    return recorded
  return { ...recorded, machineRefusal: refusal }
}

const offline = (error: unknown) => isRecord(error) && error.code === 'RELAY_DEVICE_OFFLINE'

/**
 * How long a start waits for a machine that reads as offline, and how often it asks again. A
 * machine whose connection was cut is back within seconds, and a command refused as offline never
 * reached it, so asking again runs nothing twice.
 */
export const RELAY_START_OFFLINE_WAITS_MS: readonly number[] = [1_000, 2_000, 4_000]

/**
 * How long each step of a prepare may take before it is refused with its own code, so a step that
 * never answers (a read, the browser's queue store, the machine) names itself instead of leaving
 * the turn unprepared with no reason (adea#454: the Dec 19 Mac run's prepare never finished and
 * showed nothing).
 */
export const RELAY_LEAD_STEP_TIMEOUT_MS = Object.freeze({
  /** Adea's reads and records. */
  adea: 20_000,
  /** This browser's queue of commands kept for an offline machine. */
  store: 10_000,
  /** A sealed call the machine answers through the relay (the relay itself waits 10 s per send). */
  machine: 45_000,
})

/** Refuses `work` as `code` once `ms` pass without an answer; its own outcome is kept otherwise. */
function within<T>(code: string, ms: number, work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new RelayLeadError(code, 0)), ms)
  })
  return Promise.race([work(), deadline]).finally(() => clearTimeout(timer))
}

function dispatched(current: ApiLeadTurnStatus) {
  if (!current.dispatchId) throw new RelayLeadError('RELAY_LEAD_NOT_DISPATCHED', 0)
  return current.dispatchId
}

/** The machine's seal of a turn's memory proposals. */
export type RelayMemoryProposalsSeal = Readonly<{ ckv: number; nonce: string; ciphertext: string }>

/** The `memoryProposals` seal a status read carries, when it is well formed. */
export function memoryProposalsSeal(data: unknown): RelayMemoryProposalsSeal | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const seal = (data as Record<string, unknown>).memoryProposals
  if (typeof seal !== 'object' || seal === null) return undefined
  const { ckv, nonce, ciphertext } = seal as Record<string, unknown>
  return typeof ckv === 'number' &&
    Number.isSafeInteger(ckv) &&
    ckv >= 1 &&
    typeof nonce === 'string' &&
    typeof ciphertext === 'string'
    ? { ckv, nonce, ciphertext }
    : undefined
}

/** The proposals a machine's opened list holds: each one's key and text; anything else is dropped. */
export function memoryProposalsOf(plaintext: string): readonly { key: string; text: string }[] {
  let list: unknown
  try {
    list = JSON.parse(plaintext)
  } catch {
    return []
  }
  if (!Array.isArray(list)) return []
  return list.flatMap((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) return []
    const { key, text } = entry as Record<string, unknown>
    return typeof key === 'string' &&
      /^[\x21-\x7e]{1,128}$/.test(key) &&
      typeof text === 'string' &&
      text.trim().length > 0 &&
      text.length <= 2000
      ? [{ key, text: text.trim() }]
      : []
  })
}

/**
 * A lead turn driven from this session on the machine, and recorded on Adea. The session hands the
 * machine its own intent, makes each sealed call, and relays the machine's signed answers to Adea,
 * which attests them before it records a state or publishes an answer. Refusals are relayed too,
 * so Adea shows the machine's own reason. Each step returns Adea's record of the turn.
 */
export function createRelayLeadTurn(options: {
  /** Adea's JSON API for the signed-in member. */
  request: <T>(path: string, init: RequestInit) => Promise<T>
  /** The Adea workspace. */
  workspaceId: string
  lead: LeadClient
  now?: () => Date
  /** This session's context for a turn, sealed for the machine with the conversation's session. */
  leadContext?: RelayLeadContextSource
  /**
   * Called with the memory the lead proposed in a completed turn, sealed by the machine beside its
   * status read (field `memory-proposals` under the turn's prompt message), for the person's review.
   */
  onMemoryProposals?: (
    input: Readonly<{
      intentId: string
      /** The id the seal is bound to. */
      messageId: string
      /** The message that asked, when it is another. */
      triggerMessageId?: string
      seal: RelayMemoryProposalsSeal
    }>
  ) => Promise<unknown> | unknown
  /**
   * Keeps the titles of the turn's jobs from Adea: the machine seals them for this session, which
   * seals each again for the Task Adea records. Without it they are relayed readable, as they are
   * where nothing crosses Adea.
   */
  jobTitles?: JobTitles
  /**
   * Records every poll, changed or not: for a record kept on this computer, which costs no hosted
   * database and does more on a poll than keep the state (it retries a child's delivery).
   */
  recordUnchanged?: boolean
  /** Overrides {@link RELAY_LEAD_STEP_TIMEOUT_MS}, for tests. */
  stepTimeoutMs?: Partial<Record<keyof typeof RELAY_LEAD_STEP_TIMEOUT_MS, number>>
  /** Waits before a start asks an offline machine again; a timer by default. */
  sleep?: (ms: number) => Promise<void>
}) {
  const now = options.now ?? (() => new Date())
  const titled = jobTitles(options.workspaceId, options.jobTitles)
  const limit = { ...RELAY_LEAD_STEP_TIMEOUT_MS, ...options.stepTimeoutMs }
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  /** A call of a start the person asked for, asked again while its machine reconnects. */
  const onceBack = async <T>(call: () => Promise<T>): Promise<T> => {
    for (const waitMs of RELAY_START_OFFLINE_WAITS_MS) {
      try {
        return await call()
      } catch (error) {
        if (!offline(error)) throw error
        await sleep(waitMs)
      }
    }
    return call()
  }
  const turn = (intentId: string) =>
    `/v1/workspaces/${encodeURIComponent(options.workspaceId)}/lead-turns/${encodeURIComponent(intentId)}`

  /**
   * The live turns Adea recorded from this session, each with when it was relayed and the instant
   * its machine had observed. While the machine keeps reporting that same state, a poll is answered
   * from here: relaying it again would change nothing on Adea (it rewrites an unchanged observation
   * only every {@link LEAD_OBSERVATION_REFRESH_MS}) and costs its database a round of reads. A new
   * state, another run or a turn that ended is relayed at once.
   */
  const relayed = new Map<string, Readonly<{ at: number; observedAt: number; state: string }>>()
  /** The same for a page of children, by turn and page: the page as relayed and Adea's answer. */
  const relayedChildren = new Map<
    string,
    Readonly<{ at: number; page: string; answer: ApiLeadTurnChildrenResponse }>
  >()
  const fresh = (at: number) => {
    if (options.recordUnchanged) return false
    const age = now().getTime() - at
    return age >= 0 && age < LEAD_OBSERVATION_REFRESH_MS
  }
  /** The kept record of the run `current` names, while Adea's answer for it still stands. */
  const standing = (intentId: string, current: ApiLeadTurnStatus) => {
    const kept = relayed.get(intentId)
    return kept &&
      fresh(kept.at) &&
      kept.state === current.state &&
      current.availability === 'available' &&
      !current.reasonCode
      ? kept
      : undefined
  }
  function forget(intentId: string) {
    relayed.delete(intentId)
    for (const key of relayedChildren.keys())
      if (key.startsWith(`${intentId}:`)) relayedChildren.delete(key)
  }

  function record<T = ApiLeadTurnResponse>(
    intentId: string,
    step: string,
    answers: readonly RelayLeadAnswer[],
    extra: Record<string, unknown> = {}
  ) {
    if (!READ_STEPS.has(step)) forget(intentId)
    return options.request<T>(`${turn(intentId)}/relay/${step}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...extra, answers }),
    })
  }

  /**
   * Records the machine's answers on Adea; a refusal for a profile the machine cannot serve then
   * reads as the lead-profile state, and a refused machine authority as its own state, instead of
   * a generic failure.
   */
  async function recordProfileRefusal(intentId: string, step: string, calls: SealedCalls) {
    const { answers, refusal } = await settled(calls)
    const authority = refusal !== undefined && DEVICE_LEAD_AUTHORITY_REFUSAL_CODES.includes(refusal)
    let recorded: ApiLeadTurnResponse
    try {
      recorded = await record(intentId, step, answers)
    } catch (error) {
      // The refusal is final whether or not Adea keeps the answer: nothing ran on the machine.
      if (authority) throw new RelayLeadError(LEAD_TURN_MACHINE_AUTHORITY_INVALID, 0)
      throw error
    }
    if (refusal !== undefined && DEVICE_LEAD_PROFILE_REFUSAL_CODES.includes(refusal))
      throw new RelayLeadError(LEAD_PROFILE_NOT_ON_DEVICE, 0)
    if (authority) throw new RelayLeadError(LEAD_TURN_MACHINE_AUTHORITY_INVALID, 0)
    return withMachineRefusal(recorded, refusal)
  }

  const relayIntent = (intentId: string) =>
    within('RELAY_INTENT_READ_TIMEOUT', limit.adea, () =>
      // A person's send or start waits for it, so the client never holds it back.
      options.request<RelayLeadHandover>(`${turn(intentId)}/relay-intent`, {
        method: 'GET',
        priority: 'high',
      })
    )

  /** Adea's record of the turn, with where its prepare waits on the machine. */
  async function waiting(intentId: string, machineQueue: ApiLeadTurnMachineQueue) {
    const { leadTurn } = await options.request<ApiLeadTurnResponse>(turn(intentId), {
      method: 'GET',
    })
    return { leadTurn, machineQueue }
  }

  /**
   * The turn as it runs, when the machine holds a receipt for it: a refused prepare then says
   * nothing about it, and it must not read as never sent. Null when it holds none, undefined when
   * it does not say.
   */
  async function alreadySent(intentId: string): Promise<ApiLeadTurnResponse | null | undefined> {
    try {
      const { data, answer } = await within('RELAY_LOOKUP_TIMEOUT', limit.machine, () =>
        options.lead.lookup(intentId)
      )
      if (!isRecord(data.receipt)) return null
      const recorded = await record(intentId, 'status', [answer])
      return recorded.leadTurn.dispatchId ? recorded : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Hands the machine the intent and prepares the turn, live. A machine that is offline keeps both
   * as queued commands, for that machine only: nothing moves to another machine.
   */
  async function prepareOn(
    intentId: string,
    handover: RelayLeadHandover
  ): Promise<ApiLeadTurnResponse> {
    onDevice(handover.intent)
    try {
      await within('RELAY_INTENT_DELIVERY_TIMEOUT', limit.machine, () =>
        options.lead.deliverIntent(handover.intent, besideOf(handover, options.leadContext))
      )
    } catch (error) {
      // Too old to send, by this session's clock or the machine's: the turn can no longer prepare.
      if (isRelayIntentExpired(error)) return waiting(intentId, { state: 'expired' })
      if (!offline(error)) throw messageConflict(error) ?? error
      let queued: RelayQueuedPrepare
      try {
        queued = await options.lead.queuePrepare(
          handover.intent,
          handover.admittedAt,
          besideOf(handover, options.leadContext)
        )
      } catch (queueError) {
        if (isRelayIntentExpired(queueError)) return waiting(intentId, { state: 'expired' })
        throw messageConflict(queueError) ?? queueError
      }
      return settle(intentId, queued)
    }
    // The machine's answer is checked here on Adea's terms too, so a refusal of it as invalid names
    // which part (adea#454): Adea's record says only RUNTIME_RESPONSE_INVALID.
    let issue: string | null = null
    let answeredRefusal: string | undefined
    let refused: string | undefined
    const startedAt = now().getTime()
    const recorded = await within('RELAY_PREPARE_TIMEOUT', limit.machine + limit.adea, () =>
      recordProfileRefusal(intentId, 'prepare', [
        async () => {
          const result = await options.lead
            .prepare(intentId, handover.admittedAt)
            .catch((error: unknown) => {
              if (error instanceof RelayLeadError) refused = error.code
              throw error
            })
          answeredRefusal = relayPreparationRefusal(result.data)
          issue = answeredRefusal
            ? null
            : relayPreparationIssue(result.data, handover.intent, now().getTime())
          const outcome = answeredRefusal ?? issue ?? 'OK'
          console.info(`ADEA lead turn: machine answered prepare ${outcome}`, {
            intentId,
            controlPlaneWorkspaceId: handover.intent.workspaceId,
            ms: now().getTime() - startedAt,
            ...relayPreparationShape(result.data),
          })
          return result
        },
      ])
    )
    const turnState = recorded.leadTurn
    console.info('ADEA lead turn: ADEA recorded the prepare', {
      intentId,
      state: turnState.state,
      reasonCode: turnState.reasonCode ?? null,
      machineRefusal: recorded.machineRefusal ?? null,
    })
    if (refused !== undefined && MAYBE_SENT_REFUSALS.has(refused)) {
      const sent = await alreadySent(intentId)
      if (sent) return sent
      // Nobody can say whether a turn that was ready to start did: it never reads as "nothing ran".
      if (sent === undefined && recorded.leadTurn.preparationRef)
        return withMachineRefusal(recorded, 'LEAD_TURN_MAYBE_SENT')
    }
    // The machine's own reason comes first: a refusal it answered with names itself, and only an
    // answer that is neither a refusal nor a valid preparation reads as the part Adea could not check.
    if (recorded.machineRefusal) return recorded
    if (answeredRefusal) return withMachineRefusal(recorded, answeredRefusal)
    return issue && turnState.reasonCode === 'RUNTIME_RESPONSE_INVALID'
      ? withMachineRefusal(recorded, `PREPARE_ANSWER_${issue}`)
      : recorded
  }

  /**
   * Relays a queued prepare's answer. Its freshness counts from when the machine answered, never
   * from when the command was queued: an answer older than Adea attests is asked for again, live,
   * which the machine answers from the same idempotent prepare.
   */
  async function settle(
    intentId: string,
    queued: RelayQueuedPrepare
  ): Promise<ApiLeadTurnResponse> {
    if (queued.state === 'queued') return waiting(intentId, queued)
    if (now().getTime() - Date.parse(queued.answeredAt) <= RELAY_QUEUED_ANSWER_FRESH_MS)
      return recordProfileRefusal(intentId, 'prepare', [queued.result])
    return askLive(intentId)
  }

  /** Asks the machine itself for a queued prepare's answer: the prepare is idempotent there. */
  async function askLive(intentId: string): Promise<ApiLeadTurnResponse> {
    let handover: Awaited<ReturnType<typeof relayIntent>>
    try {
      handover = await relayIntent(intentId)
    } catch {
      // The intent's lifetime passed: the turn can no longer prepare anywhere.
      return waiting(intentId, { state: 'expired' })
    }
    return prepareOn(intentId, handover)
  }

  /**
   * Asks the machine for a turn's dispatch receipt and relays its answer. A machine that answers it
   * holds none never got the start (the connection dropped, or the app stopped, before it arrived):
   * the turn then reads as prepared, so the person can start it again instead of waiting for a
   * receipt that never comes. Starting again repeats the same command, so it cannot run twice.
   */
  async function receipt(intentId: string): Promise<ApiLeadTurnResponse> {
    let none = false
    const answers = await answered([
      async () => {
        const reply = await options.lead.lookup(intentId)
        none = reply.data.receipt === null
        return reply
      },
    ])
    const recorded = await record<ApiLeadTurnResponse>(intentId, 'status', answers)
    const { leadTurn } = recorded
    return none && leadTurn.state === 'dispatch_pending' && !leadTurn.dispatchId
      ? { ...recorded, leadTurn: { ...leadTurn, state: 'prepared' } }
      : recorded
  }

  /** Collects the turn's queued prepare, if this browser keeps one. */
  async function collect(intentId: string): Promise<ApiLeadTurnResponse | null> {
    let queued: RelayQueuedPrepare | null
    try {
      queued = await within('RELAY_QUEUE_STORE_TIMEOUT', limit.store, () =>
        options.lead.collectPrepare(intentId)
      )
    } catch (error) {
      // A queue store that never answers keeps nothing this prepare can collect: the turn prepares
      // live instead of waiting on it, and the console says the store is stuck (adea#454).
      if (error instanceof RelayLeadError && error.code === 'RELAY_QUEUE_STORE_TIMEOUT') {
        console.warn('ADEA: the relay queue store did not answer; preparing live', { intentId })
        return null
      }
      if (
        (error instanceof RelayLeadError && error.code === 'RELAY_COMMAND_EXPIRED') ||
        isRelayIntentExpired(error)
      )
        return waiting(intentId, { state: 'expired' })
      // The machine took the queued command and restarted before Adea had its answer, so it
      // refused the copy Adea delivered next.
      if (error instanceof RelayLeadError && error.code === 'RELAY_ENVELOPE_REPLAYED')
        return askLive(intentId)
      throw messageConflict(error) ?? error
    }
    return queued ? settle(intentId, queued) : null
  }

  return {
    /**
     * Hands the machine the member's admitted intent, then prepares the turn on it. While the
     * machine is offline the prepare waits for it, queued; asking again collects that one.
     */
    async prepare(intentId: string): Promise<ApiLeadTurnResponse> {
      let handover: RelayLeadHandover
      try {
        handover = await relayIntent(intentId)
      } catch (error) {
        // The record keeper already holds the intent to be too old to hand over.
        if (isRelayIntentExpired(error)) return waiting(intentId, { state: 'expired' })
        throw error
      }
      onDevice(handover.intent)
      return (await collect(intentId)) ?? prepareOn(intentId, handover)
    },

    /** Whether this browser keeps a queued prepare for the turn, so its status reads the machine. */
    // A store that never answers reads as nothing kept, so the turn's status still reads; a prepare
    // asks the same store and names it (`RELAY_QUEUE_STORE_TIMEOUT`).
    queued: (intentId: string): Promise<boolean> =>
      within('RELAY_QUEUE_STORE_TIMEOUT', limit.store, () =>
        options.lead.preparing(intentId)
      ).catch((error: unknown) => {
        if (error instanceof RelayLeadError && error.code === 'RELAY_QUEUE_STORE_TIMEOUT') {
          console.warn('ADEA: the relay queue store did not answer', { intentId })
          return false
        }
        throw error
      }),

    /** Confirms the prepared funding on the machine and starts the turn. */
    async start(intentId: string, prepared: ApiLeadTurnStatus): Promise<ApiLeadTurnResponse> {
      if (
        !prepared.executionId ||
        !prepared.attemptId ||
        !prepared.selectionRef ||
        !prepared.selectionRevision ||
        !prepared.preparationRef
      )
        throw new RelayLeadError('RELAY_LEAD_NOT_PREPARED', 0)
      const { intent, admittedAt } = await relayIntent(intentId)
      onDevice(intent)
      const preparationRef = prepared.preparationRef
      // Each machine call is bounded like the prepare's (adea#454): a funding read whose answer
      // never came back left the start waiting with no limit, and the dispatch never went out.
      // The dispatch carries its idempotency key, so a start tried again after its limit is the
      // same command on the machine.
      return within('RELAY_START_TIMEOUT', 2 * limit.machine + limit.adea, () =>
        recordProfileRefusal(intentId, 'dispatch', [
          () =>
            within('RELAY_FUNDING_TIMEOUT', limit.machine, () =>
              onceBack(() =>
                options.lead.funding({
                  executionId: prepared.executionId!,
                  attemptId: prepared.attemptId!,
                  selectionRef: prepared.selectionRef!,
                  selectionRevision: prepared.selectionRevision!,
                })
              )
            ),
          () =>
            within('RELAY_DISPATCH_TIMEOUT', limit.machine, () =>
              onceBack(() =>
                options.lead.dispatch(
                  intentId,
                  preparationRef,
                  admittedAt,
                  relayRequestedTarget(prepared.handoffTarget)
                )
              )
            ),
        ])
      )
    },

    /** Reads the turn's state on the machine; a completed answer is relayed for publication. */
    async status(intentId: string, current: ApiLeadTurnStatus): Promise<ApiLeadTurnResponse> {
      if (!current.dispatchId && current.state !== 'dispatch_pending') {
        const queued = await collect(intentId)
        if (queued) return queued
      }
      if (!current.dispatchId) {
        // Adea cannot read a machine, so its own record of a prepared turn never says the turn
        // can start. The machine is asked, and its answer relayed: Adea then records the turn as
        // live. An offline machine leaves Adea's record, which says its live status is unknown.
        if (current.state === 'prepared') {
          try {
            return await receipt(intentId)
          } catch (error) {
            if (offline(error)) return { leadTurn: current }
            throw error
          }
        }
        if (current.state !== 'dispatch_pending') return { leadTurn: current }
        return receipt(intentId)
      }
      const dispatchId = current.dispatchId
      let completed = false
      let data: Record<string, unknown> | undefined
      let memoryProposals: RelayMemoryProposalsSeal | undefined
      const answers = await answered([
        async () => {
          const reply = await options.lead.status(dispatchId)
          data = reply.data
          completed = reply.data.state === 'completed'
          // Only a completed turn's proposals are filed; a failed or cancelled turn's are dropped.
          if (completed) memoryProposals = memoryProposalsSeal(reply.data)
          return reply
        },
      ])
      const observedAt = data ? observedAtOf(data) : Number.NaN
      const kept = standing(intentId, current)
      if (kept && data && data.state === kept.state && sameRun(data, current)) {
        const age = observedAt - kept.observedAt
        if (age >= 0 && age < LEAD_OBSERVATION_REFRESH_MS)
          return { leadTurn: { ...current, observedAt: new Date(observedAt).toISOString() } }
      }
      if (
        completed &&
        current.preparationRef &&
        !current.publishedMessageId &&
        !current.publicationRefusal
      ) {
        const preparationRef = current.preparationRef
        answers.push(
          ...(await answered([() => options.lead.leadPublication(dispatchId, preparationRef)]))
        )
      }
      const relayedAt = now().getTime()
      relayed.delete(intentId)
      const recorded = await record(intentId, 'status', answers)
      const turnNow = recorded.leadTurn
      if (
        data &&
        Number.isFinite(observedAt) &&
        LIVE_STATES.has(turnNow.state) &&
        turnNow.state === data.state &&
        turnNow.availability === 'available' &&
        !turnNow.reasonCode
      )
        keepNewest(relayed, intentId, { at: relayedAt, observedAt, state: turnNow.state })
      if (memoryProposals && options.onMemoryProposals) {
        const seal = memoryProposals
        // Filed beside the turn, never in its way: a filing that fails is tried at the next read.
        void Promise.resolve()
          .then(() =>
            options.onMemoryProposals!({
              intentId,
              messageId: current.messageId,
              ...(current.triggerMessageId ? { triggerMessageId: current.triggerMessageId } : {}),
              seal,
            })
          )
          .catch(() => undefined)
      }
      // Adea's record keeps only that a turn failed; the session that read the machine knows why.
      const failure = data && leadTurnFailureReason(data)
      return failure && turnNow.state === 'failed' && !turnNow.reasonCode
        ? { ...recorded, leadTurn: { ...turnNow, reasonCode: failure } }
        : recorded
    },

    /** Cancels the turn on the machine. A retry repeats the first request's instant. */
    async cancel(intentId: string, current: ApiLeadTurnStatus): Promise<ApiLeadTurnResponse> {
      if (!current.dispatchId) throw new RelayLeadError('RELAY_LEAD_NOT_DISPATCHED', 0)
      const dispatchId = current.dispatchId
      const issuedAt = current.cancelRequestedAt ?? now().toISOString()
      return record(
        intentId,
        'cancel',
        await answered([() => options.lead.cancel(dispatchId, issuedAt)])
      )
    },

    /** The turn's progress events after `afterSequence`, as the machine reports them. */
    async progress(
      intentId: string,
      current: ApiLeadTurnStatus,
      afterSequence: number
    ): Promise<ApiLeadTurnProgressResponse> {
      const dispatchId = dispatched(current)
      let data: Record<string, unknown> | undefined
      const answers = await answered([
        async () => {
          const reply = await options.lead.progress(dispatchId, afterSequence)
          data = reply.data
          return reply
        },
      ])
      // Adea keeps nothing of a progress page. While its record of the turn stands, the page is
      // read here on Adea's own terms; one that does not pass is left for Adea to refuse.
      if (data && standing(intentId, current) && sameRun(data, current)) {
        const page = projectLeadTurnProgress(data, afterSequence)
        if (page) return { leadTurn: current, ...page }
      }
      return record<ApiLeadTurnProgressResponse>(intentId, 'progress', answers, { afterSequence })
    },

    /** One child's sampled native target, as the machine reports it. */
    async childTarget(
      intentId: string,
      current: ApiLeadTurnStatus,
      delegationId: string
    ): Promise<ApiLeadTurnChildTargetResponse> {
      const dispatchId = dispatched(current)
      const privately = await titled.sealing()
      return record<ApiLeadTurnChildTargetResponse>(
        intentId,
        'child-target',
        await answered([() => options.lead.childTarget(dispatchId, delegationId, privately)]),
        { delegationId }
      )
    },

    /**
     * Delivers the turn's finished children to Adea: the machine's page of children, and its
     * current publication for each child it published.
     */
    async publishChildren(
      intentId: string,
      current: ApiLeadTurnStatus
    ): Promise<Readonly<{ published: number }>> {
      const dispatchId = dispatched(current)
      if (!current.preparationRef) throw new RelayLeadError('RELAY_LEAD_NOT_PREPARED', 0)
      const preparationRef = current.preparationRef
      const answers: RelayLeadAnswer[] = []
      let published: string[] = []
      let titles: Record<string, unknown> = {}
      const privately = await titled.sealing()
      answers.push(
        ...(await answered([
          async () => {
            const reply = await options.lead.children(dispatchId, CHILD_PUBLICATION_PAGE, privately)
            titles = await titled.forAdea(await titled.read(current.messageId, reply.data))
            published = (Array.isArray(reply.data.children) ? reply.data.children : [])
              .filter(
                (child): child is { delegationId: string } =>
                  isRecord(child) &&
                  typeof child.delegationId === 'string' &&
                  isRecord(child.outcome) &&
                  isRecord(child.outcome.publication) &&
                  child.outcome.publication.status === 'published'
              )
              .map((child) => child.delegationId)
            return reply
          },
        ]))
      )
      if (published.length > MAX_PUBLISHED_CHILDREN)
        throw new RelayLeadError('RELAY_LEAD_TOO_MANY_CHILDREN', 0)
      for (const delegationId of published.filter(
        (id) => !current.childPublicationRefusals?.some((refusal) => refusal.delegationId === id)
      ))
        answers.push(
          ...(await answered([
            () => options.lead.childPublication(dispatchId, preparationRef, delegationId),
          ]))
        )
      return record<{ published: number }>(intentId, 'child-publication', answers, titles)
    },

    /** One page of the turn's children as the machine reports them. */
    async children(
      intentId: string,
      current: ApiLeadTurnStatus,
      page: ApiLeadTurnChildrenQuery = {}
    ): Promise<ApiLeadTurnChildrenResponse> {
      const dispatchId = dispatched(current)
      let read: string | undefined
      let titles: ReadonlyMap<string, string> = new Map()
      const privately = await titled.sealing()
      const answers = await answered([
        async () => {
          const reply = await options.lead.children(dispatchId, page, privately)
          read = JSON.stringify(reply.data)
          titles = await titled.read(current.messageId, reply.data)
          return reply
        },
      ])
      const key = childrenKey(intentId, page)
      const kept = relayedChildren.get(key)
      // The same jobs in the same states: Adea has them, and would answer as it did.
      if (kept && read === kept.page && fresh(kept.at))
        return current.availability === 'available' && !current.reasonCode
          ? { ...kept.answer, leadTurn: current }
          : kept.answer
      const at = now().getTime()
      const recorded = titled.shown(
        await record<ApiLeadTurnChildrenResponse>(intentId, 'children', answers, {
          page,
          ...(await titled.forAdea(titles)),
        }),
        titles
      )
      if (read !== undefined && recorded.childObservations?.availability === 'available')
        keepNewest(relayedChildren, key, { at, page: read, answer: recorded })
      else relayedChildren.delete(key)
      return recorded
    },

    /** Cancels one child on the machine; the lead and its siblings keep running. */
    async childCancel(
      intentId: string,
      current: ApiLeadTurnStatus,
      delegationId: string
    ): Promise<ApiLeadTurnChildCancelResponse> {
      const dispatchId = dispatched(current)
      const issuedAt = now().toISOString()
      const privately = await titled.sealing()
      return record<ApiLeadTurnChildCancelResponse>(
        intentId,
        'child-cancel',
        await answered([
          () => options.lead.childCancel(dispatchId, delegationId, issuedAt, privately),
        ]),
        { delegationId }
      )
    },
  }
}
