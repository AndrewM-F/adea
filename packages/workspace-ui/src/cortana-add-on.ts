import { createSignal, onCleanup, onMount, type Accessor } from 'solid-js'

import type { WorkspacePlugin } from './platform'

/**
 * Cortana as an opt-in App Library add-on (ADR 0019). Cortana has no Adea
 * view of its own: it is an add-on the owner installs, which then serves
 * context to the co-located Control Plane on the same machine and accepts
 * memory proposals that Agent HQ approves. Agents never depend on it; every
 * state other than an active add-on is the no-provider baseline.
 */
export const CORTANA_ADD_ON_ENTRY_ID = 'adea.addon.cortana'
export const CORTANA_ADD_ON_CONTRACT_VERSION = 'cortana.addon.v1'

/**
 * Compiled add-on registry. Like the app entry registry in `./app-library`,
 * a catalog record can never add, retarget, or widen an entry: the requested
 * permissions here are exactly what the signed Cortana manifest declares,
 * and a catalog record that asks for anything else fails integrity.
 */
export type TrustedFirstPartyAddOn = Readonly<{
  entryId: string
  label: string
  contractVersion: string
  requestedPermissions: readonly string[]
}>

export const trustedFirstPartyAddOns: Readonly<Record<string, TrustedFirstPartyAddOn>> =
  Object.freeze({
    [CORTANA_ADD_ON_ENTRY_ID]: Object.freeze({
      entryId: CORTANA_ADD_ON_ENTRY_ID,
      label: 'Cortana',
      contractVersion: CORTANA_ADD_ON_CONTRACT_VERSION,
      requestedPermissions: Object.freeze([
        'context-read',
        'memory-propose',
        'memory-write-approved',
        'loopback-service',
        'supervised-process',
        'connector-egress',
      ]),
    }),
  })

/** What each permission lets the add-on do, for the install consent list. */
export const addOnPermissionCopy: Readonly<Record<string, string>> = Object.freeze({
  'context-read': 'Give agents context from your Cortana sources on this machine',
  'memory-propose': 'Let agents propose memories for you to approve',
  'memory-write-approved': 'Save memories you approve',
  'loopback-service': 'Run a service reachable only from this machine',
  'supervised-process': 'Start and stop with Adea',
  'connector-egress': 'Reach the sources you connect, such as GitHub or Google',
})

export type AddOnActivation =
  | Readonly<{ status: 'activatable'; entryId: string; requestedPermissions: readonly string[] }>
  | Readonly<{
      status: 'activation-unavailable'
      reason:
        | 'catalog-only'
        | 'not-installed'
        | 'untrusted-entry'
        /** Missing digest, or the catalog record asks for other permissions. */
        | 'integrity-failure'
        | 'plan-unverified'
        | 'stale'
    }>

const SHA256_HEX = /^[0-9a-f]{64}$/

const samePermissions = (left: readonly string[], right: readonly string[]) => {
  const sortedRight = right.toSorted()
  return (
    left.length === right.length &&
    left.toSorted().every((value, index) => value === sortedRight[index])
  )
}

/**
 * Activation authority for add-ons, in the same fail-closed order as app
 * entries: catalog-only, installation, trust, integrity, install plan,
 * freshness. The signed manifest itself is verified by the host and by
 * Cortana at install; this decides only what the App Library may offer.
 */
export function resolveAddOnActivation(plugin: WorkspacePlugin): AddOnActivation {
  const surface = plugin.appSurface
  if (!surface?.bundledEntryId) return { status: 'activation-unavailable', reason: 'catalog-only' }
  if (!plugin.installed) return { status: 'activation-unavailable', reason: 'not-installed' }
  const entry = trustedFirstPartyAddOns[surface.bundledEntryId]
  if (!entry) return { status: 'activation-unavailable', reason: 'untrusted-entry' }
  if (
    !surface.digest ||
    !SHA256_HEX.test(surface.digest) ||
    !samePermissions(surface.requestedPermissions, entry.requestedPermissions)
  )
    return { status: 'activation-unavailable', reason: 'integrity-failure' }
  const plan = plugin.installationPlan
  if (
    !plan ||
    plan.planVersion !== 2 ||
    plan.strategy === 'unavailable' ||
    plan.allowedToActivate !== false ||
    plan.approvalRequired !== true
  )
    return { status: 'activation-unavailable', reason: 'plan-unverified' }
  if (!plugin.sourceRevision) return { status: 'activation-unavailable', reason: 'stale' }
  return {
    status: 'activatable',
    entryId: entry.entryId,
    requestedPermissions: entry.requestedPermissions,
  }
}

/** Cortana's provider outcome codes (`cortana.provider.v1`). */
export type CortanaOutcomeCode =
  | 'ok'
  | 'unavailable'
  | 'unauthorized'
  | 'stale'
  | 'degraded'
  | 'insufficient'
  | 'over_budget'
  | 'incompatible'
  | 'cancelled'
  | 'rate_limited'
  | 'timed_out'
  | 'host_offline'
  | 'ambiguous_write'

/**
 * What an agent turn does with a Cortana outcome. The turn always continues:
 * only `ok` and `degraded` contribute context, and a degraded bundle is shown
 * as such. Codes that only the owner can fix are surfaced, never retried in a
 * loop.
 */
export type CortanaContextDisposition = Readonly<{
  continueTurn: true
  useBundle: boolean
  degraded: boolean
  ownerAction: boolean
}>

