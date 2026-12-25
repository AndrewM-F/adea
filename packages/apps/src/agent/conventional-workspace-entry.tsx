import { useAppHost } from '@adea-ai/app-sdk/host'
import { TooltipProvider } from '@adea-ai/ui/components/ui/tooltip'
import {
  ConventionalWorkspaceShell,
  LeadApprovalAuthorityProvider,
  ViewActiveProvider,
} from '@adea-ai/workspace-ui/conventional-workspace-shell'
import { createMemo } from 'solid-js'

import '../services'

/**
 * The Agent app's main region: the conversations, or the task board alone in the `board` mode
 * Kanban opens it in. The frame's wiring comes from the host's `agentWorkspace` service.
 */
export function AgentView() {
  const host = useAppHost()
  const entry = () => host.services.agentWorkspace?.entry
  const board = () => host.mode() === 'board'
  // Tasks are listed on the Kanban app: a search result or link to a Task opens it there, and
  // with Kanban off the board opens inside Agent view instead. A memo, not a conditional prop: the
  // shell reads it from click handlers, where a ternary prop would create an unowned computation
  // on every read.
  const openTaskBoard = createMemo(() =>
    board() || !host.canOpenApp('kanban') ? undefined : () => host.openApp('kanban')
  )
  return (
    <TooltipProvider openDelay={200} closeDelay={300} skipDelayDuration={300}>
      <ViewActiveProvider value={host.active}>
        <LeadApprovalAuthorityProvider value={() => entry()?.leadApprovals}>
          <ConventionalWorkspaceShell
            taskBoardOnly={board()}
            reviewMachineApprovals={entry()?.reviewMachineApprovals}
            restoreFocusRef={entry()?.restoreFocusRef}
            deepLink={entry()?.deepLink}
            onBootstrapFallbackChange={entry()?.onBootstrapFallbackChange}
            onConsumeDeepLink={entry()?.onConsumeDeepLink}
            onConversationShown={entry()?.onConversationShown}
            onOpenTaskBoard={openTaskBoard()}
            onOpenProject={entry()?.onOpenProject}
            onOpenSettingsSection={entry()?.onOpenSettingsSection}
            onViewChange={entry()?.onViewChange}
            roamRoute={entry()?.roamRoute}
            view="agent"
            services={entry()?.services}
            workspaceHost={entry()?.workspaceHost}
          />
        </LeadApprovalAuthorityProvider>
      </ViewActiveProvider>
    </TooltipProvider>
  )
}
