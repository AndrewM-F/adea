import type { AgentHqApiClient } from '@adea-ai/api-client'
import type {
  AgentSummary,
  ChannelReadStateSummary,
  ChannelSummary,
  ProjectSummary,
} from '@adea-ai/types'
import type { RoamSessionRow } from '@adea-ai/types/roam/sessions'

type ProjectNavigationItem = Readonly<{
  primaryChannel?: ChannelSummary
  project: ProjectSummary
  selectionChannelId?: string
  visibleChannels: readonly ChannelSummary[]
}>

export type WorkspaceNavigation = Readonly<{
  directAgentChannels: readonly ChannelSummary[]
  groupChannels: readonly ChannelSummary[]
  projects: readonly ProjectNavigationItem[]
}>

export type WorkspaceSelectionDecision =
  | Readonly<{ action: 'wait' }>
  | Readonly<{ action: 'clear' }>
  | Readonly<{ action: 'preserve'; clearExplicitSelection: boolean }>
  | Readonly<{ action: 'select'; channelId: string; projectId: string | null }>

/**
 * Preserve a valid selection, including one just created while its list query
 * is refreshing. The caller must not call the store's channel setter for the
 * preserve result because changing channels closes an open thread.
 */
export function reconcileWorkspaceChannelSelection(
  input: Readonly<{
    channels: readonly ChannelSummary[] | undefined
    explicitSelection: string | null
    navigation: WorkspaceNavigation
    selectedChannelId: string | null
  }>
): WorkspaceSelectionDecision {
  if (!input.channels) return { action: 'wait' }

  if (input.selectedChannelId && input.channels.some(({ id }) => id === input.selectedChannelId)) {
    return {
      action: 'preserve',
      clearExplicitSelection: input.explicitSelection === input.selectedChannelId,
    }
  }

  if (input.selectedChannelId && input.selectedChannelId === input.explicitSelection) {
    return { action: 'preserve', clearExplicitSelection: false }
  }

  const firstProject = input.navigation.projects.find(
    ({ selectionChannelId }) => selectionChannelId
  )
  const channelId =
    firstProject?.selectionChannelId ??
    input.navigation.directAgentChannels[0]?.id ??
    input.navigation.groupChannels[0]?.id
  return channelId
    ? { action: 'select', channelId, projectId: firstProject?.project.id ?? null }
    : input.selectedChannelId
      ? { action: 'clear' }
      : { action: 'wait' }
}

function compareChannels(left: ChannelSummary, right: ChannelSummary) {
  return (
    left.sortOrder - right.sortOrder ||
    left.title.localeCompare(right.title) ||
    left.id.localeCompare(right.id)
  )
}

export function projectWorkspaceNavigation(
  projects: readonly ProjectSummary[],
  channels: readonly ChannelSummary[]
): WorkspaceNavigation {
  const activeChannels = channels.filter(({ lifecycleState }) => lifecycleState === 'active')
  // One pass over the conversations instead of one filter per project: this runs after every
  // message event.
  const channelsByProject = new Map<string, ChannelSummary[]>()
  for (const channel of activeChannels) {
    if (channel.kind !== 'project' || !channel.projectId) continue
    const list = channelsByProject.get(channel.projectId)
    if (list) list.push(channel)
    else channelsByProject.set(channel.projectId, [channel])
  }
  const projectItems = [...projects]
    .filter(({ lifecycleState }) => lifecycleState === 'active')
    .toSorted(
      (left, right) =>
        left.sortOrder - right.sortOrder ||
        left.name.localeCompare(right.name) ||
        left.id.localeCompare(right.id)
    )
    .map((project) => {
      const projectChannels = (channelsByProject.get(project.id) ?? []).toSorted(compareChannels)
      const primaryChannel = projectChannels.find(
        ({ isPrimaryProjectChannel }) => isPrimaryProjectChannel
      )
      return Object.freeze({
        ...(primaryChannel ? { primaryChannel } : {}),
        project,
        ...(primaryChannel || projectChannels[0]
          ? { selectionChannelId: (primaryChannel ?? projectChannels[0])!.id }
          : {}),
        visibleChannels: Object.freeze(projectChannels.length > 1 ? projectChannels : []),
      })
    })
  return Object.freeze({
    directAgentChannels: Object.freeze(
      activeChannels.filter(({ kind }) => kind === 'direct_agent').toSorted(compareChannels)
    ),
    groupChannels: Object.freeze(
      activeChannels.filter(({ kind }) => kind === 'group').toSorted(compareChannels)
    ),
    projects: Object.freeze(projectItems),
  })
}

/**
 * Conversations by last activity, newest first. A conversation with no visible message, or one
 * the read state does not cover, sorts last, and ties keep the order given (the server's).
 * `rank` lifts a class of conversations, such as the workspace lead's, above the rest.
 */
