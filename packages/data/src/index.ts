import type { AgentHqApiClient, ApiArtifactPage } from '@adea-ai/api-client'
import type { AccountDirectoryApiClient } from '@adea-ai/api-client/account-directory'
import type { AccountDirectoryPageInput } from '@adea-ai/types/account-directory'
import type { AgentSummary, ArtifactSummary, ChannelSummary, TaskSummary } from '@adea-ai/types'
import {
  MutationObserver,
  type QueryClient,
  type QueryFunctionContext,
  useQueryClient,
} from '@tanstack/solid-query'
import { pageIdle } from '@adea-ai/state/visible-interval'
import { createEffect, createMemo, createSignal, onCleanup } from 'solid-js'
import { useMutation, useQueries, useQuery } from './use-query'
import {
  appendArtifactPage,
  ARTIFACT_PAGE_LIMIT,
  mergeArtifactPage,
  missingArtifactIds,
} from './artifact-backfill'
import { readsWorkspace, restoreWorkspace, retireWorkspace } from './retired-workspaces'
import { audienceEpochNow } from './audience-epoch'
import { keptData } from './conversation-audience'
import {
  mergeMarkAnswer,
  registerReadStateReader,
  sharedReadState,
  type ReadStateResponse,
} from './read-state-delta'
import {
  accountQueryKeys,
  agentQueryKeys,
  artifactQueryKeys,
  channelQueryKeys,
  messageQueryKeys,
  projectQueryKeys,
  readStateQueryKeys,
  taskQueryKeys,
  workspaceQueryKeys,
  workspaceSearchQueryKeys,
  type MessagePageOptions,
} from './query-keys'
import { type MaybeAccessor, resolveAccessor } from './accessor'
import {
  invalidateChanged,
  querySnapshot,
  sameData,
  sameRecords,
  shareRecords,
  shareSnapshotList,
} from './query-snapshot'

export * from './query-keys'
export * from './artifact-backfill'

export { AgentHqQueryProvider, releaseWorkspaceCache } from './provider'
export {
  useMutation,
  useQueries,
  useQuery,
  type WorkspaceMutationResult,
  type WorkspaceQueriesOptions,
  type WorkspaceQueryOptions,
  type WorkspaceQueryResult,
} from './use-query'
export {
  retryWorkspaceEventStream,
  workspaceEventStreamStatus,
  type WorkspaceEventStreamStatus,
} from './event-stream-status'
export * from './dev-runtime'
export { keptData, settledConversationPage } from './conversation-audience'
export * from './sharing'

export type { MaybeAccessor } from './accessor'

/**
 * Reads settled query data.
 *
 * Solid Query backs every result's `data` with a resource. A read while the
 * query has not settled registers the nearest `Suspense` boundary, which
 * replaces that boundary's content with its fallback (the Start route has none,
 * so the workspace disappears), and a read of a query that failed throws its
 * error at the reader. Going through this guard makes a pending or failed query
 * render as "no data" — the behavior the workspace was built against — instead
 * of tearing the workspace down. A query that has loaded once keeps its data while
 * a later read fails (`keptData`), so an outage never empties what is on screen.
 */
export function settledData<TData>(
  result: Parameters<typeof keptData<TData>>[0]
): TData | undefined {
  return keptData(result)
}

/** How often the account summary polls for workspaces without an open stream. */
export const ACCOUNT_SUMMARY_REFETCH_INTERVAL_MS = 60_000

/**
 * A refetch interval ten times slower while nobody has touched the page for ten minutes: a window
 * left open all night must not spend the hosted database's daily quota on lists nobody reads. The
 * workspace query client reads the account's lists again as soon as the person is back.
 */
export const attendedRefetchInterval = (ms: number) => () => (pageIdle() ? ms * 10 : ms)

export const accountQueryOptions = {
  summary: (client: AgentHqApiClient) => ({
    queryKey: accountQueryKeys.summary,
    queryFn: () => client.accountSummary(),
    refetchInterval: attendedRefetchInterval(ACCOUNT_SUMMARY_REFETCH_INTERVAL_MS),
    refetchOnWindowFocus: true,
  }),
  /** One keyset page of the account-wide Agents directory (M11.03). */
  directory: (client: AccountDirectoryApiClient, input: AccountDirectoryPageInput = {}) => ({
    queryKey: accountQueryKeys.directory(input),
    queryFn: () => client.accountAgentDirectory(input),
  }),
  /** One keyset page of the account-wide conversation inbox (M11.03). */
  inbox: (client: AccountDirectoryApiClient, input: AccountDirectoryPageInput = {}) => ({
    queryKey: accountQueryKeys.inbox(input),
    queryFn: () => client.accountConversationInbox(input),
  }),
}

export const readStateQueryOptions = {
  detail: (client: AgentHqApiClient, workspaceId?: string) => ({
    queryKey: readStateQueryKeys.detail(workspaceId ?? ''),
    queryFn: async (context?: QueryFunctionContext) => {
      // The event stream reads only the conversations a message changed, and merges them in.
      if (context)
        registerReadStateReader(context.client, workspaceId!, (channelIds) =>
          client.getReadState(workspaceId!, { channelIds })
        )
      return sharedReadState(
        context?.client.getQueryData<ReadStateResponse>(context.queryKey),
        await client.getReadState(workspaceId!)
      )
    },
    enabled: Boolean(workspaceId),
  }),
}

/** The longest name search the server answers. */
const WORKSPACE_SEARCH_QUERY_LIMIT = 120

export const workspaceSearchQueryOptions = {
  search: (client: AgentHqApiClient, workspaceId?: string, query = '', enabled = true) => ({
    queryKey: workspaceSearchQueryKeys.search(workspaceId ?? '', query),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      client.searchWorkspace(workspaceId!, query, { limit: 30, signal }),
    // The server refuses anything longer: a pasted passage is looked for on this device only.
    enabled:
      enabled &&
      Boolean(workspaceId) &&
      query.trim().length >= 2 &&
      query.trim().length <= WORKSPACE_SEARCH_QUERY_LIMIT,
  }),
}

type ConversationMutationContext = Readonly<{ audienceEpoch: number }>

function conversationMutationContext(workspaceId: string): ConversationMutationContext {
  return { audienceEpoch: audienceEpochNow(workspaceId) }
}

function currentConversationMutation(workspaceId: string, context?: ConversationMutationContext) {
  return context !== undefined && context.audienceEpoch === audienceEpochNow(workspaceId)
}

/** The read marks one workspace is waiting on, and whether their answers can be taken as they are. */
type ReadMarks = { started: number; applied: number; pending: number; overlapped: boolean }
type ReadMarkContext = ConversationMutationContext &
  Readonly<{ order?: number; before?: ReadStateResponse }>
const readMarks = new WeakMap<QueryClient, Map<string, ReadMarks>>()

/**
 * How a read mark lands in the cached read state. Each answer is the whole workspace's read state,
 * so an answer that left the server before another mark, or a refresh that did, would make a
 * conversation already read unread again. An older mark's answer never replaces a newer one's, and
 * when marks or a refresh overlapped the read state is read once more after the last of them. What
 * the event stream brought while a mark was out stays (`mergeMarkAnswer`): the answer may be from
 * before it, and would hide another conversation's new message.
 */
function readMarkLifecycle(queryClient: QueryClient, workspaceId: string) {
  const queryKey = readStateQueryKeys.detail(workspaceId)
  let byWorkspace = readMarks.get(queryClient)
  if (!byWorkspace) readMarks.set(queryClient, (byWorkspace = new Map()))
  let marks = byWorkspace.get(workspaceId)
  if (!marks)
    byWorkspace.set(
      workspaceId,
      (marks = { started: 0, applied: 0, pending: 0, overlapped: false })
    )
  const state = marks
  return {
    onMutate: (): ReadMarkContext => {
      state.pending += 1
      if (state.pending > 1) state.overlapped = true
      return {
        ...conversationMutationContext(workspaceId),
        order: (state.started += 1),
        before: queryClient.getQueryData<ReadStateResponse>(queryKey),
      }
    },
    onSuccess: (
      result: ReadStateResponse,
      marked?: Readonly<{ channelId: string }> | void,
      context?: ReadMarkContext
    ) => {
      if (!currentConversationMutation(workspaceId, context)) return
      if (queryClient.getQueryState(queryKey)?.fetchStatus === 'fetching') state.overlapped = true
      const order = context?.order ?? state.started
      // One conversation's own answer replaces no other mark's, whichever comes first.
      if (order >= state.applied || result.partial) {
        state.applied = Math.max(order, state.applied)
        queryClient.setQueryData<ReadStateResponse>(queryKey, (previous) => {
          // An answer with the marked conversation alone never stands for the whole read state.
          if (result.partial && (!previous || !marked)) return previous
          if (!previous || (previous === context?.before && !result.partial))
            return sharedReadState(previous, result)
          const { merged, outdated } = mergeMarkAnswer(previous, marked?.channelId, result)
          if (outdated) state.overlapped = true
          return sharedReadState(previous, merged)
        })
      }
      // The account summary and inbox project this workspace's unread state.
      void invalidateAccountInbox(queryClient)
      void queryClient.invalidateQueries({ queryKey: accountQueryKeys.summary })
    },
    onSettled: () => {
      state.pending -= 1
      if (state.pending > 0 || !state.overlapped) return
      state.overlapped = false
      void invalidateChanged(queryClient, { queryKey })
    },
  }
}

export const readStateMutationOptions = {
  all: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: () => client.markAllRead(workspaceId),
    ...readMarkLifecycle(queryClient, workspaceId),
  }),
  channel: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (
      input: Readonly<{
        action: 'read' | 'unread'
        channelId: string
        lastReadSequence?: number
      }>
    ) =>
      client.setChannelReadState(workspaceId, input.channelId, {
        action: input.action,
        ...(input.lastReadSequence === undefined
          ? {}
          : { lastReadSequence: input.lastReadSequence }),
      }),
    ...readMarkLifecycle(queryClient, workspaceId),
  }),
  thread: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (
      input: Readonly<{
        action: 'read' | 'unread'
        channelId: string
        lastReadSequence?: number
        threadRootMessageId: string
      }>
    ) =>
      client.setThreadReadState(workspaceId, input.channelId, input.threadRootMessageId, {
        action: input.action,
        ...(input.lastReadSequence === undefined
          ? {}
          : { lastReadSequence: input.lastReadSequence }),
      }),
    ...readMarkLifecycle(queryClient, workspaceId),
  }),
}

type ArtifactListCache = Readonly<{
  workspace: string
  first: ApiArtifactPage
  named?: readonly ArtifactSummary[]
}>

