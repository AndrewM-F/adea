// Runs this machine's agent turns in its Pi Roam. It stands where a Pi host's session stands
// (`LocalHostSession`), so tasks, groups and everything else that starts a turn need not know which
// engine answers. Each conversation has one Roam session and each turn is one message there, both
// under ADEA's own ids: the bridge takes an id once, so a turn that is asked again after a crash
// joins the message it already sent.
//
// What a turn needs to go on after a restart is kept in one small file per turn, and what it told in
// another. The words in both are sealed, as they are in the conversation store.
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

import {
  LEAD_MESSAGE_MAX_CHARS,
  LeadApprovalAnswerError,
  LeadQuestionAnswerError,
  RelayLeadError,
  type LeadApprovalAnswerRequest,
  type LeadChildMessageRequest,
  type LeadChildMessageResult,
  type LeadMessageRequest,
  type LeadMessageResult,
  type LeadQuestionAnswerRequest,
  type LeadSessionEventsPage,
  type LeadSessionEventsRequest,
  type LeadTurnEventsPage,
  type LeadTurnEventsRequest,
  type RelayLeadAnswer,
  type RelayLeadContent,
  type RelayLeadIntent,
} from '@adea-ai/api-client/relay-lead'

import type { RuntimeEvent } from '../../../../../packages/types/src/dev-runtime-envelope'
import {
  validateRuntimeQuestionAnswers,
  type RuntimeApprovalRequest,
} from '../../../../../packages/types/src/dev-runtime-interactions'
import type { RoamRequest, RoamRequestSettled } from '../../../../../packages/types/src/roam/inbox'
import type { RoamTurnEvent, RoamTurnState } from '../../../../../packages/types/src/roam/turns'
import type { RoamFailure } from '../../../../../packages/api-client/src/roam'
import type { RoamAgentRow } from '../../../../../packages/types/src/roam/sessions'
import { writeFileDurably } from '../durable-file'
import type { LocalHostSession } from './host-session'
import { createRoamJobs, type RoamJob, type RoamJobsOwner } from './roam-children'
import {
  closeRoamSession,
  isOutsideConversation,
  keepRoamModel,
  type ClosedSessionPort,
  type RoamModel,
} from './roam-closed-session'
import {
  answerRoamModels,
  childRoamModel,
  pickedRoamModel,
  ROAM_MODEL_PATHS,
  type RoamModelsPort,
} from './roam-models'
import type { RoamSession } from './roam-routes'
import type { RoamToolQuestions } from '../pi-device/roam-tool-questions'
import {
  approvalIdOf,
  approvalReply,
  createRoamTurnLog,
  digestOf,
  questionIdOf,
  questionOf,
  stableId,
  wordsOf,
  type RoamTurnLog,
} from './roam-turn-events'
import { workspaceModel } from './roam-workspace-model'

/** Where a stored turn's `host` says it runs. No paired machine has this id. */
export const ROAM_TURN_HOST = 'pi-roam'

const NAME = 'ADEA conversation '
/** Whether a Roam session is the engine side of an ADEA conversation, which ADEA already lists. While
 * the bridge makes one, its name ends in characters nobody sees. */
export const isRoamTurnSession = (name: unknown): boolean =>
  typeof name === 'string' &&
  /^ADEA conversation conv_[a-f0-9]{64}(?:\u200b|\u200c|\u200d|\u2060)*$/.test(name)

type Seal = Readonly<{ ckv: number; nonce: string; ciphertext: string }>
type Ended = 'completed' | 'failed' | 'cancelled'
type Kept = {
  intent: RelayLeadIntent
  preparedUntil?: string
  /** Whether the workspace pays, as it was shown before the turn started. Nobody else ever does. */
  paid?: boolean
  /** The model picked for this turn. Without one its session's own answers. */
  picked?: RoamModel
  /** The model of its subagents, when it is not its agent's. */
  helpers?: RoamModel
  /** Set before anything is sent, so a turn that may have run is never taken for one that did not. */
  dispatchedAt?: string
  /** The message may have been sent. Whether the instructions went with it is decided once, because
   * a repeat must say the same words. */
  asked?: Readonly<{ session: string; conversation: string; instructed: boolean }>
  cancelledAt?: string
  state?: 'starting' | 'running' | 'awaiting_input' | Ended
  endedAt?: string
  answer?: Seal
  failure?: string
}

/** A turn as the tools that ADEA gives its agent see it. */
export type RoamTurnInSession = Readonly<{
  id: string
  /** The agent whose standing rules count. */
  profileId: string
  /** Whether it still runs and nobody stopped it. */
  live(): boolean
  /** Asks the person in the turn's own conversation; `gone` when the turn or `signal` ended first. */
  approve(
    asked: Readonly<{
      prompt: string
      /** What exactly is approved: the decision counts for nothing else. */
      effect: unknown
      standingRule?: RuntimeApprovalRequest['standingRule']
    }>,
    signal: AbortSignal
  ): Promise<'approve' | 'deny' | 'gone'>
}>
type Approval = Readonly<{
  intentId: string
  effectDigest: string
  end(decision: 'approve' | 'deny' | 'gone'): void
}>

export type RoamTurnsOptions = Readonly<{
  /** Where the turns are kept. */
  dir: string
  /** A workspace's Roam, or undefined while its chats do not run there. With `memory` false its
   * sessions are not given the person's memory. */
  session: (workspaceId: string, given?: Readonly<{ memory: boolean }>) => RoamSession | undefined
  /** The workspace that is open now: a new conversation stays in it. */
  current: () => string | undefined
  /** Every closed conversation here is a group's, whose people belong to the workspace. So one that
   * pays for its chats pays for these too. A chat app's writers never spend its money. */
  members?: boolean
  /** Puts to the person what a workspace that pays wants asked before a tool runs. */
  toolQuestions?: RoamToolQuestions
  now?: () => Date
  log?: (line: string) => void
  /** The first wait before a turn asks again a Roam that does not answer; it grows to `RETRY_MAX_MS`. */
  retryMs?: number
  /** How long the words of an answer wait for more before they are told. */
  gatherMs?: number
}>

