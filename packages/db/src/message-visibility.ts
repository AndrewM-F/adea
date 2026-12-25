/*
 * Reply and thread-ancestry visibility for message reads.
 *
 * History, search, events, read state and the lead-turn and project-access readers share this
 * gate, so a message is shown only when its whole reference ancestry can be proven visible.
 */
import { inArray } from 'drizzle-orm'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import { messages } from './schema'

type Database = AgentHqDatabase | AgentHqTransaction

const MAX_MESSAGE_REFERENCE_DEPTH = 64

type MessageReferenceRow = Readonly<{
  channelId?: string
  id: string
  replyToMessageId?: string | null
  threadRootMessageId?: string | null
  workspaceId?: string
}>

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)]
}

function messageReferenceIds(row: MessageReferenceRow): string[] {
  return unique(
    [row.replyToMessageId, row.threadRootMessageId].filter((messageId): messageId is string =>
      Boolean(messageId)
    )
  )
}

const referenceColumns = {
  channelId: messages.channelId,
  id: messages.id,
  replyToMessageId: messages.replyToMessageId,
  threadRootMessageId: messages.threadRootMessageId,
  workspaceId: messages.workspaceId,
}

/**
 * Keeps messages visible only when their complete thread and reply-reference ancestry can be
 * proven visible. Missing, cyclic, cross-channel or excessively deep reference chains fail
 * closed, and a hidden ancestor hides every descendant. The rows stay stored; this only decides
 * what the reader is shown.
 */
export async function filterVisibleMessageRows<T extends MessageReferenceRow>(
  database: Database,
  rows: readonly T[],
  maxDepth = MAX_MESSAGE_REFERENCE_DEPTH
): Promise<T[]> {
  if (!rows.length) return []
  // Most history rows are ordinary top-level messages. Callers that supplied the complete shape
  // can prove those rows need no ancestry read; narrow projections, replies and threads keep the
  // shared gate.
  if (rows.every((row) => row.replyToMessageId === null && row.threadRootMessageId === null))
    return [...rows]

  // Resolve the complete reference shape from storage. Callers such as search and event delivery
  // use narrow projections which may omit replyToMessageId; those shapes must not decide whether
  // the stored message is visible.
  const candidates = await database
    .select(referenceColumns)
    .from(messages)
    .where(inArray(messages.id, unique(rows.map((row) => row.id))))
  if (!candidates.length) return []

  const byId = new Map<string, MessageReferenceRow>(candidates.map((row) => [row.id, row]))
  let frontier = unique(candidates.flatMap(messageReferenceIds))
  const missingIds = new Set<string>()
  let depth = 0
  while (frontier.length) {
    const unresolved = unique(
      frontier.filter((messageId) => !byId.has(messageId) && !missingIds.has(messageId))
    )
    if (!unresolved.length) break
    if (depth >= maxDepth) {
      for (const messageId of unresolved) missingIds.add(messageId)
      break
    }

    const references = await database
      .select(referenceColumns)
      .from(messages)
      .where(inArray(messages.id, unresolved))
    const found = new Set(references.map((row) => row.id))
    for (const messageId of unresolved) if (!found.has(messageId)) missingIds.add(messageId)
    for (const row of references) byId.set(row.id, row)
    frontier = unique(references.flatMap(messageReferenceIds))
    depth += 1
  }

  const closureDepths = new Map<string, number | null>()
  const referenceClosureDepth = (
    messageId: string,
    path: Set<string>,
    expectedScope: Readonly<{ channelId: string; workspaceId: string }>
  ): number | null => {
    const row = byId.get(messageId)
    if (!row || missingIds.has(messageId) || path.has(messageId)) return null
    if (row.channelId !== expectedScope.channelId || row.workspaceId !== expectedScope.workspaceId)
      return null
    const cached = closureDepths.get(messageId)
    if (cached !== undefined) return cached

    path.add(messageId)
    let height = 0
    for (const referenceId of messageReferenceIds(row)) {
      const referenceHeight = referenceClosureDepth(referenceId, path, expectedScope)
      if (referenceHeight === null) {
        height = maxDepth + 1
        break
      }
      height = Math.max(height, referenceHeight + 1)
    }
    if (row.threadRootMessageId) {
      const root = byId.get(row.threadRootMessageId)
      if (!root || root.threadRootMessageId) height = maxDepth + 1
    }
    path.delete(messageId)
    const result = height > maxDepth ? null : height
    closureDepths.set(messageId, result)
    return result
  }

  const visibleIds = new Set(
    candidates
      .filter(
        (row) =>
          referenceClosureDepth(row.id, new Set(), {
            channelId: row.channelId,
            workspaceId: row.workspaceId,
          }) !== null
      )
      .map((row) => row.id)
  )
  return rows.filter((row) => visibleIds.has(row.id))
}

/**
 * Whether a new message may name `row` as its parent or thread root and still be shown: the link
 * itself adds one to the ancestry, so a parent already at the limit would hide the new message from
 * everyone, its writer included.
 */
export async function canReferenceMessage(
  database: Database,
  row: MessageReferenceRow
): Promise<boolean> {
  return (
    (await filterVisibleMessageRows(database, [row], MAX_MESSAGE_REFERENCE_DEPTH - 1)).length > 0
  )
}