/** The artifacts each mounted transcript names (`useArtifactBackfill`). */
const shownArtifacts = new WeakMap<QueryClient, Set<readonly string[]>>()

export const artifactQueryOptions = {
  list: (client: AgentHqApiClient, workspaceId?: string) => ({
    queryKey: artifactQueryKeys.list(workspaceId ?? ''),
    // Keep the server's cursor separate from any named rows resolved for transcript attachments.
    queryFn: async (context: { client: QueryClient }): Promise<ArtifactListCache> => {
      const workspace = workspaceId!
      const first = await client.listArtifactsPage(workspace, { limit: ARTIFACT_PAGE_LIMIT })
      // Those rows are read again before the new page is shown: without them every refresh showed an
      // attachment older than the page as "Unavailable Artifact" until the backfill asked again.
      const held = context.client.getQueryData<ArtifactListCache>(artifactQueryKeys.list(workspace))
      // Only while a transcript shows them: one left behind would cost a read at every refresh.
      const shown = shownArtifacts.get(context.client)
      const ids = missingArtifactIds(
        (held?.workspace === workspace ? (held.named ?? []) : [])
          .map(({ id }) => id)
          .filter((id) => !shown || [...shown].some((named) => named.includes(id))),
        first.artifacts
      ).slice(-ARTIFACT_PAGE_LIMIT)
      if (ids.length === 0) return { workspace, first }
      const named = await client.listArtifactsByIds(workspace, ids).catch(() => undefined)
      return named ? { workspace, first, named } : { workspace, first }
    },
    enabled: Boolean(workspaceId),
  }),
}

/** Channels per list request; the server's own bound. */
export const CHANNEL_LIST_PAGE_LIMIT = 256

/**
 * The whole channel list, read a bounded page at a time (`listChannelsPage`) and put in the order
 * the unpaged list used: by `sortOrder`, then id. A client without paging reads the bare list.
 */
async function listAllChannels(
  client: AgentHqApiClient,
  workspaceId: string
): Promise<readonly ChannelSummary[]> {
  if (typeof client.listChannelsPage !== 'function') return client.listChannels(workspaceId)
  const channels: ChannelSummary[] = []
  const seen = new Set<string>()
  let after: string | undefined
  for (;;) {
    const page = await client.listChannelsPage(workspaceId, {
      limit: CHANNEL_LIST_PAGE_LIMIT,
      ...(after ? { after } : {}),
    })
    for (const channel of page.channels)
      if (!seen.has(channel.id)) {
        seen.add(channel.id)
        channels.push(channel)
      }
    // A cursor that does not move on would never end; the pages read so far stand.
    if (!page.nextAfter || page.nextAfter === after) break
    after = page.nextAfter
  }
  return channels.toSorted(channelListOrder)
}

const channelListOrder = (left: ChannelSummary, right: ChannelSummary) =>
  left.sortOrder - right.sortOrder || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)

export const channelQueryOptions = {
  /**
   * A cue, not a read: it answers the time it was last refreshed and never asks the server. Message
   * events refresh it (the channel list carries nothing a message changes), so a view that
   * re-reads per-conversation state on message activity (Virtual view's lead turns) watches it.
   */
  activity: (workspaceId?: string) => ({
    queryKey: channelQueryKeys.activity(workspaceId ?? ''),
    queryFn: () => Date.now(),
    enabled: Boolean(workspaceId),
  }),
  detail: (client: AgentHqApiClient, workspaceId?: string, channelId?: string) => ({
    queryKey: channelQueryKeys.detail(workspaceId ?? '', channelId ?? ''),
    queryFn: () => client.getChannel(workspaceId!, channelId!),
    enabled: Boolean(workspaceId && channelId),
  }),
  list: (client: AgentHqApiClient, workspaceId?: string) => ({
    queryKey: channelQueryKeys.list(workspaceId ?? ''),
    queryFn: async (context?: QueryFunctionContext): Promise<ChannelList> => {
      const conversationAudienceEpoch = audienceEpochNow(workspaceId)
      const listed = await listAllChannels(client, workspaceId!)
      const previous = context?.client.getQueryData<ChannelList>(context.queryKey)
      const channels = shareRecords(previous, listed.map(querySnapshot))
      // Nothing changed: the previous list is the result, so readers see no update at all.
      if (
        previous &&
        previous.conversationAudienceEpoch === conversationAudienceEpoch &&
        previous.conversationWorkspaceId === workspaceId &&
        sameRecords(previous, channels)
      )
        return previous
      return Object.assign(channels, {
        conversationAudienceEpoch,
        conversationWorkspaceId: workspaceId,
      })
    },
    // query-core's array sharing would drop the audience fields on the array; the query function
    // shares unchanged channels itself (see query-snapshot).
    structuralSharing: false,
    enabled: Boolean(workspaceId),
  }),
}
/** The channel list with the audience generation it was read under. */
export type ChannelList = ChannelSummary[] &
  Readonly<{ conversationAudienceEpoch: number; conversationWorkspaceId: string | undefined }>
/** One message page with the audience generation it was read under. */
export type MessagePage = Awaited<ReturnType<AgentHqApiClient['listMessages']>> & {
  conversationAudienceEpoch?: number
}
export const messageQueryOptions = {
  detail: (client: AgentHqApiClient, workspaceId?: string, messageId?: string) => ({
    queryKey: messageQueryKeys.detail(workspaceId ?? '', messageId ?? ''),
    queryFn: () => client.getMessage(workspaceId!, messageId!),
    enabled: Boolean(workspaceId && messageId),
  }),
  list: (
    client: AgentHqApiClient,
    workspaceId?: string,
    channelId?: string,
    options: MessagePageOptions = {}
  ) => ({
    queryKey:
      Object.keys(options).length === 0
        ? messageQueryKeys.list(workspaceId ?? '', channelId ?? '')
        : messageQueryKeys.page(workspaceId ?? '', channelId ?? '', options),
    queryFn: async (context?: QueryFunctionContext): Promise<MessagePage> => {
      const conversationAudienceEpoch = audienceEpochNow(workspaceId)
      const page = await client.listMessages(workspaceId!, channelId!, options)
      const previous = context?.client.getQueryData<MessagePage>(context.queryKey)
      const messages = shareRecords(previous?.messages, page.messages)
      const next = { ...page, messages, conversationAudienceEpoch }
      // Nothing changed: keep the previous page, so readers see no update at all.
      if (
        previous &&
        sameRecords(previous.messages, messages) &&
        sameData({ ...previous, messages: [] }, { ...next, messages: [] })
      )
        return previous
      return querySnapshot(next)
    },
    enabled: Boolean(workspaceId && channelId),
  }),
}

/**
 * The cached channel list with a changed conversation's answer in it. The list is read again after
 * every change, but that read can fail or be slow, and a conversation just started must be listed
 * meanwhile: without its row the shell takes it for a deleted one and never sends its first message.
 */
function listWithChannel(list: ChannelList | undefined, channel: ChannelSummary, epoch: number) {
  if (!list || list.conversationAudienceEpoch !== epoch) return list
  const known = list.find(({ id }) => id === channel.id)
  if (known ? known.version >= channel.version : channel.lifecycleState !== 'active') return list
  const changed = querySnapshot(channel)
  const channels = known
    ? list.map((entry) => (entry === known ? changed : entry))
    : [...list, changed].toSorted(channelListOrder)
  return Object.assign(channels, {
    conversationAudienceEpoch: list.conversationAudienceEpoch,
    conversationWorkspaceId: list.conversationWorkspaceId,
  })
}

function channelMutationSuccess(queryClient: QueryClient, workspaceId: string) {
  return async (
    result: Awaited<ReturnType<AgentHqApiClient['getChannel']>>,
    _variables?: unknown,
    context?: ConversationMutationContext
  ) => {
    if (!currentConversationMutation(workspaceId, context)) return
    queryClient.setQueryData(channelQueryKeys.detail(workspaceId, result.channel.id), result)
    queryClient.setQueryData<ChannelList>(channelQueryKeys.list(workspaceId), (list) =>
      listWithChannel(list, result.channel, audienceEpochNow(workspaceId))
    )
    void invalidateAccountInbox(queryClient)
    await invalidateChanged(queryClient, { queryKey: channelQueryKeys.list(workspaceId) })
  }
}
export const channelMutationOptions = {
  archive: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (input: Readonly<{ channelId: string; expectedVersion: number }>) =>
      client.archiveChannel(workspaceId, input.channelId, input.expectedVersion),
    onMutate: () => conversationMutationContext(workspaceId),
    onSuccess: channelMutationSuccess(queryClient, workspaceId),
  }),
  direct: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (agentId: string) => client.createDirectAgentChannel(workspaceId, agentId),
    onMutate: () => conversationMutationContext(workspaceId),
    onSuccess: channelMutationSuccess(queryClient, workspaceId),
  }),
  directTopic: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (input: Parameters<AgentHqApiClient['createDirectAgentTopic']>[1]) =>
      client.createDirectAgentTopic(workspaceId, input),
    onMutate: () => conversationMutationContext(workspaceId),
    onSuccess: channelMutationSuccess(queryClient, workspaceId),
  }),
  group: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (input: Parameters<AgentHqApiClient['createGroupChannel']>[1]) =>
      client.createGroupChannel(workspaceId, input),
    onMutate: () => conversationMutationContext(workspaceId),
    onSuccess: channelMutationSuccess(queryClient, workspaceId),
  }),
  groupSelection: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (
      input: Readonly<{
        channelId: string
        expectedVersion: number
        selection: Parameters<AgentHqApiClient['setGroupSelection']>[2]
      }>
    ) =>
      client.setGroupSelection(
        workspaceId,
        input.channelId,
        input.selection,
        input.expectedVersion
      ),
    onMutate: () => conversationMutationContext(workspaceId),
    onSuccess: channelMutationSuccess(queryClient, workspaceId),
  }),
  convertToGroup: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (
      input: Readonly<{
        channelId: string
        expectedVersion: number
        selection: Parameters<AgentHqApiClient['convertToGroup']>[2]
      }>
    ) =>
      client.convertToGroup(workspaceId, input.channelId, input.selection, input.expectedVersion),
    onMutate: () => conversationMutationContext(workspaceId),
    onSuccess: channelMutationSuccess(queryClient, workspaceId),
  }),
  project: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (input: Parameters<AgentHqApiClient['createProjectChannel']>[1]) =>
      client.createProjectChannel(workspaceId, input),
    onMutate: () => conversationMutationContext(workspaceId),
    onSuccess: channelMutationSuccess(queryClient, workspaceId),
  }),
  update: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (
      input: Readonly<{
        channelId: string
        expectedVersion: number
        update: Parameters<AgentHqApiClient['updateChannel']>[2]
      }>
    ) => client.updateChannel(workspaceId, input.channelId, input.update, input.expectedVersion),
    onMutate: () => conversationMutationContext(workspaceId),
    onSuccess: channelMutationSuccess(queryClient, workspaceId),
  }),
}

