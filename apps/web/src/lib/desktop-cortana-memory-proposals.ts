// The Cortana add-on's memory proposals, read and decided through the desktop shell
// (apps/desktop/shell/src/cortana-add-on/host.ts). The shell answers for the authorized
// workspace as its Agent HQ approver; the approver's token never reaches this window. The shell
// offers the add-on only while it runs, so this service exists only then.
import { createSignal, onCleanup, onMount, type Accessor } from 'solid-js'
import {
  cortanaProposalDecision,
  type CortanaMemoryProposalService,
  type CortanaProposalView,
} from '@adea-ai/workspace-ui/cortana-add-on'
import { invoke } from './desktop-bridge'

const STATE_POLL_MS = 5_000

type CortanaAddOnState = Readonly<{ active: boolean; approverRef?: string }>

function approvalRef(): string {
  return `agent-hq:${crypto.randomUUID()}`
}

function desktopCortanaMemoryProposals(approverRef: string): CortanaMemoryProposalService {
  return Object.freeze({
    list: () => invoke<readonly CortanaProposalView[]>('cortana_memory_proposals_list'),
    // The owner's decision echoes the digest they reviewed; the shell posts it and applies an
    // approval.
    decide: async (view: CortanaProposalView, decision: 'approved' | 'rejected') => {
      await invoke('cortana_memory_proposal_decide', {
        decision: cortanaProposalDecision(view, decision, approverRef, approvalRef()),
      })
    },
    reconcile: async (view: CortanaProposalView) => {
      await invoke('cortana_memory_proposal_reconcile', {
        proposalId: view.record.proposal.proposal_id,
      })
    },
  })
}

/** The service while the shell reports the add-on active for this workspace; undefined otherwise. */
export function useDesktopCortanaMemoryProposals(): Accessor<
  CortanaMemoryProposalService | undefined
> {
  const [service, setService] = createSignal<CortanaMemoryProposalService>()
  let approver: string | undefined
  async function read() {
    let state: CortanaAddOnState
    try {
      state = await invoke<CortanaAddOnState>('cortana_add_on_state')
    } catch {
      state = { active: false }
    }
    const next = state.active && state.approverRef ? state.approverRef : undefined
    if (next === approver) return
    approver = next
    setService(next ? desktopCortanaMemoryProposals(next) : undefined)
  }
  onMount(() => {
    void read()
    // A hidden window skips its reads and reads once when it shows again.
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') void read()
    }, STATE_POLL_MS)
    const onVisibility = () => {
      if (document.visibilityState !== 'hidden') void read()
    }
    document.addEventListener('visibilitychange', onVisibility)
    onCleanup(() => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    })
  })
  return service
}
