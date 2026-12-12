import type { AgentSummary } from '@adea-ai/types'
import type { ApiModelConnectionsResponse } from '@adea-ai/api-client/model-connections'

/**
 * Audience and execution placement for the structural lead, from authoritative
 * records only:
 * - audience: the lead record's membership-gated visibility, plus the rule that
 *   each conversation's audience is its own participants (docs/evidence/
 *   durable workspace leads). Workspace membership alone grants no topic history.
 * - placement: the execution target the host supplies in the model-connections
 *   inventory. It is never inferred from a selected model, a lead default, or an
 *   operator environment variable. Without a bound target the placement is unknown.
 */
type WorkspaceLeadAudience = Readonly<{ label: string; detail: string }>
type WorkspaceLeadPlacement =
  | Readonly<{ state: 'bound'; label: string }>
  | Readonly<{ state: 'unknown'; label: string }>
export type WorkspaceLeadPresentation = Readonly<{
  audience: WorkspaceLeadAudience
  placement: WorkspaceLeadPlacement
}>

const LOCATIONS: Readonly<Record<string, string>> = {
  local_device: 'This computer',
}
const HARNESSES: Readonly<Record<string, string>> = {
  pi: 'Pi',
  pi_durable: 'Pi durable',
  acp: 'ACP',
}

const UNKNOWN_PLACEMENT: WorkspaceLeadPlacement = {
  state: 'unknown',
  label: 'Not chosen yet: no machine is set to run this workspace’s lead.',
}

/** Where lead work runs, from the inventory's bound target only: "This device · Pi durable 1.1". */
export function executionTargetLabel(
  target: ApiModelConnectionsResponse['target'] | null | undefined
): string | null {
  if (!target) return null
  const location = Object.hasOwn(LOCATIONS, target.location)
    ? LOCATIONS[target.location]
    : undefined
  const harness = Object.hasOwn(HARNESSES, target.harness) ? HARNESSES[target.harness] : undefined
  if (!location || !harness) return null
  return `${location} · ${harness}${target.harnessVersion ? ` ${target.harnessVersion}` : ''}`
}

export function projectWorkspaceLeadPresentation(input: {
  lead: AgentSummary | null | undefined
  /** False when the lead record could not be read: its state is unknown, not absent. */
  leadKnown?: boolean
  connections: ApiModelConnectionsResponse | null
}): WorkspaceLeadPresentation {
  const audience: WorkspaceLeadAudience =
    input.leadKnown === false
      ? { label: 'Unknown', detail: 'The lead record could not be read.' }
      : input.lead?.isWorkspaceLead === true
        ? {
            label: 'Visible to workspace members',
            detail:
              'Each conversation keeps its own participants. Being in the workspace does not show you a conversation’s history.',
          }
        : {
            label: 'Not provisioned',
            detail: 'Once set up, the lead is visible to workspace members.',
          }
  const target = input.connections?.availability === 'available' ? input.connections.target : null
  const location =
    target && Object.hasOwn(LOCATIONS, target.location) ? LOCATIONS[target.location] : undefined
  const harness =
    target && Object.hasOwn(HARNESSES, target.harness) ? HARNESSES[target.harness] : undefined
  const placement: WorkspaceLeadPlacement =
    location && harness ? { state: 'bound', label: `${location} · ${harness}` } : UNKNOWN_PLACEMENT
  return { audience, placement }
}
