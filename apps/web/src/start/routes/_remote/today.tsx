import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { TodayPage } from '../../../components/remote/today-page'

export const Route = createFileRoute('/_remote/today')({
  head: () => ({ meta: [{ title: 'Today | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <TodayPage />
    </ClientOnly>
  ),
})
