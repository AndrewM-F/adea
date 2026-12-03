import type { ChannelSummary } from '@adea-ai/types'

type ChatSurface = 'agents' | 'conversation' | 'synced' | 'tasks'

/**
 * Whether Agent view is on its conversation page with no conversation to show. The conversation
 * page shows only an open conversation (or a new one being started); without one, Agent view
 * shows the Agents page instead of an empty "Choose a conversation" screen. A conversation that
 * is selected but not listed (archived, or from a link that no longer resolves) counts as none
 * once the list has loaded.
 */
export function conversationStranded(
  input: Readonly<{
    surface: ChatSurface
    newConversation: boolean
    selectedChannelId: string | null
    channelsLoaded: boolean
    channels: readonly Pick<ChannelSummary, 'id'>[]
  }>
): boolean {
  if (input.surface !== 'conversation' || input.newConversation) return false
  if (!input.selectedChannelId) return true
  return input.channelsLoaded && !input.channels.some(({ id }) => id === input.selectedChannelId)
}

/**
 * The conversation an Agent card's Open chat goes to: the most recently updated direct
 * conversation with that Agent, or nothing when there is none yet (a new conversation starts).
 */
export function agentChatChannel(
  channels: readonly ChannelSummary[],
  agentId: string
): ChannelSummary | undefined {
  return channels
    .filter(
      (channel) =>
        channel.kind === 'direct_agent' &&
        channel.agentId === agentId &&
        channel.lifecycleState === 'active'
    )
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0]
}
