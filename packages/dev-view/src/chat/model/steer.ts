// Consumer of the authorized `dev.session.steer` host operation (adea#451).
//
// The host decides and records; this module only reads what a steer would do, sends one
// correction at a time and shows what the host answered. What it may not do:
// - It never sends a steer the host did not offer: the mode sent is the mode the last read showed,
//   bound to the target (run, installation, profile, turn) that read named.
// - It never invents a command id for a retry. A resend after a lost reply carries the same id
//   and sequence, so the host replays its record instead of delivering twice.
// - It never moves a correction to another turn. When the turn ended first, it says so and offers
//   the next turn; sending it there is the person's own Send.
// - It types nothing into a terminal.
import type { Scope } from '@adea-ai/types/dev-runtime'
import {
  decodeSteerSnapshot,
  STEER_COMMANDS_RETAINED,
  type SteerCommand,
  type SteerRestoredOutcome,
  type SteerSnapshot,
} from '@adea-ai/types/dev-runtime-follow-ups'

import type { DevRuntimeService } from '../../platform'
import { buildConversationCommand, ChatRuntimeError, executeChatCommand } from './commands'
import { recordSteerAck } from './steer-latency'

export type SteerIdentity = Readonly<{ runtimeSessionId: string; generation: number }>

export type SteerPort = Readonly<{
  read(identity: SteerIdentity): Promise<SteerSnapshot>
  send(
    identity: SteerIdentity,
    input: Readonly<{
      commandId: string
      sequence: number
      mode: 'immediate' | 'next_turn'
      text: string
      target: NonNullable<SteerSnapshot['target']>
    }>
  ): Promise<SteerSnapshot>
}>

/** The host envelope key: printable ASCII, 1-128 characters. */
const envelopeKey = (commandId: string) =>
  `steer-${commandId}`.replace(/[^\x21-\x7e]/g, '-').slice(0, 128)

export function createSteerPort(
  service: DevRuntimeService,
  scope: Scope,
  options: Readonly<{ now?: () => Date; randomId?: () => string }> = {}
): SteerPort {
  const call = async (
    identity: SteerIdentity,
    body: Record<string, unknown>,
    idempotencyKey?: string
  ): Promise<SteerSnapshot> => {
    const command = buildConversationCommand({
      operation: 'dev.session.steer',
      scope,
      body: {
        runtimeSessionId: identity.runtimeSessionId,
        expectedGeneration: identity.generation,
        ...body,
      },
      resource: {
        kind: 'runtime_session',
        id: identity.runtimeSessionId,
        generation: identity.generation,
      },
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.randomId ? { randomId: options.randomId } : {}),
    })
    const snapshot = decodeSteerSnapshot(await executeChatCommand<unknown>(service, command))
    if (
      snapshot.runtimeSessionId !== identity.runtimeSessionId ||
      snapshot.generation !== identity.generation
    )
      throw new ChatRuntimeError({
        code: 'identity_mismatch',
        retryable: false,
        message: 'Steer answered for another session or generation.',
      })
    return snapshot
  }
  return {
    read: (identity) => call(identity, { action: 'read' }),
    send: (identity, input) =>
      call(identity, { action: 'send', ...input }, envelopeKey(input.commandId)),
  }
}

/** What the Steer control says before anything is sent. */
export function steerOfferText(snapshot: SteerSnapshot | undefined): string {
  const capability = snapshot?.capability
  if (!capability) return 'Steer is unavailable on this host.'
  if (capability.mode !== 'unsupported')
    return capability.mode === 'immediate'
      ? 'Steer: act on this now'
      : 'Steer: runs right after this turn'
  switch (capability.reason) {
    case 'adapter_unsupported':
      return "This agent can't take a correction mid-turn. Queue it instead."
    case 'awaiting_approval':
      return 'Answer the permission request first.'
    case 'turn_not_running':
      return 'Nothing is running. Send instead.'
    case 'not_connected':
      return 'The agent is not connected.'
    case 'archived':
      return 'This session is archived.'
    default:
      return 'Nothing is running to steer.'
  }
}

