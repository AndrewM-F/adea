// Runs this machine's agent turns in its Pi Roam. It stands where a Pi host's session stands
// (`LocalHostSession`), so tasks, groups and everything else that starts a turn need not know which
// engine answers. Each conversation has one Roam session, found again by its name, and each turn is
// one message there under the turn's own id: Roam takes an id once, so a turn that is asked again
// after a crash joins the message it already sent.
//
// What a turn needs to go on after a restart is kept in one small file per turn. The prompt and the
// answer in it are sealed, as they are in the conversation store.
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

import {
  RelayLeadError,
  type LeadTurnEventsPage,
  type LeadTurnEventsRequest,
  type RelayLeadAnswer,
  type RelayLeadContent,
  type RelayLeadIntent,
} from '@adea-ai/api-client/relay-lead'

import type { RuntimeEvent } from '../../../../../packages/types/src/dev-runtime-envelope'
import type { RoamAskState } from '../../../../../packages/types/src/roam/sessions'
import type { RoamFailure } from '../../../../../packages/api-client/src/roam'
import { writeFileDurably } from '../durable-file'
import type { LocalHostSession } from './host-session'
import { closeRoamSession, isOutsideConversation, type RoamModel } from './roam-closed-session'
import type { RoamSession } from './roam-routes'

/** Where a stored turn's `host` says it runs. No paired machine has this id. */
export const ROAM_TURN_HOST = 'pi-roam'

const NAME = 'ADEA conversation '
/** Whether a Roam session is the engine side of an ADEA conversation, which ADEA already lists. */
export const isRoamTurnSession = (name: unknown): boolean =>
  typeof name === 'string' && /^ADEA conversation conv_[a-f0-9]{64}$/.test(name)

type Seal = Readonly<{ ckv: number; nonce: string; ciphertext: string }>
type Ended = 'completed' | 'failed' | 'cancelled'
type Kept = {
  intent: RelayLeadIntent
  preparedUntil?: string
  /** Set before anything is sent, so a turn that may have run is never taken for one that did not. */
  dispatchedAt?: string
  /** The message may have been sent. Whether the instructions went with it is decided once, because
   * a repeat must say the same words: Roam finds an earlier message by them. */
  asked?: Readonly<{ session: string; instructed: boolean }>
  /** Roam has the message. */
  taken?: true
  cancelledAt?: string
  state?: 'starting' | 'running' | Ended
  endedAt?: string
  answer?: Seal
  /** The answer was too long for an event; the conversation still gets all of it. */
  long?: true
  failure?: string
}

export type RoamTurnsOptions = Readonly<{
  /** Where the turns are kept. */
  dir: string
  /** A workspace's Roam, or undefined while its chats do not run there. With `memory` false its
   * sessions are not given the person's memory. */
  session: (workspaceId: string, given?: Readonly<{ memory: boolean }>) => RoamSession | undefined
  /** The workspace that is open now: a new conversation stays in it. */
  current: () => string | undefined
  now?: () => Date
  log?: (line: string) => void
  /** The first wait before a turn asks again a Roam that does not answer; it grows to `RETRY_MAX_MS`. */
  retryMs?: number
}>

/** Whose host the turns stand in for: what every seal is bound to and opened with. */
export type RoamTurnScope = Readonly<{
  workspaceId: string
  principalId: string
  deviceId: string
  content: RelayLeadContent
}>

const CALL_MS = 60_000
const LOOK_MS = 15_000
/** How long a change made in Roam may take to show there. */
const SETTLE_MS = 5_000
const RETRY_MS = 1_000
const RETRY_MAX_MS = 30_000
/** How long a prepared turn may wait for its start. */
const PREPARED_MS = 30 * 60_000
/** How long an ended turn is kept: far past any window that may still read it. */
const KEEP_MS = 30 * 24 * 60 * 60_000
/** The largest text one event carries, below the frame's 64 KiB with its envelope. */
const EVENT_TEXT_BYTES = 48 * 1024
const PAGE_MAX = 256

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
/** A stable id in the Control Plane's form (`prefix_` and 26 of its letters). */
function stableId(prefix: string, value: string): string {
  const letters = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
  const bytes = createHash('sha256').update(`${prefix}:${value}`).digest()
  return `${prefix}_${[...bytes.subarray(0, 26)].map((byte) => letters[byte % 32]).join('')}`
}
const ended = (state: Kept['state']): state is Ended =>
  state === 'completed' || state === 'failed' || state === 'cancelled'

