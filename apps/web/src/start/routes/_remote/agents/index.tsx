import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { AgentsPage } from '../../../../components/remote/agents-page'

export const Route = createFileRoute('/_remote/agents/')({
  head: () => ({ meta: [{ title: 'Agents | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <AgentsPage />
    </ClientOnly>
  ),
})
