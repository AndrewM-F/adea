import { type ChannelReadStateSummary, MAX_WORKSPACE_EVENT_FRAME_LENGTH } from '@adea-ai/types'
import type { Query, QueryClient } from '@tanstack/solid-query'
import { flush } from 'solid-js'
import { onAttentionChange, pageAttended } from '@adea-ai/state/visible-interval'
import { addressedTurnQueryKeys } from './addressed-turns'
import { invalidateChanged } from './query-snapshot'
import { readsRetiredWorkspace, restoreWorkspace, retireWorkspace } from './retired-workspaces'
import { patchChangedReadState } from './read-state-delta'
import { runtimeNodeQueryKeys } from './runtime-nodes'
import { sharingQueryKeys } from './sharing'

import {
  accountQueryKeys,
  agentQueryKeys,
  artifactQueryKeys,
  channelQueryKeys,
  messageQueryKeys,
  readStateQueryKeys,
  projectQueryKeys,
  taskQueryKeys,
  workspaceQueryKeys,
  messageKeyChannel,
} from './query-keys'

/**
 * Client for the durable workspace event stream.
 *
 * The stream carries committed WorkspaceEvents; this client's job is to turn
 * them into cache refreshes without becoming a second store. It applies events
 * by sequence, ignores anything it has already seen (delivery may duplicate),
 * refreshes only the query groups the event names, and treats a gap or an
 * explicit `resync_required` as a demand to refetch authoritative current state
 * rather than to keep going with uncertain data.
 *
 * Transport is `fetch` plus a small SSE parser rather than `EventSource`, so
 * both cookie-authenticated web sessions and bearer-authenticated desktop
 * sessions use one path, and the client can carry its cursor explicitly.
 */

export type WorkspaceEventEnvelope = Readonly<{
  aggregateId: string | null
  aggregateType: string
  actor: Readonly<{ id: string; kind: string }> | null
  eventId: string
  eventType: string
  occurredAt: string
  payload: Record<string, unknown>
  schemaVersion: number
  workspaceSequence: number
}>

/** Cursor storage so a reload resumes where the previous session stopped. */
export type CursorStorage = Pick<Storage, 'getItem' | 'removeItem' | 'setItem'>

export type WorkspaceEventSubscriptionOptions = Readonly<{
  workspaceId: string
  /** Absolute stream URL, e.g. `${origin}/api/v1/workspaces/${id}/events`. */
  url: string
  queryClient: QueryClient
  /** Extra request headers, used by the desktop shell for its bearer session. */
  headers?: () => Record<string, string>
  fetchImpl?: typeof fetch
  storage?: CursorStorage
  /** Delay source for tests and for deterministic backoff assertions. */
  schedule?: (run: () => void, delayMs: number) => () => void
  now?: () => number
  random?: () => number
  onDiagnostic?: (diagnostic: WorkspaceEventDiagnostic) => void
  /**
   * The current principal's user id. Read marks by other users are then
   * skipped, and the principal's own marks are skipped when the cache already
   * holds their result.
   */
  selfUserId?: () => string | null | undefined
  /** Clear transient conversation UI after a sequence-only audience-change frame. */
  onAudienceChanged?: () => void
  /**
   * Whether the page is attended (visible, and used recently); injectable so pause/resume is
   * deterministic in tests.
   */
  visibility?: Readonly<{ isVisible(): boolean; subscribe(listener: () => void): () => void }>
}>

export type WorkspaceEventDiagnostic = Readonly<{
  cursorSequence: number
  /**
   * `stopped` means the server ended delivery because the session or the
   * membership was revoked, or refused the request outright: no retry is
   * scheduled until the document becomes visible again or `reconnect()` runs.
   * `disconnected` names why no retry follows it (`stopped`, or `paused` while
   * nobody is there); without a reason the stream is reconnecting.
   */
  event: 'connected' | 'disconnected' | 'gap' | 'resync' | 'applied' | 'stopped'
  reason?: string
}>

export type WorkspaceEventSubscription = Readonly<{
  /** Latest applied workspace sequence; 0 before the first event. */
  appliedSequence(): number
  /**
   * Reconnect from the stored cursor, respecting an already pending retry
   * deadline. Also the way out of a revoked (`stopped`) state.
   */
  reconnect(): void
  stop(): void
}>

export const INITIAL_RECONNECT_DELAY_MS = 1_000
export const MAX_RECONNECT_DELAY_MS = 30_000
/** Stream end reasons after which retrying with the same credential cannot succeed. */
const TERMINAL_STREAM_REASONS: ReadonlySet<string> = new Set([
  'membership-revoked',
  'session-revoked',
])
/** HTTP answers that a retry with the same credential cannot change. */
const TERMINAL_HTTP_STATUSES: ReadonlySet<number> = new Set([401, 403, 404])
/** A connection that stays up this long is considered stable and resets backoff. */
export const STABLE_CONNECTION_MS = 10_000
/**
 * A connection that brings nothing for this long is gone. The server sends a heartbeat every 15
 * seconds, but a network that vanished under the page (a sleep, another Wi-Fi) reports no error.
 */
export const STREAM_SILENCE_MS = 60_000
/** Bound transient UTF-8 decoding even when a transport read is very large. */
const DECODE_SLICE_BYTES = 16 * 1024

/**
 * What the subscription knows beyond the envelope, so a mapping can be precise
 * without becoming a second store. Every member is optional: without one, the
 * mapping falls back to the broader prefix it has always used.
 */
export type WorkspaceEventRefreshContext = Readonly<{
  /** The current principal's user id. Another user's read marks change nothing here. */
  selfUserId?: string
  /**
   * The channel of a message held in a cached page, or `undefined` when no
   * cached page holds it. Message updates and deletions name only the message.
   */
  channelIdForMessage?: (messageId: string) => string | undefined
  /**
   * Whether the cached read state, settled and not being refetched, already
   * shows what a read event by the current principal records (the read-state
   * mutation wrote the server's answer into the cache before the event arrived).
   */
  readStateCovers?: (eventType: string, payload: Readonly<Record<string, unknown>>) => boolean
  /**
   * Takes a new or deleted message's conversation for a changed-conversations read-state read.
   * When it does (answers true), the event does not refresh the whole workspace's read state.
   */
  readStateChanged?: (channelId: string) => boolean
  /**
   * Takes a new message for a refresh of only the channel's pages that do not hold it yet. When it
   * does (answers true), the event does not refresh every page of the channel.
   */
  messageAdded?: (channelId: string, messageId: string) => boolean
  /** Whether the cached read state already counts this new message, and as read. */
  readStateHoldsMessage?: (channelId: string, messageId: string, sequence: number) => boolean
}>

type QueryKey = readonly unknown[]

const READ_EVENT_TYPES: ReadonlySet<string> = new Set([
  'channel.read',
  'channel.unread',
  'thread.read',
  'thread.unread',
  'workspace.read_all',
])

/**
 * Keys an unread count change touches: in-workspace read state (first) and its account
 * projections.
 */
function unreadKeys(workspaceId: string): readonly QueryKey[] {
  return [
    readStateQueryKeys.detail(workspaceId),
    // Unread counts per workspace, outside the per-workspace prefix.
    accountQueryKeys.summary,
    // Conversation recency and unread counts also appear in the inbox.
    accountQueryKeys.inboxAll,
  ]
}

