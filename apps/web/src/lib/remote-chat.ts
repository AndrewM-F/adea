import { ApiClientError } from '@adea-ai/api-client'
import type { AgentSummary, ChannelReadStateSummary, ChannelSummary } from '@adea-ai/types'
import { agentChatChannel } from '@adea-ai/workspace-ui/agent-view-surface'
import { channelReadsUnread } from '@adea-ai/workspace-ui/conversation-read-state'
import { newConversationAgents } from '@adea-ai/workspace-ui/new-conversation-model'
import { createPendingOpenings } from '@adea-ai/workspace-ui/pending-openings'
import { conversationDisplayLabel, stopRepliesIn } from '@adea-ai/workspace-ui/workspace-model'

import { remoteClient } from './remote-client'
import { RemoteSignedOutError } from './remote-machines'
import { remoteNames } from './remote-names'

/** One conversation as the remote chat list shows it. */
export type RemoteConversation = Readonly<{
  workspaceId: string
  workspaceName: string
  channelId: string
  /** What the list calls it: a one-to-one conversation reads as its agent. */
  title: string
  /** The title it was given, which is what a rename starts from. */
  savedTitle: string
  kind: ChannelSummary['kind']
  updatedAt: string
  /** The conversation's version, which a rename or a delete has to name. */
  version: number
  /** Marked unread, or with messages this person has not seen. */
  unread: boolean
}>

type WorkspaceChannels = Readonly<{
  workspace: Readonly<{ id: string; name: string }>
  channels: readonly ChannelSummary[]
  agents?: readonly AgentSummary[]
  readState?: readonly ChannelReadStateSummary[]
}>

/** Every active conversation across the account's workspaces, most recently active first. */
export function remoteConversations(
  workspaces: readonly WorkspaceChannels[]
): RemoteConversation[] {
  const conversations: RemoteConversation[] = []
  for (const { workspace, channels, agents, readState } of workspaces) {
    const agentById = new Map(agents?.map((agent) => [agent.id, agent]))
    const reads = new Map(readState?.map((state) => [state.channelId, state]))
    for (const channel of channels) {
      if (channel.lifecycleState !== 'active') continue
      conversations.push({
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        channelId: channel.id,
        // An agent this list cannot name leaves the conversation its own title.
        title: agentById.has(channel.agentId ?? '')
          ? conversationDisplayLabel(channel, agentById)
          : channel.title,
        savedTitle: channel.unopened ? '' : channel.title,
        kind: channel.kind,
        updatedAt: channel.updatedAt,
        version: channel.version,
        unread: channelReadsUnread(reads.get(channel.id)),
      })
    }
  }
  return conversations.toSorted(
    (left, right) =>
      Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
      left.title.localeCompare(right.title)
  )
}

/** What each workspace answered last, for this page load. */
const lastChannels = new Map<string, readonly ChannelSummary[]>()
const lastAgents = new Map<string, readonly AgentSummary[]>()
const lastReadState = new Map<string, readonly ChannelReadStateSummary[]>()

/** A read that keeps its answer in `last`, and answers with that when it fails. */
const orLast = <T>(last: Map<string, T>, workspaceId: string, read: Promise<T>) =>
  read.then(
    (answer) => {
      last.set(workspaceId, answer)
      return answer
    },
    (error: unknown) => {
      if (error instanceof ApiClientError && error.status === 401) throw error
      return last.get(workspaceId)
    }
  )

/**
 * Loads every conversation across the account's workspaces. A workspace that fails keeps the ones
 * it had, with their names and unread marks, so a moment's trouble does not change the list.
 */
export async function loadRemoteConversations(): Promise<RemoteConversation[]> {
  const client = remoteClient()
  try {
    const workspaces = (await client.listWorkspaces()).filter(
      (workspace) => !workspace.deletionPending
    )
    const listed = await Promise.all(
      workspaces.map(async (workspace) => {
        const [channels, agents, readState] = await Promise.all([
          orLast(
            lastChannels,
            workspace.id,
            remoteNames.opened(workspace, () => client.listChannels(workspace.id))
          ),
          orLast(lastAgents, workspace.id, client.listAgents(workspace.id)),
          // Never read, the list still opens; nothing in that workspace shows as unread.
          orLast(
            lastReadState,
            workspace.id,
            client.getReadState(workspace.id).then((answer) => answer.readState)
          ),
        ])
        return { workspace, channels, agents, readState }
      })
    )
    // Nothing answered now or before: a failure to say so, not an account without conversations.
    if (listed.length > 0 && listed.every(({ channels }) => !channels))
      throw new Error('No workspace answered')
    return remoteConversations(
      listed.map((entry) => ({ ...entry, channels: entry.channels ?? [] }))
    )
  } catch (error) {
    if (error instanceof ApiClientError && error.status === 401)
      throw new RemoteSignedOutError('Signed out')
    throw error
  }
}