export function cortanaContextDisposition(
  code: CortanaOutcomeCode | 'not-installed'
): CortanaContextDisposition {
  const ownerAction =
    code === 'unauthorized' ||
    code === 'incompatible' ||
    code === 'stale' ||
    code === 'ambiguous_write'
  return {
    continueTurn: true,
    useBundle: code === 'ok' || code === 'degraded',
    degraded: code === 'degraded',
    ownerAction,
  }
}

/** A proposal as Cortana's `/v1/provider/local/memory-proposals` routes return it. */
export type CortanaProposalState =
  | Readonly<{ state: 'pending_approval' }>
  | Readonly<{ state: 'approved'; approver_ref: string; approval_ref: string }>
  | Readonly<{ state: 'rejected'; approver_ref: string; approval_ref: string }>
  | Readonly<{ state: 'expired' }>
  | Readonly<{ state: 'reconciliation_required'; approver_ref: string; approval_ref: string }>
  | Readonly<{
      state: 'applied'
      approver_ref: string
      approval_ref: string
      memory_id: string
      memory_revision: number
    }>
  | Readonly<{ state: 'write_refused'; approver_ref: string; approval_ref: string }>

export type CortanaMemoryProposal = Readonly<{
  contract_version: string
  proposal_id: string
  mapping_ref: string
  principal_ref: string
  project_ref: string
  idempotency_key: string
  content_type: string
  title: string
  content: string
  provenance: unknown
  acl: readonly string[]
  created_at: string
  expires_at: string
  proposal_digest: string
}>

export type CortanaProposalView = Readonly<{
  record: Readonly<{
    proposal: CortanaMemoryProposal
    state: CortanaProposalState
    updated_at: string
  }>
  effect?: Readonly<{ status: 'pending' | 'applied' | 'rejected' | 'ambiguous' }> | null
}>

export type CortanaProposalDecision = Readonly<{
  proposal_id: string
  proposal_digest: string
  decision: 'approved' | 'rejected'
  approver_ref: string
  approval_ref: string
}>

const PROPOSAL_DIGEST = /^[0-9a-f]{64}$/

/**
 * The decision Agent HQ posts for one proposal. It echoes the exact digest
 * the owner reviewed, so an edited proposal can never ride an old approval.
 */
export function cortanaProposalDecision(
  view: CortanaProposalView,
  decision: 'approved' | 'rejected',
  approverRef: string,
  approvalRef: string
): CortanaProposalDecision {
  const proposal = view.record.proposal
  if (view.record.state.state !== 'pending_approval')
    throw new Error('CORTANA_PROPOSAL_NOT_PENDING')
  if (!PROPOSAL_DIGEST.test(proposal.proposal_digest))
    throw new Error('CORTANA_PROPOSAL_DIGEST_INVALID')
  if (!approverRef || !approvalRef || approverRef === proposal.principal_ref)
    throw new Error('CORTANA_APPROVER_INVALID')
  return {
    proposal_id: proposal.proposal_id,
    proposal_digest: proposal.proposal_digest,
    decision,
    approver_ref: approverRef,
    approval_ref: approvalRef,
  }
}

/** Proposals the owner still has to act on: pending ones and parked writes. */
export function proposalsNeedingOwner(
  views: readonly CortanaProposalView[]
): CortanaProposalView[] {
  return views.filter(
    (view) =>
      view.record.state.state === 'pending_approval' ||
      view.record.state.state === 'reconciliation_required'
  )
}

export function cortanaProposalStatusCopy(state: CortanaProposalState['state']): string {
  switch (state) {
    case 'pending_approval':
      return 'Waiting for your approval'
    case 'approved':
      return 'Approved, saving'
    case 'rejected':
      return 'Not saved: you rejected it'
    case 'expired':
      return 'Not saved: it expired before anyone decided'
    case 'reconciliation_required':
      return "Saving didn't confirm. Check whether it was saved before anything runs again."
    case 'applied':
      return 'Saved to Cortana memory'
    case 'write_refused':
      return 'Not saved: Cortana refused the write'
  }
}

/**
 * The host's link to the Cortana add-on's proposal routes. The desktop host
 * offers it only while the add-on is active, so the review card exists only
 * then. `decide` posts `cortanaProposalDecision` with the owner's refs and
 * applies an approval; `reconcile` asks whether a parked write landed.
 */
export type CortanaMemoryProposalService = Readonly<{
  list(): Promise<readonly CortanaProposalView[]>
  decide(view: CortanaProposalView, decision: 'approved' | 'rejected'): Promise<void>
  reconcile(view: CortanaProposalView): Promise<void>
}>

const PROPOSAL_POLL_MS = 5_000

/** The add-on's proposals for the Agent view to review; none without a service. */
export function useCortanaMemoryProposals(
  service: CortanaMemoryProposalService | undefined
): Readonly<{
  proposals: Accessor<readonly CortanaProposalView[]>
  decide(view: CortanaProposalView, decision: 'approved' | 'rejected'): Promise<void>
  reconcile(view: CortanaProposalView): Promise<void>
}> {
  const [proposals, setProposals] = createSignal<readonly CortanaProposalView[]>([])
  async function refresh() {
    if (!service) return
    try {
      setProposals(await service.list())
    } catch {
      setProposals([])
    }
  }
  // A failed action rejects so the card says nothing changed; the list is read again either way.
  async function act(action: () => Promise<void>) {
    try {
      await action()
    } finally {
      await refresh()
    }
  }
  onMount(() => {
    if (!service) return
    void refresh()
    const timer = setInterval(() => void refresh(), PROPOSAL_POLL_MS)
    onCleanup(() => clearInterval(timer))
  })
  return {
    proposals,
    decide: (view, decision) => act(() => service!.decide(view, decision)),
    reconcile: (view) => act(() => service!.reconcile(view)),
  }
}
