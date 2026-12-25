import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { NewConversationPage } from '../../../../components/remote/agents/new-conversation-page'

type NewConversationSearch = { workspace?: string; agent?: string }

const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined)

export const Route = createFileRoute('/_remote/agents/new')({
  /** Who the conversation is with, when it was started from an agent. */
  validateSearch: (search: Record<string, unknown>): NewConversationSearch => ({
    workspace: text(search.workspace),
    agent: text(search.agent),
  }),
  head: () => ({ meta: [{ title: 'New conversation | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => {
    const search = Route.useSearch()
    return (
      <ClientOnly>
        <NewConversationPage workspaceId={search().workspace} agentId={search().agent} />
      </ClientOnly>
    )
  },
})
