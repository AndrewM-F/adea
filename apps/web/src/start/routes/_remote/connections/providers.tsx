import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { ProvidersPage } from '../../../../components/remote/connections/providers-page'

export const Route = createFileRoute('/_remote/connections/providers')({
  head: () => ({ meta: [{ title: 'Provider accounts | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <ProvidersPage />
    </ClientOnly>
  ),
})
