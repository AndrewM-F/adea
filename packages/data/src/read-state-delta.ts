/*
 * Read state for the conversations that changed, merged into the cached read state of the whole
 * workspace. A new or deleted message changes one conversation's unread counts and threads; the
 * event stream asks the server for that conversation alone (`getReadState(..., { channelIds })`)
 * instead of re-reading every thread in the workspace.
 */
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { QueryClient } from '@tanstack/solid-query'
import { readStateQueryKeys } from './query-keys'
import { querySnapshot, sameData, sameRecords, shareRecords } from './query-snapshot'

export type ReadStateResponse = Awaited<ReturnType<AgentHqApiClient['getReadState']>>
type ChangedReader = (channelIds: readonly string[]) => Promise<ReadStateResponse>

/** The most conversations one changed-conversations read names (the server's own bound). */
export const READ_STATE_DELTA_LIMIT = 256

const readers = new WeakMap<QueryClient, Map<string, ChangedReader>>()

/**
 * The read state as one snapshot (see query-snapshot), with every unchanged channel entry kept
 * from `previous`; `previous` itself when nothing changed. Solid's store used to walk and proxy
 * all of its entries on every refetch.
 */
export function sharedReadState(
  previous: ReadStateResponse | undefined,
  next: ReadStateResponse
): ReadStateResponse {
  const readState = shareRecords(
    previous?.readState,
    next.readState.map(querySnapshot),
    (state) => state.channelId
  )
  if (
    previous &&
    sameRecords(previous.readState, readState) &&
    sameData({ ...previous, readState: [] }, { ...next, readState: [] })
  )
    return previous
  return querySnapshot({ ...next, readState })
}

/** Lets the event stream read changed conversations for this workspace's read state. */
export function registerReadStateReader(
  queryClient: QueryClient,
  workspaceId: string,
  read: ChangedReader
): void {
  let byWorkspace = readers.get(queryClient)
  if (!byWorkspace) readers.set(queryClient, (byWorkspace = new Map()))
  byWorkspace.set(workspaceId, read)
}

/**
 * The whole read state after a changed-conversations answer: each named conversation takes its
 * entry from the answer, or leaves when the answer has none (the reader can no longer see it);
 * every other conversation keeps its entry. Entries stay in channel id order, as the server
 * answers them. Only named conversations are taken from the answer, so a server that ignored the
 * filter changes nothing else.
 */
export function mergeChangedReadState(
  previous: ReadStateResponse,
  named: readonly string[],
  answer: ReadStateResponse
): ReadStateResponse {
  const changed = new Set(named)
  const fresh = new Map(
    answer.readState
      .filter((entry) => changed.has(entry.channelId))
      .map((entry) => [entry.channelId, entry] as const)
  )
  const kept = previous.readState.filter((entry) => !changed.has(entry.channelId))
  const readState = [...kept, ...fresh.values()].toSorted((left, right) =>
    left.channelId < right.channelId ? -1 : left.channelId > right.channelId ? 1 : 0
  )
  return { ...previous, readState }
}

/** Whether an entry left the server before the cached one: a message or a mark came in between. */
function olderEntry(
  answer: ReadStateResponse['readState'][number],
  cached: ReadStateResponse['readState'][number]
): boolean {
  return (
    cached.latestTopLevelSequence > answer.latestTopLevelSequence ||
    (cached.updatedAt ?? '') > (answer.updatedAt ?? '') ||
    (cached.threads ?? []).some((thread) => {
      const answered = answer.threads.find(
        ({ threadRootMessageId }) => threadRootMessageId === thread.threadRootMessageId
      )
      return (
        thread.latestSequence > (answered?.latestSequence ?? 0) ||
        (thread.updatedAt ?? '') > (answered?.updatedAt ?? '')
      )
    })
  )
}

/**
 * A read mark's answer, merged into a read state that changed while the mark was out. The answer
 * may be from before that change, so only the marked conversation is taken from it (every one, for
 * Mark all read), and not even that when the cached entry is newer: `outdated` then asks for a
 * read, which alone can say what both the mark and the change left.
 */
export function mergeMarkAnswer(
  previous: ReadStateResponse,
  channelId: string | undefined,
  answer: ReadStateResponse
): Readonly<{ merged: ReadStateResponse; outdated: boolean }> {
  const cached = new Map(previous.readState.map((entry) => [entry.channelId, entry] as const))
  const named =
    channelId === undefined ? answer.readState.map((entry) => entry.channelId) : [channelId]
  const newer = new Set(
    answer.readState
      .filter((entry) => {
        const known = cached.get(entry.channelId)
        return known !== undefined && olderEntry(entry, known)
      })
      .map((entry) => entry.channelId)
  )
  const taken = named.filter((id) => !newer.has(id))
  return {
    merged: mergeChangedReadState(previous, taken, answer),
    outdated: taken.length < named.length,
  }
}

function settledIdle(queryClient: QueryClient, workspaceId: string) {
  const query = queryClient
    .getQueryCache()
    .find({ queryKey: readStateQueryKeys.detail(workspaceId), exact: true })
  return query &&
    query.state.status === 'success' &&
    !query.state.isInvalidated &&
    query.state.fetchStatus === 'idle'
    ? query
    : undefined
}

/**
 * Reads the changed conversations and merges them into the cached read state. Answers false when
 * it cannot: no settled cache to merge into, no reader, too many conversations, a failed read, or
 * a whole-workspace read that started or landed meanwhile. The caller then refreshes the whole
 * read state, which is always correct.
 */
export async function patchChangedReadState(
  queryClient: QueryClient,
  workspaceId: string,
  channelIds: readonly string[]
): Promise<boolean> {
  const read = readers.get(queryClient)?.get(workspaceId)
  const before = settledIdle(queryClient, workspaceId)
  if (!read || !before || channelIds.length === 0 || channelIds.length > READ_STATE_DELTA_LIMIT)
    return false
  // Counted, not timed: two updates within one millisecond carry the same time.
  const updates = before.state.dataUpdateCount
  let answer: ReadStateResponse
  try {
    answer = await read(channelIds)
  } catch {
    return false
  }
  const after = settledIdle(queryClient, workspaceId)
  if (!after || after.state.dataUpdateCount !== updates || !Array.isArray(answer?.readState))
    return false
  queryClient.setQueryData<ReadStateResponse>(readStateQueryKeys.detail(workspaceId), (previous) =>
    previous
      ? sharedReadState(previous, mergeChangedReadState(previous, channelIds, answer))
      : previous
  )
  return true
}
