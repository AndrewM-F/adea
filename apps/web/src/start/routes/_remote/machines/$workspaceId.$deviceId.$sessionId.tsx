import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { DevSessionPage } from '../../../../components/remote/dev-session-page'

export const Route = createFileRoute('/_remote/machines/$workspaceId/$deviceId/$sessionId')({
  head: () => ({ meta: [{ title: 'Session | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => {
    const params = Route.useParams()
    return (
      <ClientOnly>
        <DevSessionPage
          workspaceId={params().workspaceId}
          deviceId={params().deviceId}
          sessionId={params().sessionId}
        />
      </ClientOnly>
    )
  },
})
