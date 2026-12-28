// What a turn in Pi Roam does, as the events the app shows for any agent: its words as they are
// written, the tools it uses, and what it asks the person. Roam tells everything again to whoever
// joins a turn, so each event is said once by its place in the turn, also after a restart.
import { createHash } from 'node:crypto'

import type {
  RuntimeEvent,
  RuntimeEventKind,
} from '../../../../../packages/types/src/dev-runtime-envelope'
import {
  decodeRuntimeCallPayload,
  type RuntimeCallEventKind,
  type RuntimeCallJson,
  type RuntimeCallPayload,
} from '../../../../../packages/types/src/dev-runtime-call'
import type {
  RuntimeApprovalRequest,
  RuntimeQuestionAnswer,
  RuntimeQuestionRequest,
} from '../../../../../packages/types/src/dev-runtime-interactions'
import type { RoamEntry, RoamLive } from '../../../../../packages/types/src/roam/conversation'
import type { RoamRequest, RoamRequestReply } from '../../../../../packages/types/src/roam/inbox'
import type { RoamTurnEvent } from '../../../../../packages/types/src/roam/turns'

/** A whole message longer than this is left out, below the frame's 64 KiB with its envelope. */
const MESSAGE_BYTES = 48 * 1024
/** Characters of one piece of an answer that is being written: below the frame in any script. */
const PIECE = 8 * 1024
const OUTPUT = 8 * 1024
const PROMPT = 4096
/** How long access lasts when the person allows it: the shortest Roam takes, in hours. */
const ACCESS_HOURS = 1

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
/** A stable id in the Control Plane's form (`prefix_` and 26 of its letters). */
export function stableId(prefix: string, value: string): string {
  const letters = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
  const bytes = createHash('sha256').update(`${prefix}:${value}`).digest()
  return `${prefix}_${[...bytes.subarray(0, 26)].map((byte) => letters[byte % 32]).join('')}`
}

const short = (text: string, max: number) => {
  const whole = text.toWellFormed()
  return whole.length <= max ? whole : `${whole.slice(0, max - 1).toWellFormed()}…`
}
const said = (parts: readonly { type: string; text?: string }[]) =>
  parts.map((part) => (part.type === 'text' ? part.text : '')).join('')

/** How a request reads in the app, by Roam's own id. */
export const questionIdOf = (request: string) => `pi-question:${hash(request).slice(0, 32)}`
export const approvalIdOf = (request: string) => stableId('int', request)
/** What a decision is bound to: another request, or the same one changed, has another. */
export const digestOf = ({ request, type, detail, description, why }: RoamRequest) =>
  `sha256:${hash(JSON.stringify([request, type, detail, description, why]))}`

/** What an approval of it says to Roam, or nothing when it can't be approved from a conversation. */
export function approvalReply({ detail }: RoamRequest): RoamRequestReply | undefined {
  if (detail.kind === 'access') return { kind: 'access', hours: ACCESS_HOURS }
  if (detail.kind === 'make' && detail.exact) return { kind: 'make', name: detail.name }
  return undefined
}

export function questionOf(request: RoamRequest): RuntimeQuestionRequest | undefined {
  const { detail } = request
  if (detail.kind !== 'question') return undefined
  const requestId = questionIdOf(request.request)
  const asked = { id: 'answer', prompt: short(detail.question, PROMPT) || '?', required: true }
  const options = detail.choices
    .slice(0, 32)
    .map((label, index) => ({ id: `choice-${index + 1}`, label: short(label, 512) || '?' }))
  return {
    schemaVersion: 1,
    requestId,
    eligibility: { eligible: true, command: 'pi-durable.lead.question-answer' },
    questions: [
      options.length > 0
        ? { ...asked, kind: 'choice', multiple: false, options, allowText: true }
        : { ...asked, kind: 'text' },
    ],
  }
}

/** The words Roam gets for an answer; nothing when the person skipped it. */
export function wordsOf(
  { detail }: RoamRequest,
  answers: readonly RuntimeQuestionAnswer[]
): string | undefined {
  const [answer] = answers
  if (!answer || detail.kind !== 'question' || 'skipped' in answer) return undefined
  if ('text' in answer) return answer.text
  return answer.optionIds.map((id) => detail.choices[Number(id.slice(7)) - 1] ?? '').join(', ')
}

