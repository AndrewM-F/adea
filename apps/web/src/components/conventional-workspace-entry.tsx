import { TooltipProvider } from '@adea-ai/ui/components/ui/tooltip'
import {
  ConventionalWorkspaceShell,
  ViewActiveProvider,
  type WorkspaceDeepLink,
  type WorkspaceNavHost,
} from '@adea-ai/workspace-ui/conventional-workspace-shell'
import type { WorkspacePlatformServices } from '@adea-ai/workspace-ui/platform'
import type { ComponentProps } from '@solidjs/web'
import type { WorkspaceView } from '@adea-ai/workspace-ui/workspace-view-toggle'
import type { AgentHqApiClient } from '@adea-ai/api-client'

export function ConventionalWorkspaceEntry(props: {
  /** False while the frame keeps this view mounted behind another one. */
  active?: () => boolean
  reviewMachineApprovals?: ComponentProps<
    typeof ConventionalWorkspaceShell
  >['reviewMachineApprovals']
  client: AgentHqApiClient
  restoreFocusRef?: () => HTMLElement | undefined
  deepLink?: () => WorkspaceDeepLink
  taskBoardOnly?: boolean
  onConsumeDeepLink?: () => void
  /** Forwards the shell's bootstrap-fallback state to the frame's top bar. */
  onBootstrapFallbackChange?: (fallback: boolean) => void
  onOpenTaskBoard?: () => void
  onOpenProject?: (projectId: string) => boolean
  onOpenSettingsSection?: (section: string) => boolean
  onViewChange: (view: WorkspaceView) => void
  services: WorkspacePlatformServices
  workspaceHost?: WorkspaceNavHost
}) {
  return (
    <TooltipProvider openDelay={200} closeDelay={300} skipDelayDuration={300}>
      <ViewActiveProvider value={() => props.active?.() ?? true}>
        <ConventionalWorkspaceShell
          taskBoardOnly={props.taskBoardOnly}
          reviewMachineApprovals={props.reviewMachineApprovals}
          restoreFocusRef={props.restoreFocusRef}
          deepLink={props.deepLink}
          onBootstrapFallbackChange={props.onBootstrapFallbackChange}
          onConsumeDeepLink={props.onConsumeDeepLink}
          onOpenTaskBoard={props.onOpenTaskBoard}
          onOpenProject={props.onOpenProject}
          onOpenSettingsSection={props.onOpenSettingsSection}
          onViewChange={props.onViewChange}
          view="agent"
          services={{ ...props.services, client: props.client }}
          workspaceHost={props.workspaceHost}
        />
      </ViewActiveProvider>
    </TooltipProvider>
  )
}
