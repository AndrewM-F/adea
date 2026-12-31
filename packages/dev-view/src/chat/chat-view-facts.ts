// Event-derived facts the ChatView reads on every drawn frame: command chips, context
// figures, the queue version, the run-state cursor and the handoff activity strip. Each is
// a scan over the retained transcript when computed directly, so a streamed token used to
// walk the whole window several times even when only one delta was appended. This keeps
// the same per-fact semantics incrementally over a window that appends or slides, with a
// full rebuild for a reset or a history prepend.
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import {
  decodeRuntimeCommandsAvailablePayload,
  decodeRuntimeEvent,
  decodeRuntimeUsageObservedPayload,
} from '@adea-ai/types/dev-runtime-wire'

import type { ChatCommandSuggestion } from './model/available-commands'
import type { ChatUsageFigures, ChatUsageModel } from './model/usage'
import { windowChange } from './model/window-transition'

type UsageObservation = ReturnType<typeof decodeRuntimeUsageObservedPayload>

type CommandReport = Readonly<{
  event: RuntimeEvent
  generation: number
  suggestions: readonly ChatCommandSuggestion[]
}>

type UsageRecord = Readonly<{
  event: RuntimeEvent
  generation: number
  observation: UsageObservation
}>

type QueueRecord = Readonly<{
  event: RuntimeEvent
  runtimeSessionId: string
  generation: number
}>

type HandoffCountedKind =
  | 'approval.requested'
  | 'approval.resolved'
  | 'approval.expired'
  | 'file.observed'
  | 'subagent.observed'
  | 'capability.degraded'
  | 'capability.restored'

const HANDOFF_COUNTED_KINDS: ReadonlySet<string> = new Set<HandoffCountedKind>([
  'approval.requested',
  'approval.resolved',
  'approval.expired',
  'file.observed',
  'subagent.observed',
  'capability.degraded',
  'capability.restored',
])

const STREAMED_KINDS: ReadonlySet<string> = new Set(['turn.assistant_delta', 'tool.progress'])

const EMPTY_SUGGESTIONS: readonly ChatCommandSuggestion[] = []
const EMPTY_HANDOFF_EVENTS: readonly RuntimeEvent[] = []

/**
 * A compressed event list with the same handoff counts and last event as the real window.
 * `deriveHandoffInputFromConversation` reads only kinds, the last event and whether an
 * approval request is present, so the handoff derivation can walk a handful of entries
 * instead of the whole transcript.
 */
const handoffPlaceholders = new Map<string, RuntimeEvent>()
function handoffPlaceholder(kind: string): RuntimeEvent {
  let placeholder = handoffPlaceholders.get(kind)
  if (placeholder === undefined) {
    placeholder = {
      schemaVersion: 1,
      eventId: `handoff-${kind}`,
      runtimeSessionId: '',
      generation: 0,
      seq: '',
      occurredAt: '',
      receivedAt: '',
      source: 'host',
      sourceEventId: `handoff-${kind}`,
      confidence: 'authoritative',
      classification: 'workspace_metadata',
      kind: kind as RuntimeEvent['kind'],
      payload: null,
    }
    handoffPlaceholders.set(kind, placeholder)
  }
  return placeholder
}

const sameModel = (
  reported: Readonly<{ providerId: string; modelId: string }>,
  wanted: ChatUsageModel
): boolean =>
  reported.modelId === wanted.modelId &&
  (wanted.providerId === undefined || reported.providerId === wanted.providerId)

const sameUsageModel = (left: ChatUsageModel | undefined, right: ChatUsageModel | undefined) =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    left.modelId === right.modelId &&
    left.providerId === right.providerId)

function decodeCommandSuggestions(
  event: RuntimeEvent
): readonly ChatCommandSuggestion[] | undefined {
  try {
    decodeRuntimeEvent(event, { source: event.source })
    const commands = decodeRuntimeCommandsAvailablePayload(event.payload).commands
    return commands
      .filter((command) => command.takesInput !== true)
      .map((command) => ({
        text: `/${command.name}`,
        ...(command.description ? { description: command.description } : {}),
      }))
  } catch {
    return undefined
  }
}