const UNKNOWN_TEXT = 'May not have arrived'

/** One line for a correction in the transcript; the host's own state, in plain words. */
export function steerStateText(command: SteerCommand | SteerRestoredOutcome): string {
  switch (command.state) {
    case 'lost':
      return 'Lost: the host restarted'
    case 'unknown':
      return UNKNOWN_TEXT
    case 'accepted':
      return command.mode === 'next_turn' ? 'Runs after this turn' : 'Steering'
    case 'delivered':
      return command.mode === 'next_turn' ? 'Sent as the next turn' : 'Steered'
    case 'superseded':
      return command.supersededBy === 'newer_steer'
        ? 'Replaced by a newer correction'
        : command.supersededBy === 'stopped'
          ? 'Dropped: stopped'
          : 'Dropped: the run ended'
    case 'failed':
      switch (command.failure) {
        case 'turn_ended':
          return 'The turn ended first'
        case 'turn_mismatch':
          return 'The agent moved to another turn'
        case 'target_changed':
          return 'The agent or profile changed'
        case 'ambiguous':
          return UNKNOWN_TEXT
        default:
          return 'Not taken'
      }
  }
}

export type SteerOutcome =
  | Readonly<{ kind: 'sent' }>
  | Readonly<{ kind: 'next_turn_offered'; text: string }>
  | Readonly<{ kind: 'not_sent'; message: string }>
  /** It may have reached the agent: never described as unsent, never sent again. */
  | Readonly<{ kind: 'unknown'; message: string }>

/** One correction as the thread draws it. The host keeps no text across a restart. */
export type SteerRow = Readonly<{
  commandId: string
  /** Absent when this window did not send it and the host no longer has the words. */
  text?: string
  state: SteerCommand['state'] | SteerRestoredOutcome['state']
  status: string
  nextTurnOffered: boolean
}>

export type SteerControllerView = Readonly<{
  snapshot?: SteerSnapshot
  rows: readonly SteerRow[]
  pending: boolean
}>

const RETRIES = 2

/**
 * What the thread draws: what the host took before a restart, then what it holds now. `sent` is
 * the text this window sent, by command id. Without it only an outcome that needs the person
 * (`lost`, `unknown`) is drawn, and not an earlier build's record, which says nothing of its own.
 */
function steerRows(
  snapshot: SteerSnapshot,
  sent: ReadonlyMap<string, string>,
  unanswered: ReadonlySet<string>
): SteerRow[] {
  const rows: SteerRow[] = []
  for (const outcome of snapshot.restored?.outcomes ?? []) {
    const text = sent.get(outcome.commandId)
    const needsPerson =
      outcome.mode !== undefined && (outcome.state === 'lost' || outcome.state === 'unknown')
    if (text === undefined && !needsPerson) continue
    rows.push({
      commandId: outcome.commandId,
      ...(text !== undefined ? { text } : {}),
      state: outcome.state,
      status: steerStateText(outcome),
      nextTurnOffered: text !== undefined && outcome.failure === 'turn_ended',
    })
  }
  for (const command of snapshot.commands)
    rows.push({
      commandId: command.commandId,
      text: command.text,
      state: command.state,
      status: steerStateText(command),
      nextTurnOffered: command.nextTurnOffered === true,
    })
  for (const commandId of unanswered)
    rows.push({
      commandId,
      text: sent.get(commandId)!,
      state: 'unknown',
      status: UNKNOWN_TEXT,
      nextTurnOffered: false,
    })
  return rows
}

/**
 * One controller per session generation. `sequence` starts past every command the host already
 * holds, so a second window on the same session never reuses one.
 */
