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
  type SteerCommand,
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

/** One line for a correction in the transcript; the host's own state, in plain words. */
export function steerStateText(command: SteerCommand): string {
  switch (command.state) {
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
          return 'May not have arrived'
        default:
          return 'Not taken'
      }
  }
}

export type SteerOutcome =
  | Readonly<{ kind: 'sent'; command: SteerCommand }>
  | Readonly<{ kind: 'next_turn_offered'; command: SteerCommand }>
  | Readonly<{ kind: 'not_sent'; message: string }>

export type SteerControllerView = Readonly<{
  snapshot?: SteerSnapshot
  pending: boolean
}>

const RETRIES = 2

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
  let view: SteerControllerView = { pending: false }
  let disposed = false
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
    set({ ...view, snapshot })
  }
  const refresh = async (): Promise<SteerSnapshot | undefined> => {
    try {
      const snapshot = await input.port.read(input.identity)
      adopt(snapshot)
      return snapshot
    } catch {
      set({ pending: view.pending })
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
    /** Whether a held correction still waits for the host, so the surface reads again. */
    waiting: () => view.snapshot?.commands.some((command) => command.state === 'accepted') ?? false,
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
      set({ ...view, pending: true })
      const started = clock()
      let lastError: unknown
      try {
        for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
          try {
            const snapshot = await input.port.send(input.identity, request)
            recordSteerAck({ startMs: started, endMs: clock() })
            adopt(snapshot)
            const command = snapshot.commands.find((entry) => entry.commandId === commandId)
            if (!command) return { kind: 'not_sent', message: 'Steer was not recorded.' }
            if (command.nextTurnOffered) return { kind: 'next_turn_offered', command }
            if (command.state === 'failed' || command.state === 'superseded')
              return { kind: 'not_sent', message: steerStateText(command) }
            return { kind: 'sent', command }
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
      return {
        kind: 'not_sent',
        message: lastError instanceof Error ? lastError.message : 'Steer could not be sent.',
      }
    },
    dispose() {
      disposed = true
      listeners.clear()
    },
  }
}

export type SteerController = ReturnType<typeof createSteerController>