/** Whose host the turns stand in for: what every seal is bound to and opened with. */
export type RoamTurnScope = Readonly<{
  workspaceId: string
  principalId: string
  deviceId: string
  content: RelayLeadContent
}>

const CALL_MS = 60_000
/** Files of the turns' folder that are no turn's, and stay as long as it does. */
const CONVERSATIONS = 'conversations.json'
const HELPERS = 'subagents.json'
const shared = (name: string) =>
  name === CONVERSATIONS || name === HELPERS || name.endsWith('.jobs')
const LOOK_MS = 15_000
/** How long a change made in Roam may take to show there. */
const SETTLE_MS = 5_000
const RETRY_MS = 1_000
const RETRY_MAX_MS = 30_000
/** How long a prepared turn may wait for its start. */
const PREPARED_MS = 30 * 60_000
/** How long an ended turn is kept: far past any window that may still read it. */
const KEEP_MS = 30 * 24 * 60 * 60_000
const PAGE_MAX = 256
/** How long an answer waits for Roam to tell its question again after a restart. */
const OPEN_MS = 5_000
/** The events of this many ended turns stay in memory. */
const LOGS = 16

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const ended = (state: Kept['state']): state is Ended =>
  state === 'completed' || state === 'failed' || state === 'cancelled'

const MODEL_PATHS: ReadonlySet<string> = new Set(Object.values(ROAM_MODEL_PATHS))

/** How Roam shows a refusal that a provider answered with this status. */
const NO_MONEY_LEFT = /^\s*402\b/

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
  // Its fate is not known; asked again under the same id, the bridge says it.
  'outcome_unknown',
])
/** One word for why Roam did not answer: `unavailable` when it may yet. */
const wordOf = (error?: RoamFailure['error']): string => {
  const { code, reason } = error ?? {}
  if (reason !== undefined && Object.hasOwn(FAILURES, reason)) return reason
  return PASSING.has(code) || PASSING.has(reason ?? 'none') ? 'unavailable' : (reason ?? code!)
}

/** `wake` ends the wait before the next try. */
type Follow = { wake?: () => void }
/** Where a conversation runs, and the instructions its session was last given. `removed` counts the
 * sessions of it that were removed in Roam: each new one is another request there. */
type Conversation = Readonly<{
  workspace: string
  session?: string
  instructions?: string
  removed?: number
  /** A model was picked for one of its turns, so its session may be on another than its own. */
  picked?: true
  /** Its agent was told a model for its subagents, which it has to be told to forget. */
  helped?: true
}>
type Place = Conversation & Readonly<{ session: string; conversation: string }>

/** The id an intent names its prompt by, which its seals are bound to. */
const messageIdOf = (intent: RelayLeadIntent) => intent.messageRef.slice('message:'.length)
const conversationOf = (intent: RelayLeadIntent) =>
  intent.conversationRef ?? `conv_${hash(intent.intentId)}`

const unavailable = (why = 'unavailable') =>
  Object.assign(new RelayLeadError('RELAY_UNAVAILABLE', 503), { roam: why })

const notRunning = () => new RelayLeadError('PI_SESSION_NOT_RUNNING', 409)

async function instructionsOf(intent: RelayLeadIntent, content: RelayLeadContent) {
  if (!intent.sealedContext) return ''
  const id = messageIdOf(intent)
  const opened = await content.openField(id, 'lead-context', intent.sealedContext)
  const { instructions } = record(JSON.parse(opened))
  return typeof instructions === 'string' ? instructions : ''
}

const dispatchIdOf = (intentId: string) => `dispatch_${hash(intentId).slice(0, 32)}`

/** The turn's names, with the model the person picked under its own name: ADEA's server refuses a
 * preparation that names another than the one asked for. */
const bindingOf = ({ intentId, requestedModelSelections }: RelayLeadIntent) => {
  const { selectionRef, selectionRevision } = record(record(requestedModelSelections).lead)
  return {
    executionId: stableId('exe', intentId),
    attemptId: stableId('att', intentId),
    ...(typeof selectionRef === 'string' && typeof selectionRevision === 'number'
      ? { selectionRef, selectionRevision }
      : {
          selectionRef: `msel_${hash(`selection:${intentId}`).slice(0, 32)}`,
          selectionRevision: 1,
        }),
  }
}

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
  late?: T,
  ms = late === undefined ? LOOK_MS : SETTLE_MS
): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>()
  const timer = setTimeout(() => (late === undefined ? reject(unavailable()) : resolve(late)), ms)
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

/** The model that new sessions start with, or null. It is the person's choice in Roam: without one
 * nothing runs, and no other is put in its place. Where the workspace pays, it is the workspace's. */
const modelIn = async (roam: RoamSession): Promise<RoamModel | null> =>
  roam.paid ? (workspaceModel(await call(roam, 'sessions.models', {})) ?? null) : ownModel(roam)
const ownModel = (roam: RoamSession) =>
  look(roam, 'setup.status', ({ ready, model }) => {
    if (ready !== true) return undefined
    const { provider, model: name, thinking, offered } = record(model)
    return offered === true ? ({ provider, model: name, thinking } as RoamModel) : null
  })

