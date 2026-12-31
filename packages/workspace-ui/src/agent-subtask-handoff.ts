import type { RuntimeEvent } from '@adea-ai/types/dev-runtime-wire'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

type HandoffIndex = Readonly<{
  /** Child observations by delegation id, holding the last parent call each named. */
  parents: ReadonlyMap<string, string>
  /** The first inline objective carried by each tool call. */
  objectives: ReadonlyMap<string, string>
}>

type EventProjection = {
  observed?: string
  handoffs?: HandoffIndex
}

/**
 * One projection per events list, shared by every child of a turn and every
 * render of it until a new page replaces the list. The lists are immutable:
 * polling publishes a new array, while an unchanged render keeps the old one.
 */
const projections = new WeakMap<readonly RuntimeEvent[], EventProjection>()

function projectionOf(events: readonly RuntimeEvent[]): EventProjection {
  let projection = projections.get(events)
  if (!projection) {
    projection = {}
    projections.set(events, projection)
  }
  return projection
}

function handoffIndex(events: readonly RuntimeEvent[], projection: EventProjection): HandoffIndex {
  const known = projection.handoffs
  if (known) return known
  const parents = new Map<string, string>()
  const objectives = new Map<string, string>()
  let observed = 0
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!
    const kind = event.kind
    if (kind === 'subagent.observed') {
      observed += 1
      if (!isRecord(event.payload)) continue
      const { callId, parentCallId } = event.payload
      if (
        typeof callId !== 'string' ||
        !callId.startsWith('subagent:') ||
        typeof parentCallId !== 'string'
      )
        continue
      // Every matching observation names the call that gave its child work; the last one wins.
      parents.set(callId.slice('subagent:'.length), parentCallId)
      continue
    }
    if (!kind.startsWith('tool.')) continue
    if (!isRecord(event.payload)) continue
    const callId = event.payload.callId
    if (typeof callId !== 'string' || objectives.has(callId)) continue
    const input = event.payload.input
    if (!isRecord(input) || input.type !== 'inline') continue
    const value = input.value
    if (!isRecord(value)) continue
    const carried = value.objective
    const objective = carried !== undefined ? carried : (value.task ?? value.message)
    if (typeof objective !== 'string') continue
    const trimmed = objective.trim()
    if (trimmed) objectives.set(callId, trimmed)
  }
  const next: HandoffIndex = { parents, objectives }
  projection.handoffs = next
  // The same pass already counted every child observation the progress key reads.
  projection.observed ??= String(observed)
  return next
}

/**
 * What the lead asked one child job to do, read from the lead's own events: the lead's
 * `subagent.observed` call for the child (`subagent:<delegationId>`) names the call that gave it its
 * work, and that call's input carries the words: the objective of the Pi host's `delegate_child`,
 * the task of Pi Roam's `spawn` or the message of its `send`. Undefined until both have arrived, or
 * when the input was not sent inline.
 */
export function childHandoff(
  events: readonly RuntimeEvent[],
  delegationId: string
): string | undefined {
  const projection = projectionOf(events)
  const index = projection.handoffs ?? handoffIndex(events, projection)
  const parentCallId = index.parents.get(delegationId)
  return parentCallId ? index.objectives.get(parentCallId) : undefined
}

/**
 * How many child observations the lead's progress carries: each `subagent.observed` event is a
 * child the lead started or that ended. A change is a reason to read the turn's child jobs again.
 */
export function subagentProgress(events: readonly RuntimeEvent[]): string {
  const projection = projectionOf(events)
  if (projection.observed !== undefined) return projection.observed
  let observed = 0
  for (let index = 0; index < events.length; index += 1) {
    if (events[index]!.kind === 'subagent.observed') observed += 1
  }
  projection.observed = String(observed)
  return projection.observed
}
