// Pure projections for an Agent's memory view: reuse unchanged entries and the whole view when a
// read answers with fresh but equal objects, and find one fact without copying both lists.
import type { ApiAgentMemoryEntry } from '@adea-ai/api-client'

export type AgentMemoryEntriesView = Readonly<{
  memory: readonly ApiAgentMemoryEntry[]
  proposals: readonly ApiAgentMemoryEntry[]
}>

function sameSource(
  left: ApiAgentMemoryEntry['source'],
  right: ApiAgentMemoryEntry['source']
): boolean {
  return (
    left === right ||
    (left !== undefined &&
      right !== undefined &&
      left.kind === right.kind &&
      left.available === right.available &&
      left.channelId === right.channelId &&
      left.messageId === right.messageId &&
      left.taskId === right.taskId &&
      left.title === right.title)
  )
}

/** Whether two reads describe the same fact, so a row can keep the entry it already shows. */
export function sameMemoryEntry(left: ApiAgentMemoryEntry, right: ApiAgentMemoryEntry): boolean {
  if (left === right) return true
  return (
    left.id === right.id &&
    left.agentId === right.agentId &&
    left.text === right.text &&
    left.sourceMessageId === right.sourceMessageId &&
    left.createdAt === right.createdAt &&
    left.status === right.status &&
    left.revision === right.revision &&
    left.updatedAt === right.updatedAt &&
    left.unreadable === right.unreadable &&
    sameSource(left.source, right.source)
  )
}

/** Keeps the previous entry object for each unchanged fact, in the new list's order. */
export function reconcileMemoryEntries(
  previous: readonly ApiAgentMemoryEntry[],
  next: readonly ApiAgentMemoryEntry[]
): readonly ApiAgentMemoryEntry[] {
  if (previous === next) return previous
  const length = next.length
  if (previous.length === length) {
    let aligned = true
    let reused: ApiAgentMemoryEntry[] | undefined
    for (let index = 0; index < length; index += 1) {
      const before = previous[index]!
      const after = next[index]!
      if (before.id !== after.id) {
        aligned = false
        break
      }
      if (!sameMemoryEntry(before, after)) {
        if (reused === undefined) reused = previous.slice()
        reused[index] = after
      }
    }
    if (aligned) return reused ?? previous
  }
  if (previous.length === 0) return length === 0 ? previous : next
  if (length === 0) return next
  const byId = new Map<string, ApiAgentMemoryEntry>()
  for (let index = 0; index < previous.length; index += 1) {
    const entry = previous[index]!
    if (!byId.has(entry.id)) byId.set(entry.id, entry)
  }
  const out = next.slice()
  let reusedAll = previous.length === length
  for (let index = 0; index < length; index += 1) {
    const entry = next[index]!
    const before = byId.get(entry.id)
    if (before !== undefined && sameMemoryEntry(before, entry)) {
      out[index] = before
    } else {
      reusedAll = false
    }
  }
  if (reusedAll) {
    let sameOrder = true
    for (let index = 0; index < length; index += 1) {
      if (previous[index] !== out[index]) {
        sameOrder = false
        break
      }
    }
    if (sameOrder) return previous
  }
  return out
}

/** Keeps the previous view when a read returned the same facts, so unchanged refresh costs no rows. */
export function reconcileAgentMemoryView<V extends AgentMemoryEntriesView>(
  previous: V | undefined,
  next: V
): V {
  if (previous === undefined) return next
  const memory = reconcileMemoryEntries(previous.memory, next.memory)
  const proposals = reconcileMemoryEntries(previous.proposals, next.proposals)
  if (memory === previous.memory && proposals === previous.proposals) return previous
  return { memory, proposals } as V
}

/** The fact an edit or error check names, proposals first as the review list reads them. */
export function findMemoryEntry(
  view: AgentMemoryEntriesView | undefined,
  id: string | undefined
): ApiAgentMemoryEntry | undefined {
  if (view === undefined || id === undefined) return undefined
  for (let index = 0; index < view.proposals.length; index += 1) {
    const entry = view.proposals[index]!
    if (entry.id === id) return entry
  }
  for (let index = 0; index < view.memory.length; index += 1) {
    const entry = view.memory[index]!
    if (entry.id === id) return entry
  }
  return undefined
}
