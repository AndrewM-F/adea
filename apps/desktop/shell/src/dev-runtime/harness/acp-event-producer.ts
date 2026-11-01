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
// No production driver supplies updates yet (`AcpLaneDriver.subscribeUpdates` is optional), so
// this stays dormant until one does; scripted drivers exercise it in tests.
import { createHash } from 'node:crypto'

import type {
  RuntimeCallData,
  RuntimeCallEventKind,
  RuntimeCallPhase,
  RuntimeEvent,
  RuntimeSession,
} from '../../../../../../packages/types/src/dev-runtime'
import { decodeRuntimeCallPayload } from '../../../../../../packages/types/src/dev-runtime-call'
import type { SessionEventLog } from './events'

export type AcpToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed'

/** The subset of ACP `session/update` this producer reads. Anything else is `ignored`. */
export type AcpSessionUpdate = Readonly<
  | {
      sessionUpdate: 'tool_call'
      toolCallId: string
      title?: string
      status?: AcpToolStatus
      rawInput?: unknown
      rawOutput?: unknown
      /** Only when the harness names the parent call (an explicit root is `null`). */
      parentToolCallId?: string | null
      durationMs?: number
      occurredAt?: string
    }
  | {
      sessionUpdate: 'tool_call_update'
      toolCallId: string
      title?: string
      status?: AcpToolStatus
      rawInput?: unknown
      rawOutput?: unknown
      parentToolCallId?: string | null
      durationMs?: number
      occurredAt?: string
    }
  | { sessionUpdate: 'usage_update'; used: number; size: number; occurredAt?: string }
>

export type AcpProducerResult =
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Stable text for the identical-retry key, whatever order the harness listed keys in. */
function canonical(value: unknown): string {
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

export function createAcpEventProducer(input: {
  events: Pick<SessionEventLog, 'append'>
  session: Pick<RuntimeSession, 'id' | 'generation'>
  harnessRunId: string
  /** The run's model, from the host. Without it usage updates are ignored. */
  model?: Readonly<{ providerId: string; modelId: string }>
}): AcpEventProducer {
  const base = {
    runtimeSessionId: input.session.id,
    generation: input.session.generation,
    harnessRunId: input.harnessRunId,
    source: 'acp' as const,
    confidence: 'authoritative' as const,
  }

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
    occurredAt: string | undefined
  ): AcpProducerResult {
    try {
      const event = input.events.append({
        ...base,
        kind,
        classification,
        payload,
        sourceEventId,
        ...(occurredAt === undefined ? {} : { occurredAt }),
      })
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
    return append(
      mapping.kind,
      payload,
      `${toolCallId}:${mapping.phase}:${digest}`,
      // Tool input and output are user content, kept on the machine.
      'restricted_local',
      typeof update['occurredAt'] === 'string' ? update['occurredAt'] : undefined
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
        default:
          return {
            outcome: 'ignored',
            reason: `session update ${update['sessionUpdate']} has no runtime event here`,
          }
      }
    },
  })
}