/** Makes a session ready for one message. A `closed` one is shut to everything but its model
 * (./roam-closed-session), and one that the workspace pays for is on the workspace's model, unless
 * another was `picked`. A pick is for its turn alone: with `back`, a session where one was made
 * goes back to the model that new ones start with. False when it could not be shut, and then nothing
 * may be sent there. */
async function readySession(
  roam: RoamSession,
  place: Place,
  { closed, picked, back }: Readonly<{ closed: boolean; picked?: RoamModel; back: boolean }>
): Promise<boolean> {
  if (!closed && !roam.paid && !picked && !back) return true
  const model = picked ?? (await modelIn(roam))
  if (!model) throw unavailable('no_model')
  const port: ClosedSessionPort = {
    call: (op, input) => call(roam, op, input),
    read: <T>(
      op: string,
      input: unknown,
      take: (value: Record<string, unknown>) => T | undefined
    ) => look<T | null>(roam, op, take, input, null),
  }
  if (closed) return closeRoamSession(port, place, model)
  await keepRoamModel(port, place, model)
  return true
}

const receiptOf = (kept: Kept) => {
  const { intentId } = kept.intent
  const { executionId, attemptId } = bindingOf(kept.intent)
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
  /** The approvals ADEA's own tools wait for, by their id. A restart ends them with their calls. */
  const approvals = new Map<string, Approval>()
  const approving = (intentId: string) =>
    [...approvals.values()].filter((one) => one.intentId === intentId)
  /** What each turn told, once it was read. */
  const logs = new Map<string, Promise<RoamTurnLog>>()

  const jobs = createRoamJobs({
    dir: options.dir,
    now,
    call,
    look: (roam, op, input, take, ms) => look(roam, op, take as never, input, null as never, ms),
    failure: (reason) => FAILURES[reason ?? ''] ?? 'PI_PROVIDER_REQUEST_FAILED',
    log: options.log,
  })

  const helpersFile = join(options.dir, HELPERS)
  function helpers(): Record<string, RoamModel> {
    try {
      return record(JSON.parse(readFileSync(helpersFile, 'utf8'))) as never
    } catch {
      // Subagents run on their agent's model until one is chosen again.
      return {}
    }
  }
  const modelsOf = (roam: RoamSession, workspace: string): RoamModelsPort => ({
    paid: roam.paid === true,
    call: (op, input) => call(roam, op, input),
    standard: () => modelIn(roam),
    child: () => helpers()[workspace] ?? null,
    setChild(model) {
      const { [workspace]: _before, ...others } = helpers()
      writeFileDurably(
        helpersFile,
        JSON.stringify(model ? { ...others, [workspace]: model } : others)
      )
    },
  })

  const conversationsFile = join(options.dir, CONVERSATIONS)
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

  for (const name of readdirSync(options.dir).filter((each) => !shared(each)))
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

  /**
   * Whether chat apps can be answered here now: the open workspace's chats run in Roam, and not on
   * the workspace's money. Their sessions are closed first (./roam-closed-session).
   */
  const answersChatApps = () => {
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

  /** The same for a turn that was prepared: whoever was shown as its payer pays, or it fails. */
  function payingPlaceOf(kept: Kept): ReturnType<typeof placeOf> {
    const place = placeOf(kept.intent)
    if (kept.paid !== undefined && kept.paid !== (place.roam.paid === true))
      throw unavailable('payer_changed')
    return place
  }

  /** The conversation's session, made once for its id however often it is asked for. */
  async function sessionOf(kept: Kept): Promise<Place> {
    const ref = conversationOf(kept.intent)
    for (;;) {
      const { conversation: known, roam } = payingPlaceOf(kept)
      const { workspace, removed = 0 } = known
      const requestId = removed ? `${ref}:${removed}` : ref
      let made: Record<string, unknown>
      try {
        made = record(await call(roam, 'turns.create', { requestId, name: `${NAME}${ref}` }))
      } catch (error) {
        if (record(error).roam !== 'session_gone') throw error
        keepConversation(ref, { workspace, removed: removed + 1 })
        continue
      }
      const { session, conversation } = made
      if (typeof session !== 'string' || typeof conversation !== 'string') throw unavailable()
      // A new session was told nothing yet.
      const next =
        session === known.session ? { ...known, session } : { workspace, session, removed }
      keepConversation(ref, next)
      return { ...next, conversation }
    }
  }

  const logFile = (intentId: string) => join(options.dir, `${hash(intentId)}.events`)

  /** What the turn told so far. A line that a crash cut short ends it: what came after is told again. */
  function logOf(kept: Kept, { content }: RoamTurnScope): Promise<RoamTurnLog> {
    const { intent } = kept
    const { intentId } = intent
    const known = logs.get(intentId)
    if (known) return known
    const id = messageIdOf(intent)
    const opening = (async () => {
      let lines: string[] = []
      try {
        lines = readFileSync(logFile(intentId), 'utf8').split('\n').filter(Boolean)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      const before: RuntimeEvent[] = []
      for (const line of lines)
        try {
          const batch = await content.openField(id, 'events', JSON.parse(line) as Seal)
          for (const event of JSON.parse(batch) as RuntimeEvent[])
            if (Number(event.seq) === before.length + 1) before.push(event)
        } catch {
          // The rest is told again under the numbers that follow.
        }
      let writing: Promise<unknown> = Promise.resolve()
      return createRoamTurnLog({
        dispatchId: dispatchIdOf(intentId),
        kept: before,
        now,
        ...(options.gatherMs === undefined ? {} : { gatherMs: options.gatherMs }),
        outcome: async (request) => {
          const { roam } = placeOf(intent)
          return (await call(roam, 'inbox.read', { request })) as RoamRequest
        },
        told(events) {
          for (const wake of waiting) wake()
          writing = writing
            .then(() => content.sealField(id, 'events', JSON.stringify(events)))
            .then((seal) =>
              appendFileSync(logFile(intentId), `\n${JSON.stringify(seal)}`, { mode: 0o600 })
            )
            .catch(() => options.log?.('local agent: the events of a Pi Roam turn are not kept'))
        },
      })
    })()
    logs.set(intentId, opening)
    opening.catch(() => logs.delete(intentId))
    for (const old of logs.keys()) {
      if (logs.size <= LOGS) break
      if (old !== intentId && !following.has(old)) logs.delete(old)
    }
    return opening
  }

  /** Stops the turn in Roam and says how it ended; nothing when its message never went out. */
  async function halt({ intent, asked }: Kept): Promise<RoamTurnState | undefined> {
    if (!asked) return undefined
    const { roam } = placeOf(intent)
    const target = { session: asked.session, requestId: intent.intentId }
    try {
      return (await call(roam, 'turns.stop', target)) as RoamTurnState
    } catch (error) {
      if (record(error).roam === 'not_sent') return undefined
      throw error
    }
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
    const log = await logOf(need(intentId), scope)
    const end = async (state: Ended, more: Partial<Kept> = {}, answer?: string) => {
      // Its last word on its subagents comes before its own.
      const owner = ownerOf(need(intentId), scope, log)
      if (owner)
        await jobs
          .follow(owner, undefined, undefined, true)
          .catch(() => options.log?.('local agent: the subagents of a turn are read again later'))
      for (const one of approving(intentId)) one.end('gone')
      log.end(state, answer)
      save(intentId, { ...need(intentId), ...more, state, endedAt: now().toISOString() })
    }
    for (let wait = retryMs; ; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
      const kept = need(intentId)
      if (ended(kept.state)) return
      // Stopped before it was sent: sending it now would start what the person stopped.
      if (kept.cancelledAt && !kept.asked) return end('cancelled')
      const told = await ask(intentId, scope, log).catch((error: unknown) => ({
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
        options.log?.(`local agent: Pi Roam did not take a turn (${told.lost})`)
        return end('failed', { failure: FAILURES[told.lost] ?? 'PI_PROVIDER_REQUEST_FAILED' })
      }
      if (told.state === 'answered') {
        const { text = '' } = told
        if (!text.trim() && log.cut()) return end('failed', { failure: 'PI_ANSWER_TOO_LONG' })
        const answer = await scope.content.sealField(messageIdOf(kept.intent), 'answer', text)
        return end('completed', { answer }, text)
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

  /** The turn as the one whose agent starts subagents: nothing before its message was sent, and
   * never where the agent has no tools. With a `log`, new work is its own and is told there. */
  function ownerOf(kept: Kept, scope: RoamTurnScope, log?: RoamTurnLog): RoamJobsOwner | undefined {
    const { intent, asked, helpers: model } = kept
    if (!asked || isOutsideConversation(conversationOf(intent))) return undefined
    return {
      intentId: intent.intentId,
      messageId: messageIdOf(intent),
      session: asked.session,
      roam: placeOf(intent).roam,
      content: scope.content,
      claims: log !== undefined,
      ...(model ? { model } : {}),
      ...(log ? { told: log.job } : {}),
    }
  }

  /** Sends the turn's message, or joins it when Roam has it, and waits for the state that ends it. */
  async function ask(
    intentId: string,
    scope: RoamTurnScope,
    log: RoamTurnLog
  ): Promise<RoamTurnState | { lost: string }> {
    const turn = need(intentId)
    const { intent, asked: before } = turn
    // Joining it would let it go on until the stop arrives.
    if (before && turn.cancelledAt) return (await halt(turn)) ?? { state: 'stopped' }
    const ref = conversationOf(intent)
    const place = await sessionOf(turn)
    const conversation: Place = turn.picked ? { ...place, picked: true } : place
    // The session it was sent to is gone: nothing can say how it ended, and nothing runs twice.
    if (before && before.session !== conversation.session) return { lost: 'interrupted' }
    const { roam } = payingPlaceOf(turn)
    const closed = isOutsideConversation(ref)
    if (conversation !== place) {
      const { conversation: _main, ...known } = conversation
      keepConversation(ref, known)
    }
    if (
      (closed && roam.paid && !options.members) ||
      !(await readySession(roam, conversation, {
        closed,
        back: conversation.picked === true,
        ...(turn.picked ? { picked: turn.picked } : {}),
      }))
    ) {
      options.log?.('local agent: a closed Pi Roam session is not shut, so nothing was sent')
      return { lost: 'not_closed' }
    }
    const words = await scope.content.openField(messageIdOf(intent), 'prompt', intent.sealedPrompt)
    const { helpers: model } = turn
    const helped = !closed && (model !== undefined || conversation.helped === true)
    const instructions = [
      await instructionsOf(intent, scope.content),
      helped && model
        ? `Start every subagent with this model, unless the person asks for another: ${JSON.stringify(model)}`
        : helped
          ? 'Start subagents without naming a model, unless the person asks for one.'
          : '',
    ]
      .filter(Boolean)
      .join('\n\n')
    const digest = hash(instructions)
    const asked = before ?? {
      session: conversation.session,
      conversation: conversation.conversation,
      instructed: instructions !== '' && conversation.instructions !== digest,
    }
    const text = asked.instructed
      ? `Instructions for this conversation:\n\n${instructions}\n\nThe message:\n\n${words}`
      : words
    const kept = need(intentId)
    if (kept.cancelledAt && !before) return { state: 'stopped' }
    if (!before) save(intentId, { ...kept, asked })
    const { promise, resolve } = Promise.withResolvers<RoamTurnState | { lost: string }>()
    const heard = (told: RoamTurnState) => {
      if (told.state === 'answered' || told.state === 'stopped' || told.state === 'failed')
        return resolve(told)
      if (asked.instructed) {
        const { conversation: _main, ...known } = conversation
        keepConversation(ref, {
          ...known,
          instructions: digest,
          ...(helped ? { helped } : {}),
        })
      }
      const state =
        told.state === 'queued'
          ? 'starting'
          : approving(intentId).length > 0 || (told.state === 'waiting' && log.open().length > 0)
            ? 'awaiting_input'
            : 'running'
      const latest = need(intentId)
      if (latest.state !== state) save(intentId, { ...latest, state })
      // The stop came before the message did.
      if (latest.cancelledAt) void halt(latest).catch(() => {})
    }
    // Closing ADEA is no stop of the person's: Roam ends its runs itself, and they read so.
    const input = { session: asked.session, text, requestId: intentId, onCancel: 'leave' }
    /** What the provider said to the answer that failed last. */
    let refusal: string | undefined
    let rows: readonly RoamAgentRow[] | undefined
    let asking: ReadonlySet<string> = new Set()
    const owner = ownerOf(need(intentId), scope, log)
    const followJobs = () => {
      if (owner && rows)
        void jobs
          .follow(owner, rows, asking)
          .catch(() => options.log?.('local agent: the subagents of a turn are read again later'))
    }
    const over = new AbortController()
    const asks = roam.paid && !closed ? turnIn(asked.session) : undefined
    if (asks) void options.toolQuestions?.({ roam, session: asked.session }, asks, over.signal)
    const stop = roam.watch('turns.run', input, {
      event: (value) => {
        const event = value as RoamTurnEvent
        if (event.type === 'subagents') rows = event.subagents
        if (event.type === 'requests')
          asking = new Set(event.requests.flatMap(({ from }) => from?.conversation ?? []))
        if (event.type === 'progress')
          for (const entry of event.entries ?? [])
            if (entry.type === 'answer') refusal = entry.error
        if (event.type !== 'state') log.take(event)
        // The workspace's endpoint says so when its limit for this person is used up.
        else if (event.state === 'failed' && roam.paid && NO_MONEY_LEFT.test(refusal ?? ''))
          resolve({ lost: 'spend_limit_reached' })
        else heard(event)
        if (event.type === 'subagents' || event.type === 'requests') followJobs()
      },
      end: (error) => resolve({ lost: wordOf(error) }),
    })
    try {
      return await promise
    } finally {
      over.abort()
      stop()
      log.stop()
    }
  }

  /** The turn that runs in a session now. */
  function turnIn(session: string): RoamTurnInSession | undefined {
    const intentId = [...following.keys()].find(
      (one) => load(one)?.asked?.session === session && isLive(one)
    )
    const opening = intentId === undefined ? undefined : logs.get(intentId)
    if (intentId === undefined || !opening) return undefined
    return {
      id: intentId,
      profileId: need(intentId).intent.profileId,
      live: () => isLive(intentId),
      async approve({ prompt, effect, standingRule }, signal) {
        const log = await opening
        if (signal.aborted || !isLive(intentId)) return 'gone'
        const requestId = stableId('int', randomUUID())
        const effectDigest = `sha256:${hash(JSON.stringify(effect))}`
        const { promise, resolve } = Promise.withResolvers<'approve' | 'deny' | 'gone'>()
        const waits = (state: 'awaiting_input' | 'running') => {
          const kept = need(intentId)
          if (isLive(intentId) && kept.state !== state) save(intentId, { ...kept, state })
        }
        const end: Approval['end'] = (decision) => {
          if (!approvals.delete(requestId)) return
          const told = { approve: 'approved', deny: 'denied', gone: undefined } as const
          log.decided(requestId, told[decision])
          if (approving(intentId).length === 0 && log.open().length === 0) waits('running')
          resolve(decision)
        }
        approvals.set(requestId, { intentId, effectDigest, end })
        log.approve({
          schemaVersion: 1,
          requestId,
          prompt,
          eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
          effectDigest,
          ...(standingRule ? { standingRule } : {}),
        })
        waits('awaiting_input')
        const gone = () => end('gone')
        signal.addEventListener('abort', gone, { once: true })
        return promise.finally(() => signal.removeEventListener('abort', gone))
      },
    }
  }
  const isLive = (intentId: string) => {
    const kept = load(intentId)
    return kept !== undefined && !ended(kept.state) && !kept.cancelledAt
  }

  const settle = ({ intent }: Kept, op: string, input: unknown) =>
    call(placeOf(intent).roam, op, input) as Promise<RoamRequestSettled>

  /** Waits for a turn to change or tell something, at most `ms`. */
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

  /** What the app reads of an answer to a request: the turn as it stands, and the event it closed. */
  const settledOf = (kept: Kept, log: RoamTurnLog, requestId: string, issuedAt?: string) => {
    const asks = log
      .all()
      .find(
        ({ kind, payload }) =>
          kind.endsWith('.requested') && record(payload).requestId === requestId
      )
    const { schemaVersion, state, status, ...receipt } = statusOf(need(kept.intent.intentId))
    return {
      ...receipt,
      schemaVersion,
      requestEventId: asks?.eventId ?? requestId,
      state,
      status,
      issuedAt: issuedAt ?? now().toISOString(),
    }
  }

  function open(scope: RoamTurnScope): LocalHostSession {
    /** Dispatch ids are derived, so a turn is found by its id also after a restart. */
    const intents = new Map<string, string>()
    function intentOf(dispatchId: string): string {
      const known = intents.get(dispatchId)
      if (known) return known
      for (const name of readdirSync(options.dir)) {
        if (!name.endsWith('.json') || shared(name)) continue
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

    /** The person's own keys in Roam pay, and which one is Roam's choice for the conversation. Or the
     * workspace does, through its endpoint. */
    const fundingOf = (kept: Kept, until: string, paid: boolean) => ({
      schemaVersion: 'model-funding-display/v1',
      workspaceId: scope.workspaceId,
      ...bindingOf(kept.intent),
      state: 'ready',
      provider: 'pi-roam',
      providerModel: 'pi-roam',
      accountRef: 'pi-roam',
      authKind: 'api_key',
      fundingSource: paid ? 'hq_managed' : 'byo_api',
      authorizationRef: `roam_${hash(`funding:${kept.intent.intentId}`).slice(0, 32)}`,
      fundingOwner: {
        ...(paid
          ? {
              ownerRef: `workspace:${scope.workspaceId}`,
              kind: 'workspace_account',
              displayName: 'This workspace',
            }
          : { ownerRef: `user:${scope.principalId}`, kind: 'user', displayName: 'You' }),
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

    /** The jobs of a turn. Nobody follows the ones that outlive it, so they are asked for here. */
    async function jobsOf(kept: Kept): Promise<RoamJob[]> {
      const { intent, asked } = kept
      if (!asked) return []
      const list = () => jobs.jobsOf(asked.session, intent.intentId)
      if (ended(kept.state) && list().some((job) => !jobs.ended(job))) {
        const owner = ownerOf(kept, scope)
        // While Roam does not answer, they are told as they were.
        if (owner) await jobs.follow(owner).catch(() => {})
      }
      return list()
    }
    async function jobOf(dispatchId: string, delegationId: string) {
      const kept = live(dispatchId)
      const job = (await jobsOf(kept)).find((one) => one.delegationId === delegationId)
      if (!job) throw new RelayLeadError('PI_CHILD_NOT_FOUND', 404)
      return { kept, job, session: kept.asked!.session }
    }

    /** The turn's log, with its end told when a crash came between the two. */
    async function eventsOf(kept: Kept): Promise<RoamTurnLog> {
      const log = await logOf(kept, scope)
      if (ended(kept.state) && !log.all().at(-1)?.kind.startsWith('run.')) {
        const id = messageIdOf(kept.intent)
        const answer = kept.answer && (await scope.content.openField(id, 'answer', kept.answer))
        log.end(kept.state, answer)
      }
      return log
    }

    /** The open request that the app names so. Roam tells it again a moment after a restart. */
    async function requestOf(kept: Kept, requestId: string) {
      const log = await logOf(kept, scope)
      for (const until = Date.now() + OPEN_MS; ;) {
        const request = log
          .open()
          .find(({ request: id }) => [questionIdOf(id), approvalIdOf(id)].includes(requestId))
        const over = log.closed(requestId) || ended(need(kept.intent.intentId).state)
        if (request || over || Date.now() >= until) return { log, request }
        await changed(until - Date.now())
      }
    }

    const lead = {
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
        // A pick that Roam does not offer now is refused before anything runs, never answered by
        // another model.
        const noModel = () =>
          reply(operation, 409, {
            code: 'PI_LEAD_MODEL_NOT_READY',
            details: { reasonCode: 'MODEL_UNAVAILABLE' },
          })
        // The engine that is off or still starting refuses like a host that is: nothing ran.
        const notNow = () => reply(operation, 503, { code: 'PI_LEAD_UNAVAILABLE' })
        let usable: boolean
        let paid: boolean
        let picked: RoamModel | undefined
        let own: RoamModel | undefined
        try {
          const { conversation, roam } = placeOf(kept.intent)
          keepConversation(conversationOf(kept.intent), conversation)
          paid = (kept.dispatchedAt ? kept.paid : undefined) ?? roam.paid === true
          const asked = record(kept.intent.requestedModelSelections)
          const offers = modelsOf(roam, conversation.workspace)
          const model = asked.lead ? await pickedRoamModel(offers, asked) : await offers.standard()
          usable = model !== null
          if (asked.lead && model) picked = model
          if (usable && !isOutsideConversation(conversationOf(kept.intent))) {
            own = (await childRoamModel(offers, asked)) ?? undefined
            if (asked.child && !own) usable = false
          }
        } catch (error) {
          if (error instanceof RelayLeadError) return notNow()
          throw error
        }
        if (!usable) return noModel()
        const until = new Date(now().getTime() + PREPARED_MS).toISOString()
        const { helpers: _before, ...prepared } = need(intentId)
        save(intentId, {
          ...prepared,
          preparedUntil: until,
          paid,
          ...(picked ? { picked } : {}),
          ...(own ? { helpers: own } : {}),
        })
        return reply(operation, 200, {
          schemaVersion: 'pi-lead-preparation/v1',
          preparationRef: `prep_${hash(intentId).slice(0, 32)}`,
          intentId,
          ...bindingOf(kept.intent),
          funding: fundingOf(kept, until, paid),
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
          void halt(kept).catch(() => {})
          for (const one of approving(intentId)) one.end('gone')
          following.get(intentId)?.wake?.()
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
        const { intent } = live(request.dispatchId)
        const { afterSeq } = request
        const until = Date.now() + Math.min(request.waitMs, 8_000)
        for (;;) {
          const kept = need(intent.intentId)
          const all = (await eventsOf(kept)).all()
          const over = ended(kept.state)
          if (over || all.length > afterSeq || Date.now() >= until) {
            const events = all.slice(afterSeq, afterSeq + (request.limit ?? PAGE_MAX))
            const nextSeq = afterSeq + events.length
            return {
              contractVersion: 1,
              dispatchId: request.dispatchId,
              events,
              nextSeq,
              complete: over && nextSeq >= all.length,
            }
          }
          await changed(until - Date.now())
        }
      },
      async messageLead(request: LeadMessageRequest): Promise<LeadMessageResult> {
        const { dispatchId, requestId } = request
        const text = request.text.trim()
        if (!text || text.length > LEAD_MESSAGE_MAX_CHARS)
          throw new RelayLeadError('LEAD_MESSAGE_REQUEST_INVALID', 0)
        const kept = live(dispatchId)
        const log = await logOf(kept, scope)
        const told = ({ payload }: RuntimeEvent) => record(payload).requestId === requestId
        if (log.all().some(told)) return { outcome: 'already_delivered', requestId }
        // It joins a run and never starts one: that would answer where nobody reads it.
        const { state, cancelledAt, asked, intent } = need(kept.intent.intentId)
        if (state !== 'running' || cancelledAt || !asked) throw notRunning()
        const { session, conversation } = asked
        try {
          await call(placeOf(intent).roam, 'conversation.send', {
            session,
            conversation,
            parts: [text],
            whenBusy: 'steer',
            requestId,
          })
        } catch (error) {
          if (record(error).roam === 'unavailable') throw error
          throw notRunning()
        }
        log.follow(requestId, text)
        return { outcome: 'delivered', requestId }
      },
      async answerQuestion(request: LeadQuestionAnswerRequest) {
        const { dispatchId, requestId, answers, issuedAt } = request
        const kept = live(dispatchId)
        const { log, request: asked } = await requestOf(kept, requestId)
        const result = (outcome: 'answered' | 'already_answered') => ({
          ...settledOf(kept, log, requestId, issuedAt),
          questionSchemaVersion: 'pi-lead-question-answer/v1' as const,
          requestId,
          outcome,
        })
        const same = ({ kind, payload }: RuntimeEvent) =>
          kind === 'question.resolved' &&
          record(payload).requestId === requestId &&
          JSON.stringify(record(payload).answers) === JSON.stringify(answers)
        if (!asked) {
          if (log.all().some(same)) return result('already_answered')
          throw new LeadQuestionAnswerError('PI_QUESTION_NOT_PENDING', 409)
        }
        const resolution = {
          schemaVersion: 1,
          requestId,
          requestEventId: requestId,
          decision: 'answered',
          answers,
        }
        try {
          validateRuntimeQuestionAnswers(questionOf(asked), resolution)
        } catch {
          throw new LeadQuestionAnswerError('PI_QUESTION_ANSWER_INVALID', 0)
        }
        const settled = await settle(kept, 'inbox.answer', {
          request: asked.request,
          reply: { kind: 'question', text: wordsOf(asked, answers) },
        })
        if (!settled.accepted) {
          log.close(settled.request)
          throw new LeadQuestionAnswerError('PI_QUESTION_NOT_PENDING', 409)
        }
        log.close(settled.request, answers)
        return result('answered')
      },
      async answerApproval(request: LeadApprovalAnswerRequest) {
        const { dispatchId, approvalId, effectDigest, decision } = request
        const kept = live(dispatchId)
        const own = approvals.get(approvalId)
        const answered = (log: RoamTurnLog) => ({
          ...settledOf(kept, log, approvalId),
          approvalSchemaVersion: 'pi-lead-approval-answer/v1' as const,
          approvalId,
          decisionId: `pi-decision:${hash(`${approvalId}:${decision}`).slice(0, 32)}`,
          decision,
          outcome: 'decided' as const,
        })
        if (own?.intentId === kept.intent.intentId) {
          if (own.effectDigest !== effectDigest)
            throw new LeadApprovalAnswerError('PI_APPROVAL_EFFECT_MISMATCH', 409)
          own.end(decision)
          return answered(await logOf(kept, scope))
        }
        const { log, request: asked } = await requestOf(kept, approvalId)
        if (!asked) throw new LeadApprovalAnswerError('PI_APPROVAL_NOT_PENDING', 409)
        const allowed = approvalReply(asked)
        if (!allowed || digestOf(asked) !== effectDigest)
          throw new LeadApprovalAnswerError('PI_APPROVAL_EFFECT_MISMATCH', 409)
        const settled = await settle(
          kept,
          decision === 'approve' ? 'inbox.answer' : 'inbox.decline',
          { request: asked.request, ...(decision === 'approve' ? { reply: allowed } : {}) }
        )
        log.close(settled.request)
        if (!settled.accepted) throw new LeadApprovalAnswerError('PI_APPROVAL_NOT_PENDING', 409)
        return answered(log)
      },
      async children(
        dispatchId: string,
        page: Readonly<{
          limit?: number
          after?: Readonly<{ acceptedAt: string; delegationId: string }>
        }> = {}
      ) {
        const kept = live(dispatchId)
        const all = await jobsOf(kept)
        const { after, limit = PAGE_MAX } = page
        const from = after
          ? all.findIndex(({ delegationId }) => delegationId === after.delegationId) + 1
          : 0
        const some = all.slice(from, from + limit)
        const last = some.at(-1)
        const complete = from + some.length >= all.length
        return reply('pi-durable.lead.children', 200, {
          ...receiptOf(kept),
          children: await Promise.all(some.map((job) => jobs.shown(job, scope.content))),
          totalChildren: all.length,
          complete,
          ...(complete || !last
            ? {}
            : { next: { acceptedAt: last.acceptedAt, delegationId: last.delegationId } }),
        })
      },
      async childTarget(dispatchId: string, delegationId: string) {
        const { kept, job } = await jobOf(dispatchId, delegationId)
        // It is a conversation in Roam and no session of a machine's own.
        return reply('pi-durable.lead.child-target', 200, {
          ...receiptOf(kept),
          child: await jobs.shown(job, scope.content),
          target: null,
          unavailableReason: 'NOT_CONFIGURED',
        })
      },
      async childCancel(dispatchId: string, delegationId: string) {
        const { kept, job, session } = await jobOf(dispatchId, delegationId)
        const attributed = !jobs.ended(job) && !job.stopRequested
        if (attributed) {
          const { roam } = placeOf(kept.intent)
          const { conversation } = job
          try {
            await call(roam, 'turns.stopSubagent', { session, conversation })
          } catch (error) {
            // It ended and was put away meanwhile, which the next read tells.
            if (record(error).roam !== 'not_found') throw error
          }
          await jobs.stopping(session, delegationId)
        }
        const after = await jobOf(dispatchId, delegationId)
        return reply('pi-durable.lead.child-cancel', 200, {
          ...receiptOf(kept),
          child: await jobs.shown(after.job, scope.content),
          attributed,
        })
      },
      async childPublication(dispatchId: string, _preparationRef: string, delegationId: string) {
        const operation = 'pi-durable.child.publication.current'
        const { kept, job } = await jobOf(dispatchId, delegationId)
        const publication = jobs.published(job)
        if (!publication) return reply(operation, 503, { code: 'PI_CHILD_PUBLICATION_UNAVAILABLE' })
        return reply(operation, 200, { publication: { ...receiptOf(kept), ...publication } })
      },
      async messageChild(request: LeadChildMessageRequest): Promise<LeadChildMessageResult> {
        const { dispatchId, delegationId, requestId } = request
        const text = request.text.trim()
        if (!text || text.length > LEAD_MESSAGE_MAX_CHARS)
          throw new RelayLeadError('LEAD_CHILD_MESSAGE_REQUEST_INVALID', 0)
        const { kept, job, session } = await jobOf(dispatchId, delegationId)
        const child = { delegationId, state: job.state }
        if (job.replies?.includes(requestId))
          return { outcome: 'already_delivered', requestId, child }
        // Like a follow-up to its agent, it joins a run and never starts one.
        if (job.state !== 'running' && job.state !== 'awaiting_input')
          throw new RelayLeadError('PI_CHILD_NOT_RUNNING', 409)
        try {
          await call(placeOf(kept.intent).roam, 'conversation.send', {
            session,
            conversation: job.conversation,
            parts: [text],
            whenBusy: 'steer',
            requestId,
          })
        } catch (error) {
          if (record(error).roam === 'unavailable') throw error
          throw new RelayLeadError('PI_CHILD_NOT_RUNNING', 409)
        }
        await jobs.replied(session, delegationId, requestId)
        return { outcome: 'delivered', requestId, child }
      },
      async sessionEvents(request: LeadSessionEventsRequest): Promise<LeadSessionEventsPage> {
        const { runtimeSessionId, messageId, afterSeq } = request
        const until = Date.now() + Math.min(request.waitMs, 8_000)
        for (;;) {
          const found = jobs.byTranscript(runtimeSessionId)
          // Its words are its conversation's, whose people know the message.
          if (!found || found.job.messageId !== messageId)
            throw new RelayLeadError('PI_SESSION_NOT_FOUND', 404)
          const { roam } = placeOf(need(found.job.intentId).intent)
          const all = (await jobs.transcript(roam, found.session, found.job)).all()
          const over = jobs.ended(found.job)
          const left = until - Date.now()
          if (over || all.length > afterSeq || left <= 0) {
            const events = all.slice(afterSeq, afterSeq + (request.limit ?? PAGE_MAX))
            const nextSeq = afterSeq + events.length
            const complete = over && nextSeq >= all.length
            return { contractVersion: 1, runtimeSessionId, events, nextSeq, complete }
          }
          await jobs.more(roam, found.session, found.job, left)
        }
      },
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
      call: async ({ path, body }) => {
        if (!MODEL_PATHS.has(path)) throw new RelayLeadError('PI_LEAD_NOT_CONFIGURED', 501)
        const request = record(body)
        const { requestId, correlation } = request
        const { status, body: told } = await models(
          scope.workspaceId,
          path,
          record(request.payload ?? request.parameters)
        )
        return {
          status,
          body: status < 300 ? { requestId, correlation, data: told } : told,
          attestation: { result: { targetDeviceId: scope.deviceId }, plaintext: '' },
        } as never
      },
      lead: whole,
      approvals: whole,
      content: scope.content,
    }
  }

  /** One of ADEA's model calls (`ROAM_MODEL_PATHS`), for the workspace that is open now. */
  async function models(workspaceId: string, path: string, input: Record<string, unknown>) {
    const workspace = options.current()
    const roam =
      workspace === undefined
        ? undefined
        : (options.session(workspace) ?? options.session(workspace, { memory: false }))
    // The window reads these by itself, so this is no first need of Roam: it downloads nothing.
    if (!roam) return { status: 503, body: { code: 'READINESS_UNAVAILABLE' } }
    return answerRoamModels(modelsOf(roam, workspace!), workspaceId, path, input).catch(() => ({
      status: 503,
      body: { code: 'READINESS_UNAVAILABLE' },
    }))
  }

  return { open, models, turnIn, answersChatApps }
}

export type RoamTurns = ReturnType<typeof createRoamTurns>
