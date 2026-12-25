import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { PairPage } from '../../../../components/remote/machines/pair-page'

export const Route = createFileRoute('/_remote/machines/pair')({
  head: () => ({ meta: [{ title: 'Pair a phone | Octy' }] }),
  validateSearch: (search: Record<string, unknown>): { workspace?: string } =>
    typeof search.workspace === 'string' ? { workspace: search.workspace } : {},
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => {
    const search = Route.useSearch()
    return (
      <ClientOnly>
        <PairPage workspaceId={search().workspace} />
      </ClientOnly>
    )
  },
})