function messageMutationSuccess(queryClient: QueryClient, workspaceId: string, channelId?: string) {
  return (
    result: Awaited<ReturnType<AgentHqApiClient['getMessage']>>,
    _variables?: unknown,
    context?: ConversationMutationContext
  ) => {
    if (!currentConversationMutation(workspaceId, context)) return
    queryClient.setQueryData(messageQueryKeys.detail(workspaceId, result.message.id), result)
    const targetChannelId = channelId ?? result.message.channelId
    void invalidateAccountInbox(queryClient)
    // Not awaited: the send is done. Waiting for this read kept the composer disabled for as long
    // as the read took, with its retries.
    void invalidateChanged(queryClient, {
      queryKey: messageQueryKeys.all(workspaceId, targetChannelId),
    })
  }
}
export const messageMutationOptions = {
  create: (
    client: AgentHqApiClient,
    queryClient: QueryClient,
    workspaceId: string,
    channelId: string
  ) => ({
    mutationFn: (input: Parameters<AgentHqApiClient['createMessage']>[2]) =>
      client.createMessage(workspaceId, channelId, input),
    onMutate: () => conversationMutationContext(workspaceId),
    onSuccess: messageMutationSuccess(queryClient, workspaceId, channelId),
  }),
  delete: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (input: Readonly<{ expectedVersion: number; messageId: string }>) =>
      client.deleteMessage(workspaceId, input.messageId, input.expectedVersion),
    onMutate: () => conversationMutationContext(workspaceId),
    onSuccess: messageMutationSuccess(queryClient, workspaceId),
  }),
  edit: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (
      input: Readonly<{
        edit: Parameters<AgentHqApiClient['editMessage']>[2]
        expectedVersion: number
        messageId: string
      }>
    ) => client.editMessage(workspaceId, input.messageId, input.edit, input.expectedVersion),
    onMutate: () => conversationMutationContext(workspaceId),
    onSuccess: messageMutationSuccess(queryClient, workspaceId),
  }),
}
export const taskQueryOptions = {
  detail: (client: AgentHqApiClient, workspaceId?: string, taskId?: string) => ({
    queryKey: taskQueryKeys.detail(workspaceId ?? '', taskId ?? ''),
    queryFn: () => client.getTask(workspaceId!, taskId!),
    enabled: Boolean(workspaceId && taskId),
  }),
  list: (client: AgentHqApiClient, workspaceId?: string) => ({
    queryKey: taskQueryKeys.list(workspaceId ?? ''),
    // Snapshot records, shared across refetches (see query-snapshot): a busy workspace lists
    // thousands of Tasks, and Solid's store walked and proxied every field of each.
    queryFn: async (context?: QueryFunctionContext) => {
      const cached = () =>
        context?.client.getQueryData<readonly TaskSummary[]>(taskQueryKeys.list(workspaceId!))
      const before = cached()
      const listed = await client.listTasks(workspaceId!)
      const now = cached()
      const known = context ? serverTasks(context.client, workspaceId!, now) : now
      const tasks = shareSnapshotList(now, keepNewerTasks(before, known, listed))
      return context ? overlayTaskWrites(context.client, workspaceId!, tasks) : tasks
    },
    enabled: Boolean(workspaceId),
  }),
}

/**
 * The listed Tasks, except where a write landed while the list was being read: its copy is newer
 * than the one the read answers with, and a Task it created may be missing from the answer.
 */
function keepNewerTasks(
  before: readonly TaskSummary[] | undefined,
  now: readonly TaskSummary[] | undefined,
  listed: readonly TaskSummary[]
): readonly TaskSummary[] {
  if (!now || now === before) return listed
  const known = new Map(before?.map((task) => [task.id, task]))
  const written = new Map(
    now.filter((task) => known.get(task.id) !== task).map((task) => [task.id, task])
  )
  if (!written.size) return listed
  const listedIds = new Set(listed.map(({ id }) => id))
  return [
    ...listed.map((task) => {
      const local = written.get(task.id)
      return local && local.version > task.version ? local : task
    }),
    ...now.filter(
      ({ id, lifecycleState }) =>
        !known.has(id) && !listedIds.has(id) && lifecycleState !== 'archived'
    ),
  ]
}

type TaskWrite = Readonly<{
  patch: (task: TaskSummary) => TaskSummary
  settle: () => void
  settled: Promise<void>
}>

/** One Task's writes still in flight, oldest first, over the server's last known copy of it. */
type PendingTask = {
  base: TaskSummary | undefined
  writes: TaskWrite[]
}

/** The workspace travels with the write: the hook's options follow a workspace switch. */
type TaskWriteContext = Readonly<{ workspaceId: string; write?: TaskWrite }>

const taskWrites = new WeakMap<QueryClient, Map<string, Map<string, PendingTask>>>()
function pendingTaskWrites(
  queryClient: QueryClient,
  workspaceId: string
): Map<string, PendingTask> {
  let workspaces = taskWrites.get(queryClient)
  if (!workspaces) {
    workspaces = new Map()
    taskWrites.set(queryClient, workspaces)
  }
  let pending = workspaces.get(workspaceId)
  if (!pending) {
    pending = new Map()
    workspaces.set(workspaceId, pending)
  }
  return pending
}

/**
 * The version each of this client's writes left, by the version it was sent against. Kept after
 * the write: the panel saves in several writes, and another can slip in between two of them.
 */
const taskVersions = new WeakMap<QueryClient, Map<string, Map<number, number>>>()
function writtenTaskVersions(queryClient: QueryClient, taskId: string): Map<number, number> {
  let tasks = taskVersions.get(queryClient)
  if (!tasks) {
    tasks = new Map()
    taskVersions.set(queryClient, tasks)
  }
  let versions = tasks.get(taskId)
  if (!versions) {
    versions = new Map()
    tasks.set(taskId, versions)
  }
  return versions
}

/**
 * Every row drawn with a write still in flight, so none is taken for the server's copy. Rows a
 * cancelled list read drew count too: they never reach the cache.
 */
const drawnTasks = new WeakSet<TaskSummary>()

/** Takes the server's copy of a Task and answers it with the writes still in flight applied. */
function showTaskWrites(entry: PendingTask, server: TaskSummary) {
  if (!drawnTasks.has(server) && server.version >= (entry.base?.version ?? 0)) entry.base = server
  if (!entry.base || !entry.writes.length) return entry.base
  // A snapshot, which structural sharing keeps as it is: a plain record would be cached as a copy.
  const drawn = querySnapshot(entry.writes.reduce((task, write) => write.patch(task), entry.base))
  drawnTasks.add(drawn)
  return drawn
}

/** The cached Tasks as the server last had them, without the writes in flight. */
function serverTasks(
  queryClient: QueryClient,
  workspaceId: string,
  tasks: readonly TaskSummary[] | undefined
): readonly TaskSummary[] | undefined {
  const pending = pendingTaskWrites(queryClient, workspaceId)
  return pending.size ? tasks?.map((task) => pending.get(task.id)?.base ?? task) : tasks
}

/** A list read while a write is in flight still shows that write. */
function overlayTaskWrites(
  queryClient: QueryClient,
  workspaceId: string,
  tasks: readonly TaskSummary[]
): readonly TaskSummary[] {
  const pending = pendingTaskWrites(queryClient, workspaceId)
  if (!pending.size) return tasks
  return tasks.map((task) => {
    const entry = pending.get(task.id)
    return (entry && showTaskWrites(entry, task)) ?? task
  })
}

/** Redraws one cached Task from its server copy and its writes in flight. */
function redrawTask(queryClient: QueryClient, workspaceId: string, entry: PendingTask, id: string) {
  queryClient.setQueryData<readonly TaskSummary[]>(taskQueryKeys.list(workspaceId), (tasks) =>
    tasks?.map((task) => (task.id === id ? (showTaskWrites(entry, task) ?? task) : task))
  )
}

function finishTaskWrite(
  queryClient: QueryClient,
  workspaceId: string,
  taskId: string,
  write?: TaskWrite
) {
  const pending = pendingTaskWrites(queryClient, workspaceId)
  const entry = pending.get(taskId)
  if (entry && write) {
    entry.writes = entry.writes.filter((candidate) => candidate !== write)
    redrawTask(queryClient, workspaceId, entry, taskId)
    if (!entry.writes.length) pending.delete(taskId)
  }
  write?.settle()
  // One refetch once the last write lands, not one per write.
  if (pending.size === 0)
    void queryClient.invalidateQueries({ queryKey: taskQueryKeys.list(workspaceId) })
}

/**
 * Settles a Task write. The server's copy of the Task replaces the cached row
 * at once, so a caller awaiting the mutation sees the board in its final state
 * without waiting for a list refetch; the refetch still runs, in the background,
 * to pick up anything else the write changed (dependants, ordering).
 */
function taskMutationSuccess(queryClient: QueryClient, hookWorkspaceId: string) {
  return async (
    result: Awaited<ReturnType<AgentHqApiClient['getTask']>>,
    _input?: unknown,
    context?: TaskWriteContext
  ) => {
    const { task } = result
    const workspaceId = context?.workspaceId ?? hookWorkspaceId
    queryClient.setQueryData<typeof result>(
      taskQueryKeys.detail(workspaceId, task.id),
      (current) => (current && current.task.version > task.version ? current : result)
    )
    const entry = pendingTaskWrites(queryClient, workspaceId).get(task.id)
    queryClient.setQueryData<readonly TaskSummary[]>(taskQueryKeys.list(workspaceId), (tasks) => {
      if (!tasks) return tasks
      if (!tasks.some(({ id }) => id === task.id))
        // The list holds no archived Tasks: a refetch that already dropped this one stands.
        return task.lifecycleState === 'archived' ? tasks : [...tasks, task]
      return tasks.map((row) => {
        if (row.id !== task.id) return row
        if (entry) return showTaskWrites(entry, task) ?? row
        return row.version <= task.version ? task : row
      })
    })
    finishTaskWrite(queryClient, workspaceId, task.id, context?.write)
  }
}

/** How long a write waits for the ones before it on the same Task before it is refused. */
const TASK_WRITE_WAIT_MS = 15_000

