/*
 * Lead approvals across the workspace for Home. Each conversation's latest lead
 * turn is read the way the Threads panel reads it (`getChannelLeadTurns`, then
 * the turn's events from the machine), and the same `pendingLeadApprovals`
 * selector picks what still waits on the owner.
 */
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import type { ChannelSummary } from '@adea-ai/types'
import { pendingLeadApprovals } from '@adea-ai/workspace-ui/lead-approval-decision'
import type { HomeApproval } from '@adea-ai/workspace-ui/home-view'

export type HomeLeadApproval = Readonly<{
  channelId: string
  channelTitle: string
  dispatchId: string
  messageId: string
  approvalId: string
  prompt: string
  effectDigest: string
}>

const LEAD = 'lead:'
/** Conversations checked per read; the most recently active first. */
const MAX_CHANNELS = 20
const MAX_EVENT_PAGES = 10

type LeadClient = Pick<AgentHqApiClient, 'getChannelLeadTurns' | 'leadTurnEvents'>

/**
 * Reads every active conversation's waiting lead approvals (or only those in `only`, which a
 * change-triggered refresh uses); a conversation that fails is skipped.
 */
export async function readHomeLeadApprovals(
  client: LeadClient,
  workspaceId: string,
  channels: readonly Pick<ChannelSummary, 'id' | 'title' | 'lifecycleState' | 'updatedAt'>[],
  options: Readonly<{ only?: ReadonlySet<string> }> = {}
): Promise<HomeLeadApproval[]> {
  const active = channels
    .filter(
      (channel) =>
        channel.lifecycleState === 'active' && (!options.only || options.only.has(channel.id))
    )
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, MAX_CHANNELS)
  const found = await Promise.all(
    active.map(async (channel) => {
      try {
        const { leadTurns } = await client.getChannelLeadTurns(workspaceId, channel.id, {
          limit: 1,
        })
        const turn = leadTurns?.[0]
        if (!turn || turn.state !== 'awaiting_input' || !turn.dispatchId) return []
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
          channelId: channel.id,
          channelTitle: channel.title,
          dispatchId: turn.dispatchId!,
          messageId: turn.messageId,
          ...approval,
        }))
      } catch {
        return []
      }
    })
  )
  return found.flat()
}

export const leadApprovalId = (approval: Pick<HomeLeadApproval, 'dispatchId' | 'approvalId'>) =>
  `${LEAD}${approval.dispatchId}:${approval.approvalId}`

/** Needs you items for lead approvals: Approve or Deny, as in the conversation's Threads. */
export function leadApprovalItems(approvals: readonly HomeLeadApproval[]): HomeApproval[] {
  return approvals.map((approval) => ({
    id: leadApprovalId(approval),
    who: 'Lead',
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
