import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { TasksPage } from '../../../../components/remote/tasks-page'

export const Route = createFileRoute('/_remote/tasks/')({
  head: () => ({ meta: [{ title: 'Tasks | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <TasksPage />
    </ClientOnly>
  ),
})
