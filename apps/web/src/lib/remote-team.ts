import { ApiClientError } from '@adea-ai/api-client'
import type { AgentSummary, WorkspaceMemberSummary } from '@adea-ai/types'

import { remoteClient } from './remote-client'
import { RemoteSignedOutError } from './remote-machines'

/** One workspace's team as the remote Team page shows it: its agents, then its people. */
export type RemoteTeam = Readonly<{
  workspaceId: string
  workspaceName: string
  isPersonal: boolean
  agents: readonly Readonly<{
    id: string
    name: string
    role: string | null
    lead: boolean
    avatarRef?: string
  }>[]
  people: readonly Readonly<{
    userId: string
    name: string
    role: WorkspaceMemberSummary['role']
  }>[]
}>

type WorkspaceTeamInput = Readonly<{
  workspace: Readonly<{ id: string; name: string; isPersonal?: boolean }>
  agents: readonly AgentSummary[]
  members: readonly WorkspaceMemberSummary[]
}>

const ROLE_ORDER: Record<WorkspaceMemberSummary['role'], number> = { owner: 0, admin: 1, member: 2 }

/**
 * Each workspace's active agents (lead first, then by name) and people (owner, admins, members).
 * Personal workspace first, then the rest by name.
 */
export function remoteTeams(workspaces: readonly WorkspaceTeamInput[]): RemoteTeam[] {
  return workspaces
    .map(({ workspace, agents, members }) => ({
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      isPersonal: workspace.isPersonal === true,
      agents: agents
        .filter((agent) => agent.lifecycleState !== 'archived')
        .map((agent) => ({
          id: agent.id,
          name: agent.name,
          role: agent.roleSummary?.trim() || null,
          lead: agent.isWorkspaceLead === true,
          ...(agent.avatarRef ? { avatarRef: agent.avatarRef } : {}),
        }))
        .toSorted(
          (left, right) =>
            Number(right.lead) - Number(left.lead) || left.name.localeCompare(right.name)
        ),
      people: members
        .map((member) => ({
          userId: member.userId,
          name: member.displayName?.trim() || 'Member',
          role: member.role,
        }))
        .toSorted(
          (left, right) =>
            ROLE_ORDER[left.role] - ROLE_ORDER[right.role] || left.name.localeCompare(right.name)
        ),
    }))
    .toSorted(
      (left, right) =>
        Number(right.isPersonal) - Number(left.isPersonal) ||
        left.workspaceName.localeCompare(right.workspaceName)
    )
}

/** What a refused list shows instead: `undefined`, unless the session ended. */
const unread = (error: unknown): undefined => {
  if (error instanceof ApiClientError && error.status === 401) throw error
}

/**
 * Loads every workspace's agents and people. A list that cannot be read shows empty; when none
 * could be, that is a failure and not an account with nobody in it.
 */
export async function loadRemoteTeams(): Promise<RemoteTeam[]> {
  const client = remoteClient()
  try {
    const workspaces = (await client.listWorkspaces()).filter(
      (workspace) => !workspace.deletionPending
    )
    const listed = await Promise.all(
      workspaces.map(async (workspace) => {
        const [agents, members] = await Promise.all([
          client.listAgents(workspace.id).catch(unread),
          client
            .listWorkspaceMembers(workspace.id)
            .then((answer) => answer.members)
            .catch(unread),
        ])
        return { workspace, agents, members }
      })
    )
    if (listed.length > 0 && listed.every(({ agents, members }) => !agents && !members))
      throw new Error('No workspace answered')
    return remoteTeams(
      listed.map(({ workspace, agents, members }) => ({
        workspace,
        agents: agents ?? [],
        members: members ?? [],
      }))
    )
  } catch (error) {
    if (error instanceof ApiClientError && error.status === 401)
      throw new RemoteSignedOutError('Signed out')
    throw error
  }
}
