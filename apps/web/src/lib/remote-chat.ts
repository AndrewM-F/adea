import { ApiClientError } from '@adea-ai/api-client'
import type { ChannelSummary } from '@adea-ai/types'

import { remoteClient } from './remote-client'
import { RemoteSignedOutError } from './remote-machines'

/** One conversation as the remote chat list shows it. */
export type RemoteConversation = Readonly<{
  workspaceId: string
  workspaceName: string
  channelId: string
  title: string
  kind: ChannelSummary['kind']
  updatedAt: string
}>

type WorkspaceChannels = Readonly<{
  workspace: Readonly<{ id: string; name: string }>
  channels: readonly ChannelSummary[]
}>

/** Every active conversation across the account's workspaces, most recently active first. */
export function remoteConversations(
  workspaces: readonly WorkspaceChannels[]
): RemoteConversation[] {
  const conversations: RemoteConversation[] = []
  for (const { workspace, channels } of workspaces)
    for (const channel of channels) {
      if (channel.lifecycleState !== 'active') continue
      conversations.push({
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        channelId: channel.id,
        title: channel.title,
        kind: channel.kind,
        updatedAt: channel.updatedAt,
      })
    }
  return conversations.toSorted(
    (left, right) =>
      Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
      left.title.localeCompare(right.title)
  )
}

/** Loads every conversation across the account's workspaces. A workspace that fails is skipped. */
export async function loadRemoteConversations(): Promise<RemoteConversation[]> {
  const client = remoteClient()
  try {
    const workspaces = (await client.listWorkspaces()).filter(
      (workspace) => !workspace.deletionPending
    )
    const listed = await Promise.all(
      workspaces.map(async (workspace) => ({
        workspace,
        channels: await client.listChannels(workspace.id).catch((error: unknown) => {
          if (error instanceof ApiClientError && error.status === 401) throw error
          return [] as readonly ChannelSummary[]
        }),
      }))
    )
    return remoteConversations(listed)
  } catch (error) {
    if (error instanceof ApiClientError && error.status === 401)
      throw new RemoteSignedOutError('Signed out')
    throw error
  }
}
