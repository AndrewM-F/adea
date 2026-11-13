import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { ApprovalsPage } from '../../../components/remote/approvals-page'

export const Route = createFileRoute('/_remote/approvals')({
  head: () => ({ meta: [{ title: 'Approvals | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <ApprovalsPage />
    </ClientOnly>
  ),
})
