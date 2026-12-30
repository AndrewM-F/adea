/*
 * Read state for the conversations that changed, merged into the cached read state of the whole
 * workspace. A new or deleted message changes one conversation's unread counts and threads; the
 * event stream asks the server for that conversation alone (`getReadState(..., { channelIds })`)
 * instead of re-reading every thread in the workspace.
 */
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { QueryClient } from '@tanstack/solid-query'
import { readStateQueryKeys } from './query-keys'
import { querySnapshot, sameData, sameRecords, shareSnapshotRecords } from './query-snapshot'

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
  const readState = shareSnapshotRecords(
    previous?.readState,
    next.readState,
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

const channelIdOrder = (
  left: ReadStateResponse['readState'][number],
  right: ReadStateResponse['readState'][number]
) => (left.channelId < right.channelId ? -1 : left.channelId > right.channelId ? 1 : 0)

/** Merges two channel-id-sorted read states in one pass, keeping each entry's identity. */
function mergeSortedReadState(
  left: readonly ReadStateResponse['readState'][number][],
  right: readonly ReadStateResponse['readState'][number][]
): ReadStateResponse['readState'][number][] {
  const merged: ReadStateResponse['readState'][number][] = []
  let leftIndex = 0
  let rightIndex = 0
  while (leftIndex < left.length && rightIndex < right.length) {
    if (channelIdOrder(left[leftIndex]!, right[rightIndex]!) <= 0) merged.push(left[leftIndex++]!)
    else merged.push(right[rightIndex++]!)
  }
  while (leftIndex < left.length) merged.push(left[leftIndex++]!)
  while (rightIndex < right.length) merged.push(right[rightIndex++]!)
  return merged
}

function answerEntries(
  changed: ReadonlySet<string>,
  answer: ReadStateResponse
): Map<string, ReadStateResponse['readState'][number]> {
  const fresh = new Map<string, ReadStateResponse['readState'][number]>()
  for (const entry of answer.readState)
    if (changed.has(entry.channelId)) fresh.set(entry.channelId, entry)
  return fresh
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
  const kept: ReadStateResponse['readState'][number][] = []
  let previousSorted = true
  let lastId: string | undefined
  for (const entry of previous.readState) {
    const channelId = entry.channelId
    if (lastId !== undefined && lastId > channelId) previousSorted = false
    lastId = channelId
    if (!changed.has(channelId)) kept.push(entry)
  }
  const fresh = [...answerEntries(changed, answer).values()]
  let freshSorted = true
  for (let index = 1; index < fresh.length; index++)
    if (channelIdOrder(fresh[index - 1]!, fresh[index]!) > 0) freshSorted = false
  if (!freshSorted) fresh.sort(channelIdOrder)
  const readState = previousSorted
    ? mergeSortedReadState(kept, fresh)
    : [...kept, ...fresh].toSorted(channelIdOrder)
  return { ...previous, readState }
}

/**
 * A changed-conversations answer merged into the cached read state without touching unchanged
 * conversations: only the answer's named entries are compared and snapshot, and the previous
 * read state comes back when none of them changed. `mergeChangedReadState` only names those
 * entries, so rescanning and deep-comparing every conversation's threads here is wasted work.
 */
export function sharedChangedReadState(
  previous: ReadStateResponse,
  named: readonly string[],
  answer: ReadStateResponse
): ReadStateResponse {
  const changed = new Set(named)
  const fresh = answerEntries(changed, answer)
  const kept: ReadStateResponse['readState'][number][] = []
  const priorForFresh = new Map<string, ReadStateResponse['readState'][number]>()
  let previousSorted = true
  let lastId: string | undefined
  for (const entry of previous.readState) {
    const channelId = entry.channelId
    if (lastId !== undefined && lastId > channelId) previousSorted = false
    lastId = channelId
    if (changed.has(channelId)) {
      if (fresh.has(channelId)) priorForFresh.set(channelId, entry)
    } else kept.push(entry)
  }
  const freshEntries: ReadStateResponse['readState'][number][] = []
  let freshSorted = true
  let lastFresh: string | undefined
  for (const entry of fresh.values()) {
    const channelId = entry.channelId
    if (lastFresh !== undefined && lastFresh > channelId) freshSorted = false
    lastFresh = channelId
    const prior = priorForFresh.get(channelId)
    freshEntries.push(prior && sameData(prior, entry) ? prior : querySnapshot(entry))
  }
  if (!freshSorted) freshEntries.sort(channelIdOrder)
  const readState = previousSorted
    ? mergeSortedReadState(kept, freshEntries)
    : [...kept, ...freshEntries].toSorted(channelIdOrder)
  if (readState.length === previous.readState.length) {
    let same = true
    for (let index = 0; index < readState.length; index++)
      if (readState[index] !== previous.readState[index]) {
        same = false
        break
      }
    if (same) return previous
  }
  return querySnapshot({ ...previous, readState })
}

/** Whether an entry left the server before the cached one: a message or a mark came in between. */
function olderEntry(
  answer: ReadStateResponse['readState'][number],
  cached: ReadStateResponse['readState'][number]
): boolean {
  if (
    cached.latestTopLevelSequence > answer.latestTopLevelSequence ||
    (cached.updatedAt ?? '') > (answer.updatedAt ?? '')
  )
    return true
  const cachedThreads = cached.threads ?? []
  if (cachedThreads.length === 0) return false
  let answered: Map<string, ReadStateResponse['readState'][number]['threads'][number]> | undefined
  for (const thread of cachedThreads) {
    if (!answered) {
      answered = new Map()
      for (const entry of answer.threads ?? [])
        if (!answered.has(entry.threadRootMessageId)) answered.set(entry.threadRootMessageId, entry)
    }
    const match = answered.get(thread.threadRootMessageId)
    if (
      thread.latestSequence > (match?.latestSequence ?? 0) ||
      (thread.updatedAt ?? '') > (match?.updatedAt ?? '')
    )
      return true
  }
  return false
}

function markAnswerTaken(
  previous: ReadStateResponse,
  channelId: string | undefined,
  answer: ReadStateResponse
): Readonly<{ taken: readonly string[]; outdated: boolean }> {
  let cached: Map<string, ReadStateResponse['readState'][number]> | undefined
  const index = answer.readState.length > 4
  const known = (id: string) => {
    // Most mark answers name one conversation; scanning the list once is cheaper than indexing it.
    if (!index) {
      // The indexed path (and the old merge) keep the last row for a repeated channel id.
      for (let at = previous.readState.length - 1; at >= 0; at--) {
        const entry = previous.readState[at]!
        if (entry.channelId === id) return entry
      }
      return undefined
    }
    cached ??= new Map(previous.readState.map((entry) => [entry.channelId, entry] as const))
    return cached.get(id)
  }
  const named =
    channelId === undefined ? answer.readState.map((entry) => entry.channelId) : [channelId]
  const newer = new Set<string>()
  for (const entry of answer.readState) {
    const match = known(entry.channelId)
    if (match !== undefined && olderEntry(entry, match)) newer.add(entry.channelId)
  }
  const taken = named.filter((id) => !newer.has(id))
  return { taken, outdated: taken.length < named.length }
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
  const { taken, outdated } = markAnswerTaken(previous, channelId, answer)
  return {
    merged: mergeChangedReadState(previous, taken, answer),
    outdated,
  }
}

/** `mergeMarkAnswer` for the query cache: only the taken entries are shared and snapshot. */
export function sharedMarkAnswer(
  previous: ReadStateResponse,
  channelId: string | undefined,
  answer: ReadStateResponse
): Readonly<{ merged: ReadStateResponse; outdated: boolean }> {
  const { taken, outdated } = markAnswerTaken(previous, channelId, answer)
  return {
    merged: sharedChangedReadState(previous, taken, answer),
    outdated,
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
    previous ? sharedChangedReadState(previous, channelIds, answer) : previous
  )
  return true
}
