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

  const { channels, explicitSelection, navigation, selectedChannelId } = input
  if (selectedChannelId) {
    let selectedPresent = false
    const channelCount = channels.length
    for (let index = 0; index < channelCount; index += 1) {
      if (channels[index]!.id === selectedChannelId) {
        selectedPresent = true
        break
      }
    }
    if (selectedPresent) {
      return {
        action: 'preserve',
        clearExplicitSelection: explicitSelection === selectedChannelId,
      }
    }
    if (selectedChannelId === explicitSelection) {
      return { action: 'preserve', clearExplicitSelection: false }
    }
  }

  let firstProject: ProjectNavigationItem | undefined
  const projects = navigation.projects
  const projectCount = projects.length
  for (let index = 0; index < projectCount; index += 1) {
    const project = projects[index]!
    if (project.selectionChannelId) {
      firstProject = project
      break
    }
  }
  const channelId =
    firstProject?.selectionChannelId ??
    navigation.directAgentChannels[0]?.id ??
    navigation.groupChannels[0]?.id
  return channelId
    ? { action: 'select', channelId, projectId: firstProject ? firstProject.project.id : null }
    : selectedChannelId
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

function compareProjects(left: ProjectSummary, right: ProjectSummary) {
  return (
    left.sortOrder - right.sortOrder ||
    left.name.localeCompare(right.name) ||
    left.id.localeCompare(right.id)
  )
}

export function projectWorkspaceNavigation(
  projects: readonly ProjectSummary[],
  channels: readonly ChannelSummary[]
): WorkspaceNavigation {
  // One pass classifies each active conversation instead of filtering the whole list once per
  // kind. This runs after every message and channel event.
  const channelsByProject = new Map<string, ChannelSummary[]>()
  const directAgentChannels: ChannelSummary[] = []
  const groupChannels: ChannelSummary[] = []
  const channelCount = channels.length
  for (let index = 0; index < channelCount; index += 1) {
    const channel = channels[index]!
    if (channel.lifecycleState !== 'active') continue
    const kind = channel.kind
    if (kind === 'project') {
      const projectId = channel.projectId
      if (!projectId) continue
      const list = channelsByProject.get(projectId)
      if (list) list.push(channel)
      else channelsByProject.set(projectId, [channel])
    } else if (kind === 'direct_agent') {
      directAgentChannels.push(channel)
    } else if (kind === 'group') {
      groupChannels.push(channel)
    }
  }
  if (directAgentChannels.length > 1) directAgentChannels.sort(compareChannels)
  if (groupChannels.length > 1) groupChannels.sort(compareChannels)

  const activeProjects: ProjectSummary[] = []
  const projectCount = projects.length
  for (let index = 0; index < projectCount; index += 1) {
    const project = projects[index]!
    if (project.lifecycleState === 'active') activeProjects.push(project)
  }
  if (activeProjects.length > 1) activeProjects.sort(compareProjects)

  const projectItems: ProjectNavigationItem[] = []
  const activeProjectCount = activeProjects.length
  for (let index = 0; index < activeProjectCount; index += 1) {
    const project = activeProjects[index]!
    const projectChannels = channelsByProject.get(project.id) ?? []
    if (projectChannels.length > 1) projectChannels.sort(compareChannels)
    let primaryChannel: ChannelSummary | undefined
    for (let channelIndex = 0; channelIndex < projectChannels.length; channelIndex += 1) {
      const channel = projectChannels[channelIndex]!
      if (channel.isPrimaryProjectChannel) {
        primaryChannel = channel
        break
      }
    }
    const selectionChannel = primaryChannel ?? projectChannels[0]
    projectItems.push(
      Object.freeze({
        ...(primaryChannel ? { primaryChannel } : {}),
        project,
        ...(selectionChannel ? { selectionChannelId: selectionChannel.id } : {}),
        visibleChannels: Object.freeze(projectChannels.length > 1 ? projectChannels : []),
      })
    )
  }
  return Object.freeze({
    directAgentChannels: Object.freeze(directAgentChannels),
    groupChannels: Object.freeze(groupChannels),
    projects: Object.freeze(projectItems),
  })
}

/**
 * Conversations by last activity, newest first. A conversation with no visible message, or one
 * the read state does not cover, sorts last, and ties keep the order given (the server's).
 * `rank` lifts a class of conversations, such as the workspace lead's, above the rest.
 */
