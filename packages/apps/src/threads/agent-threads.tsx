import { useAppHost } from '@adea-ai/app-sdk/host'
import { AgentThreads } from '@adea-ai/workspace-ui/agent-threads'
import { Show } from 'solid-js'

import '../services'

/** Threads: the lead's and its child jobs' chats for the conversation Agent view shows. */
export function AgentThreadsView() {
  const host = useAppHost()
  return (
    <Show when={host.services.agentThreads}>
      {(threads) => (
        <AgentThreads
          client={threads().client}
          workspaceId={threads().workspaceId}
          channelId={threads().channelId}
          spendAlert={threads().spendAlert}
          approvals={threads().approvals}
          memoryProposals={threads().memoryProposals}
          isOwner={threads().isOwner}
          access={threads().access}
          automations={threads().automations}
          results={threads().results}
          onOpenSession={threads().onOpenSession}
          renderAgentPane={threads().renderAgentPane}
          onClose={threads().onClose}
        />
      )}
    </Show>
  )
}
