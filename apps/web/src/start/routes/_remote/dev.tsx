import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { DevPage } from '../../../components/remote/dev-page'

export const Route = createFileRoute('/_remote/dev')({
  head: () => ({ meta: [{ title: 'Dev sessions | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <DevPage />
    </ClientOnly>
  ),
})
