import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { DiagnosticsPage } from '../../../../components/remote/settings/diagnostics-page'

export const Route = createFileRoute('/_remote/settings/diagnostics')({
  head: () => ({ meta: [{ title: 'Devices and diagnostics | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <DiagnosticsPage />
    </ClientOnly>
  ),
})
