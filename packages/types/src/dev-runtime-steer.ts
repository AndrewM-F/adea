// `dev.session.steer` (adea#451): a correction for the turn a coding agent is working on, without
// restarting its task. One host operation under the existing `dev.session.manage` capability and a
// `runtime_session` resource binding, next to the follow-up queue (#1393), which it never drains.
//
// - The host says what a steer would do before anything is sent (`read` → `capability`): `immediate`
//   (the harness takes it inside the running turn), `next_turn` (the host holds it and hands it to
//   the same run at that turn's end, once), or `unsupported` with a reason. A typed TUI is never
//   steered with keystrokes: a harness with no structured steer reports `unsupported`.
// - A `send` names the immutable target it was drawn against: run, installation, agent profile
//   (and provider account profile) and turn. A different live target refuses it; it is never applied
//   to another run or turn. When that turn already ended, the command fails `turn_ended` and the
//   person is offered the next turn explicitly.
// - The client command id is stable across retries: a resend after a reconnect replays the host's
//   record of that command and never delivers it twice. `sequence` orders one client's commands:
//   an older one that arrives after a newer one was taken is `superseded`, not delivered late.
// - A steer carries text only. It never names a model, profile, mode or permission, so it cannot
//   switch the profile or loosen what the run is allowed to do.
import {
  exactKeys,
  fail,
  integerValue,
  literal,
  record,
  stringValue,
} from './dev-runtime-validation-internal'
import { assertWellFormedUnicode } from './dev-runtime-unicode'

/** Bytes of one correction, as for a queued follow-up. */
export const STEER_TEXT_MAX_BYTES = 16_384
/** Commands kept per session generation, newest last; older settled ones drop first. */
export const STEER_COMMANDS_RETAINED = 32

export type SteerMode = 'immediate' | 'next_turn'
export type SteerUnsupportedReason =
  /** No live run is the session's own (none launched, or it ended). */
  | 'no_active_run'
  /** The run is not working on a turn now: send a message instead. */
  | 'turn_not_running'
  /** The run waits on a permission answer; answer it first. */
  | 'awaiting_approval'
  /** The harness has no structured way to take a correction (no keystroke fallback). */
  | 'adapter_unsupported'
  /** The harness's structured connection is not up. */
  | 'not_connected'
  | 'archived'

export type SteerCapability =
  | Readonly<{ mode: SteerMode; adapter: string }>
  | Readonly<{ mode: 'unsupported'; adapter?: string; reason: SteerUnsupportedReason }>

/** What a steer is bound to. Every field must still match the live run when it is delivered. */
export type SteerTarget = Readonly<{
  harnessRunId: string
  harnessInstallationId: string
  agentProfileId: string
  agentProfileVersion: number
  /** The isolated provider account the run was launched under, when there is one. */
  providerProfileId?: string
  turnId: string
}>

export type SteerCommandState = 'accepted' | 'delivered' | 'superseded' | 'failed'
export type SteerFailure =
  /** The turn ended before the correction reached it. Offered as the next turn instead. */
  | 'turn_ended'
  /** The harness is on another turn than the one the person saw. */
  | 'turn_mismatch'
  /** The run, installation or profile is not the one the command names. */
  | 'target_changed'
  /** The harness refused it; nothing was taken. */
  | 'refused'
  /** The hand-off may or may not have happened. Never retried. */
  | 'ambiguous'
export type SteerSupersededBy = 'newer_steer' | 'stopped' | 'run_ended'

export type SteerCommand = Readonly<{
  commandId: string
  sequence: number
  mode: SteerMode
  harnessRunId: string
  turnId: string
  text: string
  bytes: number
  state: SteerCommandState
  failure?: SteerFailure
  supersededBy?: SteerSupersededBy
  /** `turn_ended`: the person may send it as the next turn. Never done without them. */
  nextTurnOffered?: true
}>

type SteerRestoredState =
  | 'delivered'
  | 'superseded'
  | 'failed'
  /** Held for the turn's end when the host stopped: never handed over, and never will be. */
  | 'lost'
  /** The host stopped during the hand-off, or kept no outcome: it may have arrived. */
  | 'unknown'

/**
 * What the host still knows about a command it took before it restarted. The text is never stored,
 * so it is not here; an id kept by an earlier build has no outcome and reads `unknown`.
 */
export type SteerRestoredOutcome = Readonly<{
  commandId: string
  state: SteerRestoredState
  mode?: SteerMode
  failure?: Exclude<SteerFailure, 'ambiguous'>
  supersededBy?: SteerSupersededBy
}>

export type SteerRequest = Readonly<{ runtimeSessionId: string; expectedGeneration: number }> &
  (
    | Readonly<{ action: 'read' }>
    | Readonly<{
        action: 'send'
        commandId: string
        sequence: number
        mode: SteerMode
        text: string
        target: SteerTarget
      }>
  )

