import { useAppHost } from '@adea-ai/app-sdk/host'
import { AgentTasks } from '@adea-ai/workspace-ui/agent-tasks'
import { Show } from 'solid-js'

import '../services'

/** Tasks: the workspace's tasks at a glance, each one's steps, and its lead and child jobs. */
export function AgentTasksView() {
  const host = useAppHost()
  return (
    <Show when={host.services.agentTasks}>
      {(tasks) => (
        <AgentTasks
          client={tasks().client}
          workspaceId={tasks().workspaceId}
          channelId={tasks().channelId}
          tasks={tasks().tasks}
          onOpenConversation={tasks().onOpenConversation}
          spendAlert={tasks().spendAlert}
          approvals={tasks().approvals}
          memoryProposals={tasks().memoryProposals}
          isOwner={tasks().isOwner}
          alwaysAllow={tasks().alwaysAllow}
          access={tasks().access}
          automations={tasks().automations}
          results={tasks().results}
          suggestions={tasks().suggestions}
          onOpenSession={tasks().onOpenSession}
          renderAgentPane={tasks().renderAgentPane}
          onClose={tasks().onClose}
          onFullSizeChange={tasks().onFullSizeChange}
          voice={tasks().voice}
        />
      )}
    </Show>
  )
}
