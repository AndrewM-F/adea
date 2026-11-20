import { createEffect, createMemo, onCleanup } from 'solid-js'
import type { AgentSummary } from '@adea-ai/types'
import { loadWorkspaceLeadSetup, type WorkspaceLeadClient } from './workspace-lead-load'
import { workspaceLeadRevision } from './workspace-lead-revision'

/**
 * Provisions the workspace lead (Octy) while the chat surface is mounted, with no
 * visible status: the roster card and the composer show the lead once it exists. The
 * load is scoped like the Agent models pane's status, so a result that lands
 * after a workspace switch never refetches the wrong roster. The effect reads
 * only whether the roster holds a lead, never the list itself: a roster refetch
 * hands over a new array, and rerunning on it would send another provisioning
 * write each time.
 */
export function WorkspaceLeadProvisioner(props: {
  client: WorkspaceLeadClient
  workspaceId: string
  /** The roster's agent list. Once it holds a lead there is nothing to provision. */
  agents: readonly AgentSummary[]
  onProvisioned: () => void
}) {
  let token = 0
  const hasLead = createMemo(() => props.agents.some((agent) => agent.isWorkspaceLead === true))
  createEffect(
    () => {
      const workspaceId = props.workspaceId
      void workspaceLeadRevision(workspaceId)
      return hasLead() ? undefined : { workspaceId, client: props.client }
    },
    (input) => {
      if (!input) return
      const { workspaceId, client } = input
      const request = (token += 1)
      void loadWorkspaceLeadSetup({
        client,
        workspaceId,
        isCurrent: () => request === token,
        onProvisioned: () => props.onProvisioned(),
      }).catch(() => undefined)
    }
  )
  onCleanup(() => {
    token += 1
  })
  return null
}
