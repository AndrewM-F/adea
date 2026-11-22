import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../../server/desktop-workspace'
import { handleRuntimeNodeRetentionReceipt } from '../../../../../../../../../server/retention-receipt-request'

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/retention/cleanup-receipts'
)({
  server: {
    handlers: {
      POST: ({ request, params }) => handleRuntimeNodeRetentionReceipt(request, params),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