/** Resolves once the earlier writes have settled, or refuses the write that waits for them. */
async function earlierTaskWrites(writes: readonly Promise<void>[]): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error('An earlier change to this task has not been saved yet.')),
      TASK_WRITE_WAIT_MS
    )
  })
  try {
    await Promise.race([Promise.all(writes), late])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * How each write is sent, fixed when it is made. Query runs a write that was paused offline with
 * the hook's options of the moment, which name another workspace after a switch.
 */
const taskSends = new WeakMap<object, () => Promise<ApiTaskResult>>()
type ApiTaskResult = Awaited<ReturnType<AgentHqApiClient['getTask']>>

/**
 * A write to one Task. `patch` shows it in the cached list before the server answers, so a card
 * dropped on a lane lands there immediately; a refused write takes only its own change back, and
 * the caller still receives the error to explain why.
 *
 * Writes to the same Task are sent one at a time. The server checks each against the version the
 * person saw, so one made while another was in flight is sent against the version that one left.
 * A change by anyone else still refuses it.
 */
function taskWrite<
  Input extends Readonly<{ command: Readonly<{ expectedVersion?: number }>; taskId: string }>,
>(
  queryClient: QueryClient,
  workspaceId: string,
  send: (input: Input) => ReturnType<AgentHqApiClient['getTask']>,
  patch: (task: TaskSummary, input: Input) => TaskSummary = (task) => task
) {
  const listKey = taskQueryKeys.list(workspaceId)
  const sendInTurn = async (input: Input, earlier: readonly Promise<void>[] = []) => {
    if (earlier.length) await earlierTaskWrites(earlier)
    const written = writtenTaskVersions(queryClient, input.taskId)
    const expectedVersion = input.command.expectedVersion
    let version = expectedVersion
    while (version !== undefined && written.has(version)) version = written.get(version)
    const result = await send(
      version === expectedVersion
        ? input
        : { ...input, command: { ...input.command, expectedVersion: version } }
    )
    if (version !== undefined && result.task.version > version)
      written.set(version, result.task.version)
    return result
  }
  return {
    onMutate: async (input: Input): Promise<TaskWriteContext> => {
      await queryClient.cancelQueries({ queryKey: listKey })
      const pending = pendingTaskWrites(queryClient, workspaceId)
      const entry: PendingTask = pending.get(input.taskId) ?? {
        base: undefined,
        writes: [],
      }
      pending.set(input.taskId, entry)
      const earlier = entry.writes.map((write) => write.settled)
      taskSends.set(input, () => sendInTurn(input, earlier))
      const { promise: settled, resolve: settle } = Promise.withResolvers<void>()
      const write: TaskWrite = { patch: (task) => patch(task, input), settle, settled }
      entry.writes.push(write)
      redrawTask(queryClient, workspaceId, entry, input.taskId)
      return { workspaceId, write }
    },
    mutationFn: (input: Input) => taskSends.get(input)?.() ?? sendInTurn(input),
    onError: (_error: unknown, input: Input, context: TaskWriteContext | undefined) => {
      if (!context) return
      finishTaskWrite(queryClient, context.workspaceId, input.taskId, context.write)
      void queryClient.invalidateQueries({
        queryKey: taskQueryKeys.detail(context.workspaceId, input.taskId),
      })
    },
    onSuccess: taskMutationSuccess(queryClient, workspaceId),
  }
}

const toLifecycleState =
  (lifecycleState: TaskSummary['lifecycleState']) =>
  (task: TaskSummary): TaskSummary => ({ ...task, lifecycleState })

type TaskCommandInput = Readonly<{
  command: Parameters<AgentHqApiClient['queueTask']>[2]
  taskId: string
}>

type TaskCreateInput = Readonly<{
  command: Parameters<AgentHqApiClient['createTask']>[2]
  task: Parameters<AgentHqApiClient['createTask']>[1]
}>

export const taskMutationOptions = {
  archive: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) =>
    taskWrite(
      queryClient,
      workspaceId,
      (input: TaskCommandInput) => client.archiveTask(workspaceId, input.taskId, input.command),
      toLifecycleState('archived')
    ),
  artifacts: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) =>
    taskWrite(
      queryClient,
      workspaceId,
      (
        input: Readonly<{
          command: Parameters<AgentHqApiClient['setTaskArtifactReferences']>[3]
          artifactRefs: readonly string[]
          taskId: string
        }>
      ) =>
        client.setTaskArtifactReferences(
          workspaceId,
          input.taskId,
          input.artifactRefs,
          input.command
        )
    ),
  assign: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) =>
    taskWrite(
      queryClient,
      workspaceId,
      (
        input: Readonly<{
          command: Parameters<AgentHqApiClient['assignTask']>[3]
          agentId: string | null
          taskId: string
        }>
      ) => client.assignTask(workspaceId, input.taskId, input.agentId, input.command),
      (task, input) => ({ ...task, agentId: input.agentId ?? undefined })
    ),
  cancel: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) =>
    taskWrite(
      queryClient,
      workspaceId,
      (input: TaskCommandInput) => client.cancelTask(workspaceId, input.taskId, input.command),
      toLifecycleState('cancelled')
    ),
  conversation: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) =>
    taskWrite(
      queryClient,
      workspaceId,
      (
        input: Readonly<{
          command: Parameters<AgentHqApiClient['setTaskConversationReferences']>[3]
          conversation: Parameters<AgentHqApiClient['setTaskConversationReferences']>[2]
          taskId: string
        }>
      ) =>
        client.setTaskConversationReferences(
          workspaceId,
          input.taskId,
          input.conversation,
          input.command
        )
    ),
  create: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (input: TaskCreateInput) =>
      taskSends.get(input)?.() ?? client.createTask(workspaceId, input.task, input.command),
    onMutate: (input: TaskCreateInput): TaskWriteContext => {
      taskSends.set(input, () => client.createTask(workspaceId, input.task, input.command))
      return { workspaceId }
    },
    onSuccess: taskMutationSuccess(queryClient, workspaceId),
  }),
  dependencies: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) =>
    taskWrite(
      queryClient,
      workspaceId,
      (
        input: Readonly<{
          command: Parameters<AgentHqApiClient['setTaskDependencies']>[3]
          dependencyIds: readonly string[]
          taskId: string
        }>
      ) => client.setTaskDependencies(workspaceId, input.taskId, input.dependencyIds, input.command)
    ),
  followUp: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) =>
    taskWrite(
      queryClient,
      workspaceId,
      (
        input: Readonly<{
          command: Parameters<AgentHqApiClient['setTaskFollowUp']>[3]
          followUp: Parameters<AgentHqApiClient['setTaskFollowUp']>[2]
          taskId: string
        }>
      ) => client.setTaskFollowUp(workspaceId, input.taskId, input.followUp, input.command)
    ),
  moveProject: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) =>
    taskWrite(
      queryClient,
      workspaceId,
      (
        input: Readonly<{
          command: Parameters<AgentHqApiClient['moveTaskToProject']>[3]
          projectId: string | null
          taskId: string
        }>
      ) => client.moveTaskToProject(workspaceId, input.taskId, input.projectId, input.command),
      (task, input) => ({ ...task, projectId: input.projectId ?? undefined })
    ),
  queue: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) =>
    taskWrite(
      queryClient,
      workspaceId,
      (input: TaskCommandInput) => client.queueTask(workspaceId, input.taskId, input.command),
      toLifecycleState('queued')
    ),
  review: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) =>
    taskWrite(
      queryClient,
      workspaceId,
      (input: TaskCommandInput) => client.reviewTask(workspaceId, input.taskId, input.command),
      toLifecycleState('in_review')
    ),
  start: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) =>
    taskWrite(
      queryClient,
      workspaceId,
      (input: TaskCommandInput) => client.startTask(workspaceId, input.taskId, input.command),
      toLifecycleState('in_progress')
    ),
  complete: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) =>
    taskWrite(
      queryClient,
      workspaceId,
      (input: TaskCommandInput) => client.completeTask(workspaceId, input.taskId, input.command),
      toLifecycleState('completed')
    ),
  update: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) =>
    taskWrite(
      queryClient,
      workspaceId,
      (
        input: Readonly<{
          command: Parameters<AgentHqApiClient['updateTask']>[3]
          update: Parameters<AgentHqApiClient['updateTask']>[2]
          taskId: string
        }>
      ) => client.updateTask(workspaceId, input.taskId, input.update, input.command),
      (task, input) => ({
        ...task,
        kind: input.update.kind ?? task.kind,
        objective: input.update.objective ?? task.objective,
        priority: input.update.priority ?? task.priority,
        title: input.update.title ?? task.title,
      })
    ),
}
export const agentQueryOptions = {
  detail: (client: AgentHqApiClient, workspaceId?: string, agentId?: string) => ({
    queryKey: agentQueryKeys.detail(workspaceId ?? '', agentId ?? ''),
    queryFn: () => client.getAgent(workspaceId!, agentId!),
    enabled: Boolean(workspaceId && agentId),
  }),
  list: (client: AgentHqApiClient, workspaceId?: string) => ({
    queryKey: agentQueryKeys.list(workspaceId ?? ''),
    // Snapshot records, shared across refetches (see query-snapshot): the sidebars, the map and
    // every conversation label read agents, and each read went through a store proxy.
    queryFn: async (context?: QueryFunctionContext) =>
      shareSnapshotList(
        context?.client.getQueryData<readonly AgentSummary[]>(context.queryKey),
        await client.listAgents(workspaceId!)
      ),
    enabled: Boolean(workspaceId),
  }),
}
export const agentMutationOptions = {
  assignProject: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (
      input: Readonly<{ agentId: string; expectedRevision: number; projectId: string | null }>
    ) =>
      client.assignAgentToProject(workspaceId, input.agentId, {
        expectedRevision: input.expectedRevision,
        projectId: input.projectId,
      }),
    onSuccess: async (result: Awaited<ReturnType<AgentHqApiClient['assignAgentToProject']>>) => {
      queryClient.setQueryData(agentQueryKeys.detail(workspaceId, result.agent.id), result)
      await invalidateAgentDirectory(queryClient, workspaceId)
    },
    onError: () => refreshRefusedAgent(queryClient, workspaceId),
  }),
  create: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    // The same key answers the Agent it already made, so a retry never makes a second one.
    mutationFn: ({
      idempotencyKey,
      ...input
    }: Parameters<AgentHqApiClient['createAgent']>[1] & Readonly<{ idempotencyKey?: string }>) =>
      client.createAgent(workspaceId, input, idempotencyKey),
    onSuccess: async (result: Awaited<ReturnType<AgentHqApiClient['createAgent']>>) => {
      queryClient.setQueryData(agentQueryKeys.detail(workspaceId, result.agent.id), result)
      await invalidateAgentDirectory(queryClient, workspaceId)
    },
  }),
  archive: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (agentId: string) => client.archiveAgent(workspaceId, agentId),
    onSuccess: async (_result: unknown, agentId: string) => {
      queryClient.removeQueries({ queryKey: agentQueryKeys.detail(workspaceId, agentId) })
      await invalidateAgentDirectory(queryClient, workspaceId)
    },
    onError: () => refreshRefusedAgent(queryClient, workspaceId),
  }),
  profile: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (
      input: Readonly<{
        agentId: string
        profile: Parameters<AgentHqApiClient['changeAgentProfile']>[2]
      }>
    ) => client.changeAgentProfile(workspaceId, input.agentId, input.profile),
    onSuccess: async (result: Awaited<ReturnType<AgentHqApiClient['changeAgentProfile']>>) => {
      queryClient.setQueryData(agentQueryKeys.detail(workspaceId, result.agent.id), result)
      await invalidateAgentDirectory(queryClient, workspaceId)
    },
    onError: () => refreshRefusedAgent(queryClient, workspaceId),
  }),
  presentation: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (
      input: Readonly<{
        agentId: string
        presentation: Parameters<AgentHqApiClient['updateAgentPresentation']>[2]
      }>
    ) => client.updateAgentPresentation(workspaceId, input.agentId, input.presentation),
    onSuccess: async (result: Awaited<ReturnType<AgentHqApiClient['updateAgentPresentation']>>) => {
      queryClient.setQueryData(agentQueryKeys.detail(workspaceId, result.agent.id), result)
      await invalidateAgentDirectory(queryClient, workspaceId)
    },
    onError: () => refreshRefusedAgent(queryClient, workspaceId),
  }),
}

