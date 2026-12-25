import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { UsagePage } from '../../../../components/remote/home/usage-page'

export const Route = createFileRoute('/_remote/home/usage')({
  head: () => ({ meta: [{ title: 'Usage | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <UsagePage />
    </ClientOnly>
  ),
})