export function orderConversationsByActivity(
  channels: readonly ChannelSummary[],
  readState: ReadonlyMap<string, Pick<ChannelReadStateSummary, 'latestActivityAt'>>,
  rank: (channel: ChannelSummary) => number = () => 0
): ChannelSummary[] {
  // Parse each timestamp once, not twice per comparison. The cache follows the read-state record,
  // so a refetched list that shares unchanged records skips parsing them again.
  const activity = new Map<string, number>()
  for (const channel of channels) activity.set(channel.id, activityOf(readState.get(channel.id)))
  return channels.toSorted(
    (left, right) => rank(left) - rank(right) || activity.get(right.id)! - activity.get(left.id)!
  )
}

type ActivityEntry = Pick<ChannelReadStateSummary, 'latestActivityAt'>
const parsedActivity = new WeakMap<
  ActivityEntry,
  Readonly<{ timestamp: string | undefined; at: number }>
>()

/** The parsed activity timestamp of a read-state entry, reused while its timestamp is unchanged. */
function activityOf(state: ActivityEntry | undefined): number {
  if (!state) return 0
  const timestamp = state.latestActivityAt
  const cached = parsedActivity.get(state)
  if (cached && cached.timestamp === timestamp) return cached.at
  const at = Date.parse(timestamp ?? '') || 0
  parsedActivity.set(state, { timestamp, at })
  return at
}

/** A read state indexed by channel, and whether any channel in it has unread activity. */
export type ReadStateProjection = Readonly<{
  byChannel: ReadonlyMap<string, ChannelReadStateSummary>
  hasUnread: boolean
}>

export function projectReadState(
  readState: readonly ChannelReadStateSummary[]
): ReadStateProjection {
  const byChannel = new Map<string, ChannelReadStateSummary>()
  let hasUnread = false
  for (const state of readState) {
    byChannel.set(state.channelId, state)
    if (
      !hasUnread &&
      ((state.topLevelUnreadCount ?? 0) + (state.threadUnreadCount ?? 0) > 0 ||
        Boolean(state.manuallyUnread))
    )
      hasUnread = true
  }
  return { byChannel, hasUnread }
}

type ReadStateByChannel = ReadonlyMap<
  string,
  Pick<ChannelReadStateSummary, 'channelId' | 'latestActivityAt'>
>

function readStateIndex(
  readState: readonly Pick<ChannelReadStateSummary, 'channelId' | 'latestActivityAt'>[]
): ReadStateByChannel {
  return new Map(readState.map((state) => [state.channelId, state] as const))
}

function workspaceLeadIds(
  agents: readonly Pick<AgentSummary, 'id' | 'isWorkspaceLead'>[]
): ReadonlySet<string> {
  const lead = new Set<string>()
  for (const agent of agents) if (agent.isWorkspaceLead) lead.add(agent.id)
  return lead
}

/** The title a direct conversation gets when the person never named it. */
export const DEFAULT_DIRECT_TITLE = 'Direct conversation'

/**
 * What Agent view calls a conversation: a direct conversation reads as its Agent, and a named
 * topic keeps its title after the Agent's name, so several topics with one Agent stay
 * distinguishable. Group conversations keep their title.
 */
export function conversationDisplayLabel(
  channel: Pick<ChannelSummary, 'kind' | 'title' | 'agentId'>,
  agentById: ReadonlyMap<string, Pick<AgentSummary, 'name'>>
): string {
  if (channel.kind !== 'direct_agent') return channel.title
  const name = agentById.get(channel.agentId ?? '')?.name ?? 'Agent'
  return channel.title === DEFAULT_DIRECT_TITLE ? name : `${name} · ${channel.title}`
}

/**
 * Agent view's Conversations list, in the order its sidebar shows it: the workspace lead's (Octy's)
 * direct conversations first, the other direct conversations by last activity, then group
 * conversations by last activity. Virtual view reads the same order, so both views list the same
 * conversations the same way.
 */
export function agentViewConversations(
  navigation: Pick<WorkspaceNavigation, 'directAgentChannels' | 'groupChannels'>,
  agents: readonly Pick<AgentSummary, 'id' | 'isWorkspaceLead'>[],
  readState: readonly Pick<ChannelReadStateSummary, 'channelId' | 'latestActivityAt'>[],
  readStateByChannel: ReadStateByChannel = readStateIndex(readState)
): Readonly<{ direct: readonly ChannelSummary[]; group: readonly ChannelSummary[] }> {
  const lead = workspaceLeadIds(agents)
  return {
    direct: orderConversationsByActivity(
      navigation.directAgentChannels,
      readStateByChannel,
      (channel) => (lead.has(channel.agentId ?? '') ? 0 : 1)
    ),
    group: orderConversationsByActivity(navigation.groupChannels, readStateByChannel),
  }
}