function decodeUsageObservation(event: RuntimeEvent): UsageObservation | undefined {
  try {
    decodeRuntimeEvent(event, { source: event.source })
    return decodeRuntimeUsageObservedPayload(event.payload, event.generation)
  } catch {
    return undefined
  }
}

function figuresOf(observation: UsageObservation): ChatUsageFigures {
  return {
    model: {
      providerId: observation.model.providerId,
      modelId: observation.model.modelId,
    },
    ...(observation.context.used !== null ? { used: observation.context.used } : {}),
    ...(observation.context.total !== null ? { total: observation.context.total } : {}),
    ...(observation.breakdown !== undefined ? { breakdown: observation.breakdown } : {}),
    ...(observation.cost !== undefined
      ? { cost: { amount: observation.cost.amount, currency: observation.cost.currency } }
      : {}),
  }
}

export type ChatViewFacts = Readonly<{
  commandSuggestions: (
    events: readonly RuntimeEvent[],
    generation: number
  ) => readonly ChatCommandSuggestion[]
  usage: (
    events: readonly RuntimeEvent[],
    generation: number,
    model?: ChatUsageModel
  ) => ChatUsageFigures | undefined
  queueVersion: (
    events: readonly RuntimeEvent[],
    runtimeSessionId: string,
    generation: number
  ) => number | undefined
  runStateCursor: (events: readonly RuntimeEvent[]) => string | undefined
  handoffEvents: (events: readonly RuntimeEvent[]) => readonly RuntimeEvent[]
}>

