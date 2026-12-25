import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { NewSessionPage } from '../../../../components/remote/machines/new-session-page'

export const Route = createFileRoute('/_remote/machines/new')({
  head: () => ({ meta: [{ title: 'New session | Octy' }] }),
  validateSearch: (search: Record<string, unknown>): { workspace?: string; machine?: string } => ({
    ...(typeof search.workspace === 'string' ? { workspace: search.workspace } : {}),
    ...(typeof search.machine === 'string' ? { machine: search.machine } : {}),
  }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => {
    const search = Route.useSearch()
    return (
      <ClientOnly>
        <NewSessionPage workspaceId={search().workspace} machineId={search().machine} />
      </ClientOnly>
    )
  },
})