/** A row of the Conversations list: one of the workspace's, or one that runs on this machine. */
export type ListedConversation =
  | Readonly<{ kind: 'channel'; id: string; channel: ChannelSummary }>
  | Readonly<{ kind: 'local'; id: string; session: RoamSessionRow }>

/**
 * Every conversation in one list, whoever it is with and wherever it runs: the workspace lead's
 * own first, then all one-to-one conversations by last activity, then the groups.
 */
function listedChannelRow(channel: ChannelSummary): ListedConversation {
  return { kind: 'channel', id: channel.id, channel }
}

/**
 * Every conversation in one list, whoever it is with and wherever it runs: the workspace lead's
 * own first, then all one-to-one conversations by last activity, then the groups.
 */
export function listedConversations(
  ordered: ReturnType<typeof agentViewConversations>,
  sessions: readonly RoamSessionRow[],
  agents: readonly Pick<AgentSummary, 'id' | 'isWorkspaceLead'>[],
  readState: readonly Pick<ChannelReadStateSummary, 'channelId' | 'latestActivityAt'>[],
  readStateByChannel: ReadStateByChannel = readStateIndex(readState)
): readonly ListedConversation[] {
  const lead = workspaceLeadIds(agents)
  const leading: ListedConversation[] = []
  const others: { at: number; listed: ListedConversation }[] = []
  // One pass over the ordered directs: the lead's own keep their ordered order, the others merge
  // with the local sessions by activity, ties keeping the direct before the session as before.
  for (const channel of ordered.direct) {
    if (lead.has(channel.agentId ?? '')) leading.push(listedChannelRow(channel))
    else
      others.push({
        at: activityOf(readStateByChannel.get(channel.id)),
        listed: listedChannelRow(channel),
      })
  }
  for (const session of sessions) {
    others.push({
      at: Math.max(session.touchedAt, session.madeAt),
      listed: { kind: 'local', id: session.id, session },
    })
  }
  others.sort((left, right) => right.at - left.at)
  const listed = [...leading]
  for (const entry of others) listed.push(entry.listed)
  for (const channel of ordered.group) listed.push(listedChannelRow(channel))
  return listed
}

/**
 * The conversation before or after the open one in the list as it is shown, wrapping at its ends.
 * With none of them open, next starts at the first and previous at the last.
 */
export function neighbourConversation<T extends Readonly<{ id: string }>>(
  shown: readonly T[],
  openId: string | null,
  step: 1 | -1
): T | undefined {
  const at = shown.findIndex(({ id }) => id === openId)
  if (at < 0) return step === 1 ? shown[0] : shown.at(-1)
  return shown[(at + step + shown.length) % shown.length]
}

const errorStatus = (error: unknown): unknown =>
  typeof error === 'object' && error !== null ? (error as { status?: unknown }).status : undefined

/** A write refused because the record changed since it was read (409 or 412). */
function isVersionConflict(error: unknown): boolean {
  const status = errorStatus(error)
  return status === 409 || status === 412
}

/**
 * Stops what still runs in a conversation about to be deleted (stop-deleted-conversation.ts), which
 * is loaded here because the sidebar is part of the app's start and it is not.
 */
export async function stopRepliesIn(
  client: Pick<AgentHqApiClient, 'cancelLeadTurn' | 'getChannelLeadTurns'>,
  channel: Pick<ChannelSummary, 'id' | 'workspaceId' | 'kind'>
): Promise<void> {
  // Only these have replies of their own.
  if (channel.kind !== 'direct_agent' && channel.kind !== 'group') return
  await import('./stop-deleted-conversation').then(
    ({ stopConversationTurns }) => stopConversationTurns(client, channel),
    () => undefined
  )
}

/**
 * Writes to a conversation at the version its row holds. A row can be behind (another device
 * renamed it, its people changed, a lead turn moved it on): then the conversation is read again and
 * written at its current version, instead of failing on every try until the list refreshes.
 */
export async function writeAtCurrentVersion(
  channel: ChannelSummary,
  read: () => Promise<ChannelSummary>,
  write: (expectedVersion: number) => Promise<unknown>,
  /**
   * The write already happened elsewhere (deleted on another device): nothing is left to do. Given
   * for a delete only: a conversation that neither takes it nor can be read any more is deleted.
   */
  done?: (current: ChannelSummary) => boolean
): Promise<void> {
  try {
    await write(channel.version)
  } catch (error) {
    if (done && errorStatus(error) === 404) {
      const gone = await read().then(done, (reason: unknown) => errorStatus(reason) === 404)
      if (gone) return
    }
    if (!isVersionConflict(error)) throw error
    const current = await read()
    if (!done?.(current)) await write(current.version)
  }
}