type ActivitySortEntry = Readonly<{
  at: number
  channel: ChannelSummary
  rank: number
}>

function compareActivitySortEntries(left: ActivitySortEntry, right: ActivitySortEntry) {
  return left.rank - right.rank || right.at - left.at
}

const zeroRank = () => 0

export function orderConversationsByActivity(
  channels: readonly ChannelSummary[],
  readState: ReadonlyMap<string, Pick<ChannelReadStateSummary, 'latestActivityAt'>>,
  rank: (channel: ChannelSummary) => number = zeroRank
): ChannelSummary[] {
  // Parse each timestamp once, not twice per comparison. The cache follows the read-state record,
  // so a refetched list that shares unchanged records skips parsing them again.
  const length = channels.length
  const activity = new Map<string, number>()
  for (let index = 0; index < length; index += 1) {
    const channel = channels[index]!
    const id = channel.id
    activity.set(id, activityOf(readState.get(id)))
  }
  if (length <= 1) return length === 1 ? [channels[0]!] : []
  // Compute rank and activity once per row so the comparator only compares numbers. Ties keep
  // the given order, as a stable sort did before.
  const entries: ActivitySortEntry[] = []
  for (let index = 0; index < length; index += 1) {
    const channel = channels[index]!
    entries.push({ at: activity.get(channel.id)!, channel, rank: rank(channel) })
  }
  entries.sort(compareActivitySortEntries)
  const ordered: ChannelSummary[] = []
  for (let index = 0; index < length; index += 1) ordered.push(entries[index]!.channel)
  return ordered
}

type ActivityEntry = Pick<ChannelReadStateSummary, 'latestActivityAt'>
const parsedActivity = new WeakMap<
  ActivityEntry,
  Readonly<{ timestamp: string | undefined; at: number }>
>()

// Fresh equal read-state records reuse the timestamp parse for the same instant. The map is
// bounded so long-lived sessions with many workspaces do not retain every timestamp seen.
const parsedTimestampCache = new Map<string, number>()
const PARSED_TIMESTAMP_CACHE_LIMIT = 8192

function parseActivityTimestamp(timestamp: string): number {
  const cached = parsedTimestampCache.get(timestamp)
  if (cached !== undefined) return cached
  const at = Date.parse(timestamp) || 0
  if (parsedTimestampCache.size >= PARSED_TIMESTAMP_CACHE_LIMIT) {
    const oldest = parsedTimestampCache.keys().next().value
    if (oldest !== undefined) parsedTimestampCache.delete(oldest)
  }
  parsedTimestampCache.set(timestamp, at)
  return at
}

/** The parsed activity timestamp of a read-state entry, reused while its timestamp is unchanged. */
function activityOf(state: ActivityEntry | undefined): number {
  if (!state) return 0
  const timestamp = state.latestActivityAt
  const cached = parsedActivity.get(state)
  if (cached && cached.timestamp === timestamp) return cached.at
  const at = timestamp ? parseActivityTimestamp(timestamp) : 0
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
  const byChannel = new Map<
    string,
    Pick<ChannelReadStateSummary, 'channelId' | 'latestActivityAt'>
  >()
  const length = readState.length
  for (let index = 0; index < length; index += 1) {
    const state = readState[index]!
    byChannel.set(state.channelId, state)
  }
  return byChannel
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
  const listed: ListedConversation[] = []
  const others: { at: number; listed: ListedConversation }[] = []
  // One pass over the ordered directs: the lead's own keep their ordered order, the others merge
  // with the local sessions by activity, ties keeping the direct before the session as before.
  for (const channel of ordered.direct) {
    if (lead.has(channel.agentId ?? '')) listed.push(listedChannelRow(channel))
    else
      others.push({
        at: activityOf(readStateByChannel.get(channel.id)),
        listed: listedChannelRow(channel),
      })
  }
  const sessionCount = sessions.length
  for (let index = 0; index < sessionCount; index += 1) {
    const session = sessions[index]!
    others.push({
      at: Math.max(session.touchedAt, session.madeAt),
      listed: { kind: 'local', id: session.id, session },
    })
  }
  if (others.length > 1) others.sort((left, right) => right.at - left.at)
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
