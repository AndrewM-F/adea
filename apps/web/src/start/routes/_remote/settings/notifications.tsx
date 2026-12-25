import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { NotificationsPage } from '../../../../components/remote/settings/notifications-page'

export const Route = createFileRoute('/_remote/settings/notifications')({
  head: () => ({ meta: [{ title: 'Notifications | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <NotificationsPage />
    </ClientOnly>
  ),
})