export type SteerSnapshot = Readonly<{
  schemaVersion: 1
  runtimeSessionId: string
  generation: number
  capability: SteerCapability
  /** The live target a send would be bound to, while a turn is running. */
  target?: SteerTarget
  commands: readonly SteerCommand[]
  /** Only after a host restart (older hosts never send it): what was taken before it. */
  restored?: Readonly<{
    /** A send must go past this to be taken. */
    highestSequence: number
    outcomes: readonly SteerRestoredOutcome[]
  }>
}>

const MODES = ['immediate', 'next_turn'] as const
const REASONS = [
  'no_active_run',
  'turn_not_running',
  'awaiting_approval',
  'adapter_unsupported',
  'not_connected',
  'archived',
] as const
const STATES = ['accepted', 'delivered', 'superseded', 'failed'] as const
const FAILURES = ['turn_ended', 'turn_mismatch', 'target_changed', 'refused', 'ambiguous'] as const
const RESTORED_STATES = ['delivered', 'superseded', 'failed', 'lost', 'unknown'] as const
const RESTORED_FAILURES = ['turn_ended', 'turn_mismatch', 'target_changed', 'refused'] as const
const SUPERSEDED = ['newer_steer', 'stopped', 'run_ended'] as const

function identifier(value: unknown, path: string, max = 256): string {
  const text = stringValue(value, path, 1, max)
  assertWellFormedUnicode(text, path)
  if (text.trim() !== text || Array.from(text).some((char) => char.charCodeAt(0) < 32))
    fail(path, 'invalid identifier')
  return text
}

/** The UTF-8 size of a correction, after refusing an empty, oversized or control-laden one. */
export function steerTextBytes(value: unknown, path = 'steer.text'): number {
  const text = stringValue(value, path, 1, STEER_TEXT_MAX_BYTES)
  assertWellFormedUnicode(text, path)
  if (text.trim().length === 0) fail(path, 'expected nonblank text')
  const bytes = new TextEncoder().encode(text).byteLength
  if (
    bytes > STEER_TEXT_MAX_BYTES ||
    Array.from(text).some((char) => {
      const code = char.charCodeAt(0)
      return code < 32 && code !== 9 && code !== 10 && code !== 13
    })
  )
    fail(path, 'invalid or oversized text')
  return bytes
}

function decodeTarget(value: unknown, path: string): SteerTarget {
  const item = record(value, path)
  exactKeys(
    item,
    ['harnessRunId', 'harnessInstallationId', 'agentProfileId', 'agentProfileVersion', 'turnId'],
    ['providerProfileId'],
    path
  )
  identifier(item.harnessRunId, `${path}.harnessRunId`)
  identifier(item.harnessInstallationId, `${path}.harnessInstallationId`)
  identifier(item.agentProfileId, `${path}.agentProfileId`)
  integerValue(item.agentProfileVersion, `${path}.agentProfileVersion`, 0)
  if (item.providerProfileId !== undefined)
    identifier(item.providerProfileId, `${path}.providerProfileId`)
  identifier(item.turnId, `${path}.turnId`)
  return item as SteerTarget
}

function decodeCapability(value: unknown, path: string): SteerCapability {
  const item = record(value, path)
  literal(item.mode, [...MODES, 'unsupported'], `${path}.mode`)
  if (item.mode === 'unsupported') {
    exactKeys(item, ['mode', 'reason'], ['adapter'], path)
    literal(item.reason, REASONS, `${path}.reason`)
  } else exactKeys(item, ['mode', 'adapter'], [], path)
  if (item.adapter !== undefined) identifier(item.adapter, `${path}.adapter`, 64)
  return item as SteerCapability
}

/** Strict request decoder, applied by the host before authorization, locking or any effect. */
export function decodeSteerRequest(value: unknown): SteerRequest {
  const item = record(value, 'steer')
  literal(item.action, ['read', 'send'], 'steer.action')
  exactKeys(
    item,
    [
      'runtimeSessionId',
      'expectedGeneration',
      'action',
      ...(item.action === 'send' ? ['commandId', 'sequence', 'mode', 'text', 'target'] : []),
    ],
    [],
    'steer'
  )
  identifier(item.runtimeSessionId, 'steer.runtimeSessionId')
  integerValue(item.expectedGeneration, 'steer.expectedGeneration', 0)
  if (item.action === 'send') {
    identifier(item.commandId, 'steer.commandId', 128)
    integerValue(item.sequence, 'steer.sequence', 0)
    literal(item.mode, MODES, 'steer.mode')
    steerTextBytes(item.text)
    decodeTarget(item.target, 'steer.target')
  }
  return structuredClone(value) as SteerRequest
}

