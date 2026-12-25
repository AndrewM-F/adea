import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { DataPage } from '../../../../components/remote/settings/data-page'

export const Route = createFileRoute('/_remote/settings/data')({
  head: () => ({ meta: [{ title: 'Data and storage | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <DataPage />
    </ClientOnly>
  ),
})