function stringField(
  payload: Readonly<Record<string, unknown>> | undefined,
  field: string
): string | undefined {
  const value = payload?.[field]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Query groups one event invalidates. Keys are prefixes, so a key names a whole
 * group; with the event's payload the groups narrow to what it changed. Without
 * the ids a mapping needs (a redacted frame, a test, an older payload shape)
 * each family keeps its broad, always-correct mapping.
 *
 * - `message.*` with a known channel refreshes that channel's message pages and
 *   addressed turns, the message-activity cue, and (for created and deleted
 *   messages) unread state: that conversation's alone when `readStateChanged`
 *   takes it. What the cache already holds is not read again: the sender's window refetched its
 *   pages when the send settled, and its read mark answered the read state. The channel list carries nothing a message changes, so it is not
 *   read again. Other channels' transcripts are untouched. A message the cache
 *   does not hold is shown by no page, so only the cue and unread state refresh.
 *   Tasks are not refreshed: a message that reopens a Task appends its own
 *   `task.*` event.
 * - Read marks (`channel.read`, `channel.unread`, `thread.*`,
 *   `workspace.read_all`) touch only the reader's unread state. Another user's
 *   mark changes nothing for this subscriber, and the current principal's own mark
 *   is skipped when its mutation already wrote the result into the cache.
 * - Other `channel.*` events refresh the channel list and unread state; they
 *   change no Project and no transcript.
 */
type RefreshFilter = {
  predicate?: (query: Query) => boolean
  queryKey: readonly unknown[]
}

type RefreshFilterNode = {
  children: Map<unknown, RefreshFilterNode> | undefined
  filter: RefreshFilter | undefined
}

/**
 * A trie over pairwise-disjoint query-key prefixes. Returns undefined when two
 * filters overlap (same key, or one key is a prefix of another), so the caller
 * keeps the per-filter invalidation path for that case. Object key segments are
 * left to the per-filter path because partial matching compares their values.
 */
function refreshFilterTrie(filters: readonly RefreshFilter[]): RefreshFilterNode | undefined {
  const root: RefreshFilterNode = { children: undefined, filter: undefined }
  for (const filter of filters) {
    let node = root
    for (const segment of filter.queryKey) {
      if (node.filter || (segment !== null && typeof segment === 'object')) return undefined
      let children = node.children
      if (!children) node.children = children = new Map()
      let child = children.get(segment)
      if (!child) {
        child = { children: undefined, filter: undefined }
        children.set(segment, child)
      }
      node = child
    }
    if (node.filter || node.children?.size) return undefined
    node.filter = filter
  }
  return root
}

function refreshFilterFor(
  root: RefreshFilterNode,
  queryKey: readonly unknown[]
): RefreshFilter | undefined {
  let node: RefreshFilterNode | undefined = root
  for (const segment of queryKey) {
    if (!node) return undefined
    if (node.filter) return node.filter
    node = node.children?.get(segment)
  }
  return node?.filter
}

export function queryKeysForEvent(
  workspaceId: string,
  eventType: string,
  payload?: Readonly<Record<string, unknown>>,
  context: WorkspaceEventRefreshContext = {}
): readonly QueryKey[] {
  // Sharing changes who can see a project — and with it its channels, tasks,
  // messages, read state and search hits — so they refresh the whole scope.
  if (eventType === 'project.visibility_changed' || eventType === 'project.members_changed')
    return [...workspaceScopeKeys(workspaceId), accountQueryKeys.inboxAll]
  if (READ_EVENT_TYPES.has(eventType)) {
    const actorUserId = stringField(payload, 'actorUserId')
    // Read state is per reader: someone else's mark changes none of ours.
    if (context.selfUserId && actorUserId && actorUserId !== context.selfUserId) return []
    if (
      payload &&
      context.selfUserId &&
      actorUserId === context.selfUserId &&
      context.readStateCovers?.(eventType, payload)
    )
      return []
    return unreadKeys(workspaceId)
  }
  const [family = ''] = eventType.split('.')
  switch (family) {
    case 'runtime_node':
      return [runtimeNodeQueryKeys.all(workspaceId)]
    case 'message':
      return messageEventKeys(workspaceId, eventType, payload, context)
    case 'channel':
      return [channelQueryKeys.list(workspaceId), ...unreadKeys(workspaceId)]
    case 'thread':
      return unreadKeys(workspaceId)
    case 'project':
      // A rename or reorder changes no conversation; lifecycle changes move the
      // project's channels in or out of the list.
      if (eventType === 'project.updated' || eventType === 'project.reordered')
        return [projectQueryKeys.all(workspaceId)]
      return [projectQueryKeys.all(workspaceId), channelQueryKeys.list(workspaceId)]
    case 'agent':
      return [agentQueryKeys.all(workspaceId), accountQueryKeys.directoryAll]
    case 'artifact':
      return [artifactQueryKeys.all(workspaceId), taskQueryKeys.all(workspaceId)]
    case 'content':
      return [artifactQueryKeys.all(workspaceId)]
    case 'task':
      return [taskQueryKeys.all(workspaceId)]
    case 'workspace':
      return workspaceEventKeys(workspaceId, eventType)
    default:
      // Unknown families refresh the workspace scope rather than being dropped.
      return [['workspaces', workspaceId]]
  }
}

/**
 * Refreshes what a new message changes in a conversation this machine keeps, which has no event
 * stream: the same reads a `message.created` event asks for, that conversation's unread state alone
 * among them, and the list when the conversation was begun in another window and is not in it.
 */
export async function refreshLocalConversation(
  queryClient: QueryClient,
  workspaceId: string,
  channelId: string
): Promise<void> {
  const listKey = channelQueryKeys.list(workspaceId)
  const list = queryClient.getQueryData<readonly { id: string }[]>(listKey)
  const begun = list && !list.some(({ id }) => id === channelId)
  const keys = queryKeysForEvent(
    workspaceId,
    'message.created',
    { channelId },
    { readStateChanged: () => true }
    // Adea's account summary and inbox hold nothing of a conversation kept on this machine.
  ).filter(([root]) => root !== accountQueryKeys.summary[0])
  await Promise.all([
    begun ? invalidateChanged(queryClient, { queryKey: listKey }) : undefined,
    ...keys.map((queryKey) => invalidateChanged(queryClient, { queryKey })),
    patchChangedReadState(queryClient, workspaceId, [channelId]).then((patched) =>
      patched
        ? undefined
        : invalidateChanged(queryClient, { queryKey: readStateQueryKeys.detail(workspaceId) })
    ),
  ])
}

function messageEventKeys(
  workspaceId: string,
  eventType: string,
  payload: Readonly<Record<string, unknown>> | undefined,
  context: WorkspaceEventRefreshContext
): readonly QueryKey[] {
  const messageId = stringField(payload, 'messageId')
  let channelId = stringField(payload, 'channelId')
  let cached = true
  if (!channelId && messageId && context.channelIdForMessage) {
    channelId = context.channelIdForMessage(messageId)
    cached = channelId !== undefined
  }
  // Only a new or removed message moves unread counts; an edit does not. A known conversation's
  // read state is read alone when the subscription takes it.
  const created = eventType === 'message.created'
  const sequence = payload?.sequence
  const holdsReadMessage =
    created &&
    channelId !== undefined &&
    messageId !== undefined &&
    typeof sequence === 'number' &&
    context.readStateHoldsMessage?.(channelId, messageId, sequence) === true
  // Settled transcript/read-state caches do not prove the independent account summary
  // or inbox is current: a different window using the same account can have read the
  // message before receiving the stream event. Preserve account invalidation even when
  // the detailed read-state fetch is unnecessary.
  const unread =
    eventType === 'message.updated'
      ? []
      : holdsReadMessage || (channelId && context.readStateChanged?.(channelId))
        ? unreadKeys(workspaceId).slice(1)
        : unreadKeys(workspaceId)
  if (channelId)
    return [
      ...(created && messageId && context.messageAdded?.(channelId, messageId)
        ? []
        : [messageQueryKeys.all(workspaceId, channelId)]),
      addressedTurnQueryKeys.list(workspaceId, channelId),
      // The list carries no message-derived field; Virtual view re-reads lead turns on this cue.
      channelQueryKeys.activity(workspaceId),
      ...unread,
    ]
  if (!cached) return [channelQueryKeys.activity(workspaceId), ...unread]
  // No channel to narrow to: every channel's pages, as before.
  return [
    ['workspaces', workspaceId, 'messages'],
    channelQueryKeys.all(workspaceId),
    ...unreadKeys(workspaceId),
  ]
}

function workspaceEventKeys(workspaceId: string, eventType: string): readonly QueryKey[] {
  switch (eventType) {
    case 'workspace.updated':
      // Name, logo, accent and Virtual world live on the summaries the list and
      // detail queries return, which sit outside the per-workspace prefix.
      // Bootstrap is a session-establishing POST and is never refetched by an
      // event.
      return [workspaceQueryKeys.list, workspaceQueryKeys.detail(workspaceId)]
    case 'workspace.archived':
      // The old workspace can still have live observers when this frame arrives, but its
      // scoped reads no longer have access. Refresh the shared lists, not those reads.
      return [workspaceQueryKeys.list, workspaceQueryKeys.archived]
    case 'workspace.member_invited':
    case 'workspace.invitation_revoked':
      return [sharingQueryKeys.invitations(workspaceId)]
    case 'workspace.member_joined':
      return [
        sharingQueryKeys.invitations(workspaceId),
        sharingQueryKeys.workspaceMembers(workspaceId),
        // Project member lists include workspace members of open projects.
        projectQueryKeys.all(workspaceId),
        accountQueryKeys.directoryAll,
      ]
    default:
      // Lifecycle changes (created, archived, reopened) and future workspace
      // events refresh the workspace and its summaries.
      return [
        ['workspaces', workspaceId],
        workspaceQueryKeys.list,
        workspaceQueryKeys.detail(workspaceId),
      ]
  }
}

/** Everything a resync must refresh: the authoritative current state. */
export function workspaceScopeKeys(workspaceId: string): readonly QueryKey[] {
  return [['workspaces', workspaceId]]
}

/**
 * Subtrees under the workspace prefix that no event describes: Control Plane
 * catalogs (proxied) and model connections (answered by the user's machine).
 * An event gap says nothing about them, so recovery leaves them to their own
 * staleness instead of re-asking the Control Plane and the machine.
 */
const EVENT_UNCOVERED_SUBTREES: ReadonlySet<string> = new Set([
  'control-plane',
  'model-connections',
])

function eventCovered(query: Pick<Query, 'queryKey'>): boolean {
  const subtree = query.queryKey[2]
  return typeof subtree !== 'string' || !EVENT_UNCOVERED_SUBTREES.has(subtree)
}

type CachedMessage = Readonly<{ id?: unknown; threadRootMessageId?: unknown }>

/** The message as one cached page holds it. Pages hold only what the server answered. */
function pageMessage(query: Pick<Query, 'state'>, messageId: string): CachedMessage | undefined {
  const messages = (query.state.data as { messages?: unknown } | undefined)?.messages
  if (!Array.isArray(messages)) return undefined
  return (messages as readonly (CachedMessage | null)[]).find(
    (message) => message?.id === messageId
  ) as CachedMessage | undefined
}

/** The server's own refusal (not found, not allowed), which a new connection does not change. */
function refusedRead(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === 'number' && status >= 400 && status < 500
}

/**
 * A read that shows older data because its last refresh failed, or nothing at all because the
 * window opened while the server was out of reach.
 */
function readFailed(query: Query): boolean {
  return (
    eventCovered(query) &&
    query.state.status === 'error' &&
    query.state.fetchStatus === 'idle' &&
    (query.state.data !== undefined || !refusedRead(query.state.error))
  )
}

type IndexedMessagePage = {
  channelId: string
  data: unknown
  ids: Set<string> | undefined
  order: number
}

type WorkspaceMessageIndex = {
  nextOrder: number
  pages: Map<Query, IndexedMessagePage>
  byMessage: Map<string, Set<Query>>
}

type MessageCacheIndex = {
  workspaces: Map<string, WorkspaceMessageIndex>
}

/**
 * Message pages indexed per query client by message id. The index is built lazily
 * from the cache once and follows cache add/update/remove events, so resolving an
 * updated or deleted message's channel is O(1) instead of scanning every cached
 * page for every event. Orders preserve the cache's query insertion order when the
 * same message id is held by more than one cached page.
 */
const messageCacheIndexes = new WeakMap<QueryClient, MessageCacheIndex>()

function messageKeyLocation(
  queryKey: readonly unknown[]
): { channelId: string; workspaceId: string } | undefined {
  if (queryKey[0] !== 'workspaces' || typeof queryKey[1] !== 'string') return undefined
  const channelId = messageKeyChannel(queryKey)
  return channelId === undefined ? undefined : { channelId, workspaceId: queryKey[1] }
}

/** Every string id a cached page holds, matching `pageMessage`'s exact id comparison. */
function pageMessageIds(query: Pick<Query, 'state'>): Set<string> | undefined {
  const messages = (query.state.data as { messages?: unknown } | undefined)?.messages
  if (!Array.isArray(messages)) return undefined
  let ids: Set<string> | undefined
  for (const message of messages as readonly (CachedMessage | null | undefined)[]) {
    const id = message?.id
    if (typeof id === 'string') (ids ??= new Set()).add(id)
  }
  return ids
}

function clearIndexedPage(
  index: WorkspaceMessageIndex,
  query: Query,
  page: IndexedMessagePage
): void {
  if (!page.ids) return
  for (const id of page.ids) {
    const holders = index.byMessage.get(id)
    if (!holders) continue
    holders.delete(query)
    if (holders.size === 0) index.byMessage.delete(id)
  }
  page.ids = undefined
}

function indexPageMessages(
  index: WorkspaceMessageIndex,
  query: Query,
  page: IndexedMessagePage
): void {
  const ids = pageMessageIds(query)
  page.data = query.state.data
  page.ids = ids
  if (!ids) return
  for (const id of ids) {
    let holders = index.byMessage.get(id)
    if (!holders) index.byMessage.set(id, (holders = new Set()))
    holders.add(query)
  }
}

function registerIndexedPage(index: WorkspaceMessageIndex, query: Query, channelId: string): void {
  const existing = index.pages.get(query)
  if (existing) {
    if (existing.data === query.state.data) return
    clearIndexedPage(index, query, existing)
    indexPageMessages(index, query, existing)
    return
  }
  const page: IndexedMessagePage = {
    channelId,
    data: query.state.data,
    ids: undefined,
    order: index.nextOrder++,
  }
  index.pages.set(query, page)
  indexPageMessages(index, query, page)
}

function refreshIndexedPage(index: WorkspaceMessageIndex, query: Query): void {
  const page = index.pages.get(query)
  if (!page || page.data === query.state.data) return
  clearIndexedPage(index, query, page)
  indexPageMessages(index, query, page)
}

function removeIndexedPage(index: WorkspaceMessageIndex, query: Query): void {
  const page = index.pages.get(query)
  if (!page) return
  clearIndexedPage(index, query, page)
  index.pages.delete(query)
}

function queryCacheSupportsEvents(queryClient: QueryClient): boolean {
  const cache = queryClient.getQueryCache()
  return typeof cache?.subscribe === 'function' && typeof cache.getAll === 'function'
}

function messageCacheIndexFor(queryClient: QueryClient): MessageCacheIndex | undefined {
  const cache = queryClient.getQueryCache()
  // Some test doubles implement only the read methods the stream used to call.
  if (!queryCacheSupportsEvents(queryClient)) return undefined
  const existing = messageCacheIndexes.get(queryClient)
  if (existing) return existing
  const index: MessageCacheIndex = { workspaces: new Map() }
  messageCacheIndexes.set(queryClient, index)
  cache.subscribe((event) => {
    const location = messageKeyLocation(event.query.queryKey)
    if (!location) return
    const workspaceIndex = index.workspaces.get(location.workspaceId)
    if (!workspaceIndex) return
    if (event.type === 'added') registerIndexedPage(workspaceIndex, event.query, location.channelId)
    else if (event.type === 'updated') refreshIndexedPage(workspaceIndex, event.query)
    // The cache also tells when a page is mounted, read or unmounted. None of those changes what it
    // holds, and it stays: a page on screen is the one an edit or a deletion has to refresh.
    else if (event.type === 'removed') {
      removeIndexedPage(workspaceIndex, event.query)
      if (workspaceIndex.pages.size === 0) index.workspaces.delete(location.workspaceId)
    }
  })
  return index
}

function workspaceMessageIndex(
  queryClient: QueryClient,
  index: MessageCacheIndex,
  workspaceId: string
): WorkspaceMessageIndex {
  const existing = index.workspaces.get(workspaceId)
  if (existing) return existing
  const workspaceIndex: WorkspaceMessageIndex = {
    nextOrder: 0,
    pages: new Map(),
    byMessage: new Map(),
  }
  index.workspaces.set(workspaceId, workspaceIndex)
  for (const query of queryClient.getQueryCache().getAll()) {
    const location = messageKeyLocation(query.queryKey)
    if (location?.workspaceId === workspaceId)
      registerIndexedPage(workspaceIndex, query, location.channelId)
  }
  return workspaceIndex
}

function scanCachedMessageChannel(
  queryClient: QueryClient,
  workspaceId: string,
  messageId: string
): string | undefined {
  for (const query of queryClient
    .getQueryCache()
    .findAll({ queryKey: channelQueryKeys.all(workspaceId) })) {
    const channelId = messageKeyChannel(query.queryKey)
    if (channelId !== undefined && pageMessage(query, messageId)) return channelId
  }
  return undefined
}

/** The channel of a message held in any cached page of this workspace. */
export function cachedMessageChannel(
  queryClient: QueryClient,
  workspaceId: string,
  messageId: string
): string | undefined {
  const index = messageCacheIndexFor(queryClient)
  // Without a subscribable cache (a minimal test double), keep the direct scan.
  if (!index) return scanCachedMessageChannel(queryClient, workspaceId, messageId)
  const workspaceIndex = workspaceMessageIndex(queryClient, index, workspaceId)
  const holders = workspaceIndex.byMessage.get(messageId)
  if (!holders?.size) return undefined
  let match: IndexedMessagePage | undefined
  for (const query of holders) {
    const page = workspaceIndex.pages.get(query)
    if (page && (!match || page.order < match.order)) match = page
  }
  return match?.channelId
}

function settled(query: Pick<Query, 'state'>): boolean {
  return (
    query.state.status === 'success' &&
    !query.state.isInvalidated &&
    query.state.fetchStatus === 'idle'
  )
}

/** A new message as a settled page of its channel holds it. */
function settledMessage(
  queryClient: QueryClient,
  workspaceId: string,
  channelId: string,
  messageId: string
): CachedMessage | undefined {
  for (const query of queryClient
    .getQueryCache()
    .findAll({ queryKey: messageQueryKeys.all(workspaceId, channelId) })) {
    const message = settled(query) ? pageMessage(query, messageId) : undefined
    if (message) return message
  }
  return undefined
}

/**
 * Whether a cached page shows everything these new messages change on it. A settled page that
 * holds a message was read after its commit; a page of one thread is not changed by a message
 * known to be outside that thread.
 */
function pageShowsMessages(
  queryClient: QueryClient,
  workspaceId: string,
  channelId: string,
  query: Query,
  messageIds: ReadonlySet<string>
): boolean {
  if (!settled(query)) return false
  const options = query.queryKey[messageQueryKeys.list(workspaceId, channelId).length]
  const thread = (options as { threadRootMessageId?: unknown } | undefined)?.threadRootMessageId
  return [...messageIds].every((messageId) => {
    if (pageMessage(query, messageId)) return true
    if (typeof thread !== 'string') return false
    const known = settledMessage(queryClient, workspaceId, channelId, messageId)
    return known !== undefined && known.threadRootMessageId !== thread
  })
}

/**
 * Whether settled cached read state already counts a new top-level message, and as read. Its
 * newest sequence then includes the message, and a message below the read watermark is in no
 * unread count. A thread reply changes its thread's counts, so it never qualifies.
 */
export function cachedReadStateHoldsMessage(
  queryClient: QueryClient,
  workspaceId: string,
  channelId: string,
  messageId: string,
  sequence: number
): boolean {
  const query = queryClient
    .getQueryCache()
    .find({ queryKey: readStateQueryKeys.detail(workspaceId), exact: true })
  if (!query || !settled(query)) return false
  const readState = (query.state.data as { readState?: unknown } | undefined)?.readState
  if (!Array.isArray(readState)) return false
  const channel = (readState as readonly ChannelReadStateSummary[]).find(
    (entry) => entry?.channelId === channelId
  )
  if (!channel) return false
  if (channel.lastReadSequence < sequence || channel.latestTopLevelSequence < sequence) return false
  const message = settledMessage(queryClient, workspaceId, channelId, messageId)
  return message !== undefined && !message.threadRootMessageId
}

/**
 * Whether settled, current cached read state already records a read event by
 * the current principal. Anything in flight or invalidated is not trusted: its
 * answer may predate the mark.
 */
export function cachedReadStateCovers(
  queryClient: QueryClient,
  workspaceId: string,
  eventType: string,
  payload: Readonly<Record<string, unknown>>
): boolean {
  const query = queryClient
    .getQueryCache()
    .find({ queryKey: readStateQueryKeys.detail(workspaceId), exact: true })
  if (!query || query.state.isInvalidated || query.state.fetchStatus !== 'idle') return false
  const readState = (query.state.data as { readState?: unknown } | undefined)?.readState
  if (!Array.isArray(readState)) return false
  const channelId = stringField(payload, 'channelId')
  if (!channelId) return false
  const channel = (readState as readonly ChannelReadStateSummary[]).find(
    (entry) => entry?.channelId === channelId
  )
  if (!channel) return false
  switch (eventType) {
    case 'channel.read':
      return !channel.manuallyUnread && channel.lastReadSequence >= channel.latestTopLevelSequence
    case 'channel.unread':
      return channel.manuallyUnread
    case 'thread.read':
    case 'thread.unread': {
      const rootId = stringField(payload, 'threadRootMessageId')
      const thread = rootId
        ? channel.threads?.find((entry) => entry.threadRootMessageId === rootId)
        : undefined
      if (!thread) return false
      return eventType === 'thread.read'
        ? !thread.manuallyUnread && thread.lastReadSequence >= thread.latestSequence
        : thread.manuallyUnread
    }
    default:
      return false
  }
}

/**
 * Erase resident data before refetching: invalidation and removal alone keep
 * active observers stale. Inactive entries are removed after cancellation;
 * active observers keep their query object but immediately receive an empty
 * pending state, then the caller can refetch it under the current authority.
 */
function clearQueryData(
  queryClient: QueryClient,
  queryKeys: readonly (readonly unknown[])[]
): void {
  for (const queryKey of queryKeys) {
    void queryClient.cancelQueries({ queryKey }, { revert: false, silent: true })
    for (const query of queryClient.getQueryCache().findAll({ queryKey })) {
      // resetQueries restores initialData, which may itself contain revoked history.
      query.setState({
        data: undefined,
        dataUpdatedAt: 0,
        error: null,
        errorUpdatedAt: 0,
        status: 'pending',
        fetchStatus: 'idle',
      })
      if (!query.getObserversCount())
        queryClient.removeQueries({ queryKey: query.queryKey, exact: true })
    }
  }
}

/** Clears one workspace's authorization-shaped cache after its audience changes. */
function clearWorkspaceAudienceData(queryClient: QueryClient, workspaceId: string): void {
  clearQueryData(queryClient, [...workspaceScopeKeys(workspaceId), accountQueryKeys.all])
}

/**
 * Clears every principal-shaped query when the caller identity changes. The
 * workspace root includes queries whose keys are workspace-only but whose
 * results depend on the caller's memberships (channels, messages, read state,
 * search, and sharing) plus the account-wide lists and bootstrap. Active reads
 * are invalidated after their old data has been erased so they run under the
 * newly current client identity. `dev-runtime` has its own account id in each
 * key and remains isolated by that scope.
 */
export function clearPrincipalScopedQueryData(queryClient: QueryClient): void {
  const queryKeys = [workspaceQueryKeys.all, accountQueryKeys.all] as const
  clearQueryData(queryClient, queryKeys)
  for (const queryKey of queryKeys) {
    void queryClient.invalidateQueries({ queryKey })
  }
}

/** Backoff schedule: exponential to the cap, with jitter supplied by the caller. */
export function reconnectDelay(attempt: number, random: () => number = Math.random): number {
  const exponential = Math.min(
    INITIAL_RECONNECT_DELAY_MS * 2 ** Math.max(0, attempt - 1),
    MAX_RECONNECT_DELAY_MS
  )
  // Full jitter keeps a fleet of clients from reconnecting in lockstep.
  return Math.round(exponential / 2 + random() * (exponential / 2))
}

/** Parse one `key: value` SSE line pair set into the fields this client uses. */
export function parseEventFrames(chunk: string): ReadonlyArray<{
  data: string
  event: string
  id: string | null
  retryMs: number | null
}> {
  // Only terminated frames count: a partial frame stays in the caller's buffer
  // until its terminating blank line arrives.
  const boundary = chunk.lastIndexOf('\n\n')
  if (boundary === -1) return []
  const frames = []
  for (const block of chunk.slice(0, boundary).split('\n\n')) {
    const lines = block.split('\n')
    let data = ''
    let event = 'message'
    let id: string | null = null
    let retryMs: number | null = null
    for (const line of lines) {
      if (line.startsWith(':')) continue
      const separator = line.indexOf(':')
      if (separator <= 0) continue
      const field = line.slice(0, separator)
      const value = line.slice(separator + 1).trimStart()
      if (field === 'data') data = data ? `${data}\n${value}` : value
      else if (field === 'event') event = value
      else if (field === 'id') id = value
      else if (field === 'retry') {
        const parsed = Number(value)
        retryMs = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
      }
    }
    if (
      data.length > 0 ||
      retryMs !== null ||
      event === 'workspace.event' ||
      event === 'workspace.withheld' ||
      event === 'workspace.audience_changed'
    )
      frames.push({ data, event, id, retryMs })
  }
  return frames
}

/**
 * Subscribe to a workspace's durable event stream. Returns a subscription whose
 * cursor persistence, dedupe, gap detection, and backoff all live here rather
 * than in the UI.
 */
export function createWorkspaceEventSubscription(
  options: WorkspaceEventSubscriptionOptions
): WorkspaceEventSubscription {
  const {
    fetchImpl = fetch,
    headers,
    queryClient,
    schedule = (callback, delayMs) => {
      const timer = setTimeout(callback, delayMs)
      return () => clearTimeout(timer)
    },
    storage,
    url,
    workspaceId,
  } = options
  const now = options.now ?? (() => Date.now())
  const cursorKey = `adea:workspace-events-cursor:${workspaceId}`
  // The replay cursor is the server's opaque, HMAC-signed token from the frame's
  // `id:` — NOT the event sequence. The two are tracked separately: the token
  // is what the route accepts on reconnect, the sequence is what gap detection
  // compares. Storing the sequence and sending it back as `?cursor=<n>` made
  // every reconnect fail server-side as `cursor-malformed`, so the retained
  // window was never replayed and every reconnect became a full resync.
  const cursorTokenKey = `adea:workspace-events-resume:${workspaceId}`

  let stopped = false
  let controller: AbortController | undefined
  let cancelRetry: (() => void) | undefined
  let retryAt: number | undefined
  let attempt = 0
  let appliedSequence = readCursor()
  let serverRetryMs: number | null = null
  let inFlight = false
  let reconnectRequested = false
  let revoked = false
  // The stream runs while the page is attended: shown, and used in the last ten minutes. A hidden
  // or idle window drops it (every open stream polls the hosted database), and the person's return
  // reconnects from the stored cursor, replaying what was missed.
  const visibility = options.visibility ?? {
    isVisible: pageAttended,
    subscribe: onAttentionChange,
  }
  let paused = !visibility.isVisible()
  /** When the current connection was opened or last brought anything. */
  let heardAt = 0
  const silent = () => inFlight && now() - heardAt >= STREAM_SILENCE_MS

  function readCursor(): number {
    // Reads are as failure-tolerant as the writes below: a `Storage` that
    // throws on `getItem` (storage disabled by policy, a revoked quota) used to
    // throw during construction, taking the whole subscription with it.
    let stored: string | null = null
    try {
      stored = storage?.getItem(cursorKey) ?? null
    } catch {
      stored = null
    }
    const parsed = stored ? Number(stored) : 0
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
  }

  /** The signed token to present on reconnect, or '' when none was ever sent. */
  function readCursorToken(): string {
    let stored: string | null = null
    try {
      stored = storage?.getItem(cursorTokenKey) ?? null
    } catch {
      stored = null
    }
    // A cursor is a `base64url(payload).base64url(signature)` pair. Reject
    // anything else rather than presenting a value the route must refuse.
    return stored && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(stored) ? stored : ''
  }

  let resumeCursor = readCursorToken()

  function persistCursorToken(token: string): void {
    if (!token) return
    resumeCursor = token
    try {
      storage?.setItem(cursorTokenKey, token)
    } catch {
      // Persistence is best effort: private modes and quotas skip it.
    }
  }

  function persistCursor(sequence: number): void {
    appliedSequence = sequence
    try {
      storage?.setItem(cursorKey, String(sequence))
    } catch {
      // Persistence is best effort: private modes and quotas skip it.
    }
  }

  // Refreshes are queued, deduplicated by key, and flushed once per stream
  // chunk: a burst of events in one read maps to the same few query groups, and
  // invalidating them per event would turn N messages into N×groups refetches.
  // A filter is keyed by its query key plus a tag naming its predicate, so the
  // same prefix with and without a predicate stays two refreshes, and a
  // predicate-free prefix makes the narrower predicate entry redundant.
  let pendingRefresh: Map<string, RefreshFilter> | undefined
  // Conversations whose read state a new or deleted message changed, read on their own at the
  // flush unless the same flush refreshes the whole read state anyway.
  let pendingReadState: Set<string> | undefined
  // New messages by conversation: one refresh per flush of the pages that do not hold them all.
  let pendingMessages: Map<string, Set<string>> | undefined
  // Changed-conversations reads still out. Their answers may predate a read mark, so until they
  // land the cached read state covers none.
  let readStateReads = 0

  function refresh(keys: readonly (readonly unknown[])[]): void {
    for (const key of keys) {
      ;(pendingRefresh ??= new Map()).set(JSON.stringify(key), { queryKey: key })
    }
  }

  function refreshFiltered(
    queryKey: readonly unknown[],
    tag: string,
    predicate: (query: Query) => boolean
  ): void {
    const plainKey = JSON.stringify(queryKey)
    if (pendingRefresh?.has(plainKey)) return
    ;(pendingRefresh ??= new Map()).set(`${plainKey}#${tag}`, { predicate, queryKey })
  }

  function flushReadStateChanges(filters: readonly RefreshFilter[]): void {
    const changed = pendingReadState
    pendingReadState = undefined
    if (!changed?.size) return
    const readStateKey = readStateQueryKeys.detail(workspaceId)
    const covered = filters.some(
      (filter) =>
        Array.isArray(filter.queryKey) &&
        filter.queryKey.length <= readStateKey.length &&
        filter.queryKey.every((part, index) => part === readStateKey[index])
    )
    if (covered) return
    readStateReads += 1
    void patchChangedReadState(queryClient, workspaceId, [...changed]).then((patched) => {
      readStateReads -= 1
      if (patched || readsRetiredWorkspace(queryClient, readStateKey)) return
      void invalidateChanged(queryClient, { queryKey: readStateKey })
    })
  }

  function queueMessagePages(): void {
    const added = pendingMessages
    pendingMessages = undefined
    for (const [channelId, messageIds] of added ?? [])
      refreshFiltered(
        messageQueryKeys.all(workspaceId, channelId),
        'messages-added',
        (query) => !pageShowsMessages(queryClient, workspaceId, channelId, query, messageIds)
      )
  }

  function flushRefresh(): void {
    queueMessagePages()
    if (!pendingRefresh?.size) {
      flushReadStateChanges([])
      return
    }
    const filters = [...pendingRefresh.entries()]
    pendingRefresh = undefined
    flushReadStateChanges(filters.map(([, filter]) => filter))
    const active: RefreshFilter[] = []
    for (const [id, filter] of filters) {
      // A plain prefix queued after a predicate entry for the same key covers it.
      const hash = id.indexOf('#')
      if (hash >= 0 && filters.some(([other]) => other === id.slice(0, hash))) continue
      active.push(filter)
    }
    if (active.length === 0) return
    // Disjoint channel/family filters sharing a chunk invalidate one union of
    // queries with one cache traversal instead of one full traversal per key.
    // Test doubles without a subscribable cache keep the per-filter calls.
    const trie =
      active.length > 1 && queryCacheSupportsEvents(queryClient)
        ? refreshFilterTrie(active)
        : undefined
    if (trie) {
      const root = trie
      // An archived workspace's reads answer 404, even those queued by events from before the
      // archive that arrive with it (a stream that connects late replays them in one chunk).
      void invalidateChanged(queryClient, {
        predicate: (query) => {
          const filter = refreshFilterFor(root, query.queryKey)
          if (!filter) return false
          return (
            !readsRetiredWorkspace(queryClient, query.queryKey) &&
            (filter.predicate?.(query) ?? true)
          )
        },
      })
      return
    }
    for (const filter of active) {
      // An archived workspace's reads answer 404, even those queued by events from before the
      // archive that arrive with it (a stream that connects late replays them in one chunk).
      void invalidateChanged(queryClient, {
        ...filter,
        predicate: (query) =>
          !readsRetiredWorkspace(queryClient, query.queryKey) &&
          (filter.predicate?.(query) ?? true),
      })
    }
  }

  /**
   * Refreshes authoritative current state after the stream could not prove
   * continuity. Subtrees no event describes keep their own staleness.
   */
  function refreshWorkspaceScope(): void {
    for (const queryKey of workspaceScopeKeys(workspaceId))
      refreshFiltered(queryKey, 'event-covered', eventCovered)
    refresh([accountQueryKeys.directoryAll, accountQueryKeys.inboxAll])
  }

  function resync(reason: string): void {
    // Current state is authoritative; a resync refetches it instead of guessing
    // from a stream that cannot prove continuity.
    diagnostics('resync', reason)
    refreshWorkspaceScope()
  }

  /** Event-covered workspace queries read before `connectedAt`, or still being read at it. */
  function refreshListsReadBefore(connectedAt: number): void {
    // The predicate reads the clock it was given, not the flush time. A read still on its way may
    // have been answered from before the server's head, so it is read again too.
    const before = (query: Query) =>
      eventCovered(query) &&
      ((query.state.dataUpdatedAt > 0 && query.state.dataUpdatedAt <= connectedAt) ||
        query.state.fetchStatus !== 'idle')
    const cache = queryClient.getQueryCache()
    for (const queryKey of workspaceScopeKeys(workspaceId))
      if (cache.findAll({ queryKey, predicate: before }).length > 0)
        refreshFiltered(queryKey, `before:${connectedAt}`, before)
    flushRefresh()
  }

  /**
   * Reads again what could not be read or refreshed while the server was away. The cursor is
   * already past the event that asked for a refresh, so no replay does.
   */
  function refreshFailedReads(): void {
    const cache = queryClient.getQueryCache()
    for (const queryKey of workspaceScopeKeys(workspaceId))
      if (cache.findAll({ queryKey, predicate: readFailed }).length > 0)
        refreshFiltered(queryKey, 'failed', readFailed)
    flushRefresh()
  }

  const refreshContext: WorkspaceEventRefreshContext = {
    get selfUserId() {
      return options.selfUserId?.() ?? undefined
    },
    channelIdForMessage: (messageId) => cachedMessageChannel(queryClient, workspaceId, messageId),
    readStateCovers: (eventType, payload) =>
      readStateReads === 0 && cachedReadStateCovers(queryClient, workspaceId, eventType, payload),
    readStateChanged: (channelId) => {
      ;(pendingReadState ??= new Set()).add(channelId)
      return true
    },
    messageAdded: (channelId, messageId) => {
      const messageIds = (pendingMessages ??= new Map()).get(channelId)
      if (messageIds) messageIds.add(messageId)
      else pendingMessages.set(channelId, new Set([messageId]))
      return true
    },
    readStateHoldsMessage: (channelId, messageId, sequence) =>
      cachedReadStateHoldsMessage(queryClient, workspaceId, channelId, messageId, sequence),
  }

  function diagnostics(event: WorkspaceEventDiagnostic['event'], reason?: string): void {
    options.onDiagnostic?.({
      cursorSequence: appliedSequence,
      event,
      ...(reason ? { reason } : {}),
    })
  }

  function applyEvent(
    envelope: Pick<WorkspaceEventEnvelope, 'eventType' | 'workspaceSequence'> &
      Partial<Pick<WorkspaceEventEnvelope, 'payload'>>,
    withheld = false,
    audienceChanged = false
  ): void {
    if (envelope.workspaceSequence <= appliedSequence) {
      // Duplicate delivery, or a replay of something already applied.
      return
    }
    if (audienceChanged) {
      clearWorkspaceAudienceData(queryClient, workspaceId)
      options.onAudienceChanged?.()
      // The refresh below is stamped with the audience it reads under. Solid shows a store write
      // only after a flush, so without one it took the old audience's stamp and was never shown.
      flush()
      refresh([...workspaceScopeKeys(workspaceId), accountQueryKeys.all])
    }
    if (envelope.workspaceSequence > appliedSequence + 1 && appliedSequence > 0) {
      // A gap means an event was missed; refreshing authoritative state is the
      // only safe recovery, and the cursor still advances so the stream resumes.
      const missing = envelope.workspaceSequence - appliedSequence - 1
      persistCursor(envelope.workspaceSequence)
      diagnostics('gap', `missing ${missing}`)
      refreshWorkspaceScope()
      return
    }
    persistCursor(envelope.workspaceSequence)
    diagnostics('applied')
    // From the archive on, the workspace's own reads answer 404; the refresh skips them.
    if (envelope.eventType === 'workspace.archived') retireWorkspace(queryClient, workspaceId)
    else if (envelope.eventType === 'workspace.reopened') restoreWorkspace(queryClient, workspaceId)
    // A withheld event (another project's, which this subscriber cannot see)
    // only advances the cursor: there is nothing of it to refresh.
    if (!withheld)
      refresh(queryKeysForEvent(workspaceId, envelope.eventType, envelope.payload, refreshContext))
  }

  function handleFrame(frame: {
    data: string
    event: string
    id: string | null
    retryMs: number | null
  }): void {
    if (frame.retryMs !== null) serverRetryMs = frame.retryMs
    if (frame.event === 'resync_required') {
      // The server mints a FRESH signed cursor on the resync frame precisely so
      // the client can resume from the new position. Dropping it meant the
      // client re-presented the very token the server had just rejected, so an
      // expired or out-of-window cursor produced a resync on every reconnect,
      // forever — the exact failure the cursor fix was meant to end.
      if (frame.id) persistCursorToken(frame.id)
      // The new cursor is anchored at the server head, which can be behind
      // our retained sequence. Await the next event to establish a baseline.
      persistCursor(0)
      resync('server')
      return
    }
    if (frame.event === 'stream_unavailable') {
      // Draining reconnects through the normal path so authorization is
      // re-checked. A revoked session or membership cannot succeed on retry with
      // the same credential, so the subscription stops instead of retrying.
      const reason = streamEndReason(frame.data)
      if (reason && TERMINAL_STREAM_REASONS.has(reason)) throw new StreamRevoked(reason)
      throw new StreamUnavailable(frame.data)
    }
    if (frame.event === 'workspace.position') {
      // A fresh subscriber's starting position: a cursor for the head, so a
      // later reconnect replays what it missed instead of starting cursorless.
      const sequence = sequenceFrameValue(frame.data)
      if (sequence === null) throw new StreamUnavailable('invalid position frame')
      if (sequence >= appliedSequence) {
        if (frame.id) persistCursorToken(frame.id)
        persistCursor(sequence)
      }
      return
    }
    if (frame.event === 'workspace.withheld' || frame.event === 'workspace.audience_changed') {
      let payload: unknown
      try {
        payload = JSON.parse(frame.data)
      } catch {
        throw new StreamUnavailable('invalid sequence frame')
      }
      if (
        typeof payload !== 'object' ||
        payload === null ||
        Object.keys(payload).length !== 1 ||
        !('workspaceSequence' in payload) ||
        typeof payload.workspaceSequence !== 'number' ||
        !Number.isSafeInteger(payload.workspaceSequence) ||
        payload.workspaceSequence <= 0
      ) {
        throw new StreamUnavailable('invalid sequence frame')
      }
      const previousSequence = appliedSequence
      applyEvent(
        { eventType: 'withheld', workspaceSequence: payload.workspaceSequence },
        true,
        frame.event === 'workspace.audience_changed'
      )
      if (frame.id && payload.workspaceSequence >= previousSequence) persistCursorToken(frame.id)
      return
    }
    if (frame.event !== 'workspace.event') return
    let payload: unknown
    try {
      payload = JSON.parse(frame.data)
    } catch {
      throw new StreamUnavailable('invalid event frame')
    }
    if (
      typeof payload !== 'object' ||
      payload === null ||
      !('workspaceSequence' in payload) ||
      typeof payload.workspaceSequence !== 'number' ||
      !Number.isSafeInteger(payload.workspaceSequence) ||
      payload.workspaceSequence <= 0 ||
      !('eventType' in payload) ||
      typeof payload.eventType !== 'string' ||
      payload.eventType.length === 0
    ) {
      throw new StreamUnavailable('invalid event frame')
    }
    // Stop on malformed frames before accepting a later cursor: otherwise a
    // reconnect would skip the unapplied event. Replayed older frames must not
    // move the signed cursor backwards either.
    const previousSequence = appliedSequence
    applyEvent({
      eventType: payload.eventType,
      payload:
        'payload' in payload && typeof payload.payload === 'object' && payload.payload !== null
          ? (payload.payload as Record<string, unknown>)
          : undefined,
      workspaceSequence: payload.workspaceSequence,
    })
    if (frame.id && payload.workspaceSequence >= previousSequence) persistCursorToken(frame.id)
  }

  async function connect(): Promise<void> {
    const connection = new AbortController()
    controller = connection
    const signal = connection.signal
    const cursor = resumeCursor
    heardAt = now()
    // Not `schedule`: that is the retry's own delay source.
    let silenceTimer = setTimeout(function check() {
      if (silent()) connection.abort()
      else silenceTimer = setTimeout(check, Math.max(1_000, heardAt + STREAM_SILENCE_MS - now()))
    }, STREAM_SILENCE_MS)
    // The stream URL may be relative (same-origin web) or absolute (desktop
    // against the cloud origin), so the cursor is appended rather than parsed
    // through URL(): a relative path is not a valid absolute URL in a browser.
    const target = cursor
      ? `${url}${url.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(cursor)}`
      : url

    let connectedAt = 0
    try {
      const response = await fetchImpl(target, {
        headers: { accept: 'text/event-stream', ...headers?.() },
        signal,
      })
      if (!response.ok || !response.body) {
        // Adea refuses in JSON. A web page comes from the network in between (a hotel's sign-in page).
        const webPage = /html/i.test(response.headers.get('content-type') ?? '')
        if (TERMINAL_HTTP_STATUSES.has(response.status) && !webPage)
          throw new StreamRevoked(`http-${response.status}`)
        throw new Error(`workspace event stream unavailable: ${response.status}`)
      }
      connectedAt = now()
      diagnostics('connected')
      // Without a cursor the server starts at its head, so an event committed
      // between a list read and this connect is never delivered. Lists read
      // before the connect refresh once; later reconnects carry a cursor. Every
      // connect repeats the reads that failed while the server was away.
      if (!cursor) refreshListsReadBefore(connectedAt)
      refreshFailedReads()

      const reader = response.body.getReader()
      const cancelReader = () => {
        void reader.cancel().catch(() => undefined)
      }
      signal.addEventListener('abort', cancelReader, { once: true })
      if (signal.aborted) cancelReader()
      const decoder = new TextDecoder()
      let buffer = ''
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done || signal.aborted || paused || stopped) break
          heardAt = now()
          for (let byteOffset = 0; byteOffset < value.length; byteOffset += DECODE_SLICE_BYTES) {
            const decoded = decoder.decode(
              value.subarray(byteOffset, byteOffset + DECODE_SLICE_BYTES),
              { stream: true }
            )
            let offset = 0
            // Bound each frame, not the transport chunk: one read may contain
            // many legitimate frames. Include a separator split between reads.
            while (offset < decoded.length) {
              const splitBoundary = buffer.endsWith('\n') && decoded[offset] === '\n'
              const boundary = splitBoundary ? offset - 1 : decoded.indexOf('\n\n', offset)
              const end = splitBoundary ? offset + 1 : boundary < 0 ? decoded.length : boundary + 2
              if (buffer.length + end - offset > MAX_WORKSPACE_EVENT_FRAME_LENGTH)
                throw new StreamUnavailable('event frame too large')
              buffer += decoded.slice(offset, end)
              offset = end
              if (boundary < 0 && !splitBoundary) break
              for (const frame of parseEventFrames(buffer)) handleFrame(frame)
              buffer = ''
            }
          }
          flushRefresh()
        }
      } catch (error) {
        controller.abort()
        throw error
      } finally {
        signal.removeEventListener('abort', cancelReader)
        reader.releaseLock()
      }
    } catch (error) {
      controller.abort()
      if (error instanceof StreamRevoked) {
        revoked = true
        diagnostics('stopped', error.message)
        if (error.message === 'membership-revoked')
          refresh([workspaceQueryKeys.list, workspaceQueryKeys.detail(workspaceId)])
      }
      // Otherwise falls through to the reconnect schedule below.
    } finally {
      clearTimeout(silenceTimer)
      // Anything queued before the stream dropped still applies: the cursor
      // for those events was already persisted.
      flushRefresh()
      if (connectedAt > 0 && now() - connectedAt >= STABLE_CONNECTION_MS) attempt = 0
      // Only an end without a reason is followed by a retry.
      diagnostics('disconnected', revoked ? 'stopped' : paused ? 'paused' : undefined)
    }
  }

  function armRetry(from: number = now()): void {
    cancelRetry?.()
    cancelRetry = undefined
    if (stopped || paused || retryAt === undefined) return
    const remaining = Math.max(0, retryAt - from)
    if (remaining === 0) {
      retryAt = undefined
      void run()
      return
    }
    cancelRetry = schedule(() => {
      cancelRetry = undefined
      retryAt = undefined
      void run()
    }, remaining)
  }

  function scheduleReconnect(): void {
    if (stopped || paused || revoked) return
    attempt += 1
    const delay = reconnectDelay(attempt, options.random ?? Math.random)
    // Hiding cancels the timer, not its deadline. Visibility and manual resume
    // must respect the pending backoff and the server's minimum retry delay.
    // One clock read: re-reading it in `armRetry` would shave any elapsed
    // millisecond off a minimum the server asked for.
    const from = now()
    retryAt = from + Math.max(delay, serverRetryMs ?? 0)
    armRetry(from)
  }

  async function run(): Promise<void> {
    if (stopped || paused) return
    // One stream at a time. `reconnect()` aborts the in-flight run, whose
    // `finally` would otherwise schedule a second reconnect on top of the new
    // one — two live subscriptions, both receiving events.
    if (inFlight) return
    inFlight = true
    try {
      await connect()
    } finally {
      inFlight = false
    }
    if (reconnectRequested) {
      reconnectRequested = false
      void run()
    } else scheduleReconnect()
  }

  function reconnectNow(): void {
    if (stopped || paused) return
    // An explicit reconnect or a return to the document is a new attempt after
    // a revocation: the credential may have been refreshed since.
    revoked = false
    cancelRetry?.()
    cancelRetry = undefined
    if (retryAt !== undefined) {
      armRetry()
      return
    }
    if (inFlight) {
      reconnectRequested = true
      controller?.abort()
    } else void run()
  }

  const removeVisibilityListener = visibility.subscribe(() => {
    const nextPaused = !visibility.isVisible()
    if (stopped) return
    if (nextPaused === paused) {
      // Back from a sleep, which stops the timers above too: replace a silent stream at once.
      if (!paused && silent()) reconnectNow()
      return
    }
    paused = nextPaused
    if (paused) {
      cancelRetry?.()
      cancelRetry = undefined
      reconnectRequested = false
      controller?.abort()
    } else reconnectNow()
  })

  void run()

  return {
    appliedSequence: () => appliedSequence,
    reconnect() {
      reconnectNow()
    },
    stop() {
      stopped = true
      removeVisibilityListener()
      reconnectRequested = false
      cancelRetry?.()
      controller?.abort()
    },
  }
}

class StreamUnavailable extends Error {}
/** The server or the HTTP answer says retrying with this credential cannot succeed. */
class StreamRevoked extends Error {}

function streamEndReason(data: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(data)
    return typeof parsed === 'object' &&
      parsed !== null &&
      'reason' in parsed &&
      typeof parsed.reason === 'string'
      ? parsed.reason
      : undefined
  } catch {
    return undefined
  }
}

/** The sequence of a `{"workspaceSequence": n}` frame, or null when it is malformed. */
function sequenceFrameValue(data: string): number | null {
  let payload: unknown
  try {
    payload = JSON.parse(data)
  } catch {
    return null
  }
  if (
    typeof payload !== 'object' ||
    payload === null ||
    Object.keys(payload).length !== 1 ||
    !('workspaceSequence' in payload) ||
    typeof payload.workspaceSequence !== 'number' ||
    !Number.isSafeInteger(payload.workspaceSequence) ||
    payload.workspaceSequence < 0
  )
    return null
  return payload.workspaceSequence
}
