// ACP structured-update producer (#1383 backlog; contracts #1387 and #1396-era usage).
//
// Maps the `session/update` notifications an ACP harness itself sent onto canonical runtime events
// (`tool.*`, `usage.observed`) in the session event log. It records only what the harness
// reported, as that harness's own claim (`source: 'acp'`):
// - a call's identity, phase, name, input and output come from the update; nothing is inferred
//   from terminal text, process exit, a label or a kind prefix;
// - permission eligibility is always `unknown`: an ACP update is not an approval fact;
// - a parent call is recorded only when the update names one; duration only when it reports one;
// - input or output that does not fit the bounded inline contract is left out, never truncated or
//   replaced by an invented reference;
// - usage is recorded only when the host supplied the run's model identity, because an ACP usage
//   update names no provider or model;
// - an update the harness sent that this mapping does not cover is reported as ignored, not turned
//   into some other event, and a malformed or conflicting one is refused with a reason.
// The assistant's own text is mapped the same way: `agent_message_chunk` updates become
// `turn.assistant_delta` events of one message, and the prompt's own response (`prompt_response`,
// carrying the harness's stop reason) closes that message with `turn.assistant_message` and
// `turn.result`. A chunk with no text, and reasoning chunks, produce nothing.
// `available_commands_update` becomes `commands.available`: the commands the harness says it
// accepts as `/<name>`, kept only when the name fits the bounded contract (a description that does
// not fit is left out, never truncated), at most the first 64, and only when the set changed.
// A `plan` update becomes `plan.observed`: the harness's plan as it sent it. ACP requires each
// update to carry the whole plan, so it is recorded as complete and replaces the earlier one (one
// plan per run). Each entry keeps its text and status; the plan's own status stays `unknown`
// because the harness reports none, and nothing is counted. An entry whose text does not fit, or
// a status ACP does not define, refuses the update rather than recording part of it.
// A tool call's `diff` content (ACP `{ type: 'diff', path, oldText?, newText }`) also becomes one
// `files.changed` set for that call: each path made relative to the session's worktree, `added`
// when the harness sent no old text and `modified` otherwise. Line counts are never computed. A
// path outside the worktree, or one the contract does not admit, is left out and the set is then
// marked incomplete; with no worktree root from the host, diffs record nothing.
import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, relative, sep } from 'node:path'

import type {
  RuntimeCallData,
  RuntimeCallEventKind,
  RuntimeCallPhase,
  RuntimeEvent,
  RuntimeSession,
} from '../../../../../../packages/types/src/dev-runtime'
import { decodeRuntimeCallPayload } from '../../../../../../packages/types/src/dev-runtime-call'
import {
  decodeRuntimeCommandsAvailablePayload,
  RUNTIME_COMMANDS_MAX,
  type RuntimeAvailableCommand,
} from '../../../../../../packages/types/src/dev-runtime-commands'
import {
  ATTRIBUTION_DIGEST_HEX,
  ATTRIBUTION_FILE_LINES_MAX,
  ATTRIBUTION_PAYLOAD_LINES_MAX,
  attributableAddedLines,
  decodeRuntimeActivityPayload,
  type RuntimeFileChange,
  type RuntimeWorkItem,
} from '../../../../../../packages/types/src/dev-runtime-activity'
import type { SessionEventLog } from './events'
import { isProviderFailure, redactProviderText } from './provider-failure'

type AcpToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed'

/*
 * The ACP `session/update` shapes read here: `tool_call` and `tool_call_update` ({ toolCallId,
 * title?, status?, rawInput?, rawOutput?, parentToolCallId?, durationMs?, occurredAt? }) and
 * `usage_update` ({ used, size, occurredAt? }). Updates arrive unparsed, so `observe` takes
 * `unknown` and validates; any other update is `ignored`.
 */

type AcpProducerResult =
  | Readonly<{ outcome: 'appended'; event: RuntimeEvent }>
  | Readonly<{ outcome: 'duplicate' }>
  | Readonly<{ outcome: 'ignored'; reason: string }>
  | Readonly<{ outcome: 'refused'; reason: string }>