function approvalOf(request: RoamRequest): RuntimeApprovalRequest {
  const { detail, description, why, from, workspace, place } = request
  const where =
    workspace === from?.session ? 'this conversation' : `“${place}” and everything in it`
  // What Roam uses as it is on approval must be shown before it.
  const made =
    detail.kind === 'make'
      ? `${detail.name}: ${JSON.stringify(detail.suggested)}`
      : detail.kind === 'access'
        ? `It applies to ${where}, for ${ACCESS_HOURS} hour.`
        : ''
  const whole = [description, why, made].filter(Boolean).join('\n\n')
  // An approval of something the person can't see in full is not one.
  const answerable = approvalReply(request) !== undefined && whole.length <= PROMPT
  return {
    schemaVersion: 1,
    requestId: approvalIdOf(request.request),
    prompt: short(whole, PROMPT) || request.type,
    ...(answerable
      ? {
          eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
          effectDigest: digestOf(request),
        }
      : { eligibility: { eligible: false, reason: 'response_unavailable' } }),
  }
}

type Told = Readonly<{ kind: string; payload: unknown }>

const keyOf = ({ kind, payload }: Told) => {
  const { callId, requestId, messageId, phase } = payload as Record<string, unknown>
  const key = `${kind}:${String(callId ?? requestId ?? messageId ?? '')}`
  // A tool's phases are kinds of their own; a subagent's are not.
  return kind === 'subagent.observed' ? `${key}:${String(phase)}` : key
}

/** The calls that give a subagent work, which both name it. */
const GIVES_WORK = /^pi__subagents__tools__(?:spawn|send)$/

/** How long ADEA holds a call of its own tools before it answers "waiting", and the call is made
 * again (../pi-device/roam-machines). Roam gives a call up after 30 seconds. */
export const ROAM_CALL_HOLD_MS = 20_000
const HELD = /^mcp__Adea_computers__/

function tool(
  kind: RuntimeCallEventKind,
  callId: string,
  more: Readonly<{
    name: string
    parent?: string
    input?: unknown
    output?: string
    durationMs?: number
  }>
): readonly [RuntimeEventKind, unknown] {
  const { parent } = more
  const base: RuntimeCallPayload = {
    schemaVersion: 1,
    callId,
    ...(parent && parent !== callId ? { parentCallId: parent } : {}),
    phase: kind.slice('tool.'.length) as RuntimeCallPayload['phase'],
    permissionEligibility: 'unknown',
    name: short(more.name, 256) || 'tool',
    ...(more.durationMs === undefined
      ? {}
      : { durationMs: Math.max(0, Math.round(more.durationMs)) }),
  }
  const data = {
    ...(more.input === undefined
      ? {}
      : { input: { type: 'inline', value: more.input as RuntimeCallJson } }),
    ...(more.output ? { output: { type: 'inline', value: short(more.output, OUTPUT) } } : {}),
  }
  try {
    return [kind, decodeRuntimeCallPayload({ ...base, ...data }, kind)]
  } catch {
    // Too large or too deep to show: the call is told without it.
    return [kind, base]
  }
}

const asked = (request: RoamRequest): readonly [RuntimeEventKind, unknown] => {
  const question = questionOf(request)
  return question ? ['question.requested', question] : ['approval.requested', approvalOf(request)]
}

export type RoamTurnLog = ReturnType<typeof createRoamTurnLog>

/**
 * The events of one turn. `kept` are the ones told before a restart; `told` gets each new batch.
 * `outcome` reads what became of a request that is not open any more.
 */
