import { useNavigate } from '@tanstack/solid-router'
import { MessagesSquare } from '@lucide/solid'
import { createEffect, onCleanup, Show } from 'solid-js'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'

import { conversationKey } from '../../lib/remote-conversation-list'
import { roamConversations } from '../../lib/remote-roam'
import { roamSessionAt } from '../../lib/remote-roam-conversations'
import { ConversationList } from './shell/conversation-list'
import { RemotePage } from './shell/remote-page'
import { useRemoteShell } from './shell/remote-shell-context'

/**
 * Agents without a conversation in its address. It goes back to the one last open here while the
 * account can still open it, and otherwise offers the list to choose from.
 */
export function AgentsPage() {
  const { conversations, lastConversation } = useRemoteShell()
  onCleanup(roamConversations.follow())
  const navigate = useNavigate()
  const returning = () => {
    const last = lastConversation()
    if (!last) return undefined
    // A Pi Roam conversation is on a machine, which its own page asks.
    if (roamSessionAt(last.channelId)) return last
    return conversations.latest?.find((entry) => conversationKey(entry) === conversationKey(last))
  }
  // Once: this page stays until the conversation's page is ready, and going there again meanwhile
  // starts that over without end.
  let left = false
  createEffect(returning, (conversation) => {
    if (!conversation || left) return
    left = true
    void navigate({
      to: '/agents/$workspaceId/$channelId',
      params: { workspaceId: conversation.workspaceId, channelId: conversation.channelId },
      replace: true,
    })
  })
  return (
    <RemotePage title="Agents">
      <Show
        when={conversations.latest?.length !== 0 || roamConversations.rows().length > 0}
        fallback={
          <EmptyState
            icon={<MessagesSquare aria-hidden="true" />}
            title="No conversations yet"
            detail="Start one with Octy, or with any of your agents."
            actionLabel="New conversation"
            action={() => void navigate({ to: '/agents/new' })}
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
