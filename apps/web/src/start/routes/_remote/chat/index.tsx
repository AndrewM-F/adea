import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { ChatPage } from '../../../../components/remote/chat-page'

export const Route = createFileRoute('/_remote/chat/')({
  head: () => ({ meta: [{ title: 'Chat | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <ChatPage />
    </ClientOnly>
  ),
})
