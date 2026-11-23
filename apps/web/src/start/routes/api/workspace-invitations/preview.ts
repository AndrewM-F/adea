import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../server/desktop-workspace'
import { workspaceInvitationPreviewPost } from '../../../../server/workspace-invitation-preview-handler'
import { resolveWorkspacePrincipalAtEdge } from '../../../../server/workspace-principal-edge'

/**
 * Preview a workspace invitation (ADR 0012) so the invitee sees the workspace, its owner, its
 * audience and their role before accepting. Same gates and uniform `404` as accept; read-only.
 */
export const Route = createFileRoute('/api/workspace-invitations/preview')({
  server: {
    handlers: {
      POST: ({ request }) =>
        workspaceInvitationPreviewPost(request, {
          resolvePrincipal: resolveWorkspacePrincipalAtEdge,
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
