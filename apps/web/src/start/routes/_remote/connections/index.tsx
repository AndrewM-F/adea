import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { ConnectionsPage } from '../../../../components/remote/connections/connections-page'

export const Route = createFileRoute('/_remote/connections/')({
  head: () => ({ meta: [{ title: 'Connections | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <ConnectionsPage />
    </ClientOnly>
  ),
})
