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
import { createHash } from 'node:crypto'
import { isAbsolute, relative, sep } from 'node:path'

import type {
  DevError,
  DevErrorCode,
  HarnessPendingApproval,
  HarnessRunState,
  RuntimeEvent,
  RuntimeSession,
} from '../../../../../../packages/types/src/dev-runtime'
import { HARNESS_APPROVAL_ANSWER_COMMAND } from '../../../../../../packages/types/src/dev-runtime-interactions'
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
  effectDigest: string
  requestedAt: string
  timer: ReturnType<typeof setTimeout>
}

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
}>

export function createHarnessApprovals(input: {
  events: Pick<SessionEventLog, 'append' | 'events'>
  lane: Pick<AcpLane, 'answerPermission'>
  resolveSession: (runtimeSessionId: string) => RuntimeSession | undefined
  runState: (harnessRunId: string) => HarnessRunState | undefined
  /** Told when a run's held requests change, so the host can move the run's state. */
  onChanged?: (change: Readonly<{ harnessRunId: string; runtimeSessionId: string }>) => void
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

  function tellHarness(entry: Pending, decision: 'allow' | 'reject') {
    return input.lane.answerPermission({
      acpConnectionId: entry.acpConnectionId,
      expectedGeneration: entry.connectionGeneration,
      runtimeSessionId: entry.runtimeSessionId,
      requestId: entry.driverRequestId,
      decision,
    })
  }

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
    >
  ): void {
    try {
      input.events.append({
        runtimeSessionId: entry.runtimeSessionId,
        generation: entry.generation,
        harnessRunId: entry.harnessRunId,
        kind: 'approval.expired',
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
        sourceEventId: `host:harness-approval:${entry.requestId}:expired`,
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
    tellHarness(entry, 'reject')
    recordExpired(entry)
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
    const entry: Pending = {
      runtimeSessionId: params.session.id,
      generation: params.session.generation,
      harnessRunId: params.harnessRunId,
      acpConnectionId: connection.id,
      connectionGeneration: connection.generation,
      driverRequestId,
      requestId,
      requestEventId,
      prompt,
      effectDigest,
      requestedAt,
      timer: setTimeout(() => expire(entry), timeoutMs),
    }
    ;(entry.timer as { unref?: () => void }).unref?.()
    pending.set(key, entry)
    input.onChanged?.({ harnessRunId: params.harnessRunId, runtimeSessionId: params.session.id })
    return 'held'
  }

  function answer(params: Parameters<HarnessApprovals['answer']>[0]): void {
    const key = keyOf(params.harnessRunId, params.requestId)
    const entry = pending.get(key)
    if (!entry) {
      if (settled.has(key))
        refuse('already_completed', 'this approval was already answered or has expired')
      refuse('not_found', 'no harness approval is waiting by that id')
    }
    if (entry.runtimeSessionId !== params.runtimeSessionId)
      refuse('identity_mismatch', 'the approval belongs to another runtime session')
    const session = input.resolveSession(entry.runtimeSessionId)
    if (!session) {
      expire(entry)
      refuse('not_found', 'runtime session not found')
    }
    if (session.generation !== entry.generation) {
      expire(entry)
      refuse('stale_generation', 'the session moved on since this approval was asked')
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
    if (params.effectDigest !== entry.effectDigest)
      refuse('identity_mismatch', 'the answer does not name the request it answers')
    const told = tellHarness(entry, params.decision === 'approved' ? 'allow' : 'reject')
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

  return Object.freeze({
    open,
    answer,
    withdraw({ harnessRunId, connection, requestId }) {
      const entry = pending.get(
        keyOf(harnessRunId, canonicalRequestId(connection, String(requestId)))
      )
      if (entry) expire(entry)
    },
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
            event.kind.startsWith('approval.')
        )
      const payloadOf = (event: RuntimeEvent): Json =>
        isRecord(event.payload) ? event.payload : {}
      const closed = new Set(recorded.map((event) => payloadOf(event)['requestEventId']))
      for (const event of recorded) {
        const { requestId, eligibility } = payloadOf(event)
        if (
          event.kind !== 'approval.requested' ||
          typeof requestId !== 'string' ||
          !isRecord(eligibility) ||
          eligibility['command'] !== HARNESS_APPROVAL_ANSWER_COMMAND ||
          closed.has(event.eventId) ||
          pending.has(keyOf(harnessRunId, requestId))
        )
          continue
        recordExpired({
          runtimeSessionId: session.id,
          generation: session.generation,
          harnessRunId,
          requestId,
          requestEventId: event.eventId,
        })
      }
    },
    pendingFor(harnessRunId: string) {
      return [...pending.values()]
        .filter((entry) => entry.harnessRunId === harnessRunId)
        .slice(0, PENDING_LISTED_MAX)
        .map((entry) => ({
          requestId: entry.requestId,
          requestEventId: entry.requestEventId,
          generation: entry.generation,
          prompt: entry.prompt,
          effectDigest: entry.effectDigest,
          requestedAt: entry.requestedAt,
        }))
    },
  })
}
