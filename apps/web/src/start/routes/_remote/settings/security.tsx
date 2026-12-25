import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { SecurityPage } from '../../../../components/remote/settings/security-page'

export const Route = createFileRoute('/_remote/settings/security')({
  head: () => ({ meta: [{ title: 'Security and privacy | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <SecurityPage />
    </ClientOnly>
  ),
})