export function createSteerController(input: {
  port: SteerPort
  identity: SteerIdentity
  randomId?: () => string
  now?: () => number
}) {
  const randomId = input.randomId ?? (() => crypto.randomUUID())
  const clock = input.now ?? (() => performance.now())
  let view: SteerControllerView = { rows: [], pending: false }
  let disposed = false
  /** Text this window sent, by command id, so a restarted host's outcomes keep their words. */
  const sent = new Map<string, string>()
  /** Sent, but no answer came: the host has not said yet whether it took them. */
  const unanswered = new Set<string>()
  /** A correction's outcome is still to come. Survives failed reads while the host restarts. */
  let awaiting = false
  let localSequence = 0
  const listeners = new Set<(next: SteerControllerView) => void>()
  const set = (next: SteerControllerView) => {
    if (disposed) return
    view = next
    for (const listener of listeners) listener(view)
  }
  const adopt = (snapshot: SteerSnapshot) => {
    for (const command of snapshot.commands)
      localSequence = Math.max(localSequence, command.sequence + 1)
    if (snapshot.restored)
      localSequence = Math.max(localSequence, snapshot.restored.highestSequence + 1)
    for (const { commandId } of [...snapshot.commands, ...(snapshot.restored?.outcomes ?? [])])
      unanswered.delete(commandId)
    awaiting = snapshot.commands.some((command) => command.state === 'accepted')
    set({ ...view, snapshot, rows: steerRows(snapshot, sent, unanswered) })
  }
  const refresh = async (): Promise<SteerSnapshot | undefined> => {
    try {
      const snapshot = await input.port.read(input.identity)
      adopt(snapshot)
      return snapshot
    } catch (error) {
      // The host answered that this session or generation is gone: nothing more will be told.
      if (error instanceof ChatRuntimeError && !error.retryable) awaiting = false
      set({ rows: view.rows, pending: view.pending })
      return undefined
    }
  }
  return {
    view: () => view,
    subscribe(listener: (next: SteerControllerView) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    refresh,
    /** Whether a correction still waits for the host's word, so the surface reads again. */
    waiting: () => awaiting,
    async send(text: string): Promise<SteerOutcome> {
      // What a steer would do is read fresh, so the mode sent is the one just shown.
      const shown = await refresh()
      const capability = shown?.capability
      if (!shown || !capability || capability.mode === 'unsupported' || !shown.target)
        return { kind: 'not_sent', message: steerOfferText(shown) }
      const commandId = randomId()
      const sequence = localSequence++
      const request = {
        commandId,
        sequence,
        mode: capability.mode,
        text,
        target: shown.target,
      } as const
      sent.set(commandId, text)
      while (sent.size > STEER_COMMANDS_RETAINED) {
        const oldest = sent.keys().next().value!
        sent.delete(oldest)
        unanswered.delete(oldest)
      }
      set({ ...view, pending: true })
      const started = clock()
      let lastError: unknown
      try {
        for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
          try {
            const snapshot = await input.port.send(input.identity, request)
            recordSteerAck({ startMs: started, endMs: clock() })
            adopt(snapshot)
            const row = view.rows.find((entry) => entry.commandId === commandId)
            // An older host replays a command from before its restart without its outcome.
            if (!row) return { kind: 'unknown', message: UNKNOWN_TEXT }
            if (row.nextTurnOffered) return { kind: 'next_turn_offered', text }
            if (row.status === UNKNOWN_TEXT) return { kind: 'unknown', message: row.status }
            if (row.state === 'accepted' || row.state === 'delivered') return { kind: 'sent' }
            return { kind: 'not_sent', message: row.status }
          } catch (error) {
            lastError = error
            // A lost reply (transport error, or a retryable refusal) is resent with the same id
            // and sequence: the host replays what it did, it never delivers twice.
            if (error instanceof ChatRuntimeError && !error.retryable) break
          }
        }
      } finally {
        set({ ...view, pending: false })
      }
      if (lastError instanceof ChatRuntimeError)
        return { kind: 'not_sent', message: lastError.message }
      // No answer at all: the host may have taken it. It is read again until the host says.
      unanswered.add(commandId)
      awaiting = true
      set({ ...view, rows: steerRows(view.snapshot ?? shown, sent, unanswered) })
      return { kind: 'unknown', message: UNKNOWN_TEXT }
    },
    dispose() {
      disposed = true
      listeners.clear()
    },
  }
}

export type SteerController = ReturnType<typeof createSteerController>