export function createChatViewFacts(): ChatViewFacts {
  let currentEvents: readonly RuntimeEvent[] | undefined
  let lastEvent: RuntimeEvent | undefined
  let lastEventKind: string | undefined

  const commandReports: CommandReport[] = []
  let commandVersion = 0
  let suggestionGeneration: number | undefined
  let suggestionVersion = -1
  let suggestionResult: readonly ChatCommandSuggestion[] = EMPTY_SUGGESTIONS

  const usageRecords: UsageRecord[] = []
  let usageVersion = 0
  let usageCache:
    | Readonly<{
        version: number
        generation: number
        model: ChatUsageModel | undefined
        result: ChatUsageFigures | undefined
      }>
    | undefined

  const queueRecords: QueueRecord[] = []
  let queueVersion = 0
  let queueCache:
    | Readonly<{
        version: number
        runtimeSessionId: string
        generation: number
        result: number | undefined
      }>
    | undefined

  let newestNonStream: RuntimeEvent | undefined
  let cursorVersion = 0
  let cursorCacheVersion = -1
  let cursorResult: string | undefined

  const handoffCounts = new Map<string, number>()
  let handoffCountVersion = 0
  let handoffCache:
    | Readonly<{
        countVersion: number
        lastEvent: RuntimeEvent | undefined
        lastEventKind: string | undefined
        events: readonly RuntimeEvent[]
      }>
    | undefined

  const rememberAdded = (event: RuntimeEvent, kind: string) => {
    if (HANDOFF_COUNTED_KINDS.has(kind)) {
      handoffCounts.set(kind, (handoffCounts.get(kind) ?? 0) + 1)
      handoffCountVersion += 1
    }
    if (kind === 'commands.available') {
      const suggestions = decodeCommandSuggestions(event)
      if (suggestions !== undefined) {
        commandReports.push({
          event,
          generation: event.generation,
          suggestions,
        })
        commandVersion += 1
      }
    } else if (kind === 'usage.observed') {
      const observation = decodeUsageObservation(event)
      if (observation !== undefined) {
        usageRecords.push({ event, generation: event.generation, observation })
        usageVersion += 1
      }
    } else if (kind === 'queue.updated') {
      queueRecords.push({
        event,
        runtimeSessionId: event.runtimeSessionId,
        generation: event.generation,
      })
      queueVersion += 1
    }
    if (!STREAMED_KINDS.has(kind)) {
      newestNonStream = event
      cursorVersion += 1
    }
  }

  const rememberRemoved = (event: RuntimeEvent, kind: string) => {
    if (HANDOFF_COUNTED_KINDS.has(kind)) {
      const count = (handoffCounts.get(kind) ?? 0) - 1
      if (count > 0) handoffCounts.set(kind, count)
      else handoffCounts.delete(kind)
      handoffCountVersion += 1
    }
    if (commandReports[0]?.event === event) {
      commandReports.shift()
      commandVersion += 1
    }
    if (usageRecords[0]?.event === event) {
      usageRecords.shift()
      usageVersion += 1
    }
    if (queueRecords[0]?.event === event) {
      queueRecords.shift()
      queueVersion += 1
    }
  }

  const rebuild = (events: readonly RuntimeEvent[]) => {
    commandReports.length = 0
    usageRecords.length = 0
    queueRecords.length = 0
    handoffCounts.clear()
    newestNonStream = undefined
    lastEvent = undefined
    lastEventKind = undefined
    commandVersion += 1
    usageVersion += 1
    queueVersion += 1
    cursorVersion += 1
    handoffCountVersion += 1
    for (const event of events) {
      const kind = event.kind
      lastEvent = event
      lastEventKind = kind
      rememberAdded(event, kind)
    }
  }

  const sync = (events: readonly RuntimeEvent[]) => {
    if (events === currentEvents) return
    if (currentEvents === undefined) {
      rebuild(events)
      currentEvents = events
      return
    }
    const change = windowChange(currentEvents, events)
    currentEvents = events
    if (change.kind === 'none') return
    if (change.kind === 'reset' || change.kind === 'prepend') {
      rebuild(events)
      return
    }
    if (change.kind === 'slide') {
      for (const event of change.evicted) {
        const kind = event.kind
        if (newestNonStream === event) {
          newestNonStream = undefined
          cursorVersion += 1
        }
        rememberRemoved(event, kind)
      }
    }
    let lastAddedKind: string | undefined
    for (const event of change.added) {
      const kind = event.kind
      lastAddedKind = kind
      rememberAdded(event, kind)
    }
    if (change.added.length > 0) {
      lastEvent = change.added[change.added.length - 1]!
      lastEventKind = lastAddedKind
    }
  }

  const computeUsage = (
    generation: number,
    model: ChatUsageModel | undefined
  ): ChatUsageFigures | undefined => {
    const accepted: UsageObservation[] = []
    for (let index = usageRecords.length - 1; index >= 0; index -= 1) {
      const record = usageRecords[index]!
      if (record.generation === generation) accepted.push(record.observation)
    }
    let usage: UsageObservation | undefined
    if (model === undefined) {
      usage =
        accepted.length > 0 && accepted.every((entry) => sameModel(entry.model, accepted[0]!.model))
          ? accepted[0]
          : undefined
    } else {
      const matches = accepted.filter((entry) => sameModel(entry.model, model))
      usage =
        model.providerId === undefined &&
        new Set(matches.map((entry) => entry.model.providerId)).size > 1
          ? undefined
          : matches[0]
    }
    return usage === undefined ? undefined : figuresOf(usage)
  }

  return {
    commandSuggestions(events, generation) {
      sync(events)
      if (suggestionVersion === commandVersion && suggestionGeneration === generation)
        return suggestionResult
      let result = EMPTY_SUGGESTIONS
      for (let index = commandReports.length - 1; index >= 0; index -= 1) {
        const report = commandReports[index]!
        if (report.generation !== generation) continue
        result = report.suggestions
        break
      }
      suggestionGeneration = generation
      suggestionVersion = commandVersion
      suggestionResult = result
      return result
    },
    usage(events, generation, model) {
      sync(events)
      if (
        usageCache !== undefined &&
        usageCache.version === usageVersion &&
        usageCache.generation === generation &&
        sameUsageModel(usageCache.model, model)
      )
        return usageCache.result
      const result = computeUsage(generation, model)
      usageCache = { version: usageVersion, generation, model, result }
      return result
    },
    queueVersion(events, runtimeSessionId, generation) {
      sync(events)
      if (
        queueCache !== undefined &&
        queueCache.version === queueVersion &&
        queueCache.runtimeSessionId === runtimeSessionId &&
        queueCache.generation === generation
      )
        return queueCache.result
      let latest: number | undefined
      for (const record of queueRecords) {
        if (record.runtimeSessionId !== runtimeSessionId) continue
        if (record.generation !== generation) continue
        const version = (record.event.payload as { version?: unknown } | null)?.version
        if (typeof version === 'number' && (latest === undefined || version > latest))
          latest = version
      }
      queueCache = { version: queueVersion, runtimeSessionId, generation, result: latest }
      return latest
    },
    runStateCursor(events) {
      sync(events)
      if (cursorCacheVersion === cursorVersion) return cursorResult
      cursorCacheVersion = cursorVersion
      cursorResult =
        newestNonStream === undefined
          ? undefined
          : `${newestNonStream.generation}:${newestNonStream.seq}`
      return cursorResult
    },
    handoffEvents(events) {
      sync(events)
      if (
        handoffCache !== undefined &&
        handoffCache.countVersion === handoffCountVersion &&
        handoffCache.lastEvent === lastEvent &&
        handoffCache.lastEventKind === lastEventKind
      )
        return handoffCache.events
      if (lastEvent === undefined) {
        const empty = EMPTY_HANDOFF_EVENTS
        handoffCache = {
          countVersion: handoffCountVersion,
          lastEvent,
          lastEventKind,
          events: empty,
        }
        return empty
      }
      const result: RuntimeEvent[] = []
      const lastCounted = lastEventKind !== undefined && HANDOFF_COUNTED_KINDS.has(lastEventKind)
      for (const [kind, count] of handoffCounts) {
        const repeats = count - (lastCounted && kind === lastEventKind ? 1 : 0)
        for (let index = 0; index < repeats; index += 1) result.push(handoffPlaceholder(kind))
      }
      result.push(lastEvent)
      handoffCache = {
        countVersion: handoffCountVersion,
        lastEvent,
        lastEventKind,
        events: result,
      }
      return result
    },
  }
}