/** Someone to talk to, in one workspace. */
export type RemoteAgent = Readonly<{
  workspaceId: string
  workspaceName: string
  agent: AgentSummary
  /** The conversation this agent's row goes back to; without one a new conversation starts. */
  channelId?: string
}>

/** The agents a workspace offers, its lead first, each with the conversation to go back to. */
export function remoteAgents(
  workspace: Readonly<{ id: string; name: string }>,
  agents: readonly AgentSummary[],
  channels: readonly ChannelSummary[]
): RemoteAgent[] {
  return newConversationAgents(agents)
    .filter((agent) => agent.external?.state !== 'revoked')
    .map((agent) => {
      const channel = agentChatChannel(channels, agent.id)
      return {
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        agent,
        ...(channel ? { channelId: channel.id } : {}),
      }
    })
}

/** Everyone the account can talk to. A workspace that fails is skipped. */
export async function loadRemoteAgents(): Promise<RemoteAgent[]> {
  const client = remoteClient()
  try {
    const workspaces = (await client.listWorkspaces()).filter(
      (workspace) => !workspace.deletionPending
    )
    const read = await Promise.all(
      workspaces.map(async (workspace) => {
        try {
          const [agents, channels] = await Promise.all([
            client.listAgents(workspace.id),
            client.listChannels(workspace.id),
          ])
          return remoteAgents(workspace, agents, channels)
        } catch (error) {
          if (error instanceof ApiClientError && error.status === 401) throw error
          return undefined
        }
      })
    )
    // Nobody answered at all: a failure to say so, not an account without agents.
    if (read.length > 0 && read.every((agents) => !agents)) throw new Error('No workspace answered')
    return read.flatMap((agents) => agents ?? [])
  } catch (error) {
    if (error instanceof ApiClientError && error.status === 401)
      throw new RemoteSignedOutError('Signed out')
    throw error
  }
}

/**
 * Runs a change that names the conversation's version. The list can hold an older one (a reply
 * moved it on), so a refused change is tried once more at the version the server has now.
 */
async function atCurrentVersion(
  conversation: RemoteConversation,
  change: (version: number) => Promise<unknown>
): Promise<void> {
  try {
    await change(conversation.version)
  } catch (error) {
    if (!(error instanceof ApiClientError) || (error.status !== 409 && error.status !== 412))
      throw error
    const { channel } = await remoteClient().getChannel(
      conversation.workspaceId,
      conversation.channelId
    )
    if (channel.lifecycleState !== 'active') return
    await change(channel.version)
  }
}

export function renameRemoteConversation(
  conversation: RemoteConversation,
  title: string
): Promise<void> {
  return atCurrentVersion(conversation, (version) =>
    remoteNames.named({ id: conversation.workspaceId }, () =>
      remoteClient().updateChannel(
        conversation.workspaceId,
        conversation.channelId,
        { title },
        version
      )
    )
  )
}

/** Takes a conversation out of every list, on every device. */
export async function deleteRemoteConversation(conversation: RemoteConversation): Promise<void> {
  const { workspaceId, channelId, kind } = conversation
  await stopRepliesIn(remoteClient(), { workspaceId, id: channelId, kind })
  await atCurrentVersion(conversation, (version) =>
    remoteClient().archiveChannel(conversation.workspaceId, conversation.channelId, version)
  )
}

/** Marks a conversation unread, or read up to its newest message. */
export async function setRemoteConversationUnread(
  conversation: RemoteConversation,
  unread: boolean
): Promise<void> {
  const client = remoteClient()
  const { workspaceId, channelId } = conversation
  if (unread) {
    await client.setChannelReadState(workspaceId, channelId, { action: 'unread' })
    return
  }
  const { readState } = await client.getReadState(workspaceId, { channelIds: [channelId] })
  const lastReadSequence = readState.find(
    (state) => state.channelId === channelId
  )?.latestTopLevelSequence
  await client.setChannelReadState(workspaceId, channelId, {
    action: 'read',
    ...(lastReadSequence === undefined ? {} : { lastReadSequence }),
  })
}

/**
 * First messages on their way to the conversation just made for them. New conversation hands one
 * over and the conversation's own page sends it, so it lives outside both.
 */
export const remoteOpenings = createPendingOpenings()