/** Strict decoder of one stored outcome, shared by the host's store and the client's reply. */
export function decodeSteerRestoredOutcome(value: unknown, path: string): SteerRestoredOutcome {
  const item = record(value, path)
  exactKeys(item, ['commandId', 'state'], ['mode', 'failure', 'supersededBy'], path)
  identifier(item.commandId, `${path}.commandId`, 128)
  literal(item.state, RESTORED_STATES, `${path}.state`)
  if (item.mode !== undefined) literal(item.mode, MODES, `${path}.mode`)
  if ((item.state === 'failed') !== (item.failure !== undefined))
    fail(`${path}.failure`, 'present exactly when failed')
  if (item.failure !== undefined) literal(item.failure, RESTORED_FAILURES, `${path}.failure`)
  if ((item.state === 'superseded') !== (item.supersededBy !== undefined))
    fail(`${path}.supersededBy`, 'present exactly when superseded')
  if (item.supersededBy !== undefined)
    literal(item.supersededBy, SUPERSEDED, `${path}.supersededBy`)
  return item as SteerRestoredOutcome
}

/** Strict reply decoder: what a client draws comes only from a snapshot this accepts. */
export function decodeSteerSnapshot(value: unknown): SteerSnapshot {
  const item = record(value, 'steer')
  exactKeys(
    item,
    ['schemaVersion', 'runtimeSessionId', 'generation', 'capability', 'commands'],
    ['target', 'restored'],
    'steer'
  )
  if (item.schemaVersion !== 1) fail('steer.schemaVersion', 'expected 1')
  identifier(item.runtimeSessionId, 'steer.runtimeSessionId')
  integerValue(item.generation, 'steer.generation', 0)
  decodeCapability(item.capability, 'steer.capability')
  if (item.target !== undefined) decodeTarget(item.target, 'steer.target')
  if (!Array.isArray(item.commands) || item.commands.length > STEER_COMMANDS_RETAINED)
    fail('steer.commands', 'expected bounded array')
  const ids = new Set<string>()
  for (const entry of item.commands) {
    const command = record(entry, 'steer.commands[]')
    exactKeys(
      command,
      ['commandId', 'sequence', 'mode', 'harnessRunId', 'turnId', 'text', 'bytes', 'state'],
      ['failure', 'supersededBy', 'nextTurnOffered'],
      'steer.commands[]'
    )
    const id = identifier(command.commandId, 'steer.commands[].commandId', 128)
    if (ids.has(id)) fail('steer.commands', 'duplicate commandId')
    ids.add(id)
    integerValue(command.sequence, 'steer.commands[].sequence', 0)
    literal(command.mode, MODES, 'steer.commands[].mode')
    identifier(command.harnessRunId, 'steer.commands[].harnessRunId')
    identifier(command.turnId, 'steer.commands[].turnId')
    if (steerTextBytes(command.text, 'steer.commands[].text') !== command.bytes)
      fail('steer.commands[].bytes', 'does not match UTF-8 text')
    literal(command.state, STATES, 'steer.commands[].state')
    if ((command.state === 'failed') !== (command.failure !== undefined))
      fail('steer.commands[].failure', 'present exactly when failed')
    if (command.failure !== undefined)
      literal(command.failure, FAILURES, 'steer.commands[].failure')
    if ((command.state === 'superseded') !== (command.supersededBy !== undefined))
      fail('steer.commands[].supersededBy', 'present exactly when superseded')
    if (command.supersededBy !== undefined)
      literal(command.supersededBy, SUPERSEDED, 'steer.commands[].supersededBy')
    if (command.nextTurnOffered !== undefined) {
      if (command.nextTurnOffered !== true || command.failure !== 'turn_ended')
        fail('steer.commands[].nextTurnOffered', 'only a turn_ended failure offers the next turn')
    }
  }
  if (item.restored !== undefined) {
    const restored = record(item.restored, 'steer.restored')
    exactKeys(restored, ['highestSequence', 'outcomes'], [], 'steer.restored')
    integerValue(restored.highestSequence, 'steer.restored.highestSequence', -1)
    if (!Array.isArray(restored.outcomes) || restored.outcomes.length > STEER_COMMANDS_RETAINED)
      fail('steer.restored.outcomes', 'expected bounded array')
    for (const entry of restored.outcomes) {
      const { commandId } = decodeSteerRestoredOutcome(entry, 'steer.restored.outcomes[]')
      if (ids.has(commandId)) fail('steer.restored.outcomes', 'duplicate commandId')
      ids.add(commandId)
    }
  }
  const snapshot = structuredClone(value) as SteerSnapshot
  snapshot.commands.forEach((command) => Object.freeze(command))
  Object.freeze(snapshot.commands)
  Object.freeze(snapshot.capability)
  if (snapshot.target) Object.freeze(snapshot.target)
  if (snapshot.restored) {
    snapshot.restored.outcomes.forEach((outcome) => Object.freeze(outcome))
    Object.freeze(snapshot.restored.outcomes)
    Object.freeze(snapshot.restored)
  }
  return Object.freeze(snapshot)
}