/**
 * Agent writes change both their workspace roster and the account search. Only
 * the roster is awaited: the account list is supplemental, so a slow or failing
 * account query must never hold a save open.
 */
async function invalidateAgentDirectory(queryClient: QueryClient, workspaceId: string) {
  void queryClient.invalidateQueries({ queryKey: accountQueryKeys.directoryAll })
  await queryClient.invalidateQueries({ queryKey: agentQueryKeys.all(workspaceId) })
}

/**
 * A refused Agent write usually means it changed or went away elsewhere: the list is read again, so
 * opening the Agent once more starts from what it is now instead of being refused the same way.
 */
function refreshRefusedAgent(queryClient: QueryClient, workspaceId: string) {
  void invalidateAgentDirectory(queryClient, workspaceId)
}

/** Fire and forget for the same reason: supplemental account rows never gate a write. */
function invalidateAccountInbox(queryClient: QueryClient) {
  return queryClient.invalidateQueries({ queryKey: accountQueryKeys.inboxAll })
}

export const projectQueryOptions = {
  archived: (client: AgentHqApiClient, workspaceId?: string) => ({
    queryKey: projectQueryKeys.archived(workspaceId ?? ''),
    queryFn: () => client.listArchivedProjects(workspaceId!),
    enabled: Boolean(workspaceId),
  }),
  detail: (client: AgentHqApiClient, workspaceId?: string, projectId?: string) => ({
    queryKey: projectQueryKeys.detail(workspaceId ?? '', projectId ?? ''),
    queryFn: () => client.getProject(workspaceId!, projectId!),
    enabled: Boolean(workspaceId && projectId),
  }),
  list: (client: AgentHqApiClient, workspaceId?: string) => ({
    queryKey: projectQueryKeys.list(workspaceId ?? ''),
    queryFn: () => client.listProjects(workspaceId!),
    enabled: Boolean(workspaceId),
  }),
}

/**
 * A project write that moves the project in or out of the workspace: its list, its chats and
 * their unread state. Local project writes have no hosted event stream to refresh their chats.
 */
function invalidateProjectScope(queryClient: QueryClient, workspaceId: string) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: projectQueryKeys.all(workspaceId) }),
    queryClient.invalidateQueries({ queryKey: channelQueryKeys.all(workspaceId) }),
    queryClient.invalidateQueries({ queryKey: readStateQueryKeys.detail(workspaceId) }),
  ])
}

export const projectMutationOptions = {
  archive: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (projectId: string) => client.archiveProject(workspaceId, projectId),
    onSuccess: async (_result: unknown, projectId: string) => {
      queryClient.removeQueries({ queryKey: projectQueryKeys.detail(workspaceId, projectId) })
      await invalidateProjectScope(queryClient, workspaceId)
    },
  }),
  restore: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (
      variables: Readonly<{
        input: Parameters<AgentHqApiClient['restoreProject']>[2]
        projectId: string
      }>
    ) => client.restoreProject(workspaceId, variables.projectId, variables.input),
    onSuccess: async (
      result: Awaited<ReturnType<AgentHqApiClient['restoreProject']>>,
      variables: Readonly<{ projectId: string }>
    ) => {
      queryClient.setQueryData(projectQueryKeys.detail(workspaceId, variables.projectId), result)
      await invalidateProjectScope(queryClient, workspaceId)
    },
  }),
  create: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (input: Parameters<AgentHqApiClient['createProject']>[1]) =>
      client.createProject(workspaceId, input),
    onSuccess: async (result: Awaited<ReturnType<AgentHqApiClient['createProject']>>) => {
      queryClient.setQueryData(projectQueryKeys.detail(workspaceId, result.project.id), result)
      await invalidateProjectScope(queryClient, workspaceId)
    },
  }),
  delete: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (projectId: string) => client.deleteProject(workspaceId, projectId),
    onSuccess: async (_result: unknown, projectId: string) => {
      queryClient.removeQueries({ queryKey: projectQueryKeys.detail(workspaceId, projectId) })
      await invalidateProjectScope(queryClient, workspaceId)
    },
  }),
  reorder: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (projectIds: readonly string[]) => client.reorderProjects(workspaceId, projectIds),
    onSuccess: (result: Awaited<ReturnType<AgentHqApiClient['reorderProjects']>>) => {
      queryClient.setQueryData(projectQueryKeys.list(workspaceId), result)
    },
  }),
  update: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (
      input: Readonly<{
        projectId: string
        update: Parameters<AgentHqApiClient['updateProject']>[2]
      }>
    ) => client.updateProject(workspaceId, input.projectId, input.update),
    onSuccess: async (result: Awaited<ReturnType<AgentHqApiClient['updateProject']>>) => {
      queryClient.setQueryData(projectQueryKeys.detail(workspaceId, result.project.id), result)
      await queryClient.invalidateQueries({ queryKey: projectQueryKeys.list(workspaceId) })
    },
  }),
}

type WorkspaceBootstrap = Awaited<ReturnType<AgentHqApiClient['bootstrapWorkspace']>>

/**
 * Adds a workspace to the bootstrap, which the open workspace is resolved from and which is never
 * read again in a session. One created, joined, restored or reopened since then is missing from it.
 */
export function addBootstrapWorkspace(
  queryClient: QueryClient,
  workspace: WorkspaceBootstrap['workspaces'][number]
): void {
  queryClient.setQueryData(
    workspaceQueryKeys.bootstrap,
    (current: WorkspaceBootstrap | undefined) =>
      current && !current.workspaces.some(({ id }) => id === workspace.id)
        ? {
            ...current,
            activeWorkspace: current.activeWorkspace ?? workspace,
            workspaces: [...current.workspaces, workspace],
          }
        : current
  )
}

