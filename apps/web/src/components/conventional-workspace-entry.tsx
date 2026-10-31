import { TooltipProvider } from '@adea-ai/ui/components/ui/tooltip'
import {
  ConventionalWorkspaceShell,
  type WorkspaceDeepLink,
  type WorkspaceNavHost,
} from '@adea-ai/workspace-ui/conventional-workspace-shell'
import type { WorkspacePlatformServices } from '@adea-ai/workspace-ui/platform'
import type { WorkspaceView } from '@adea-ai/workspace-ui/workspace-view-toggle'
import type { AgentHqApiClient } from '@adea-ai/api-client'

export function ConventionalWorkspaceEntry(props: {
  client: AgentHqApiClient
  restoreFocusRef?: () => HTMLElement | undefined
  deepLink?: () => WorkspaceDeepLink
  taskBoardOnly?: boolean
  onConsumeDeepLink?: () => void
  /** Forwards the shell's bootstrap-fallback state to the frame's top bar. */
  onBootstrapFallbackChange?: (fallback: boolean) => void
  onOpenTaskBoard?: () => void
  onViewChange: (view: WorkspaceView) => void
  services: WorkspacePlatformServices
  workspaceHost?: WorkspaceNavHost
}) {
  return (
    <TooltipProvider openDelay={200} closeDelay={300} skipDelayDuration={300}>
      <ConventionalWorkspaceShell
        taskBoardOnly={props.taskBoardOnly}
        restoreFocusRef={props.restoreFocusRef}
        deepLink={props.deepLink}
        onBootstrapFallbackChange={props.onBootstrapFallbackChange}
        onConsumeDeepLink={props.onConsumeDeepLink}
        onOpenTaskBoard={props.onOpenTaskBoard}
        onViewChange={props.onViewChange}
        view="agent"
        services={{ ...props.services, client: props.client }}
        workspaceHost={props.workspaceHost}
      />
    </TooltipProvider>
  )
}
