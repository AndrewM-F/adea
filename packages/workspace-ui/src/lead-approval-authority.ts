import { createContext, useContext, type Accessor } from 'solid-js'

import type { OctyRuleProposal } from './octy-rules-model'

/** What the person in this view may do with an approval a lead turn waits on. */
export type LeadApprovalAuthority = Readonly<{
  /** The workspace owner decides; everyone else sees the request. The machine checks again. */
  canDecide: boolean
  /** Makes the standing rule an approval proposes (#448). Absent, approvals offer no Always allow. */
  alwaysAllow?: (proposal: OctyRuleProposal, approvalId: string) => Promise<unknown>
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