export const workspaceMutationOptions = {
  claim: (client: AgentHqApiClient, queryClient: QueryClient) => ({
    mutationFn: (temporaryCredential: string) =>
      client.claimTemporaryWorkspace(temporaryCredential),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.all })
    },
  }),
  create: (client: AgentHqApiClient, queryClient: QueryClient) => ({
    mutationFn: (input: Parameters<AgentHqApiClient['createWorkspace']>[0]) =>
      client.createWorkspace(input),
    onSuccess: async (result: Awaited<ReturnType<AgentHqApiClient['createWorkspace']>>) => {
      addBootstrapWorkspace(queryClient, result.workspace)
      await queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.list })
      queryClient.setQueryData(workspaceQueryKeys.detail(result.workspace.id), {
        workspace: result.workspace,
        agents: [],
        tasks: [],
      })
    },
  }),
  importPortable: (client: AgentHqApiClient, queryClient: QueryClient) => ({
    mutationFn: (bundleText: string) => client.importWorkspace(bundleText),
    onSuccess: async () => {
      // The restored workspace joins the owner's list under its own ID; the list refetch is how
      // the sidebar and the workspace switcher learn about it.
      await queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.list })
    },
  }),
  update: (client: AgentHqApiClient, queryClient: QueryClient) => ({
    mutationFn: (
      input: Readonly<{
        update: Parameters<AgentHqApiClient['updateWorkspace']>[1]
        workspaceId: string
      }>
    ) => client.updateWorkspace(input.workspaceId, input.update),
    onSuccess: async (result: Awaited<ReturnType<AgentHqApiClient['updateWorkspace']>>) => {
      // Bootstrap establishes the session and is never refetched for a field
      // change, so its copy of the summary is patched in place.
      queryClient.setQueryData(
        workspaceQueryKeys.bootstrap,
        (current: Awaited<ReturnType<AgentHqApiClient['bootstrapWorkspace']>> | undefined) =>
          current && {
            ...current,
            activeWorkspace:
              current.activeWorkspace?.id === result.workspace.id
                ? result.workspace
                : current.activeWorkspace,
            workspaces: current.workspaces.map((workspace) =>
              workspace.id === result.workspace.id ? result.workspace : workspace
            ),
          }
      )
      await queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.list })
      await queryClient.invalidateQueries({
        queryKey: workspaceQueryKeys.detail(result.workspace.id),
      })
    },
    // A stale version stays refused until the list brings the current one.
    onError: async (error: unknown) => {
      if ((error as { status?: unknown } | null)?.status === 409)
        await queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.list })
    },
  }),
  archive: (client: AgentHqApiClient, queryClient: QueryClient) => ({
    mutationFn: (input: Readonly<{ confirmed: true; workspaceId: string }>) =>
      client.archiveWorkspace(input.workspaceId, { confirmed: input.confirmed }),
    // The archive commits before its answer arrives, and the workspace's reads answer 404 from
    // then on. A read that starts while the archive is in flight would race it, so none starts.
    onMutate: (input: Readonly<{ confirmed: true; workspaceId: string }>) => {
      retireWorkspace(queryClient, input.workspaceId)
    },
    onError: (_error: unknown, input: Readonly<{ confirmed: true; workspaceId: string }>) => {
      restoreWorkspace(queryClient, input.workspaceId)
    },
    onSuccess: async (
      _result: unknown,
      input: Readonly<{ confirmed: true; workspaceId: string }>
    ) => {
      // The archived workspace's own reads now 404. Views keep its ID until the refreshed
      // workspace list moves the shell away, and a view that mounts or re-reads its options in
      // that window would ask the server again, so its reads stay switched off.
      retireWorkspace(queryClient, input.workspaceId)
      const archivedWorkspace = { predicate: workspaceScopedQuery(input.workspaceId) }
      await queryClient.cancelQueries(archivedWorkspace)
      await queryClient.invalidateQueries({
        queryKey: workspaceQueryKeys.all,
        predicate: (query) => !archivedWorkspace.predicate(query),
      })
      queryClient.removeQueries(archivedWorkspace)
    },
  }),
  reopen: (client: AgentHqApiClient, queryClient: QueryClient) => ({
    mutationFn: (workspaceId: string) => client.reopenWorkspace(workspaceId),
    onSuccess: async (
      result: Awaited<ReturnType<AgentHqApiClient['reopenWorkspace']>>,
      workspaceId: string
    ) => {
      restoreWorkspace(queryClient, workspaceId)
      restoreWorkspace(queryClient, result.workspace.id)
      await queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.all })
      await queryClient.invalidateQueries({
        queryKey: workspaceQueryKeys.detail(result.workspace.id),
      })
    },
  }),
  reorder: (client: AgentHqApiClient, queryClient: QueryClient) => ({
    mutationFn: (workspaceIds: readonly string[]) => client.reorderWorkspaces(workspaceIds),
    // A list or bootstrap fetch that began before the save carries the previous
    // order; if it landed after the save it would put that order back.
    onMutate: async () => {
      await cancelWorkspaceMembershipQueries(queryClient)
    },
    onSuccess: async (workspaces: Awaited<ReturnType<AgentHqApiClient['reorderWorkspaces']>>) => {
      // A fetch started while the save was in flight may also predate it.
      await cancelWorkspaceMembershipQueries(queryClient)
      queryClient.setQueryData(workspaceQueryKeys.list, workspaces)
      queryClient.setQueryData(
        workspaceQueryKeys.bootstrap,
        (current: Awaited<ReturnType<AgentHqApiClient['bootstrapWorkspace']>> | undefined) =>
          current && {
            ...current,
            workspaces,
            activeWorkspace:
              workspaces.find((workspace) => workspace.id === current.activeWorkspace?.id) ??
              workspaces.find((workspace) => workspace.isPersonal) ??
              workspaces[0] ??
              null,
          }
      )
    },
    // The server refuses an order that is not exactly the member's live set (409).
    // Until the cached membership is refreshed, a retry would send the same stale
    // ids and be refused again, so the refresh finishes before the failure is
    // reported.
    onError: async (error: unknown) => {
      if ((error as { status?: unknown } | null)?.status !== 409) return
      // A read that began during the failed save may carry the old membership, and
      // fetchQuery would hand its promise back as the refresh. Drop it first.
      await cancelWorkspaceMembershipQueries(queryClient)
      // Fetched directly, so the cache refreshes whether or not a view is observing it.
      await Promise.allSettled([
        queryClient.fetchQuery({ ...workspaceQueryOptions.list(client), staleTime: 0 }),
        queryClient.fetchQuery({ ...workspaceQueryOptions.bootstrap(client), staleTime: 0 }),
      ])
    },
  }),
}

function cancelWorkspaceMembershipQueries(queryClient: QueryClient) {
  return Promise.all([
    queryClient.cancelQueries({ queryKey: workspaceQueryKeys.list }),
    queryClient.cancelQueries({ queryKey: workspaceQueryKeys.bootstrap }),
  ])
}

/**
 * Matches every cached read that belongs to one workspace: its detail, everything keyed under it,
 * and its dev runtime. Not the shared list, bootstrap or archived listing.
 */
function workspaceScopedQuery(workspaceId: string) {
  return (query: { queryKey: readonly unknown[] }) => readsWorkspace(query.queryKey, workspaceId)
}

export const workspaceDeleteMutationOptions = (
  client: AgentHqApiClient,
  queryClient: QueryClient
) => ({
  onError: async (_error: unknown, input: { workspaceId: string }) => {
    // Recover the authoritative name/version after conflicts, and reconcile
    // an uncertain network outcome before another confirmation attempt.
    await queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.bootstrap })
    await queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.list })
    await queryClient.invalidateQueries({
      queryKey: workspaceQueryKeys.detail(input.workspaceId),
    })
  },
  mutationFn: (
    input: Readonly<{
      workspaceId: string
      confirmation: Parameters<AgentHqApiClient['deleteWorkspace']>[1]
    }>
  ) => client.deleteWorkspace(input.workspaceId, input.confirmation),
  onSuccess: async (result: Awaited<ReturnType<AgentHqApiClient['deleteWorkspace']>>) => {
    // Cancel in-flight reads before removing data so a late response cannot
    // repopulate the deleted workspace's private cache.
    const deletedWorkspaceQueries = { predicate: workspaceScopedQuery(result.workspaceId) }
    await queryClient.cancelQueries({
      predicate: (query) =>
        deletedWorkspaceQueries.predicate(query) ||
        (query.queryKey[0] === 'workspaces' &&
          (query.queryKey[1] === 'bootstrap' || query.queryKey[1] === 'list')),
    })
    queryClient.removeQueries(deletedWorkspaceQueries)
    queryClient.setQueryData(
      workspaceQueryKeys.bootstrap,
      (current: Awaited<ReturnType<AgentHqApiClient['bootstrapWorkspace']>> | undefined) =>
        current && {
          ...current,
          workspaces: result.workspaces,
          activeWorkspace:
            result.workspaces.find(({ id }) => id === current.activeWorkspace?.id) ??
            result.workspaces.find((workspace) => workspace.isPersonal) ??
            result.workspaces[0] ??
            null,
        }
    )
    queryClient.setQueryData(workspaceQueryKeys.list, result.workspaces)
    await queryClient.invalidateQueries({ queryKey: ['account'] })
  },
})

export const workspaceQueryOptions = {
  archived: (client: AgentHqApiClient) => ({
    queryKey: workspaceQueryKeys.archived,
    queryFn: async () => (await client.listArchivedWorkspaces()).workspaces,
  }),
  bootstrap: (client: AgentHqApiClient) => ({
    queryKey: workspaceQueryKeys.bootstrap,
    queryFn: () => client.bootstrapWorkspace(),
    staleTime: 30_000,
  }),
  detail: (client: AgentHqApiClient, workspaceId?: string) => ({
    queryKey: workspaceQueryKeys.detail(workspaceId ?? ''),
    queryFn: () => client.getWorkspace(workspaceId!),
    enabled: Boolean(workspaceId),
  }),
  list: (client: AgentHqApiClient) => ({
    queryKey: workspaceQueryKeys.list,
    queryFn: () => client.listWorkspaces(),
  }),
}

export function useArchivedWorkspacesQuery(client: AgentHqApiClient) {
  return useQuery(() => workspaceQueryOptions.archived(client))
}

export function useWorkspaceListQuery(client: AgentHqApiClient) {
  return useQuery(() => workspaceQueryOptions.list(client))
}

export function useWorkspaceBootstrapQuery(client: AgentHqApiClient) {
  return useQuery(() => workspaceQueryOptions.bootstrap(client))
}

export function useCreateWorkspaceMutation(client: AgentHqApiClient) {
  const queryClient = useQueryClient()
  return useMutation(() => workspaceMutationOptions.create(client, queryClient))
}

export function useImportPortableWorkspaceMutation(client: AgentHqApiClient) {
  const queryClient = useQueryClient()
  return useMutation(() => workspaceMutationOptions.importPortable(client, queryClient))
}

export function useArchiveWorkspaceMutation(client: AgentHqApiClient) {
  const queryClient = useQueryClient()
  return useMutation(() => workspaceMutationOptions.archive(client, queryClient))
}

export function useReopenWorkspaceMutation(client: AgentHqApiClient) {
  const queryClient = useQueryClient()
  return useMutation(() => workspaceMutationOptions.reopen(client, queryClient))
}

export function useReorderWorkspacesMutation(client: AgentHqApiClient) {
  const queryClient = useQueryClient()
  return useMutation(() => workspaceMutationOptions.reorder(client, queryClient))
}

export function useUpdateWorkspaceMutation(client: AgentHqApiClient) {
  const queryClient = useQueryClient()
  return useMutation(() => workspaceMutationOptions.update(client, queryClient))
}

export function useProjectListQuery(
  client: AgentHqApiClient,
  workspaceId?: MaybeAccessor<string | undefined>
) {
  return useQuery(() => projectQueryOptions.list(client, resolveAccessor(workspaceId)))
}

export function useCreateProjectMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  const queryClient = useQueryClient()
  return useMutation(() =>
    projectMutationOptions.create(client, queryClient, resolveAccessor(workspaceId))
  )
}

export function useUpdateProjectMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  const queryClient = useQueryClient()
  return useMutation(() =>
    projectMutationOptions.update(client, queryClient, resolveAccessor(workspaceId))
  )
}

export function useArchiveProjectMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  const queryClient = useQueryClient()
  return useMutation(() =>
    projectMutationOptions.archive(client, queryClient, resolveAccessor(workspaceId))
  )
}

/** Soft delete: the project leaves every listing and its id is never reused. */
export function useDeleteProjectMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  const queryClient = useQueryClient()
  return useMutation(() =>
    projectMutationOptions.delete(client, queryClient, resolveAccessor(workspaceId))
  )
}

/** The archived projects this caller may restore, newest keys under the workspace's project prefix. */
export function useArchivedProjectsQuery(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string | undefined>
) {
  return useQuery(() => projectQueryOptions.archived(client, resolveAccessor(workspaceId)))
}

/** Explicit promotion of an archived project at the observed revision. */
export function useRestoreProjectMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  const queryClient = useQueryClient()
  return useMutation(() =>
    projectMutationOptions.restore(client, queryClient, resolveAccessor(workspaceId))
  )
}

