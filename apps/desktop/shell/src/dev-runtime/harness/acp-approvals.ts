// The host's authority over a structured harness's permission requests (ACP
// `session/request_permission`), so the person can Approve or Deny one where they are instead of
// the host refusing it for them.
//
// - The ACP driver holds the request open and hands it on as a `permission_request` update. This
//   authority records it as one `approval.requested` event (source `host`) whose eligibility names
//   `dev.harness.approval-answer`, with a plain-words prompt ("Run npm test", "Edit src/app.ts")
//   and an effect digest binding a decision to that exact request: the session, generation, run,
//   request id and the harness's own tool call.
// - An answer (`dev.session.answerHarnessApproval`) is admitted only for a request still held, in
//   the same session at the same generation, while the run is still the session's active one and
//   not ended, and only with the digest the request was recorded with. The host then tells the
//   driver the decision (the driver picks the harness's one-time option; a renderer never names an
//   option) and records `approval.resolved` with the decision, who answered and when.
// - Fail closed: a request is expired (the harness told no, `approval.expired` recorded) when its
//   run ends, the harness takes it back, its session moves to another generation or is archived, or
//   nobody answers within `HARNESS_APPROVAL_TIMEOUT_MS`. Requests live in memory only: one an
//   earlier app process held is recorded expired when the next start ends its run
//   (`expireRecorded`). A request that cannot be recorded is refused at once.
// - A question the harness asks the person (a `question_request` update, adea#504) is held by the
//   same rules, as `question.requested` naming `dev.harness.question-answer`. Its answers
//   (`dev.session.answerHarnessQuestion`) are checked against the questions the host recorded, and
//   only a request held here can be answered, so an answer can never allow a tool or reach another
//   request. Expired, the harness is told nobody answered.
// - A harness in its terminal shows the same request or question there (`terminal`): the person may
//   answer in either place. It is held for as long as the terminal asks, and a request that expires
//   or cannot be recorded is left to the terminal, so the host never says no for the person.
import { createHash } from 'node:crypto'
import { isAbsolute, relative, sep } from 'node:path'

import type {
  DevError,
  DevErrorCode,
  HarnessPendingApproval,
  HarnessRun,
  HarnessRunState,
  RuntimeEvent,
  RuntimeSession,
} from '../../../../../../packages/types/src/dev-runtime'
import {
  HARNESS_APPROVAL_ANSWER_COMMAND,
  HARNESS_QUESTION_ANSWER_COMMAND,
  validateRuntimeQuestionAnswers,
  type RuntimeQuestion,
  type RuntimeQuestionAnswer,
  type RuntimeQuestionRequest,
} from '../../../../../../packages/types/src/dev-runtime-interactions'
import { canonical } from './acp-event-producer'
import type { AcpLane } from './acp-lane'
import type { SessionEventLog } from './events'
import { RUN_TERMINAL_STATES } from './status'
import { isRecord } from '../../is-record'

/** How long a harness's permission request waits for the person before it is refused. */
export const HARNESS_APPROVAL_TIMEOUT_MS = 10 * 60_000

/** Requests answered or expired, remembered so a second answer is refused as already settled. */
const SETTLED_MEMORY = 512
/** A run lists at most this many (the wire's bound), the first to expire first. */
const PENDING_LISTED_MAX = 8
/** Bounds what a prompt shows of a command, path or URL, inside the contract's 4096 for a prompt. */
const PROMPT_DETAIL_MAX = 3_000
/** How much of the end stays in view when a longer text is cut. */
const PROMPT_TAIL = 1_000
/** A shell by its bare name or from a system folder. Any other path is a program to be named. */
const SHELLS =
  /^(?:\/bin\/|\/usr\/bin\/|\/usr\/local\/bin\/|\/opt\/homebrew\/bin\/)?(?:ba|z|da|k|fi)?sh(?:\.exe)?$/

type Json = Record<string, unknown>

/**
 * One line of the harness's own text, bounded. The person decides on this text alone, so nothing
 * in it is dropped unseen: a line break shows as `⏎`, a character that has no shape of its own or
 * reorders the text shows as its code point, and a cut says how much it leaves out and keeps the end.
 */