export function createRoamTurnLog(
  options: Readonly<{
    dispatchId: string
    /** Whose events they are, when they are not a turn's. */
    runtimeSessionId?: string
    /** Whether what people said into it is told from its entries. */
    people?: boolean
    kept?: readonly RuntimeEvent[]
    told: (events: readonly RuntimeEvent[]) => void
    outcome: (request: string) => Promise<RoamRequest | undefined>
    now: () => Date
    /** How long new words wait for more before they are told. */
    gatherMs?: number
  }>
) {
  const { dispatchId } = options
  const events: RuntimeEvent[] = [...(options.kept ?? [])]
  const once = new Set(events.filter(({ kind }) => kind !== 'turn.assistant_delta').map(keyOf))
  /** The words told so far of each message, and in how many pieces. */
  const written = new Map<string, { text: string; pieces: number }>()
  for (const { kind, payload } of events)
    if (kind === 'turn.assistant_delta') wrote(payload as { messageId: string; text: string })
  /** Entries of the turn that are told already, by id, with the answers among them counted. */
  let last = 0
  let answers = 0
  /** The last answer ended at the model's length limit. */
  let cut = false
  let live: RoamLive | undefined
  let gathering: ReturnType<typeof setTimeout> | undefined
  const open = new Map<string, RoamRequest>()
  /** Some providers number their calls from the start in each answer, so its place names a call. */
  const calls = new Map<string, string>()
  /** Calls that answered "waiting": made again, they are the same call to the person. */
  const waited = new Map<string, string>()

  function wrote({ messageId, text }: { messageId: string; text: string }): void {
    const before = written.get(messageId) ?? { text: '', pieces: 0 }
    written.set(messageId, { text: before.text + text, pieces: before.pieces + 1 })
  }

  const eventOf = (kind: RuntimeEventKind, payload: unknown): RuntimeEvent => {
    const seq = events.length + 1
    const at = options.now().toISOString()
    const event = {
      schemaVersion: 1,
      eventId: `${dispatchId}:${seq}`,
      runtimeSessionId: options.runtimeSessionId ?? `pi-lead:${dispatchId}`,
      harnessRunId: dispatchId,
      generation: 1,
      seq: String(seq),
      occurredAt: at,
      receivedAt: at,
      source: 'native',
      sourceEventId: `${dispatchId}:${seq}`,
      confidence: 'authoritative',
      classification:
        kind.startsWith('tool.') || kind === 'subagent.observed'
          ? 'restricted_local'
          : 'workspace_private',
      kind,
      payload,
    } as RuntimeEvent
    events.push(event)
    return event
  }

  /** Says each of these once. */
  function tell(list: readonly (readonly [RuntimeEventKind, unknown])[]): void {
    const fresh: RuntimeEvent[] = []
    for (const [kind, payload] of list) {
      const key = keyOf({ kind, payload })
      if (once.has(key)) continue
      once.add(key)
      fresh.push(eventOf(kind, payload))
    }
    if (fresh.length > 0) options.told(fresh)
  }

  const messageId = (index: number) => `${dispatchId}:answer:${index}`

  function message(index: number, text: string): (readonly [RuntimeEventKind, unknown])[] {
    const whole = text.toWellFormed()
    if (!whole || Buffer.byteLength(JSON.stringify(whole)) > MESSAGE_BYTES) return []
    const payload = { messageId: messageId(index), text: whole, supersedes: 'deltas' }
    return [['turn.assistant_message', payload]]
  }

  function entry(row: RoamEntry): (readonly [RuntimeEventKind, unknown])[] {
    if (row.id <= last) return []
    last = row.id
    if (row.type === 'result') {
      const kind = row.failed ? 'tool.failed' : 'tool.completed'
      const callId = calls.get(row.call) ?? `call-${row.id}`
      return [...within(callId, kind), tool(kind, callId, { name: row.name, output: row.text })]
    }
    if (row.type === 'input' && options.people && row.author.kind === 'person')
      return [['turn.user_input', { text: short(row.text, PIECE), requestId: `entry-${row.id}` }]]
    if (row.type !== 'answer') return []
    const place = answers
    answers += 1
    cut = row.stop === 'length'
    const started = row.parts.flatMap((part, index) => {
      if (part.type !== 'call') return []
      const callId = `call-${place}.${index}`
      calls.set(part.call, callId)
      return [tool('tool.started', callId, { name: part.name, input: part.arguments })]
    })
    return [...message(place, said(row.parts)), ...started]
  }

  /** The calls below one that ended: Roam does not always tell the end of the last of them. */
  const within = (parent: string, kind: 'tool.completed' | 'tool.failed') =>
    events.flatMap(({ kind: told, payload }) => {
      const { callId, parentCallId, name = '' } = payload as RuntimeCallPayload
      const ends = ['tool.completed', 'tool.failed'].some((end) => once.has(`${end}:${callId}`))
      return told === 'tool.started' && parentCallId === parent && !ends
        ? [tool(kind, callId, { name, parent })]
        : []
    })

  /** Calls that a tool makes itself have no entry of their own. */
  const nested = ({ tools }: RoamLive) =>
    tools.flatMap((one) => {
      if (one.parent === undefined) return []
      const { name, arguments: input, output, durationMs } = one
      const parent = calls.get(one.parent) ?? `call-${answers}`
      const same = `${parent}:${name}:${JSON.stringify(input)}`
      const callId =
        calls.get(one.call) ?? waited.get(same) ?? `${parent}.${hash(one.call).slice(0, 16)}`
      calls.set(one.call, callId)
      // Roam does not tell what such a call answered, only how long it took.
      const waits = HELD.test(name) && (durationMs ?? 0) >= ROAM_CALL_HOLD_MS
      if (waits) waited.set(same, callId)
      else if (one.status === 'done') waited.delete(same)
      const started = tool('tool.started', callId, { name, parent, input })
      if (one.status !== 'done') return one.status === 'pending' ? [] : [started]
      if (waits) return [started]
      const kind = one.failed ? 'tool.failed' : 'tool.completed'
      const over = { name, parent, output: one.error ?? output }
      return [
        started,
        tool(kind, callId, durationMs === undefined ? over : { ...over, durationMs }),
      ]
    })

  /** Tells the words written since, when they go on from the ones told. */
  function flush(): void {
    clearTimeout(gathering)
    gathering = undefined
    if (!live) return
    tell(nested(live))
    const id = messageId(answers)
    const text = said(live.parts).toWellFormed()
    const before = written.get(id) ?? { text: '', pieces: 0 }
    if (!text.startsWith(before.text) || once.has(`turn.assistant_message:${id}`)) return
    const fresh: RuntimeEvent[] = []
    for (let from = before.text.length; from < text.length;) {
      let to = Math.min(from + PIECE, text.length)
      // A character of two halves stays whole.
      if (to < text.length && !text.slice(from, to).isWellFormed()) to -= 1
      const piece = {
        messageId: id,
        deltaIndex: written.get(id)?.pieces ?? 0,
        text: text.slice(from, to),
      }
      wrote(piece)
      fresh.push(eventOf('turn.assistant_delta', piece))
      from = to
    }
    if (fresh.length > 0) options.told(fresh)
  }

  function added(append: Extract<RoamTurnEvent, { type: 'progress' }>['append']): void {
    if (!live) return
    for (const more of append ?? []) {
      if ('part' in more) {
        const part = live.parts[more.part]
        if (part && part.type !== 'call') part.text += more.text
      } else {
        const one = live.tools.find(({ call }) => call === more.call)
        if (one) one.output += more.text
      }
    }
  }

  /** Whether the app was told that a request, by its name there, is not open any more. */
  const closed = (requestId: string) =>
    ['question.resolved', 'question.expired', 'approval.resolved', 'approval.expired'].some(
      (kind) => once.has(`${kind}:${requestId}`)
    )

  /** Says that a request is not open any more, and how it was answered where Roam knows. */
  function close(request: RoamRequest, answer?: readonly RuntimeQuestionAnswer[]): void {
    const question = request.detail.kind === 'question'
    const requestId = question ? questionIdOf(request.request) : approvalIdOf(request.request)
    const asks = events.find(
      ({ kind, payload }) =>
        kind.endsWith('.requested') && (payload as { requestId?: string }).requestId === requestId
    )
    open.delete(request.request)
    const area = question ? 'question' : 'approval'
    if (!asks || closed(requestId)) return
    const { outcome } = request
    const base = { schemaVersion: 1, requestId, requestEventId: asks.eventId }
    const words = answer ?? (outcome?.said ? [{ questionId: 'answer', text: outcome.said }] : [])
    if (question && (answer || outcome?.kind === 'resolved'))
      tell([['question.resolved', { ...base, decision: 'answered', answers: words }]])
    else if (!question && (outcome?.kind === 'resolved' || outcome?.kind === 'declined')) {
      const decision = outcome.kind === 'resolved' ? 'approved' : 'denied'
      tell([['approval.resolved', { ...base, decision }]])
    } else tell([[`${area}.expired`, { ...base, decision: 'expired' }]])
  }

  async function requests(now: readonly RoamRequest[]): Promise<void> {
    const gone = [...open.values()].filter(
      ({ request }) => !now.some((one) => one.request === request)
    )
    for (const request of now) open.set(request.request, request)
    tell(now.map(asked))
    for (const request of gone) close((await options.outcome(request.request)) ?? request)
  }

  /** Says that an approval ADEA itself asked for was decided, or is not open any more. */
  function decided(requestId: string, decision?: 'approved' | 'denied'): void {
    const asks = events.find(
      ({ kind, payload }) =>
        kind === 'approval.requested' && (payload as { requestId?: string }).requestId === requestId
    )
    if (!asks || closed(requestId)) return
    const base = { schemaVersion: 1, requestId, requestEventId: asks.eventId }
    tell([
      decision
        ? ['approval.resolved', { ...base, decision }]
        : ['approval.expired', { ...base, decision: 'expired' }],
    ])
  }

  return {
    /** Every event so far, in order. */
    all: (): readonly RuntimeEvent[] => events,
    cut: () => cut,
    /** The open requests of the turn, by Roam's id. */
    open: (): readonly RoamRequest[] => [...open.values()],
    close,
    closed,
    /** Asks the person for an approval of ADEA's own, below the call that needs it. */
    approve(request: RuntimeApprovalRequest): void {
      flush()
      tell([['approval.requested', request]])
    },
    decided,
    /** What the person said into the run while it worked. */
    follow(requestId: string, text: string): void {
      tell([['turn.user_input', { text: short(text, PIECE), requestId }]])
    },
    /** Says that a subagent began or ended a piece of work, below the call that gave it. */
    job({
      delegationId,
      name,
      state,
    }: Readonly<Record<'delegationId' | 'name' | 'state', string>>) {
      // The call is told before what came of it.
      flush()
      const ended = ['completed', 'failed', 'cancelled'].includes(state)
      const callId = `subagent:${delegationId}`
      const first = events.find(
        ({ kind, payload }) =>
          kind === 'subagent.observed' && (payload as RuntimeCallPayload).callId === callId
      )
      const given = events.findLast(({ kind, payload }) => {
        const { name: called = '', input } = payload as RuntimeCallPayload
        if (kind !== 'tool.started' || !GIVES_WORK.test(called) || input?.type !== 'inline')
          return false
        const { name: made, to } = (input.value ?? {}) as Record<string, unknown>
        return (made ?? to) === name
      })
      const parentCallId = first
        ? (first.payload as RuntimeCallPayload).parentCallId
        : (given?.payload as RuntimeCallPayload | undefined)?.callId
      const base = {
        schemaVersion: 1,
        callId,
        ...(parentCallId ? { parentCallId } : {}),
        permissionEligibility: 'unknown',
        name: short(name, 256) || 'subagent',
      }
      tell([
        ['subagent.observed', { ...base, phase: 'started' }],
        ...(ended ? [['subagent.observed', { ...base, phase: state }] as const] : []),
      ])
    },
    take(event: RoamTurnEvent): void {
      if (event.type === 'requests') void requests(event.requests).catch(() => {})
      if (event.type !== 'progress') return
      const { entries = [] } = event
      // The words of a message that is complete come with it.
      tell(entries.flatMap(entry))
      if (event.live) live = structuredClone(event.live)
      added(event.append)
      if (live && gathering === undefined) gathering = setTimeout(flush, options.gatherMs ?? 150)
    },
    /** The last events of the turn. `answer` is told here when no message was the same. */
    end(state: 'completed' | 'failed' | 'cancelled', answer?: string): void {
      clearTimeout(gathering)
      gathering = undefined
      live = undefined
      for (const request of open.values()) close(request)
      // One that a restart cut off has nobody left who waits for it.
      for (const { kind, payload } of events)
        if (kind === 'approval.requested') decided((payload as { requestId: string }).requestId)
      const whole = answer?.toWellFormed()
      const shown = events.some(
        ({ kind, payload }) =>
          kind === 'turn.assistant_message' && (payload as { text: string }).text === whole
      )
      tell([
        ...(whole && !shown ? message(answers, whole) : []),
        [`run.${state}` as RuntimeEventKind, {}],
      ])
    },
    /** Stops waiting for more words: another log takes over, or none. */
    stop(): void {
      clearTimeout(gathering)
      gathering = undefined
      live = undefined
    },
  }
}