export function useAgentListQuery(
  client: AgentHqApiClient,
  workspaceId?: MaybeAccessor<string | undefined>
) {
  return useQuery(() => agentQueryOptions.list(client, resolveAccessor(workspaceId)))
}
export function useCreateAgentMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    agentMutationOptions.create(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
export function useArchiveAgentMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    agentMutationOptions.archive(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
export function useAssignAgentProjectMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    agentMutationOptions.assignProject(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
export function useUpdateAgentPresentationMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    agentMutationOptions.presentation(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
export function useChangeAgentProfileMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    agentMutationOptions.profile(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}

export function useTaskListQuery(
  client: AgentHqApiClient,
  workspaceId?: MaybeAccessor<string | undefined>
) {
  const stop = watchTaskListRoute(client, useQueryClient(), () => resolveAccessor(workspaceId))
  if (stop) onCleanup(stop)
  return useQuery(() => taskQueryOptions.list(client, resolveAccessor(workspaceId)))
}

/** One Task by id, for a link or search result to a Task the bounded list does not hold. */
export function useTaskQuery(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string | undefined>,
  taskId: MaybeAccessor<string | undefined>
) {
  return useQuery(() => ({
    ...taskQueryOptions.detail(client, resolveAccessor(workspaceId), resolveAccessor(taskId)),
    // A Task that is gone stays gone: say so at once instead of asking three more times.
    retry: (failures: number, error: unknown) =>
      failures < 3 && (error as { status?: unknown } | null)?.status !== 404,
  }))
}

/**
 * Reads a workspace's Tasks again when the client starts or stops serving it from this machine
 * (signed out, the cloud unreachable at launch, signed in again). A list read on the old route
 * answered for a store that never had the workspace's Tasks: after a reload the Tasks sidebar
 * said "No tasks yet" and every Kanban column read 0 (Dec 21 walk). Returns the unsubscribe, or
 * undefined for a client without routes (test doubles).
 */
export function watchTaskListRoute(
  client: Pick<AgentHqApiClient, 'onLocalAgentChange'> | Partial<AgentHqApiClient>,
  queryClient: QueryClient,
  workspaceId: () => string | undefined
): (() => void) | undefined {
  return client.onLocalAgentChange?.((changed) => {
    if (!changed || changed !== workspaceId()) return
    void queryClient.invalidateQueries({ queryKey: taskQueryKeys.all(changed) })
  })
}
/**
 * Puts a Task the caller already wrote (the desktop's task runner, which writes through the client
 * directly) into the shared cache at once, so the Tasks sidebar, the board and Home show its new
 * state without waiting on a refetch: a run's task moves Working → Ready for review with no stale
 * On hold in between. An older copy never replaces a newer one.
 */
export function useSettleTask(): (workspaceId: string, task: TaskSummary) => void {
  const queryClient = useQueryClient()
  return (workspaceId, task) => {
    void taskMutationSuccess(queryClient, workspaceId)({ task })
  }
}
export function useCreateTaskMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    taskMutationOptions.create(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
export function useUpdateTaskMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    taskMutationOptions.update(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
export function useAssignTaskMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    taskMutationOptions.assign(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
export function useMoveTaskProjectMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    taskMutationOptions.moveProject(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
export function useQueueTaskMutation(client: AgentHqApiClient, workspaceId: MaybeAccessor<string>) {
  return useMutation(() =>
    taskMutationOptions.queue(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
export function useReviewTaskMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    taskMutationOptions.review(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
export function useStartTaskMutation(client: AgentHqApiClient, workspaceId: MaybeAccessor<string>) {
  return useMutation(() =>
    taskMutationOptions.start(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
export function useCompleteTaskMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    taskMutationOptions.complete(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
export function useCancelTaskMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    taskMutationOptions.cancel(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
export function useArchiveTaskMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    taskMutationOptions.archive(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
/** Schedules, cancels or fires one of a task's one-off follow-ups. */
export function useSetTaskFollowUpMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    taskMutationOptions.followUp(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
export function useSetTaskDependenciesMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    taskMutationOptions.dependencies(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
export function useSetTaskConversationMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    taskMutationOptions.conversation(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}

export function useArtifactListQuery(
  client: AgentHqApiClient,
  workspaceId?: MaybeAccessor<string | undefined>
) {
  return useQuery(() => ({
    ...artifactQueryOptions.list(client, resolveAccessor(workspaceId)),
    select: selectArtifactLookup,
  }))
}

function selectArtifactLookup(cache: ArtifactListCache) {
  return mergeArtifactPage(cache.first.artifacts, cache.named ?? [])
}

export type ArtifactOlderPages = Readonly<{
  older: readonly ArtifactSummary[]
  hasOlder: boolean
  loading: boolean
  failed: boolean
  loadOlder: () => Promise<void>
  useDraftLookup: (ids: () => readonly string[]) => ArtifactDraftLookup
}>

type ArtifactDraftLookup = Readonly<{
  artifacts: readonly ArtifactSummary[]
  fetching: boolean
}>

type ArtifactOlderPage = Readonly<{
  workspace: string
  before: string
  page: ApiArtifactPage
}>

type ArtifactWalk = Readonly<{
  workspace: string
  initialCursor: string
  cursors: readonly string[]
}>

/** Only the attachment chooser walks older pages. Transcript lookups stay on the shared head. */
export function useArtifactOlderPages(
  client: AgentHqApiClient,
  workspaceId: () => string | undefined
): ArtifactOlderPages {
  const head = useQuery(() => artifactQueryOptions.list(client, workspaceId()))
  const initialCursor = (workspace: string | undefined) => {
    const cached = settledData(head)
    return cached?.workspace === workspace ? cached?.first.next : undefined
  }
  const [walk, setWalk] = createSignal<ArtifactWalk>()
  const activeWalk = () => {
    const active = walk()
    if (
      active?.workspace === workspaceId() &&
      active?.initialCursor === initialCursor(workspaceId())
    )
      return active
  }
  // A reconnect may refresh the head without changing its boundary. Keep the walk as long as it
  // still belongs to the workspace and the same cursor. The older queries revalidate too.
  createEffect(
    () => {
      const workspace = workspaceId()
      return [workspace, initialCursor(workspace)] as const
    },
    ([workspace, before]) => {
      setWalk((active) =>
        active?.workspace === workspace && active?.initialCursor === before ? active : undefined
      )
    }
  )
  const pages = useQueries<ArtifactOlderPage>(() => {
    const active = activeWalk()
    return {
      queries:
        active?.cursors.map((before) => ({
          queryKey: [...artifactQueryKeys.all(active.workspace), 'page', before],
          queryFn: async () => ({
            workspace: active.workspace,
            before,
            page: await client.listArtifactsPage(active.workspace, {
              before,
              limit: ARTIFACT_PAGE_LIMIT,
            }),
          }),
          retry: false,
        })) ?? [],
    }
  })
  const progress = createMemo(() => {
    const workspace = workspaceId()
    const cursor = initialCursor(workspace)
    const active = activeWalk()
    const loaded: ArtifactSummary[] = []
    let next = cursor
    for (const [i, before] of (active?.cursors ?? []).entries()) {
      // A refreshed predecessor can invalidate the suffix of an older cursor walk.
      if (before !== next) return { loaded, next, resetAfter: i }
      const result = pages[i]
      if (!result || result.isPending || (result.isFetching && !result.isSuccess))
        return { loaded, next, loading: true }
      if (result.isError) return { loaded, next, retry: () => result.refetch() }
      if (result.data?.workspace !== workspace || result.data.before !== before) {
        return { loaded, next, loading: true }
      }
      loaded.push(...result.data.page.artifacts)
      next = result.data.page.next
      if (next !== undefined && active?.cursors.slice(0, i + 1).includes(next)) next = undefined
    }
    return { loaded, next }
  })
  createEffect(
    () => progress().resetAfter,
    (resetAfter) => {
      if (resetAfter !== undefined)
        setWalk((active) => active && { ...active, cursors: active.cursors.slice(0, resetAfter) })
    }
  )
  const older = createMemo(() => appendArtifactPage([], progress().loaded))
  return {
    get older() {
      return older()
    },
    get hasOlder() {
      return progress().next !== undefined
    },
    get loading() {
      return progress().loading === true
    },
    get failed() {
      return progress().retry !== undefined
    },
    useDraftLookup(ids) {
      // Once a selected row drops out of the picker, resolve only those draft IDs.
      // The separate query does not put the old rows back into the cursor walk.
      const result = useQuery(() => {
        const workspace = workspaceId()
        const sorted = [...new Set(ids())].toSorted()
        return {
          queryKey: [...artifactQueryKeys.all(workspace ?? ''), 'draft', sorted],
          queryFn: async () => {
            const batches: Promise<readonly ArtifactSummary[]>[] = []
            for (let start = 0; start < sorted.length; start += ARTIFACT_PAGE_LIMIT)
              batches.push(
                client.listArtifactsByIds(
                  workspace!,
                  sorted.slice(start, start + ARTIFACT_PAGE_LIMIT)
                )
              )
            return (await Promise.all(batches)).flat()
          },
          enabled: Boolean(workspace && sorted.length),
        }
      })
      return {
        get artifacts() {
          return settledData(result) ?? []
        },
        get fetching() {
          return result.isFetching
        },
      }
    },
    async loadOlder() {
      const state = progress()
      const workspace = workspaceId()
      const first = initialCursor(workspace)
      if (
        workspace === undefined ||
        first === undefined ||
        state.loading ||
        state.resetAfter !== undefined
      )
        return
      if (state.retry) {
        await state.retry()
      } else if (state.next !== undefined) {
        setWalk({
          workspace,
          initialCursor: first,
          cursors: [...(activeWalk()?.cursors ?? []), state.next],
        })
      }
    },
  }
}

// A conversation, its thread, and the workspace shell may resolve the same artifact at once.
const artifactBackfillReads = new WeakMap<
  QueryClient,
  WeakMap<AgentHqApiClient, Map<string, Set<string>>>
>()

function artifactBackfillReadsFor(queryClient: QueryClient, client: AgentHqApiClient) {
  let clients = artifactBackfillReads.get(queryClient)
  if (!clients) artifactBackfillReads.set(queryClient, (clients = new WeakMap()))
  let workspaces = clients.get(client)
  if (!workspaces) clients.set(client, (workspaces = new Map()))
  return workspaces
}

/** One conversation by id, for a link to one the list of active conversations does not hold. */
export function useChannelQuery(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string | undefined>,
  channelId: MaybeAccessor<string | undefined>
) {
  return useQuery(() => ({
    ...channelQueryOptions.detail(client, resolveAccessor(workspaceId), resolveAccessor(channelId)),
    // A conversation that is gone stays gone: say so at once instead of asking three more times.
    retry: (failures: number, error: unknown) =>
      failures < 3 && (error as { status?: unknown } | null)?.status !== 404,
  }))
}

/**
 * Reads the artifacts the shown messages name but the newest page of the artifact list does not
 * hold, and merges them into that list.
 *
 * The list is one page of `ARTIFACT_PAGE_LIMIT` newest artifacts. It is also the lookup table every
 * attachment row resolves against — an artifact it does not hold renders "Unavailable Artifact" —
 * so it cannot be left at whatever the page returned. Reading the named ids and writing them into
 * the same cache entry keeps one list for every consumer: an attachment older than the page
 * resolves, and nothing downstream has to learn that a page exists.
 */
export function useArtifactBackfill(
  client: AgentHqApiClient,
  workspaceId: () => string | undefined,
  artifactIds: () => readonly string[]
) {
  const queryClient = useQueryClient()
  const list = useArtifactListQuery(client, workspaceId)
  // Share pending reads only between surfaces using the same API client and cache.
  const inflight = artifactBackfillReadsFor(queryClient, client)
  createEffect(artifactIds, (ids) => {
    let shown = shownArtifacts.get(queryClient)
    if (!shown) shownArtifacts.set(queryClient, (shown = new Set()))
    const named = [...ids]
    shown.add(named)
    return () => void shown.delete(named)
  })
  const inflightIn = (workspace: string) => {
    const known = inflight.get(workspace)
    if (known) return known
    const started = new Set<string>()
    inflight.set(workspace, started)
    return started
  }
  createEffect(
    () => {
      const workspace = workspaceId()
      const loaded = settledData(list)
      // A refreshed head can also supply the named rows. Wait for it instead of asking for
      // those IDs against its predecessor while the page request is still in flight.
      if (workspace === undefined || loaded === undefined || list.isFetching) return undefined
      const missing = missingArtifactIds(artifactIds(), loaded)
      const started = inflight.get(workspace)
      if (started === undefined || started.size === 0) return { missing, workspace }
      return { missing: missing.filter((id) => !started.has(id)), workspace }
    },
    (backfill) => {
      if (backfill === undefined || backfill.missing.length === 0) return
      const { missing, workspace } = backfill
      const key = artifactQueryKeys.list(workspace)
      const head = queryClient.getQueryState<ArtifactListCache>(key)
      if (!head?.data || head.data.workspace !== workspace || head.fetchStatus === 'fetching')
        return
      const started = inflightIn(workspace)
      // A sibling effect may have reserved or resolved the IDs since this observer computed.
      const pending = missingArtifactIds(missing, selectArtifactLookup(head.data)).filter(
        (id) => !started.has(id)
      )
      if (pending.length === 0) {
        if (started.size === 0) inflight.delete(workspace)
        return
      }
      for (const id of pending) started.add(id)
      // A read names at most a page of ids, like a page holds at most a page of artifacts.
      for (let start = 0; start < pending.length; start += ARTIFACT_PAGE_LIMIT) {
        const batch = pending.slice(start, start + ARTIFACT_PAGE_LIMIT)
        void client
          .listArtifactsByIds(workspace, batch)
          .then((artifacts) => {
            // Nothing this workspace can see: writing the list back unchanged would wake every
            // reader and ask for the same ids again.
            if (artifacts.length === 0) return
            queryClient.setQueryData<ArtifactListCache>(
              artifactQueryKeys.list(workspace),
              (current) => {
                if (!current) return current
                const named = mergeArtifactPage(current.named ?? [], artifacts)
                return named === current.named ? current : { ...current, named }
              }
            )
          })
          // A read that failed leaves those rows saying "Unavailable Artifact" until the transcript
          // changes and the diff asks again; that is a row's problem, not the surface's.
          .catch(() => undefined)
          .finally(() => {
            for (const id of batch) started.delete(id)
            if (started.size === 0) inflight.delete(workspace)
          })
      }
    }
  )
}
/** Message activity in the workspace: see `channelQueryOptions.activity`. */
export function useChannelActivityQuery(workspaceId?: MaybeAccessor<string | undefined>) {
  return useQuery(() => channelQueryOptions.activity(resolveAccessor(workspaceId)))
}
export function useChannelListQuery(
  client: AgentHqApiClient,
  workspaceId?: MaybeAccessor<string | undefined>
) {
  return useQuery(() => channelQueryOptions.list(client, resolveAccessor(workspaceId)))
}
export function useCreateDirectChannelMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    channelMutationOptions.direct(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
export function useCreateDirectTopicMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    channelMutationOptions.directTopic(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
/** Starts a group conversation with the chosen people and Agents. */
export function useCreateGroupMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    channelMutationOptions.group(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
/** Re-reads the channel list and details, for a caller that learned its copy of a group is stale. */
export function useRefreshChannels(workspaceId: MaybeAccessor<string>) {
  const queryClient = useQueryClient()
  return () =>
    void queryClient.invalidateQueries({
      queryKey: channelQueryKeys.all(resolveAccessor(workspaceId)),
    })
}
/** Replaces a group's roster from a selection of qualified identities; the server issues the grants. */
export function useSetGroupSelectionMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    channelMutationOptions.groupSelection(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
/** Adds people or Agents to a direct conversation, turning it into a group with the same history. */
export function useConvertToGroupMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    channelMutationOptions.convertToGroup(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
export function useUpdateChannelMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    channelMutationOptions.update(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
export function useArchiveChannelMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    channelMutationOptions.archive(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}
export function useMessageListQuery(
  client: AgentHqApiClient,
  workspaceId?: MaybeAccessor<string | undefined>,
  channelId?: MaybeAccessor<string | undefined>,
  options: Readonly<{
    limit?: number
    /** Read the newest page; older pages come from `useFetchMessagePage`. */
    tail?: boolean
    threadRootMessageId?: string
  }> = {},
  queryConfig: Readonly<{
    /** Ephemeral page shown while the fetch is in flight — not written to cache. */
    placeholderData?: () => Awaited<ReturnType<AgentHqApiClient['listMessages']>> | undefined
  }> = {}
) {
  return useQuery(() => ({
    ...messageQueryOptions.list(
      client,
      resolveAccessor(workspaceId),
      resolveAccessor(channelId),
      options
    ),
    ...(queryConfig.placeholderData ? { placeholderData: queryConfig.placeholderData } : {}),
  }))
}
/**
 * Fetches one page through the message-page cache, for history a surface loads
 * on demand (an older page before the oldest loaded sequence). Cached pages are
 * what on-device search reads, so loaded history stays searchable.
 */
export function useFetchMessagePage(
  client: AgentHqApiClient,
  workspaceId?: MaybeAccessor<string | undefined>,
  channelId?: MaybeAccessor<string | undefined>
) {
  const queryClient = useQueryClient()
  return (options: MessagePageOptions) =>
    queryClient.fetchQuery(
      messageQueryOptions.list(
        client,
        resolveAccessor(workspaceId),
        resolveAccessor(channelId),
        options
      )
    )
}
/**
 * Warms the message-page cache for a channel on intent (hover/focus), so the
 * transcript's first paint hits the cache instead of the network. The options
 * must match the surface's list query exactly — prefetch keys are structural.
 */
export function usePrefetchChannelMessages(
  client: AgentHqApiClient,
  workspaceId?: MaybeAccessor<string | undefined>
) {
  const queryClient = useQueryClient()
  return (channelId: string) => {
    const id = resolveAccessor(workspaceId)
    if (!id) return
    void queryClient.prefetchQuery(
      messageQueryOptions.list(client, id, channelId, { limit: 100, tail: true })
    )
  }
}
/**
 * Warms a thread's reply page on intent (hover/focus of the thread
 * affordance), so the panel's first paint hits the cache. Options must match
 * the panel's list query exactly — prefetch keys are structural.
 */
export function usePrefetchThreadMessages(
  client: AgentHqApiClient,
  workspaceId?: MaybeAccessor<string | undefined>,
  channelId?: MaybeAccessor<string | undefined>
) {
  const queryClient = useQueryClient()
  return (rootMessageId: string) => {
    const workspace = resolveAccessor(workspaceId)
    const channel = resolveAccessor(channelId)
    if (!workspace || !channel) return
    void queryClient.prefetchQuery(
      messageQueryOptions.list(client, workspace, channel, {
        limit: 100,
        tail: true,
        threadRootMessageId: rootMessageId,
      })
    )
  }
}
export function useCreateMessageMutation(
  client: MaybeAccessor<AgentHqApiClient>,
  workspaceId: MaybeAccessor<string>,
  channelId: MaybeAccessor<string>
) {
  return useMutation(() =>
    messageMutationOptions.create(
      resolveAccessor(client),
      useQueryClient(),
      resolveAccessor(workspaceId),
      resolveAccessor(channelId)
    )
  )
}

/**
 * A message send bound to the conversation it is written in. Call it when the person sends: the
 * returned function posts there and refreshes that transcript however long the send takes to
 * prepare, and whichever conversation is shown by then.
 */
export function useBoundMessageSend(
  client: MaybeAccessor<AgentHqApiClient>,
  workspaceId: MaybeAccessor<string>,
  channelId: MaybeAccessor<string>
) {
  const queryClient = useQueryClient()
  return () => {
    const options = messageMutationOptions.create(
      resolveAccessor(client),
      queryClient,
      resolveAccessor(workspaceId),
      resolveAccessor(channelId)
    )
    return (input: Parameters<AgentHqApiClient['createMessage']>[2]) =>
      new MutationObserver(queryClient, options).mutate(input)
  }
}
/**
 * Unread counts for every workspace the user belongs to, for the sidebar's
 * collapsed-workspace chips. Only the active workspace has an event stream;
 * the others are kept current by polling and window focus.
 */
export function useAccountSummaryQuery(client: AgentHqApiClient) {
  return useQuery(() => accountQueryOptions.summary(client))
}

export function useReadStateQuery(
  client: AgentHqApiClient,
  workspaceId?: MaybeAccessor<string | undefined>
) {
  return useQuery(() => readStateQueryOptions.detail(client, resolveAccessor(workspaceId)))
}

export function useMarkAllReadMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    readStateMutationOptions.all(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}

export function useMarkChannelReadMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    readStateMutationOptions.channel(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}

export function useMarkThreadReadMutation(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string>
) {
  return useMutation(() =>
    readStateMutationOptions.thread(client, useQueryClient(), resolveAccessor(workspaceId))
  )
}

export function useWorkspaceSearchQuery(
  client: AgentHqApiClient,
  workspaceId?: MaybeAccessor<string | undefined>,
  query: MaybeAccessor<string> = '',
  enabled: MaybeAccessor<boolean> = true
) {
  return useQuery(() =>
    workspaceSearchQueryOptions.search(
      client,
      resolveAccessor(workspaceId),
      resolveAccessor(query),
      resolveAccessor(enabled)
    )
  )
}
export * from './addressed-turns'
export * from './message-search'
