import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { LinkedAgentsPage } from '../../../../components/remote/connections/agents-page'

export const Route = createFileRoute('/_remote/connections/agents')({
  head: () => ({ meta: [{ title: 'Connected agents | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <LinkedAgentsPage />
    </ClientOnly>
  ),
})