export type RunCreatedIndex = Readonly<{
  hasRunCreated: (events: readonly RuntimeEvent[], runtimeSessionId: string) => boolean
}>

/** Incremental `events.some(run.created for this session)` for the raw stream window. */
export function createRunCreatedIndex(): RunCreatedIndex {
  let currentEvents: readonly RuntimeEvent[] | undefined
  const counts = new Map<string, number>()
  let version = 0
  let cache: Readonly<{ version: number; runtimeSessionId: string; result: boolean }> | undefined

  const add = (event: RuntimeEvent, kind: string) => {
    if (kind !== 'run.created') return
    const runtimeSessionId = event.runtimeSessionId
    counts.set(runtimeSessionId, (counts.get(runtimeSessionId) ?? 0) + 1)
    version += 1
  }
  const remove = (event: RuntimeEvent, kind: string) => {
    if (kind !== 'run.created') return
    const runtimeSessionId = event.runtimeSessionId
    const next = (counts.get(runtimeSessionId) ?? 0) - 1
    if (next > 0) counts.set(runtimeSessionId, next)
    else counts.delete(runtimeSessionId)
    version += 1
  }
  const rebuild = (events: readonly RuntimeEvent[]) => {
    counts.clear()
    for (const event of events) add(event, event.kind)
    version += 1
  }

  return {
    hasRunCreated(events, runtimeSessionId) {
      if (events !== currentEvents) {
        if (currentEvents === undefined) rebuild(events)
        else {
          const change = windowChange(currentEvents, events)
          if (change.kind === 'reset' || change.kind === 'prepend') rebuild(events)
          else if (change.kind === 'append') {
            for (const event of change.added) add(event, event.kind)
          } else if (change.kind === 'slide') {
            for (const event of change.evicted) remove(event, event.kind)
            for (const event of change.added) add(event, event.kind)
          }
        }
        currentEvents = events
      }
      if (
        cache !== undefined &&
        cache.version === version &&
        cache.runtimeSessionId === runtimeSessionId
      )
        return cache.result
      const result = (counts.get(runtimeSessionId) ?? 0) > 0
      cache = { version, runtimeSessionId, result }
      return result
    },
  }
}
