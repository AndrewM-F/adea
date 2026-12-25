import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { MachinePage } from '../../../../components/remote/machines/machine-page'

export const Route = createFileRoute('/_remote/machines/$workspaceId/$deviceId/')({
  head: () => ({ meta: [{ title: 'Machine | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => {
    const params = Route.useParams()
    return (
      <ClientOnly>
        <MachinePage workspaceId={params().workspaceId} deviceId={params().deviceId} />
      </ClientOnly>
    )
  },
})
