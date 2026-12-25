import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { HomePage } from '../../../../components/remote/home-page'

export const Route = createFileRoute('/_remote/home/')({
  head: () => ({ meta: [{ title: 'Home | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <HomePage />
    </ClientOnly>
  ),
})