/** Why Roam did not run a turn, in the codes a turn's failure is already read by. */
const FAILURES: Readonly<Record<string, string>> = {
  spend_limit_reached: 'PI_LEAD_SPEND_CAP_REACHED',
  rate_limit: 'PI_PROVIDER_THROTTLED',
  rate_limited: 'PI_PROVIDER_THROTTLED',
  interrupted: 'PI_RUN_INTERRUPTED',
  // Roam had it before, and it is too far back to say how it ended.
  stale: 'PI_RUN_INTERRUPTED',
}
/** Roam answers later: it is starting, its bridge is replaced, or the spending is being counted. */
const PASSING: ReadonlySet<string | undefined> = new Set([
  undefined,
  'unavailable',
  'busy',
  'spend_not_counted',
])
/** One word for why Roam did not answer: `unavailable` when it may yet. */
const wordOf = (error?: RoamFailure['error']): string => {
  const { code, reason } = error ?? {}
  if (reason !== undefined && Object.hasOwn(FAILURES, reason)) return reason
  return PASSING.has(code) || PASSING.has(reason ?? 'none') ? 'unavailable' : (reason ?? code!)
}

/** `wake` ends the wait before the next try. */
type Follow = { stop?: () => void; wake?: () => void }
/** Where a conversation runs, and the instructions its session was last given. */
type Conversation = Readonly<{ workspace: string; session?: string; instructions?: string }>

/** The id an intent names its prompt by, which its seals are bound to. */
const messageIdOf = (intent: RelayLeadIntent) => intent.messageRef.slice('message:'.length)
const conversationOf = (intent: RelayLeadIntent) =>
  intent.conversationRef ?? `conv_${hash(intent.intentId)}`

const unavailable = (why = 'unavailable') =>
  Object.assign(new RelayLeadError('RELAY_UNAVAILABLE', 503), { roam: why })

async function instructionsOf(intent: RelayLeadIntent, content: RelayLeadContent) {
  if (!intent.sealedContext) return ''
  const id = messageIdOf(intent)
  const opened = await content.openField(id, 'lead-context', intent.sealedContext)
  const { instructions } = record(JSON.parse(opened))
  return typeof instructions === 'string' ? instructions : ''
}

const dispatchIdOf = (intentId: string) => `dispatch_${hash(intentId).slice(0, 32)}`

const bindingOf = (intentId: string) => ({
  executionId: stableId('exe', intentId),
  attemptId: stableId('att', intentId),
  selectionRef: `msel_${hash(`selection:${intentId}`).slice(0, 32)}`,
  selectionRevision: 1,
})

async function call(roam: RoamSession, op: string, input: unknown): Promise<unknown> {
  const answer = await roam.call(op, input, AbortSignal.timeout(CALL_MS))
  if ('ok' in answer) return answer.ok
  throw unavailable(wordOf(answer.error))
}

/** The first event of a watch that `take` answers for. */
function look<T>(
  roam: RoamSession,
  op: string,
  take: (value: Record<string, unknown>) => T | undefined,
  input: unknown = {},
  /** Answered instead when nothing fitting came in time. */
  late?: T
): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>()
  const timer = setTimeout(
    () => (late === undefined ? reject(unavailable()) : resolve(late)),
    late === undefined ? LOOK_MS : SETTLE_MS
  )
  const stop = roam.watch(op, input, {
    event: (value) => {
      const found = take(record(value))
      if (found !== undefined) resolve(found)
    },
    end: (error) => reject(unavailable(wordOf(error))),
  })
  return promise.finally(() => {
    clearTimeout(timer)
    stop()
  })
}

/** The sessions as Roam lists them now. */
const listed = (roam: RoamSession) =>
  look(roam, 'sessions.list', ({ sessions }) =>
    Array.isArray(sessions) ? sessions.map(record) : []
  )

/** The model that new sessions start with, or null. It is the person's choice in Roam: without one
 * nothing runs, and no other is put in its place. */
