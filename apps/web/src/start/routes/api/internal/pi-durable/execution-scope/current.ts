import { createFileRoute } from '@tanstack/solid-router'
import { handleExecutionScopeReaderRequest } from '../../../../../../server/execution-scope-reader-route'
import { withRequestScope } from '../../../../../../server/request-scope'

export const Route = createFileRoute('/api/internal/pi-durable/execution-scope/current')({
  server: {
    handlers: {
      POST: ({ request }) => withRequestScope(() => handleExecutionScopeReaderRequest(request)),
    },
  },
})
