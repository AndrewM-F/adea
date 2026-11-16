import type { AgentHqApiClient } from '@adea-ai/api-client'
import {
  settledData,
  useConvertToGroupMutation,
  useRefreshChannels,
  useWorkspaceListQuery,
  useWorkspaceMembersQuery,
} from '@adea-ai/data'
import type { AgentSummary, ChannelSummary } from '@adea-ai/types'
import { createMemo } from 'solid-js'

import { GroupManageDialog, type GroupAudienceContext } from './group-audience'

/**
 * "Add people or agents" on a direct conversation: the group picker in its add mode. Saving turns the
 * conversation into a group in place (same channel, same history); the host then shows it as one.
 */
export function DirectConversationAddPeople(props: {
  agents: readonly AgentSummary[]
  channel: ChannelSummary
  client: AgentHqApiClient
  currentUserId?: string
  onClose: () => void
  workspaceId: string
}) {
  const workspaces = useWorkspaceListQuery(props.client)
  const membersQuery = useWorkspaceMembersQuery(props.client, () => props.workspaceId)
  const convert = useConvertToGroupMutation(props.client, () => props.workspaceId)
  const refreshChannels = useRefreshChannels(() => props.workspaceId)
  const audience = createMemo<GroupAudienceContext>(() => ({
    agents: props.agents,
    currentUserId: props.currentUserId,
    members: settledData(membersQuery)?.members,
    workspaceId: props.workspaceId,
    workspaces: settledData(workspaces) ?? [],
  }))
  return (
    <GroupManageDialog
      audience={audience()}
      channel={props.channel}
      mode="add"
      onClose={props.onClose}
      onSave={(request) =>
        convert
          .mutateAsync({
            channelId: props.channel.id,
            expectedVersion: request.expectedVersion,
            selection: request.selection,
          })
          .then((result) => result.channel)
      }
      onSaved={() => props.onClose()}
      onStale={refreshChannels}
      open
    />
  )
}
