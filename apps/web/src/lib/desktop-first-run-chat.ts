import { DEVICE_LEAD_PROFILE_PIN, type AgentSummary } from '@adea-ai/types'
import type { FirstRunFacts, FirstRunLaunchContext } from '@adea-ai/dev-view/chat'
import type { DevWorkspaceProjection } from '@adea-ai/dev-view/platform'

export type DesktopFirstRunWorktree = Readonly<{
  id: string
  projectId?: string
  repoId?: string
  lifecycle: string
  archived: boolean
}>

export type DesktopFirstRunResolution = Readonly<{
  facts: FirstRunFacts
  context?: FirstRunLaunchContext
  /** The project with a repository, when it has no ready session worktree yet. */
  sessionProjectId?: string
}>

type ResolutionInput = Readonly<{
  temporary: boolean
  managedPi: FirstRunFacts['managedPi']
  projection: DevWorkspaceProjection
  worktrees: readonly DesktopFirstRunWorktree[]
  agents: readonly AgentSummary[]
}>

/**
 * The agent a machine with no readable workspace (no account, no network) launches as: its own
 * built-in lead profile, which the machine holds and which no catalog round trip admits.
 */
export function deviceLeadAgent(): AgentSummary {
  return {
    id: 'device-lead',
    lifecycleState: 'active',
    profile: { id: DEVICE_LEAD_PROFILE_PIN.profileId, version: '1', state: 'available' },
  } as unknown as AgentSummary
}

/**
 * Projects the desktop's independent authorities into onboarding facts. Every
 * launch field comes from a canonical runtime or workspace record; an absent
 * project, worktree, or AgentProfile stays absent.
 *
 * Model access is the user's own harness under BYOK — the default path — so
 * both guests and signed-in owners project `byok` and traverse onboarding
 * identically. A CP-provisioned entitlement (#552's future client-facing
 * projection) is additive when it arrives: it may grant cloud models, but it
 * never gates the conversation, and identity never gates it either.
 */
export function resolveDesktopFirstRun(input: ResolutionInput): DesktopFirstRunResolution {
  const project = input.projection.projects.find((candidate) => candidate.repoIds.length > 0)
  const repoId = project?.repoIds[0]
  const worktree = project
    ? input.worktrees.find(
        (candidate) =>
          !candidate.archived &&
          candidate.lifecycle === 'ready' &&
          candidate.projectId === project.id &&
          candidate.repoId === repoId
      )
    : undefined
  const projectReady = project !== undefined && worktree !== undefined
  const agent = input.agents.find(
    (candidate) =>
      candidate.lifecycleState === 'active' &&
      candidate.profile.state === 'available' &&
      /^[1-9]\d*$/.test(candidate.profile.version) &&
      Number.isSafeInteger(Number(candidate.profile.version))
  )
  const agentProfileReady = agent !== undefined
  const context =
    projectReady && agent
      ? {
          projectId: project.id,
          repoId: repoId!,
          worktreeId: worktree.id,
          agentProfileId: agent.profile.id,
          agentProfileVersion: Number(agent.profile.version),
        }
      : undefined

  return {
    facts: {
      identity: input.temporary ? 'guest' : 'signed_in',
      managedPi: input.managedPi,
      modelAccess: 'byok',
      projectReady,
      ...(project !== undefined && !projectReady ? { repositoryReady: true } : {}),
      agentProfileReady,
    },
    ...(context ? { context } : {}),
    ...(project !== undefined && !projectReady ? { sessionProjectId: project.id } : {}),
  }
}
