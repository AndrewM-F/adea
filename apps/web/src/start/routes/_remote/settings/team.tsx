import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { TeamPage } from '../../../../components/remote/team-page'

export const Route = createFileRoute('/_remote/settings/team')({
  head: () => ({ meta: [{ title: 'People and agents | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <TeamPage />
    </ClientOnly>
  ),
})
