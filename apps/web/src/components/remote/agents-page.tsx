import { useNavigate } from '@tanstack/solid-router'
import { MessagesSquare } from '@lucide/solid'
import { createEffect, Show } from 'solid-js'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'

import { conversationKey } from '../../lib/remote-conversation-list'
import { ConversationList } from './shell/conversation-list'
import { RemotePage } from './shell/remote-page'
import { useRemoteShell } from './shell/remote-shell-context'

/**
 * Agents without a conversation in its address. It goes back to the one last open here while the
 * account can still open it, and otherwise offers the list to choose from.
 */
export function AgentsPage() {
  const { conversations, lastConversation } = useRemoteShell()
  const navigate = useNavigate()
  const returning = () => {
    const last = lastConversation()
    if (!last) return undefined
    return conversations.latest?.find((entry) => conversationKey(entry) === conversationKey(last))
  }
  createEffect(returning, (conversation) => {
    if (!conversation) return
    void navigate({
      to: '/agents/$workspaceId/$channelId',
      params: { workspaceId: conversation.workspaceId, channelId: conversation.channelId },
      replace: true,
    })
  })
  return (
    <RemotePage title="Agents">
      <Show
        when={conversations.latest?.length !== 0}
        fallback={
          <EmptyState
            icon={<MessagesSquare aria-hidden="true" />}
            title="No conversations yet"
            detail="Start one with Octy in ADEA on your computer."
          />
        }
      >
        <div class="flex flex-1 flex-col lg:hidden">
          <ConversationList />
        </div>
        <div class="max-lg:hidden">
          <EmptyState
            icon={<MessagesSquare aria-hidden="true" />}
            title="No conversation open"
            detail="Your conversations are in the list on the left."
          />
        </div>
      </Show>
    </RemotePage>
  )
}
