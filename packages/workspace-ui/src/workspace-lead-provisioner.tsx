import { createEffect, onCleanup } from 'solid-js'
import type { AgentSummary } from '@adea-ai/types'
import { loadWorkspaceLeadSetup, type WorkspaceLeadClient } from './workspace-lead-load'
import { workspaceLeadRevision } from './workspace-lead-revision'

/**
 * Provisions the workspace lead (Octy) while the Agents surface is open, with no
 * visible status: the roster card itself shows the lead once it exists. The
 * load is scoped like the Agent models pane's status, so a result that lands
 * after a workspace switch never refetches the wrong roster.
 */
export function WorkspaceLeadProvisioner(props: {
  client: WorkspaceLeadClient
  workspaceId: string
  /** The roster's agent list. Once it holds a lead there is nothing to provision. */
  agents: readonly AgentSummary[]
  onProvisioned: () => void
}) {
  let token = 0
  createEffect(() => {
    const workspaceId = props.workspaceId
    const client = props.client
    void workspaceLeadRevision(workspaceId)
    if (props.agents.some((agent) => agent.isWorkspaceLead === true)) return
    const request = (token += 1)
    void loadWorkspaceLeadSetup({
      client,
      workspaceId,
      isCurrent: () => request === token,
      onProvisioned: () => props.onProvisioned(),
    }).catch(() => undefined)
  })
  onCleanup(() => {
    token += 1
  })
  return null
}
