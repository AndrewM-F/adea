import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { SettingsPage } from '../../../../components/remote/settings-page'

export const Route = createFileRoute('/_remote/settings/')({
  head: () => ({ meta: [{ title: 'Settings | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <SettingsPage />
    </ClientOnly>
  ),
})
