import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { AppearanceSettingsPage } from '../../../../components/remote/settings/subpages'

export const Route = createFileRoute('/_remote/settings/appearance')({
  head: () => ({ meta: [{ title: 'Appearance | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <AppearanceSettingsPage />
    </ClientOnly>
  ),
})
