/*
 * Lead approvals across the workspace for Home. One workspace-scoped read names the conversations
 * whose latest lead turn is live (`getActiveLeadTurns`), and each such turn's status is read from
 * its machine: Adea's own record says a turn waits only once a window has read it there, so with
 * the conversation closed it stayed "running" (adea#448). A waiting turn's events are then read
 * the way the Tasks panel reads them, and the same `pendingLeadApprovals` selector picks what still
 * waits.
 */
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import type { ChannelSummary } from '@adea-ai/types'
import {
  pendingLeadApprovals,
  type PendingLeadApproval,
} from '@adea-ai/workspace-ui/lead-approval-decision'
import type { HomeApproval } from '@adea-ai/workspace-ui/home-view'

export type HomeLeadApproval = Readonly<{
  channelId: string
  channelTitle: string
  dispatchId: string
  messageId: string
  approvalId: string
  prompt: string
  effectDigest: string
  proposal?: PendingLeadApproval['proposal']
}>

const LEAD = 'lead:'
const MAX_EVENT_PAGES = 10

type LeadClient = Pick<
  AgentHqApiClient,
  'getActiveLeadTurns' | 'getLeadTurnStatus' | 'leadTurnEvents'
> &
  Partial<Pick<AgentHqApiClient, 'listRuntimeNodes'>>

/**
 * The waiting lead approvals across the workspace's active conversations: one read of the turns
 * that are live, each one's status, then the events of those that await the owner. A turn whose
 * machine is out of reach is skipped; one whose events cannot be read is also toasted, because it
 * waits on the person. A failed workspace read throws, so the caller keeps what it showed.
 */
export async function readHomeLeadApprovals(
  client: LeadClient,
  workspaceId: string,
  channels: readonly Pick<ChannelSummary, 'id' | 'title' | 'lifecycleState'>[]
): Promise<HomeLeadApproval[]> {
  const titles = new Map(
    channels
      .filter((channel) => channel.lifecycleState === 'active')
      .map((channel) => [channel.id, channel.title] as const)
  )
  const { leadTurns } = await client.getActiveLeadTurns(workspaceId)
  const found = await Promise.all(
    leadTurns.map(async (turn) => {
      const channelTitle = titles.get(turn.channelId)
      if (channelTitle === undefined) return []
      try {
        const { leadTurn } = await client.getLeadTurnStatus(workspaceId, turn.intentId)
        if (leadTurn?.state !== 'awaiting_input') return []
        const source = client.leadTurnEvents(workspaceId, {
          dispatchId: turn.dispatchId,
          messageId: turn.messageId,
        })
        if (!source) return []
        const events: RuntimeEvent[] = []
        let after = 0
        for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
          const read = await source.events(after, 0)
          events.push(...read.events)
          if (read.complete || read.events.length === 0) break
          after = read.nextSeq
        }
        return pendingLeadApprovals(events).map((approval) => ({
          channelId: turn.channelId,
          channelTitle,
          dispatchId: turn.dispatchId,
          messageId: turn.messageId,
          ...approval,
        }))
      } catch (error) {
        // Loaded only once a read fails: Home is on the startup path.
        const { reportUnreadableLeadTurn } =
          await import('@adea-ai/workspace-ui/lead-turn-unreadable')
        reportUnreadableLeadTurn(error, turn.dispatchId)
        return []
      }
    })
  )
  const approvals = found.flat()
  // A machine change names its machine; nothing else costs the read, or loads its code at startup.
  if (!approvals.some((approval) => approval.proposal?.scope.startsWith('machine:')))
    return approvals
  try {
    const { nameApprovalMachines, readMachineNames } =
      await import('@adea-ai/workspace-ui/approval-machine-name')
    return nameApprovalMachines(approvals, await readMachineNames(client, workspaceId))
  } catch {
    // The approvals keep their generic words.
    return approvals
  }
}

export const leadApprovalId = (approval: Pick<HomeLeadApproval, 'dispatchId' | 'approvalId'>) =>
  `${LEAD}${approval.dispatchId}:${approval.approvalId}`

/** Needs you items for lead approvals: Approve or Deny, as in the conversation's Threads. */
export function leadApprovalItems(approvals: readonly HomeLeadApproval[]): HomeApproval[] {
  return approvals.map((approval) => ({
    id: leadApprovalId(approval),
    who: 'Lead',
    lead: true,
    title: approval.prompt,
    detail: approval.channelTitle,
    need: 'Approval',
    choices: [
      { id: 'approve', label: 'Approve', primary: true },
      { id: 'deny', label: 'Deny' },
    ],
  }))
}

export const isLeadApprovalId = (id: string) => id.startsWith(LEAD)
