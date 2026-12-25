import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { MachinesPage } from '../../../../components/remote/machines-page'

export const Route = createFileRoute('/_remote/machines/')({
  head: () => ({ meta: [{ title: 'Machines | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <MachinesPage />
    </ClientOnly>
  ),
})
