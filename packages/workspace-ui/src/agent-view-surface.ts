import type { ChannelSummary } from '@adea-ai/types'

import { DEFAULT_DIRECT_TITLE } from './workspace-model'

type ChatSurface = 'agents' | 'conversation' | 'synced' | 'tasks'

/**
 * Whether Agent view is on its conversation page with no conversation the person chose. The page
 * shows only an open conversation (or a new one being started); otherwise Agent view shows the
 * Agents page, never an empty "Start the … conversation" screen.
 *
 * A conversation counts as open when Agent view lists it (a direct or group conversation), or when
 * the person opened it this session (from search, a link, a task or an Agent card): a project
 * conversation is not listed, so one the workspace picked on its own (on launch, on restore, or
 * after a workspace switch) does not count. A selected conversation that is gone (archived, or
 * from a link that no longer resolves) counts as none once the list has loaded.
 */
export function conversationStranded(
  input: Readonly<{
    surface: ChatSurface
    newConversation: boolean
    selectedChannelId: string | null
    /** The conversation the person last opened in this workspace, if any. */
    openedChannelId: string | null
    channelsLoaded: boolean
    channels: readonly Pick<ChannelSummary, 'id' | 'kind' | 'lifecycleState'>[]
  }>
): boolean {
  if (input.surface !== 'conversation' || input.newConversation) return false
  const selected = input.selectedChannelId
  if (!selected) return true
  if (!input.channelsLoaded) return false
  const channel = input.channels.find(({ id }) => id === selected)
  if (!channel || channel.lifecycleState !== 'active') return true
  return !agentViewListsConversation(channel) && selected !== input.openedChannelId
}

/** Agent view's Conversations list holds direct and group conversations only. */
function agentViewListsConversation(channel: Pick<ChannelSummary, 'kind'>): boolean {
  return channel.kind === 'direct_agent' || channel.kind === 'group'
}

/**
 * The conversation an Agent card's Open chat goes to: the Agent's main conversation, the oldest
 * active direct one still under the default title (the one Open chat started), else its oldest
 * active direct conversation. Topics started with New conversation keep their own titles and
 * are opened from the list. Nothing when there is none yet (a new conversation starts).
 */
export function agentChatChannel(
  channels: readonly ChannelSummary[],
  agentId: string
): ChannelSummary | undefined {
  const direct = channels
    .filter(
      (channel) =>
        channel.kind === 'direct_agent' &&
        channel.agentId === agentId &&
        channel.lifecycleState === 'active'
    )
    .toSorted(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id)
    )
  return direct.find((channel) => channel.title === DEFAULT_DIRECT_TITLE) ?? direct[0]
}
