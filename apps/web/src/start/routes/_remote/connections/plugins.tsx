import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { PluginsPage } from '../../../../components/remote/connections/plugins-page'

export const Route = createFileRoute('/_remote/connections/plugins')({
  head: () => ({ meta: [{ title: 'Plugins | Octy' }] }),
  // The page reads the view: a list imported here would load with every start of the app.
  validateSearch: (search: Record<string, unknown>): { view?: string } =>
    typeof search.view === 'string' ? { view: search.view } : {},
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => {
    const search = Route.useSearch()
    return (
      <ClientOnly>
        <PluginsPage view={search().view} />
      </ClientOnly>
    )
  },
})
