import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { AccessibilityPage } from '../../../../components/remote/settings/accessibility-page'

export const Route = createFileRoute('/_remote/settings/accessibility')({
  head: () => ({ meta: [{ title: 'Accessibility | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <AccessibilityPage />
    </ClientOnly>
  ),
})