const modelIn = (roam: RoamSession) =>
  look(roam, 'setup.status', ({ ready, model }) => {
    if (ready !== true) return undefined
    const { provider, model: name, thinking, offered } = record(model)
    return offered === true ? ({ provider, model: name, thinking } as RoamModel) : null
  })

/** Closes a session to everything but the workspace's model (./roam-closed-session). False when it
 * could not be, or the workspace would pay, and then nothing may be sent there. */
async function closeNow(roam: RoamSession, session: string): Promise<boolean> {
  if (roam.paid) return false
  const model = await modelIn(roam)
  if (!model) throw unavailable('no_model')
  return closeRoamSession(
    {
      call: (op, input) => call(roam, op, input),
      read: <T>(
        op: string,
        input: unknown,
        take: (value: Record<string, unknown>) => T | undefined
      ) => look<T | null>(roam, op, take, input, null),
    },
    session,
    model
  )
}

const receiptOf = (kept: Kept) => {
  const { intentId } = kept.intent
  const { executionId, attemptId } = bindingOf(intentId)
  const dispatchId = dispatchIdOf(intentId)
  return {
    schemaVersion: 'pi-lead-dispatch/v1',
    dispatchId,
    intentId,
    executionId,
    attemptId,
    runtimeSessionId: `pi-lead:${dispatchId}`,
  }
}

