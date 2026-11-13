import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { MePage } from '../../../components/remote/me-page'

export const Route = createFileRoute('/_remote/me')({
  head: () => ({ meta: [{ title: 'Account | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <MePage />
    </ClientOnly>
  ),
})