export type AcpEventProducer = Readonly<{
  observe(update: unknown): AcpProducerResult
}>

type ToolMapping = Readonly<{ kind: RuntimeCallEventKind; phase: RuntimeCallPhase }>

/** Phase of a first `tool_call` notification. An absent status is the harness announcing the call. */
const TOOL_CALL_PHASES: Readonly<Record<AcpToolStatus, ToolMapping>> = {
  pending: { kind: 'tool.requested', phase: 'requested' },
  in_progress: { kind: 'tool.started', phase: 'started' },
  completed: { kind: 'tool.completed', phase: 'completed' },
  failed: { kind: 'tool.failed', phase: 'failed' },
}

/** An update never claims a start the harness did not announce; progress stays progress. */
const TOOL_UPDATE_PHASES: Readonly<Partial<Record<AcpToolStatus, ToolMapping>>> = {
  in_progress: { kind: 'tool.progress', phase: 'progress' },
  completed: { kind: 'tool.completed', phase: 'completed' },
  failed: { kind: 'tool.failed', phase: 'failed' },
}

const CALL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/

/** ACP plan entry statuses; anything else is not a status ACP defines. */
const PLAN_ENTRY_STATUS: Readonly<Record<string, RuntimeWorkItem['status']>> = {
  pending: 'pending',
  in_progress: 'in_progress',
  completed: 'completed',
}
const PLAN_ENTRIES_MAX = 128
const PLAN_ENTRY_TEXT_MAX = 512

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Stable text for the identical-retry key, whatever order the harness listed keys in. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined'
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(',')}}`
}

/** Bounded inline data, or nothing when it is absent or does not fit the contract. */
function inlineData(raw: unknown, probe: (data: RuntimeCallData) => boolean) {
  if (raw === undefined) return undefined
  const data: RuntimeCallData = { type: 'inline', value: raw as never }
  return probe(data) ? data : undefined
}

/**
 * The run's model as the launch itself named it, when that name is provider-qualified
 * (`<provider>/<model>`, as Pi and OpenCode spell a model). A bare model name names no provider,
 * so it gives none, and usage then stays unrecorded rather than credited to a guessed provider.
 */
export function providerQualifiedModel(
  launchModelId: string | undefined
): Readonly<{ providerId: string; modelId: string }> | undefined {
  if (launchModelId === undefined) return undefined
  const slash = launchModelId.indexOf('/')
  if (slash <= 0 || slash === launchModelId.length - 1) return undefined
  const providerId = launchModelId.slice(0, slash)
  const modelId = launchModelId.slice(slash + 1)
  if (/\s/.test(providerId) || modelId.trim() !== modelId) return undefined
  return { providerId, modelId }
}

export function createAcpEventProducer(input: {
  events: Pick<SessionEventLog, 'append'>
  session: Pick<RuntimeSession, 'id' | 'generation'>
  harnessRunId: string
  /** The run's model, from the host. Without it usage updates are ignored. */
  model?: Readonly<{ providerId: string; modelId: string }>
  /** The session's worktree root, from the host. Without it diff content records nothing. */
  worktreeRoot?: string
  /**
   * Who reported the updates: an ACP lane (`acp`, the default), or the harness's own session log
   * read by the host (`native`, native-transcript.ts), whose lines are mapped to the same shapes.
   */
  source?: 'acp' | 'native'
}): AcpEventProducer {
  const base = {
    runtimeSessionId: input.session.id,
    generation: input.session.generation,
    harnessRunId: input.harnessRunId,
    source: input.source ?? ('acp' as const),
    confidence: 'authoritative' as const,
  }

  // The assistant message being streamed: its identity, the next delta index and the text so far.
  let message: { id: string; next: number; text: string } | undefined
  let lastMessageId: string | undefined
  // Turns the harness ended with an error before any reply, numbered for their result identity.
  let failedTurns = 0

  const probe = (data: RuntimeCallData): boolean => {
    try {
      decodeRuntimeCallPayload(
        {
          schemaVersion: 1,
          callId: 'probe',
          phase: 'started',
          permissionEligibility: 'unknown',
          input: data,
        },
        'tool.started'
      )
      return true
    } catch {
      return false
    }
  }

  function append(
    kind: RuntimeEvent['kind'],
    payload: unknown,
    sourceEventId: string,
    classification: RuntimeEvent['classification'],
    occurredAt: string | undefined,
    // Structured activity is admitted only from the producer that owns its kind.
    ownedActivityKinds?: readonly ['plan.observed'] | readonly ['files.changed']
  ): AcpProducerResult {
    try {
      const event = input.events.append(
        {
          ...base,
          kind,
          classification,
          payload,
          sourceEventId,
          ...(occurredAt === undefined ? {} : { occurredAt }),
        },
        ownedActivityKinds ? { source: base.source, ownedActivityKinds } : undefined
      )
      return event ? { outcome: 'appended', event } : { outcome: 'duplicate' }
    } catch (error) {
      return {
        outcome: 'refused',
        reason: error instanceof Error ? error.message : 'event refused',
      }
    }
  }

  function tool(update: Record<string, unknown>, first: boolean): AcpProducerResult {
    const toolCallId = update['toolCallId']
    if (typeof toolCallId !== 'string' || !CALL_ID.test(toolCallId) || toolCallId.length > 256)
      return { outcome: 'refused', reason: 'tool call id is missing or not an opaque identifier' }
    const status = update['status']
    if (status !== undefined && typeof status !== 'string')
      return { outcome: 'refused', reason: 'tool call status is not a string' }
    const mapping = first
      ? TOOL_CALL_PHASES[(status ?? 'pending') as AcpToolStatus]
      : TOOL_UPDATE_PHASES[status as AcpToolStatus]
    if (!mapping)
      return {
        outcome: 'ignored',
        reason: `tool call status ${String(status)} has no runtime event`,
      }

    const parent = update['parentToolCallId']
    if (parent !== undefined && parent !== null && typeof parent !== 'string')
      return { outcome: 'refused', reason: 'parent tool call id is not a string' }
    const duration = update['durationMs']
    const title = update['title']
    const callInput = inlineData(update['rawInput'], probe)
    const callOutput = inlineData(update['rawOutput'], probe)
    const payload = {
      schemaVersion: 1 as const,
      callId: toolCallId,
      ...(parent === undefined ? {} : { parentCallId: parent }),
      phase: mapping.phase,
      permissionEligibility: 'unknown' as const,
      ...(typeof title === 'string' && title.length > 0 && title.length <= 256
        ? { name: title }
        : {}),
      ...(callInput ? { input: callInput } : {}),
      ...(callOutput ? { output: callOutput } : {}),
      ...(typeof duration === 'number' && Number.isFinite(duration) && duration >= 0
        ? { durationMs: duration }
        : {}),
    }
    const digest = createHash('sha256').update(canonical(payload)).digest('hex').slice(0, 24)
    const result = append(
      mapping.kind,
      payload,
      `${toolCallId}:${mapping.phase}:${digest}`,
      // Tool input and output are user content, kept on the machine.
      'restricted_local',
      typeof update['occurredAt'] === 'string' ? update['occurredAt'] : undefined
    )
    if (result.outcome !== 'refused') files(toolCallId, update['content'])
    return result
  }

  /** The worktree-relative path the contract admits, or nothing. */
  function worktreePath(raw: unknown): string | undefined {
    if (!input.worktreeRoot || typeof raw !== 'string' || !isAbsolute(raw)) return undefined
    const local = relative(input.worktreeRoot, raw).split(sep).join('/')
    if (!local || local.startsWith('../') || local === '..' || isAbsolute(local)) return undefined
    try {
      decodeRuntimeActivityPayload(
        { schemaVersion: 1, changeSetId: 'probe', files: [{ path: local, change: 'modified' }] },
        'files.changed'
      )
      return local
    } catch {
      return undefined
    }
  }

  /** One `files.changed` set for the diffs a tool call carried; nothing when it carried none. */
  function files(toolCallId: string, content: unknown): void {
    if (!Array.isArray(content) || !input.worktreeRoot) return
    const diffs = content.filter((block) => isRecord(block) && block['type'] === 'diff')
    if (diffs.length === 0) return
    const changeSetId = `acp-diff-${toolCallId}`
    if (changeSetId.length > 256) return
    const changed: RuntimeFileChange[] = []
    // Attribution evidence (#405): per path, the digests of the attributable lines the
    // call's own diffs introduced, bounded per file and per change set.
    const introduced = new Map<string, Set<string>>()
    let digestBudget = ATTRIBUTION_PAYLOAD_LINES_MAX
    let leftOut = false
    for (const diff of diffs as Record<string, unknown>[]) {
      const local = worktreePath(diff['path'])
      if (!local || changed.length >= 256) {
        leftOut = true
        continue
      }
      const change: RuntimeFileChange['change'] =
        typeof diff['oldText'] === 'string' ? 'modified' : 'added'
      const digests = introduced.get(local) ?? new Set<string>()
      const room = Math.min(digestBudget, ATTRIBUTION_FILE_LINES_MAX - digests.size)
      if (typeof diff['newText'] === 'string' && room > 0) {
        const lines = attributableAddedLines(
          typeof diff['oldText'] === 'string' ? diff['oldText'] : undefined,
          diff['newText'],
          room
        )
        for (const line of lines) {
          const digest = createHash('sha256')
            .update(line, 'utf8')
            .digest('hex')
            .slice(0, ATTRIBUTION_DIGEST_HEX)
          if (
            !digests.has(digest) &&
            digestBudget > 0 &&
            digests.size < ATTRIBUTION_FILE_LINES_MAX
          ) {
            digests.add(digest)
            digestBudget -= 1
          }
        }
        if (digests.size > 0) introduced.set(local, digests)
      }
      const prior = changed.findIndex((file) => file.path === local)
      // A path the call changed twice keeps one row; an addition stays an addition.
      if (prior >= 0) continue
      changed.push({ path: local, change })
    }
    for (const [index, file] of changed.entries()) {
      const digests = introduced.get(file.path)
      if (digests && digests.size > 0)
        changed[index] = { ...file, addedLineDigests: [...digests].join('') }
    }
    if (changed.length === 0 && !leftOut) return
    const payload = {
      schemaVersion: 1 as const,
      changeSetId,
      files: changed,
      ...(leftOut ? { complete: false } : {}),
    }
    const digest = createHash('sha256').update(canonical(payload)).digest('hex').slice(0, 24)
    append(
      'files.changed',
      payload,
      `${changeSetId}:${digest}`,
      // Paths in the person's worktree.
      'workspace_private',
      undefined,
      ['files.changed']
    )
  }

  const OPAQUE_MESSAGE_ID = /^[^\p{Cc}\s]{1,256}$/u
  const TEXT_MAX = 65_536

  function chunk(update: Record<string, unknown>): AcpProducerResult {
    const content = update['content']
    const text = isRecord(content) && content['type'] === 'text' ? content['text'] : undefined
    if (typeof text !== 'string' || text.length === 0)
      return { outcome: 'ignored', reason: 'message chunk carries no text' }
    const named = update['messageId']
    const id =
      typeof named === 'string' && OPAQUE_MESSAGE_ID.test(named)
        ? named
        : (message?.id ?? `acp-${randomUUID()}`)
    if (message && message.id !== id) finishMessage()
    if (!message) message = { id, next: 0, text: '' }
    if (message.text.length + text.length > TEXT_MAX)
      return { outcome: 'refused', reason: 'assistant message exceeds its bounded length' }
    const index = message.next
    message.next += 1
    message.text += text
    lastMessageId = message.id
    return append(
      'turn.assistant_delta',
      { messageId: message.id, deltaIndex: index, text },
      `${message.id}:delta:${index}`,
      'workspace_private',
      undefined
    )
  }

  /** Settles the open message with its complete text; nothing is written when none is open. */
  function finishMessage(): AcpProducerResult | undefined {
    if (!message) return undefined
    const done = message
    message = undefined
    return append(
      'turn.assistant_message',
      { messageId: done.id, text: done.text, supersedes: 'deltas' },
      `${done.id}:message`,
      'workspace_private',
      undefined
    )
  }

  function promptResponse(update: Record<string, unknown>): AcpProducerResult {
    const finished = finishMessage()
    const stop = update['stopReason']
    // A turn the harness ended with an error is a failed result, never a finished one, with
    // or without a reply before it (#255). Its own words say why, when it gave any.
    const failed = stop === 'error'
    if (!lastMessageId && !failed)
      return finished ?? { outcome: 'ignored', reason: 'the turn had no reply' }
    let messageId = lastMessageId
    lastMessageId = undefined
    if (messageId === undefined) {
      failedTurns += 1
      messageId = `acp-error-${input.harnessRunId ?? 'run'}-${failedTurns}`
    }
    const summary = failed
      ? harnessErrorText(update['errorMessage'])
      : typeof stop === 'string' && stop.length > 0 && stop.length <= 256
        ? stop
        : undefined
    // The failure's class, as the driver read it from the harness (#420); never guessed here.
    const failure = failed && isProviderFailure(update['failure']) ? update['failure'] : undefined
    return append(
      'turn.result',
      {
        messageId,
        ...(summary !== undefined ? { summary } : {}),
        ...(failed ? { isError: true } : {}),
        ...(failure !== undefined ? { failure } : {}),
      },
      `${messageId}:result`,
      'workspace_private',
      undefined
    )
  }

  function usage(update: Record<string, unknown>): AcpProducerResult {
    if (!input.model)
      return { outcome: 'ignored', reason: 'usage names no model and the host supplied none' }
    const { used, size } = update as { used: unknown; size: unknown }
    if (
      typeof used !== 'number' ||
      typeof size !== 'number' ||
      !Number.isSafeInteger(used) ||
      !Number.isSafeInteger(size)
    )
      return { outcome: 'refused', reason: 'usage figures are not integers' }
    const payload = {
      schemaVersion: 1 as const,
      model: { providerId: input.model.providerId, modelId: input.model.modelId },
      generation: input.session.generation,
      context: { used, total: size },
    }
    const digest = createHash('sha256').update(canonical(payload)).digest('hex').slice(0, 24)
    return append(
      'usage.observed',
      payload,
      `usage:${digest}`,
      'workspace_metadata',
      typeof update['occurredAt'] === 'string' ? update['occurredAt'] : undefined
    )
  }

  let lastCommands: string | undefined
  const fits = (command: RuntimeAvailableCommand): boolean => {
    try {
      decodeRuntimeCommandsAvailablePayload({ schemaVersion: 1, commands: [command] })
      return true
    } catch {
      return false
    }
  }
  function commands(update: Record<string, unknown>): AcpProducerResult {
    const advertised = update['availableCommands']
    if (!Array.isArray(advertised))
      return { outcome: 'refused', reason: 'available commands update has no command list' }
    const kept: RuntimeAvailableCommand[] = []
    const seen = new Set<string>()
    for (const entry of advertised) {
      if (kept.length >= RUNTIME_COMMANDS_MAX) break
      if (!isRecord(entry) || typeof entry['name'] !== 'string') continue
      const name = entry['name'].startsWith('/') ? entry['name'].slice(1) : entry['name']
      if (seen.has(name)) continue
      // The name is what a chip sends, so a name that does not fit drops the command; a
      // description that does not fit is only left out, never truncated.
      const bare: RuntimeAvailableCommand = {
        name,
        ...(isRecord(entry['input']) ? { takesInput: true as const } : {}),
      }
      if (!fits(bare)) continue
      const description =
        typeof entry['description'] === 'string' ? entry['description'].trim() : ''
      const full = description ? { ...bare, description } : bare
      seen.add(name)
      kept.push(fits(full) ? full : bare)
    }
    const payload = { schemaVersion: 1 as const, commands: kept }
    const digest = createHash('sha256').update(canonical(payload)).digest('hex')
    if (digest === lastCommands) return { outcome: 'duplicate' }
    const result = append(
      'commands.available',
      payload,
      `commands:${randomUUID()}`,
      'workspace_metadata',
      undefined
    )
    if (result.outcome === 'appended') lastCommands = digest
    return result
  }

  let lastPlan: string | undefined
  function plan(update: Record<string, unknown>): AcpProducerResult {
    const entries = update['entries']
    if (!Array.isArray(entries) || entries.length > PLAN_ENTRIES_MAX)
      return { outcome: 'refused', reason: 'plan update has no bounded entry list' }
    const items: RuntimeWorkItem[] = []
    for (const [index, entry] of entries.entries()) {
      if (!isRecord(entry)) return { outcome: 'refused', reason: 'plan entry is not an object' }
      const text = typeof entry['content'] === 'string' ? entry['content'].trim() : ''
      if (text.length === 0 || text.length > PLAN_ENTRY_TEXT_MAX)
        return { outcome: 'refused', reason: 'plan entry text is missing or does not fit' }
      const status =
        typeof entry['status'] === 'string' ? PLAN_ENTRY_STATUS[entry['status']] : undefined
      if (!status) return { outcome: 'refused', reason: 'plan entry status is not an ACP status' }
      items.push({ id: `entry-${index + 1}`, title: text, status })
    }
    const payload = {
      schemaVersion: 1 as const,
      planId: `acp-plan-${input.harnessRunId}`.slice(0, 256),
      status: 'unknown' as const,
      items,
      complete: true,
    }
    const digest = createHash('sha256').update(canonical(payload)).digest('hex')
    if (digest === lastPlan) return { outcome: 'duplicate' }
    const result = append(
      'plan.observed',
      payload,
      `plan:${randomUUID()}`,
      // The plan's text is the harness's account of the person's work.
      'workspace_private',
      undefined,
      ['plan.observed']
    )
    if (result.outcome === 'appended') lastPlan = digest
    return result
  }

  return Object.freeze({
    observe(update: unknown): AcpProducerResult {
      if (!isRecord(update) || typeof update['sessionUpdate'] !== 'string')
        return { outcome: 'refused', reason: 'update is not an ACP session update' }
      switch (update['sessionUpdate']) {
        case 'tool_call':
          return tool(update, true)
        case 'tool_call_update':
          return tool(update, false)
        case 'usage_update':
          return usage(update)
        case 'agent_message_chunk':
          return chunk(update)
        case 'prompt_response':
          return promptResponse(update)
        case 'available_commands_update':
          return commands(update)
        case 'plan':
          return plan(update)
        default:
          return {
            outcome: 'ignored',
            reason: `session update ${update['sessionUpdate']} has no runtime event here`,
          }
      }
    },
  })
}

const HARNESS_ERROR_FALLBACK = 'The harness ended this turn with an error.'

/**
 * The harness's own error text for a failed turn, bounded and single-line; a fallback without one.
 * The result is well-formed UTF-16: the run-event decoder rejects unpaired surrogates, so a lone
 * surrogate from the harness is replaced and the cut never splits a surrogate pair.
 */
function harnessErrorText(value: unknown): string {
  if (typeof value !== 'string') return HARNESS_ERROR_FALLBACK
  // Provider text can carry a key, a token or a signed URL; those never reach the log (#420).
  const text = redactProviderText(value)
    .replace(/[\p{Cc}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (text.length === 0) return HARNESS_ERROR_FALLBACK
  if (text.length <= 1024) return text
  // Back off one code unit when the cut would leave the high half of a pair.
  const high = text.charCodeAt(1022)
  const cut = high >= 0xd800 && high <= 0xdbff ? 1022 : 1023
  return `${text.slice(0, cut)}…`
}