export function createRoamTurns(options: RoamTurnsOptions) {
  const now = options.now ?? (() => new Date())
  const retryMs = options.retryMs ?? RETRY_MS
  mkdirSync(options.dir, { recursive: true, mode: 0o700 })
  const file = (intentId: string) => join(options.dir, `${hash(intentId)}.json`)
  /** The turns this process follows in Roam, with how to stop each. */
  const following = new Map<string, Follow>()
  const waiting = new Set<() => void>()
  /** One conversation is made at a time, so two turns never make it twice. */
  let making: Promise<unknown> = Promise.resolve()

  const conversationsFile = join(options.dir, 'conversations.json')
  function conversations(): Record<string, Conversation> {
    try {
      return record(JSON.parse(readFileSync(conversationsFile, 'utf8'))) as never
    } catch (error) {
      // A session is found again by its name, and its instructions are said once more.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        options.log?.('local agent: the list of Pi Roam conversations is not readable')
      return {}
    }
  }
  function keepConversation(ref: string, conversation: Conversation): void {
    const all = conversations()
    if (JSON.stringify(all[ref]) === JSON.stringify(conversation)) return
    writeFileDurably(conversationsFile, JSON.stringify({ ...all, [ref]: conversation }))
  }

  for (const name of readdirSync(options.dir).filter((each) => each !== 'conversations.json'))
    try {
      const path = join(options.dir, name)
      if (now().getTime() - statSync(path).mtimeMs > KEEP_MS) rmSync(path)
    } catch {
      // Another process removed it first, or it stays until the next start.
    }

  function load(intentId: string): Kept | undefined {
    try {
      return JSON.parse(readFileSync(file(intentId), 'utf8')) as Kept
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      // Whether it ran is not known, so it must not read as a turn nobody sent.
      throw new RelayLeadError('RELAY_UNAVAILABLE', 503)
    }
  }
  function save(intentId: string, kept: Kept): void {
    writeFileDurably(file(intentId), JSON.stringify(kept))
    for (const wake of waiting) wake()
  }
  const need = (intentId: string): Kept => {
    const kept = load(intentId)
    if (!kept) throw new RelayLeadError('PI_LEAD_INTENT_NOT_FOUND', 404)
    return kept
  }

  const servedOnOwnKeys = () => {
    const workspace = options.current()
    const roam = workspace === undefined ? undefined : options.session(workspace)
    return roam !== undefined && !roam.paid
  }

  /** The conversation's own workspace: it never moves to another, which would not know it. */
  function placeOf(intent: RelayLeadIntent): { conversation: Conversation; roam: RoamSession } {
    const known = conversations()[conversationOf(intent)]
    const workspace = known?.workspace ?? options.current()
    const memory = !isOutsideConversation(conversationOf(intent))
    const roam = workspace === undefined ? undefined : options.session(workspace, { memory })
    if (workspace === undefined || !roam) throw unavailable()
    return { conversation: known ?? { workspace }, roam }
  }

  /** The conversation's session. Its name finds it again, also when the answer to making it was lost. */
  function sessionOf(intent: RelayLeadIntent): Promise<Conversation & { session: string }> {
    const ref = conversationOf(intent)
    const found = making.then(async () => {
      const { conversation, roam } = placeOf(intent)
      const rows = await listed(roam)
      const row =
        rows.find(({ id }) => id !== undefined && id === conversation.session) ??
        rows.find(({ name }) => name === `${NAME}${ref}`)
      const session =
        row?.id ?? record(await call(roam, 'sessions.create', { name: `${NAME}${ref}` })).session
      if (typeof session !== 'string') throw unavailable()
      const next =
        session === conversation.session
          ? { ...conversation, session }
          : // A new session was told nothing yet.
            { workspace: conversation.workspace, session }
      keepConversation(ref, next)
      return next
    })
    making = found.catch(() => undefined)
    return found
  }

  /** Follows one dispatched turn to its end, once in this process. */
  function follow(intentId: string, scope: RoamTurnScope): void {
    if (following.has(intentId)) return
    const mine: Follow = {}
    following.set(intentId, mine)
    void run(intentId, scope, mine)
      .catch(() => options.log?.('local agent: a Pi Roam turn is not followed (it is read again)'))
      .finally(() => following.delete(intentId))
  }

  async function run(intentId: string, scope: RoamTurnScope, mine: Follow) {
    const end = (state: Ended, more: Partial<Kept> = {}) =>
      save(intentId, { ...need(intentId), ...more, state, endedAt: now().toISOString() })
    for (let wait = retryMs; ; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
      const kept = need(intentId)
      if (ended(kept.state)) return
      // Stopped before it was sent: sending it now would start what the person stopped.
      if (kept.cancelledAt && !kept.asked) return end('cancelled')
      const told = await ask(intentId, scope, mine).catch((error: unknown) => ({
        lost: String(record(error).roam ?? 'unavailable'),
      }))
      if ('lost' in told) {
        if (told.lost === 'unavailable') {
          // Asked again under the same id, the same message says how it went.
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, wait)
            mine.wake = () => {
              clearTimeout(timer)
              resolve()
            }
          })
          mine.wake = undefined
          continue
        }
        return end('failed', { failure: FAILURES[told.lost] ?? 'PI_PROVIDER_REQUEST_FAILED' })
      }
      if (told.state === 'answered') {
        const answer = await scope.content.sealField(messageIdOf(kept.intent), 'answer', told.text)
        const long = Buffer.byteLength(JSON.stringify(told.text)) > EVENT_TEXT_BYTES
        return end('completed', { answer, ...(long ? { long } : {}) })
      }
      // Roam's runs also stop when ADEA quits, which nobody asked for here.
      if (told.state === 'stopped')
        return need(intentId).cancelledAt
          ? end('cancelled')
          : end('failed', { failure: 'PI_RUN_INTERRUPTED' })
      const reason = told.state === 'failed' ? told.reason : ''
      return end('failed', { failure: FAILURES[reason] ?? 'PI_PROVIDER_REQUEST_FAILED' })
    }
  }

  /** Sends the turn's message, or joins it when Roam has it, and waits for the state that ends it. */
  async function ask(
    intentId: string,
    scope: RoamTurnScope,
    mine: Follow
  ): Promise<RoamAskState | { lost: string }> {
    const { intent, asked: before } = need(intentId)
    const ref = conversationOf(intent)
    const conversation = await sessionOf(intent)
    // The session it was sent to is gone: nothing can say how it ended, and nothing runs twice.
    if (before && before.session !== conversation.session) return { lost: 'interrupted' }
    if (
      isOutsideConversation(ref) &&
      !(await closeNow(placeOf(intent).roam, conversation.session))
    ) {
      options.log?.('local agent: a chat app’s Pi Roam session is not closed, so nothing was sent')
      return { lost: 'not_closed' }
    }
    const words = await scope.content.openField(messageIdOf(intent), 'prompt', intent.sealedPrompt)
    const instructions = await instructionsOf(intent, scope.content)
    const digest = hash(instructions)
    const asked = before ?? {
      session: conversation.session,
      instructed: instructions !== '' && conversation.instructions !== digest,
    }
    const text = asked.instructed
      ? `Instructions for this conversation:\n\n${instructions}\n\nThe message:\n\n${words}`
      : words
    const { roam } = placeOf(intent)
    const kept = need(intentId)
    if (kept.cancelledAt && !before) return { state: 'stopped' }
    if (!before) save(intentId, { ...kept, asked })
    const { promise, resolve } = Promise.withResolvers<RoamAskState | { lost: string }>()
    let stop: (() => void) | undefined
    mine.stop = () => {
      stop?.()
      resolve({ lost: 'unavailable' })
    }
    stop = roam.watch(
      'sessions.ask',
      { session: { id: asked.session }, text, requestId: intentId },
      {
        event: (value) => {
          const told = value as RoamAskState
          if (told.state !== 'queued' && told.state !== 'working') return resolve(told)
          if (asked.instructed) keepConversation(ref, { ...conversation, instructions: digest })
          const { cancelledAt, ...rest } = need(intentId)
          save(intentId, {
            ...rest,
            ...(cancelledAt ? { cancelledAt } : {}),
            taken: true,
            state: told.state === 'working' ? 'running' : 'starting',
          })
          // The stop waited for Roam to have the message, or it could not have been taken back.
          if (cancelledAt) queueMicrotask(() => mine.stop?.())
        },
        end: (error) => resolve({ lost: wordOf(error) }),
      }
    )
    try {
      return await promise
    } finally {
      mine.stop = undefined
    }
  }

  /** Waits for the turn to change, at most `ms`. */
  async function changed(ms: number): Promise<void> {
    if (ms <= 0) return
    const { promise, resolve } = Promise.withResolvers<void>()
    waiting.add(resolve)
    const timer = setTimeout(resolve, ms)
    await promise
    clearTimeout(timer)
    waiting.delete(resolve)
  }

  const statusOf = (kept: Kept) => {
    const state = kept.cancelledAt && !ended(kept.state) ? 'cancelling' : (kept.state ?? 'starting')
    return {
      ...receiptOf(kept),
      state,
      status: {
        state,
        observedAt: now().toISOString(),
        ...(kept.failure ? { error: { code: kept.failure } } : {}),
        ...(kept.answer ? { result: { output: { sealed: kept.answer } } } : {}),
      },
    }
  }

  function open(scope: RoamTurnScope): LocalHostSession {
    /** Dispatch ids are derived, so a turn is found by its id also after a restart. */
    const intents = new Map<string, string>()
    function intentOf(dispatchId: string): string {
      const known = intents.get(dispatchId)
      if (known) return known
      for (const name of readdirSync(options.dir)) {
        if (!name.endsWith('.json') || name === 'conversations.json') continue
        try {
          const { intent } = JSON.parse(readFileSync(join(options.dir, name), 'utf8')) as Kept
          intents.set(dispatchIdOf(intent.intentId), intent.intentId)
        } catch {
          // One damaged turn leaves the others readable.
        }
      }
      const found = intents.get(dispatchId)
      if (!found) throw new RelayLeadError('PI_LEAD_DISPATCH_NOT_FOUND', 404)
      return found
    }

    const reply = (operation: string, status: number, body: Record<string, unknown>) => {
      const answer: RelayLeadAnswer = {
        operation,
        result: { targetDeviceId: scope.deviceId },
        plaintext: Buffer.from(
          JSON.stringify({ status, body: status < 300 ? { data: body } : { error: body } })
        ).toString('base64url'),
      }
      if (status >= 300) throw new RelayLeadError(String(body.code), status, answer)
      return { data: body, answer }
    }

    /** The person's own keys in Roam pay; which one is Roam's choice for the conversation. */
    const fundingOf = (kept: Kept, until: string) => ({
      schemaVersion: 'model-funding-display/v1',
      workspaceId: scope.workspaceId,
      ...bindingOf(kept.intent.intentId),
      state: 'ready',
      provider: 'pi-roam',
      providerModel: 'pi-roam',
      accountRef: 'pi-roam',
      authKind: 'api_key',
      fundingSource: 'byo_api',
      authorizationRef: `roam_${hash(`funding:${kept.intent.intentId}`).slice(0, 32)}`,
      fundingOwner: {
        ownerRef: `user:${scope.principalId}`,
        kind: 'user',
        displayName: 'You',
        revision: 1,
        evidenceRef: 'pi-roam',
      },
      authorityRevision: kept.intent.authorityRevision,
      expiresAt: until,
    })
    /** The turn, followed again when an earlier process left it unfinished. */
    const live = (dispatchId: string): Kept => {
      const intentId = intentOf(dispatchId)
      const kept = need(intentId)
      if (kept.dispatchedAt && !ended(kept.state)) follow(intentId, scope)
      return kept
    }

    async function eventsOf(kept: Kept): Promise<RuntimeEvent[]> {
      if (!ended(kept.state)) return []
      const { dispatchId } = receiptOf(kept)
      const at = kept.endedAt ?? now().toISOString()
      const event = (seq: number, kind: RuntimeEvent['kind'], payload: unknown) =>
        ({
          schemaVersion: 1,
          eventId: `${dispatchId}:${seq}`,
          runtimeSessionId: `pi-lead:${dispatchId}`,
          harnessRunId: dispatchId,
          generation: 1,
          seq: String(seq),
          occurredAt: at,
          receivedAt: at,
          source: 'native',
          sourceEventId: `${dispatchId}:${seq}`,
          confidence: 'authoritative',
          classification: 'workspace_private',
          kind,
          payload,
        }) as RuntimeEvent
      const events: RuntimeEvent[] = []
      if (kept.answer && !kept.long) {
        const text = await scope.content.openField(messageIdOf(kept.intent), 'answer', kept.answer)
        events.push(
          event(1, 'turn.assistant_message', {
            messageId: `${dispatchId}:answer`,
            text,
            supersedes: 'deltas',
          })
        )
      }
      events.push(event(events.length + 1, `run.${kept.state}` as RuntimeEvent['kind'], {}))
      return events
    }

    const lead = {
      device: async () => ({
        deviceId: scope.deviceId,
        workspaceId: scope.workspaceId,
        keyringRevision: 0,
        features: {
          leadIntentConversationProject: false,
          leadIntentConversationSession: true,
          // Their sessions are closed first (./roam-closed-session). False while the open
          // workspace's chats do not run in Roam, or run there on the workspace's money.
          leadIntentExternalMessaging: servedOnOwnKeys(),
        },
      }),
      preparing: async () => false,
      collectPrepare: async () => null,
      queuePrepare: async () => {
        throw new RelayLeadError('RELAY_UNAVAILABLE', 503)
      },
      deliverIntent: async (intent: RelayLeadIntent) => {
        const kept = load(intent.intentId)
        if (!kept) save(intent.intentId, { intent })
        else if (JSON.stringify(kept.intent.sealedPrompt) !== JSON.stringify(intent.sealedPrompt))
          throw new RelayLeadError('RELAY_INTENT_CONFLICT', 409)
      },
      async prepare(intentId: string) {
        const operation = 'pi-durable.lead.prepare'
        const kept = need(intentId)
        // A pick names a model connection of the Pi host, which says nothing to Roam. It is refused
        // before anything runs, never answered by another model.
        const noModel = () =>
          reply(operation, 409, {
            code: 'PI_LEAD_MODEL_NOT_READY',
            details: { reasonCode: 'MODEL_UNAVAILABLE' },
          })
        if (kept.intent.requestedModelSelections) return noModel()
        // The engine that is off or still starting refuses like a host that is: nothing ran.
        const notNow = () => reply(operation, 503, { code: 'PI_LEAD_UNAVAILABLE' })
        let usable: boolean
        try {
          const { conversation, roam } = placeOf(kept.intent)
          keepConversation(conversationOf(kept.intent), conversation)
          usable = (await modelIn(roam)) !== null
        } catch (error) {
          if (error instanceof RelayLeadError) return notNow()
          throw error
        }
        if (!usable) return noModel()
        const until = new Date(now().getTime() + PREPARED_MS).toISOString()
        save(intentId, { ...need(intentId), preparedUntil: until })
        return reply(operation, 200, {
          schemaVersion: 'pi-lead-preparation/v1',
          preparationRef: `prep_${hash(intentId).slice(0, 32)}`,
          intentId,
          ...bindingOf(intentId),
          funding: fundingOf(kept, until),
          expiresAt: until,
          replayed: kept.preparedUntil !== undefined,
        })
      },
      async funding(input: Readonly<{ executionId: string }>) {
        return reply('model-selection.funding.get', 200, { ...input, state: 'ready' })
      },
      async dispatch(intentId: string) {
        const kept = need(intentId)
        if (!kept.dispatchedAt) {
          if (!(Date.parse(kept.preparedUntil ?? '') > now().getTime()))
            return reply('pi-durable.lead.dispatch', 409, { code: 'PI_LEAD_DEADLINE_EXPIRED' })
          save(intentId, { ...kept, dispatchedAt: now().toISOString(), state: 'starting' })
        }
        if (!ended(kept.state)) follow(intentId, scope)
        return reply('pi-durable.lead.dispatch', 200, receiptOf(kept))
      },
      async lookup(intentId: string) {
        const kept = load(intentId)
        return reply('pi-durable.lead.lookup', 200, {
          receipt: kept?.dispatchedAt ? receiptOf(kept) : null,
        })
      },
      status: async (dispatchId: string) =>
        reply('pi-durable.lead.status', 200, statusOf(live(dispatchId))),
      leadPublication: async (dispatchId: string) =>
        reply('pi-durable.lead.publication.current', 200, { dispatchId }),
      async cancel(dispatchId: string, issuedAt: string) {
        const intentId = intentOf(dispatchId)
        const kept = need(intentId)
        if (!ended(kept.state) && !kept.cancelledAt) {
          save(intentId, { ...kept, cancelledAt: issuedAt })
          const follower = following.get(intentId)
          if (kept.taken) follower?.stop?.()
          follower?.wake?.()
        }
        return reply('pi-durable.lead.cancel', 200, statusOf(live(dispatchId)))
      },
      async progress(dispatchId: string, afterSequence: number) {
        const kept = live(dispatchId)
        const events = ended(kept.state)
          ? [{ sequence: 1, occurredAt: kept.endedAt, type: 'status', data: { state: kept.state } }]
          : []
        const next = events.filter(({ sequence }) => sequence > afterSequence)
        return reply('pi-durable.lead.progress', 200, {
          ...receiptOf(kept),
          events: next,
          nextSequence: next.at(-1)?.sequence ?? afterSequence,
        })
      },
      async leadTurnEvents(request: LeadTurnEventsRequest): Promise<LeadTurnEventsPage> {
        let kept = live(request.dispatchId)
        if (!ended(kept.state)) {
          const until = now().getTime() + Math.min(request.waitMs, 8_000)
          while (!ended(kept.state) && now().getTime() < until) {
            await changed(until - now().getTime())
            kept = need(kept.intent.intentId)
          }
        }
        const all = await eventsOf(kept)
        const events = all.slice(request.afterSeq, request.afterSeq + (request.limit ?? PAGE_MAX))
        const nextSeq = request.afterSeq + events.length
        return {
          contractVersion: 1,
          dispatchId: request.dispatchId,
          events,
          nextSeq,
          complete: ended(kept.state) && nextSeq >= all.length,
        }
      },
      children: async (dispatchId: string) =>
        reply('pi-durable.lead.children', 200, {
          ...receiptOf(live(dispatchId)),
          children: [],
          totalChildren: 0,
          complete: true,
        }),
    }
    // Anything this engine does not do yet is refused by name, never passed to another engine.
    const whole = new Proxy(lead, {
      get: (target, key, receiver) =>
        Reflect.has(target, key) || typeof key !== 'string' || key === 'then'
          ? Reflect.get(target, key, receiver)
          : async () => {
              throw new RelayLeadError('PI_LEAD_NOT_CONFIGURED', 501)
            },
    }) as unknown as LocalHostSession['lead']
    return {
      workspaceId: scope.workspaceId,
      principalId: scope.principalId,
      deviceId: scope.deviceId,
      keyring: undefined as never,
      call: async () => {
        throw new RelayLeadError('PI_LEAD_NOT_CONFIGURED', 501)
      },
      lead: whole,
      approvals: whole,
      content: scope.content,
    }
  }

  return { open }
}

export type RoamTurns = ReturnType<typeof createRoamTurns>
