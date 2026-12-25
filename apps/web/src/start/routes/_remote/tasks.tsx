import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { TasksPage } from '../../../components/remote/tasks/tasks-page'

/**
 * The list and the open task are one page over both addresses, so opening a task keeps the list's
 * place, search and filters. The child routes only name the addresses.
 */
export const Route = createFileRoute('/_remote/tasks')({
  head: () => ({ meta: [{ title: 'Tasks | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <TasksPage />
    </ClientOnly>
  ),
})
