import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { ConversationPage } from '../../../../components/remote/conversation-page'

export const Route = createFileRoute('/_remote/chat/$workspaceId/$channelId')({
  head: () => ({ meta: [{ title: 'Chat | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => {
    const params = Route.useParams()
    return (
      <ClientOnly>
        <ConversationPage workspaceId={params().workspaceId} channelId={params().channelId} />
      </ClientOnly>
    )
  },
})
