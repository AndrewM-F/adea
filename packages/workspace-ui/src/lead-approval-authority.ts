import { createContext, useContext, type Accessor } from 'solid-js'

import type { OctyRuleProposal } from './octy-rules-model'

/** What the person in this view may do from a lead turn: its approvals and its child jobs. */
export type LeadApprovalAuthority = Readonly<{
  /** The workspace owner decides; everyone else sees the request. The machine checks again. */
  canDecide: boolean
  /** Makes the standing rule an approval proposes (#448). Absent, approvals offer no Always allow. */
  alwaysAllow?: (proposal: OctyRuleProposal, approvalId: string) => Promise<unknown>
  /** Told of each approval the person answered here, for a host that marks elsewhere what waits. */
  onAnswered?: (approvalId: string) => void
  /** Opens a child job's own session in Dev. Absent where the host has no Dev view. */
  openSession?: (runtimeSessionId: string) => void
}>

/**
 * Who decides approvals in the conversations below, from the host that knows the viewer. Without a
 * provider nobody does: an approval is still shown, read-only.
 */
const LeadApprovalAuthorityContext = createContext<Accessor<LeadApprovalAuthority | undefined>>(
  () => undefined
)

// A Solid 2 context is its own provider: `<LeadApprovalAuthorityProvider value={...}>`.
export const LeadApprovalAuthorityProvider = LeadApprovalAuthorityContext

export function useLeadApprovalAuthority(): Accessor<LeadApprovalAuthority | undefined> {
  return useContext(LeadApprovalAuthorityContext)
}