function oneLine(value: unknown, max = PROMPT_DETAIL_MAX): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value
    .toWellFormed()
    .trim()
    .replace(/\s*[\r\n\u2028\u2029]\s*/g, ' ⏎ ')
    .replace(/\s+/g, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`)
  if (!text) return undefined
  if (text.length <= max) return text
  const tail = Math.min(PROMPT_TAIL, Math.floor(max / 3))
  const head = max - tail
  return `${text.slice(0, head)} …[${text.length - max} characters not shown]… ${text.slice(-tail)}`.toWellFormed()
}

/** The command a tool call runs: a string, or an argv (a plain `sh -c` wrapper shows its script). */
function commandOf(rawInput: unknown): string | undefined {
  if (!isRecord(rawInput)) return undefined
  const command = rawInput['command'] ?? rawInput['cmd']
  if (typeof command === 'string') return oneLine(command)
  if (Array.isArray(command) && command.every((part) => typeof part === 'string')) {
    const argv = command as string[]
    const shell = argv.length === 3 && SHELLS.test(argv[0]!) && /^-l?c$/.test(argv[1]!)
    return oneLine(shell ? argv[2] : argv.join(' '))
  }
  return undefined
}

/** The path a tool call touches, made relative to the worktree when it lies inside it. */
function pathOf(toolCall: Json, worktreeRoot: string | undefined): string | undefined {
  const locations = toolCall['locations']
  const rawInput = isRecord(toolCall['rawInput']) ? toolCall['rawInput'] : {}
  const raw =
    (Array.isArray(locations) && isRecord(locations[0]) ? locations[0]['path'] : undefined) ??
    rawInput['file_path'] ??
    rawInput['path'] ??
    rawInput['filePath']
  const path = oneLine(raw)
  if (!path) return undefined
  const others = new Set(
    (Array.isArray(locations) ? locations : [])
      .map((location) => (isRecord(location) ? location['path'] : undefined))
      .filter((other) => typeof other === 'string' && other !== raw)
  ).size
  const more = others > 0 ? ` and ${others} more` : ''
  if (worktreeRoot && isAbsolute(path)) {
    const inside = relative(worktreeRoot, path)
    if (inside && !inside.startsWith('..') && !isAbsolute(inside))
      return `${inside.split(sep).join('/')}${more}`
  }
  return `${path}${more}`
}

const PATH_VERBS: Readonly<Record<string, string>> = {
  edit: 'Edit',
  delete: 'Delete',
  move: 'Move',
  read: 'Read',
}

/** A call no plain line describes: its name with the arguments a decision covers. */
function namedCall(name: string, rawInput: unknown): string {
  if (rawInput === undefined || rawInput === null || rawInput === '') return name
  if (typeof rawInput === 'object' && Object.keys(rawInput).length === 0) return name
  return `${name} with ${oneLine(JSON.stringify(rawInput))}`
}

/**
 * What the harness asks to do, in plain words, from its own tool call: `Run npm test`,
 * `Edit src/app.ts`, `Fetch https://…`, else the harness's title (or a generic line) with the
 * call's arguments.
 */
export function harnessApprovalPrompt(toolCall: unknown, worktreeRoot?: string): string {
  const call = isRecord(toolCall) ? toolCall : {}
  const kind = typeof call['kind'] === 'string' ? call['kind'] : undefined
  const title = oneLine(call['title'], 256)
  if (kind === 'execute') {
    const command = commandOf(call['rawInput'])
    return command ? `Run ${command}` : namedCall(title ?? 'Run a command', call['rawInput'])
  }
  const verb = kind ? PATH_VERBS[kind] : undefined
  if (verb) {
    const path = pathOf(call, worktreeRoot)
    return path ? `${verb} ${path}` : namedCall(title ?? `${verb} a file`, call['rawInput'])
  }
  if (kind === 'fetch') {
    const url = isRecord(call['rawInput']) ? oneLine(call['rawInput']['url']) : undefined
    if (url) return `Fetch ${url}`
  }
  return namedCall(title ?? 'Use a tool', call['rawInput'])
}

/** Binds a decision to one exact request: session, generation, run, request id and tool call. */
export function harnessApprovalDigest(input: {
  runtimeSessionId: string
  generation: number
  harnessRunId: string
  requestId: string
  toolCall: unknown
}): string {
  const hash = createHash('sha256').update(
    canonical({
      runtimeSessionId: input.runtimeSessionId,
      generation: input.generation,
      harnessRunId: input.harnessRunId,
      requestId: input.requestId,
      toolCall: input.toolCall,
    })
  )
  return `sha256:${hash.digest('hex')}`
}

/** The id the canonical events carry for a request the driver holds on a connection. */
function canonicalRequestId(
  connection: Readonly<{ id: string; generation: number }>,
  driverRequestId: string
): string {
  return `acp:${connection.id}:${connection.generation}:${driverRequestId}`
}

function refuse(code: DevErrorCode, message: string): never {
  throw { code, message, retryable: false } satisfies DevError
}

/** A longer answer is refused, as the lead's own questions refuse it. */
const MAX_ANSWER_TEXT = 16_384

/** A character with no shape of its own, or one that reorders the text, shows as its code point. */
const plainWords = (text: string) =>
  text
    .toWellFormed()
    .replace(/\r\n?/g, '\n')
    .replace(
      /(?![\n\t])[\p{Cc}\p{Cf}\u2028\u2029]/gu,
      (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`
    )

const shownQuestion = (question: RuntimeQuestion): RuntimeQuestion => {
  const prompt = plainWords(question.prompt)
  if (question.kind === 'text') return { ...question, prompt }
  return {
    ...question,
    prompt,
    options: question.options.map((option) => ({
      ...option,
      label: plainWords(option.label),
      ...(option.description !== undefined ? { description: plainWords(option.description) } : {}),
    })),
  }
}

type Pending = {
  runtimeSessionId: string
  generation: number
  harnessRunId: string
  acpConnectionId: string
  connectionGeneration: number
  /** The id the driver holds the request by. */
  driverRequestId: string
  /** The id the canonical events carry. */
  requestId: string
  requestEventId: string
  prompt: string
  /** The effect a decision must name, or the questions an answer must fit. */
  asks:
    | Readonly<{
        kind: 'approval'
        effectDigest: string
        terminal?: TerminalRequest<'allow' | 'reject'> | undefined
      }>
    | Readonly<{
        kind: 'question'
        request: RuntimeQuestionRequest
        terminal?: TerminalRequest<readonly RuntimeQuestionAnswer[]> | undefined
      }>
  requestedAt: string
  /** Absent for a request its terminal shows too: that one waits as long as the terminal does. */
  timer?: ReturnType<typeof setTimeout>
}

/** A request the harness also asks in its own terminal, and how an answer from here reaches it. */
type TerminalRequest<Answer> = Readonly<{
  answer(answer: Answer): Readonly<{ ok: boolean }>
}>

export type HarnessApprovals = Readonly<{
  /**
   * Records a held `permission_request` update. `held` when the request now waits for the
   * person; `refused` when it could not be recorded, in which case the harness was already told no.
   */
  open(input: {
    session: RuntimeSession
    harnessRunId: string
    connection: Readonly<{ id: string; generation: number }>
    update: unknown
    worktreeRoot?: string
    terminal?: TerminalRequest<'allow' | 'reject'>
  }): 'held' | 'refused'
  /** Answers a held request after validating it; throws the typed refusal otherwise. */
  answer(input: {
    runtimeSessionId: string
    expectedGeneration: number
    harnessRunId: string
    requestId: string
    effectDigest: string
    decision: 'approved' | 'denied'
    actorId: string
  }): void
  /** Expires a held request the harness took back (`permission_withdrawn`). */
  withdraw(input: {
    harnessRunId: string
    connection: Readonly<{ id: string; generation: number }>
    requestId: unknown
  }): void
  /** Records a held `question_request` update, on the terms of `open`. */
  ask(input: {
    session: RuntimeSession
    harnessRunId: string
    connection: Readonly<{ id: string; generation: number }>
    update: unknown
    terminal?: TerminalRequest<readonly RuntimeQuestionAnswer[]>
  }): 'held' | 'refused'
  /** Answers a held question after validating it; throws the typed refusal otherwise. */
  answerQuestion(input: {
    runtimeSessionId: string
    expectedGeneration: number
    harnessRunId: string
    requestId: string
    answers: readonly RuntimeQuestionAnswer[]
    actorId: string
  }): void
  /** Expires every request a run holds (the run ended or is being stopped). */
  expireRun(harnessRunId: string): void
  /** Expires every request a session holds (its generation is about to change). */
  expireSession(runtimeSessionId: string): void
  /**
   * Records as expired every request of a run that the log still shows open and nobody holds: the
   * app that held it is gone, so its harness is too and no answer can reach it.
   */
  expireRecorded(input: { session: RuntimeSession; harnessRunId: string }): void
  /** The requests a run holds, oldest first, for `HarnessRun.pendingApprovals`. */
  pendingFor(harnessRunId: string): readonly HarnessPendingApproval[]
  /** The oldest question a run holds, for `HarnessRun.pendingQuestion`. */
  questionFor(harnessRunId: string): HarnessRun['pendingQuestion']
  /** Whether a run holds any request, approval or question. */
  waiting(harnessRunId: string): boolean
}>

export function createHarnessApprovals(input: {
  events: Pick<SessionEventLog, 'append' | 'events'>
  lane: Pick<AcpLane, 'answerPermission' | 'answerQuestion'>
  resolveSession: (runtimeSessionId: string) => RuntimeSession | undefined
  runState: (harnessRunId: string) => HarnessRunState | undefined
  /**
   * Told when a run's held requests change, so the host can move the run's state. `asked` is what
   * a run already held by the other kind was just asked first: its state does not change then.
   */
  onChanged?: (
    change: Readonly<{
      harnessRunId: string
      runtimeSessionId: string
      asked?: Pending['asks']['kind']
    }>
  ) => void
  now?: () => number
  timeoutMs?: number
}): HarnessApprovals {
  const now = input.now ?? Date.now
  const timeoutMs = input.timeoutMs ?? HARNESS_APPROVAL_TIMEOUT_MS
  const pending = new Map<string, Pending>()
  const settled = new Set<string>()
  const keyOf = (harnessRunId: string, requestId: string) => `${harnessRunId}\u0000${requestId}`
  const iso = () => new Date(now()).toISOString()

  function remember(key: string): void {
    settled.add(key)
    if (settled.size > SETTLED_MEMORY) settled.delete(settled.values().next().value!)
  }

  const heldAs = (entry: Pending) => ({
    acpConnectionId: entry.acpConnectionId,
    expectedGeneration: entry.connectionGeneration,
    runtimeSessionId: entry.runtimeSessionId,
    requestId: entry.driverRequestId,
  })

  function settle(entry: Pending): void {
    const key = keyOf(entry.harnessRunId, entry.requestId)
    clearTimeout(entry.timer)
    pending.delete(key)
    remember(key)
  }

  /** Records a request expired, as far as the log still admits. */
  function recordExpired(
    entry: Pick<
      Pending,
      'runtimeSessionId' | 'generation' | 'harnessRunId' | 'requestId' | 'requestEventId'
    >,
    kind: Pending['asks']['kind']
  ): void {
    try {
      input.events.append({
        runtimeSessionId: entry.runtimeSessionId,
        generation: entry.generation,
        harnessRunId: entry.harnessRunId,
        kind: `${kind}.expired`,
        source: 'host',
        confidence: 'authoritative',
        classification: 'workspace_private',
        payload: {
          schemaVersion: 1,
          requestId: entry.requestId,
          requestEventId: entry.requestEventId,
          decision: 'expired',
          decidedAt: iso(),
        },
        sourceEventId: `host:harness-${kind}:${entry.requestId}:expired`,
      })
    } catch {
      // The session already moved on (another generation, archived, another run): the request
      // was refused to the harness all the same, and that session's log takes no new facts.
    }
  }

  /** Refuses the request to the harness and records it expired. */
  function expire(entry: Pending): void {
    const key = keyOf(entry.harnessRunId, entry.requestId)
    if (pending.get(key) !== entry) return
    settle(entry)
    if (!entry.asks.terminal) {
      if (entry.asks.kind === 'question') input.lane.answerQuestion(heldAs(entry))
      else input.lane.answerPermission({ ...heldAs(entry), decision: 'reject' })
    }
    recordExpired(entry, entry.asks.kind)
    input.onChanged?.({
      harnessRunId: entry.harnessRunId,
      runtimeSessionId: entry.runtimeSessionId,
    })
  }

  function open(params: Parameters<HarnessApprovals['open']>[0]): 'held' | 'refused' {
    const update = isRecord(params.update) ? params.update : {}
    const driverRequestId = update['requestId']
    if (typeof driverRequestId !== 'string') return 'refused'
    const connection = params.connection
    const requestId = canonicalRequestId(connection, driverRequestId)
    const key = keyOf(params.harnessRunId, requestId)
    // The driver hands a request on once; a replay of one already held or settled changes nothing.
    if (pending.has(key)) return 'held'
    const refuseToHarness = (): 'refused' => {
      if (!params.terminal)
        input.lane.answerPermission({
          acpConnectionId: connection.id,
          expectedGeneration: connection.generation,
          runtimeSessionId: params.session.id,
          requestId: driverRequestId,
          decision: 'reject',
        })
      return 'refused'
    }
    if (settled.has(key)) return refuseToHarness()
    const toolCall = isRecord(update['toolCall']) ? update['toolCall'] : {}
    const prompt = harnessApprovalPrompt(toolCall, params.worktreeRoot)
    const effectDigest = harnessApprovalDigest({
      runtimeSessionId: params.session.id,
      generation: params.session.generation,
      harnessRunId: params.harnessRunId,
      requestId,
      toolCall,
    })
    const requestedAt = iso()
    let requestEventId: string
    try {
      const event = input.events.append({
        runtimeSessionId: params.session.id,
        generation: params.session.generation,
        harnessRunId: params.harnessRunId,
        kind: 'approval.requested',
        source: 'host',
        confidence: 'authoritative',
        // Structured interactions are workspace-private: the prompt names the harness's command.
        classification: 'workspace_private',
        payload: {
          schemaVersion: 1,
          requestId,
          prompt,
          effectDigest,
          eligibility: { eligible: true, command: HARNESS_APPROVAL_ANSWER_COMMAND },
        },
        sourceEventId: `host:harness-approval:${requestId}:requested`,
        occurredAt: requestedAt,
      })
      if (!event) return refuseToHarness()
      requestEventId = event.eventId
    } catch {
      return refuseToHarness()
    }
    return hold(params, {
      driverRequestId,
      requestId,
      requestEventId,
      prompt,
      asks: { kind: 'approval', effectDigest, terminal: params.terminal },
      requestedAt,
    })
  }

  function hold(
    params: Pick<
      Parameters<HarnessApprovals['open']>[0],
      'session' | 'harnessRunId' | 'connection'
    >,
    request: Pick<
      Pending,
      'driverRequestId' | 'requestId' | 'requestEventId' | 'prompt' | 'asks' | 'requestedAt'
    >
  ): 'held' {
    const entry: Pending = {
      runtimeSessionId: params.session.id,
      generation: params.session.generation,
      harnessRunId: params.harnessRunId,
      acpConnectionId: params.connection.id,
      connectionGeneration: params.connection.generation,
      ...request,
      ...(request.asks.terminal ? {} : { timer: setTimeout(() => expire(entry), timeoutMs) }),
    }
    ;(entry.timer as { unref?: () => void } | undefined)?.unref?.()
    const { kind } = request.asks
    const held = [...pending.values()]
      .filter((other) => other.harnessRunId === params.harnessRunId)
      .map((other) => other.asks.kind)
    pending.set(keyOf(params.harnessRunId, request.requestId), entry)
    input.onChanged?.({
      harnessRunId: params.harnessRunId,
      runtimeSessionId: params.session.id,
      ...(held.length > 0 && !held.includes(kind) ? { asked: kind } : {}),
    })
    return 'held'
  }

  function ask(params: Parameters<HarnessApprovals['ask']>[0]): 'held' | 'refused' {
    const update = isRecord(params.update) ? params.update : {}
    const driverRequestId = update['requestId']
    if (typeof driverRequestId !== 'string') return 'refused'
    const { connection } = params
    const requestId = canonicalRequestId(connection, driverRequestId)
    const key = keyOf(params.harnessRunId, requestId)
    if (pending.has(key)) return 'held'
    const refuseToHarness = (): 'refused' => {
      if (!params.terminal)
        input.lane.answerQuestion({
          acpConnectionId: connection.id,
          expectedGeneration: connection.generation,
          runtimeSessionId: params.session.id,
          requestId: driverRequestId,
        })
      return 'refused'
    }
    if (settled.has(key)) return refuseToHarness()
    const requestedAt = iso()
    try {
      const request: RuntimeQuestionRequest = {
        schemaVersion: 1,
        requestId,
        questions: (update['questions'] as readonly RuntimeQuestion[]).map(shownQuestion),
        eligibility: { eligible: true, command: HARNESS_QUESTION_ANSWER_COMMAND },
      }
      // The log admits only questions within the contract's bounds.
      const event = input.events.append({
        runtimeSessionId: params.session.id,
        generation: params.session.generation,
        harnessRunId: params.harnessRunId,
        kind: 'question.requested',
        source: 'host',
        confidence: 'authoritative',
        classification: 'workspace_private',
        payload: request,
        sourceEventId: `host:harness-question:${requestId}:requested`,
        occurredAt: requestedAt,
      })
      if (!event) return refuseToHarness()
      return hold(params, {
        driverRequestId,
        requestId,
        requestEventId: event.eventId,
        prompt: request.questions[0]!.prompt,
        asks: { kind: 'question', request, terminal: params.terminal },
        requestedAt,
      })
    } catch {
      return refuseToHarness()
    }
  }

  /** The held request an answer names, once everything it depends on still stands. */
  function admit<Kind extends Pending['asks']['kind']>(
    params: Readonly<{
      runtimeSessionId: string
      expectedGeneration: number
      harnessRunId: string
      requestId: string
    }>,
    kind: Kind
  ): { entry: Pending; asks: Extract<Pending['asks'], { kind: Kind }> } {
    const key = keyOf(params.harnessRunId, params.requestId)
    const entry = pending.get(key)
    if (!entry) {
      if (settled.has(key))
        refuse('already_completed', `this ${kind} was already answered or has expired`)
      refuse('not_found', `no harness ${kind} is waiting by that id`)
    }
    // An answer never settles a permission request, nor a decision a question.
    if (entry.asks.kind !== kind) refuse('not_found', `no harness ${kind} is waiting by that id`)
    if (entry.runtimeSessionId !== params.runtimeSessionId)
      refuse('identity_mismatch', `the ${kind} belongs to another runtime session`)
    const session = input.resolveSession(entry.runtimeSessionId)
    if (!session) {
      expire(entry)
      refuse('not_found', 'runtime session not found')
    }
    if (session.generation !== entry.generation) {
      expire(entry)
      refuse('stale_generation', `the session moved on since this ${kind} was asked`)
    }
    if (params.expectedGeneration !== entry.generation)
      refuse('stale_generation', 'runtime session generation conflict')
    const state = input.runState(entry.harnessRunId)
    if (
      session.archived ||
      session.activeHarnessRunId !== entry.harnessRunId ||
      state === undefined ||
      RUN_TERMINAL_STATES.includes(state)
    ) {
      expire(entry)
      refuse('already_completed', 'the harness run that asked has ended')
    }
    return { entry, asks: entry.asks as Extract<Pending['asks'], { kind: Kind }> }
  }

  function answer(params: Parameters<HarnessApprovals['answer']>[0]): void {
    const { entry, asks } = admit(params, 'approval')
    if (params.effectDigest !== asks.effectDigest)
      refuse('identity_mismatch', 'the answer does not name the request it answers')
    const decision = params.decision === 'approved' ? 'allow' : 'reject'
    const told = asks.terminal
      ? asks.terminal.answer(decision)
      : input.lane.answerPermission({ ...heldAs(entry), decision })
    if (!told.ok) {
      expire(entry)
      refuse('already_completed', 'the harness is no longer waiting for this approval')
    }
    settle(entry)
    try {
      input.events.append({
        runtimeSessionId: entry.runtimeSessionId,
        generation: entry.generation,
        harnessRunId: entry.harnessRunId,
        kind: 'approval.resolved',
        source: 'host',
        confidence: 'authoritative',
        classification: 'workspace_private',
        payload: {
          schemaVersion: 1,
          requestId: entry.requestId,
          requestEventId: entry.requestEventId,
          decision: params.decision,
          actorId: params.actorId,
          decidedAt: iso(),
        },
        sourceEventId: `host:harness-approval:${entry.requestId}:resolved`,
      })
    } finally {
      input.onChanged?.({
        harnessRunId: entry.harnessRunId,
        runtimeSessionId: entry.runtimeSessionId,
      })
    }
  }

  function answerQuestion(params: Parameters<HarnessApprovals['answerQuestion']>[0]): void {
    const { entry, asks } = admit(params, 'question')
    const outcome = {
      schemaVersion: 1,
      requestId: entry.requestId,
      requestEventId: entry.requestEventId,
      decision: 'answered',
      answers: params.answers,
      actorId: params.actorId,
      decidedAt: iso(),
    }
    // A refused answer leaves the question open for a right one.
    try {
      validateRuntimeQuestionAnswers(asks.request, outcome)
    } catch {
      refuse('invalid_state', 'the answers do not fit the question')
    }
    if (params.answers.some((given) => 'text' in given && given.text.length > MAX_ANSWER_TEXT))
      refuse('invalid_state', 'an answer is too long')
    const told = asks.terminal
      ? asks.terminal.answer(params.answers)
      : input.lane.answerQuestion({ ...heldAs(entry), answers: params.answers })
    if (!told.ok) {
      expire(entry)
      refuse('already_completed', 'the harness is no longer waiting for this answer')
    }
    settle(entry)
    try {
      input.events.append({
        runtimeSessionId: entry.runtimeSessionId,
        generation: entry.generation,
        harnessRunId: entry.harnessRunId,
        kind: 'question.resolved',
        source: 'host',
        confidence: 'authoritative',
        classification: 'workspace_private',
        payload: outcome,
        sourceEventId: `host:harness-question:${entry.requestId}:resolved`,
      })
    } finally {
      input.onChanged?.({
        harnessRunId: entry.harnessRunId,
        runtimeSessionId: entry.runtimeSessionId,
      })
    }
  }

  return Object.freeze({
    open,
    answer,
    withdraw({ harnessRunId, connection, requestId }) {
      const entry = pending.get(
        keyOf(harnessRunId, canonicalRequestId(connection, String(requestId)))
      )
      if (entry) expire(entry)
    },
    ask,
    answerQuestion,
    expireRun(harnessRunId: string) {
      for (const entry of pending.values()) if (entry.harnessRunId === harnessRunId) expire(entry)
    },
    expireSession(runtimeSessionId: string) {
      for (const entry of pending.values())
        if (entry.runtimeSessionId === runtimeSessionId) expire(entry)
    },
    expireRecorded({ session, harnessRunId }) {
      const recorded = input.events
        .events()
        .filter(
          (event) =>
            event.runtimeSessionId === session.id &&
            event.generation === session.generation &&
            event.harnessRunId === harnessRunId &&
            event.source === 'host' &&
            (event.kind.startsWith('approval.') || event.kind.startsWith('question.'))
        )
      const payloadOf = (event: RuntimeEvent): Json =>
        isRecord(event.payload) ? event.payload : {}
      const closed = new Set(recorded.map((event) => payloadOf(event)['requestEventId']))
      for (const event of recorded) {
        const { requestId, eligibility } = payloadOf(event)
        const kind = event.kind === 'question.requested' ? 'question' : 'approval'
        if (
          event.kind !== `${kind}.requested` ||
          typeof requestId !== 'string' ||
          !isRecord(eligibility) ||
          eligibility['command'] !==
            (kind === 'question'
              ? HARNESS_QUESTION_ANSWER_COMMAND
              : HARNESS_APPROVAL_ANSWER_COMMAND) ||
          closed.has(event.eventId) ||
          pending.has(keyOf(harnessRunId, requestId))
        )
          continue
        recordExpired(
          {
            runtimeSessionId: session.id,
            generation: session.generation,
            harnessRunId,
            requestId,
            requestEventId: event.eventId,
          },
          kind
        )
      }
    },
    pendingFor(harnessRunId: string) {
      return [...pending.values()]
        .filter((entry) => entry.harnessRunId === harnessRunId)
        .flatMap(({ asks, ...entry }) =>
          asks.kind === 'approval'
            ? [
                {
                  requestId: entry.requestId,
                  requestEventId: entry.requestEventId,
                  generation: entry.generation,
                  prompt: entry.prompt,
                  effectDigest: asks.effectDigest,
                  requestedAt: entry.requestedAt,
                },
              ]
            : []
        )
        .slice(0, PENDING_LISTED_MAX)
    },
    questionFor(harnessRunId: string) {
      const held = [...pending.values()].find(
        (entry) => entry.harnessRunId === harnessRunId && entry.asks.kind === 'question'
      )
      return held && { prompt: held.prompt, requestedAt: held.requestedAt }
    },
    waiting: (harnessRunId: string) =>
      [...pending.values()].some((entry) => entry.harnessRunId === harnessRunId),
  })
}
