/*
 * Lead approvals across the workspace for Home. One workspace-scoped read names the conversations
 * whose latest lead turn is live (`getActiveLeadTurns`), and each such turn's status is read from
 * its machine: Adea's own record says a turn waits only once a window has read it there, so with
 * the conversation closed it stayed "running" (adea#448). A waiting turn's events are then read
 * the way the Tasks panel reads them, and the same `pendingLeadApprovals` selector picks what still
 * waits. An open question waits on the person too (adea#494): it opens its conversation, where it
 * is answered.
 *
 * It loads with the first read, not at startup: `home-lead.ts` is what the workspace starts with.
 */
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import type { ChannelSummary, TaskSummary } from '@adea-ai/types'
import {
  leadApprovalClosed,
  leadApprovalErrorMessage,
  pendingLeadApprovals,
  pendingLeadQuestions,
} from '@adea-ai/workspace-ui/lead-approval-decision'
import { turnsOfOpenJobs } from '@adea-ai/workspace-ui/task-signals'

import {
  isQuestion,
  type HomeLeadApproval,
  type HomeLeadHeld,
  type HomeLeadWait,
} from './home-lead'

/**
 * A stop for a machine that never ends its pages. Text streams as deltas, so a turn of a few
 * minutes holds thousands of events, and what it waits on is always in its last page.
 */
const MAX_EVENT_PAGES = 200

/** The requests among these events that nothing has settled yet. */
function openRequests(events: readonly RuntimeEvent[]): readonly RuntimeEvent[] {
  const open = new Set([
    ...pendingLeadApprovals(events).map((approval) => approval.approvalId),
    ...pendingLeadQuestions(events).map((question) => question.requestId),
  ])
  return events.filter(
    ({ kind, payload }) =>
      (kind === 'approval.requested' || kind === 'question.requested') &&
      open.has((payload as { requestId: string }).requestId)
  )
}

type LeadClient = Pick<
  AgentHqApiClient,
  'getActiveLeadTurns' | 'getLeadTurnStatus' | 'leadTurnEvents'
> &
  Partial<Pick<AgentHqApiClient, 'listRuntimeNodes' | 'getLeadTurnChildren'>>

/**
 * Reads a live turn's jobs, which records where each stands on its Task: a job that asks something
 * then reads Needs input though its conversation is closed. Nothing waits on the read.
 */
export function recordLeadJobs(
  client: Partial<Pick<AgentHqApiClient, 'getLeadTurnChildren'>>,
  workspaceId: string,
  intentId: string
): void {
  void client.getLeadTurnChildren?.(workspaceId, intentId, { limit: 50 }).catch(() => undefined)
}

/** How many ended turns one read follows for the jobs they left running. */
const FOLLOWED_TURNS = 24
/** Each workspace's turns with open jobs, the longest unread first: with more, they take turns. */
const readOrder = new Map<string, readonly string[]>()

/** As `recordLeadJobs`, for the jobs these tasks show under way whose turn is not in `live`. */
export function recordOpenJobs(
  client: Partial<Pick<AgentHqApiClient, 'getLeadTurnChildren'>>,
  workspaceId: string,
  tasks: readonly TaskSummary[],
  live: readonly string[] = []
): void {
  // Not read yet, as Home's are while it is closed: the turns keep their order.
  if (tasks.length === 0) return
  const open = turnsOfOpenJobs(tasks).filter((id) => !live.includes(id))
  const known = readOrder.get(workspaceId) ?? []
  const order = [
    ...open.filter((id) => !known.includes(id)),
    ...known.filter((id) => open.includes(id)),
  ]
  const next = order.slice(0, FOLLOWED_TURNS)
  readOrder.set(workspaceId, [...order.slice(FOLLOWED_TURNS), ...next])
  for (const intentId of next) recordLeadJobs(client, workspaceId, intentId)
}

/**
 * The waiting lead approvals across the workspace's active conversations: one read of the turns
 * that are live, each one's status, then the events of those that await the owner. A turn whose
 * machine is out of reach is skipped; one whose events cannot be read is also toasted, because it
 * waits on the person. A failed workspace read throws, so the caller keeps what it showed.
 */
export async function readHomeLeadApprovals(
  client: LeadClient,
  workspaceId: string,
  channels: readonly Pick<ChannelSummary, 'id' | 'title' | 'lifecycleState'>[],
  held: HomeLeadHeld = new Map(),
  tasks: readonly TaskSummary[] = []
): Promise<HomeLeadWait[]> {
  const titles = new Map(
    channels
      .filter((channel) => channel.lifecycleState === 'active')
      .map((channel) => [channel.id, channel.title] as const)
  )
  const { leadTurns } = await client.getActiveLeadTurns(workspaceId)
  recordOpenJobs(
    client,
    workspaceId,
    tasks,
    leadTurns.map((turn) => turn.intentId)
  )
  const live = new Set(leadTurns.map((turn) => turn.dispatchId))
  for (const id of held.keys()) if (!live.has(id)) held.delete(id)
  const found = await Promise.all(
    leadTurns.map(async (turn): Promise<HomeLeadWait[]> => {
      const channelTitle = titles.get(turn.channelId)
      if (channelTitle === undefined) return []
      recordLeadJobs(client, workspaceId, turn.intentId)
      try {
        const { leadTurn } = await client.getLeadTurnStatus(workspaceId, turn.intentId)
        if (leadTurn?.state !== 'awaiting_input') {
          held.delete(turn.dispatchId)
          return []
        }
        const source = client.leadTurnEvents(workspaceId, {
          dispatchId: turn.dispatchId,
          messageId: turn.messageId,
        })
        if (!source) return []
        let { after, open } = held.get(turn.dispatchId) ?? { after: 0, open: [] }
        for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
          const read = await source.events(after, 0)
          open = openRequests([...open, ...read.events])
          const ended = read.complete || read.events.length === 0 || read.nextSeq <= after
          after = Math.max(after, read.nextSeq)
          // Reads can overlap: the one that got further is kept.
          if (after >= (held.get(turn.dispatchId)?.after ?? 0))
            held.set(turn.dispatchId, { after, open })
          if (ended) break
        }
        const at = {
          channelId: turn.channelId,
          channelTitle,
          dispatchId: turn.dispatchId,
          messageId: turn.messageId,
        }
        return [
          ...pendingLeadApprovals(open).map((approval) => ({ ...at, ...approval })),
          ...pendingLeadQuestions(open).map(({ requestId, prompt }) => ({
            ...at,
            approvalId: requestId,
            prompt,
            question: true as const,
          })),
        ]
      } catch (error) {
        // Loaded only once a read fails.
        const { reportUnreadableLeadTurn } =
          await import('@adea-ai/workspace-ui/lead-turn-unreadable')
        reportUnreadableLeadTurn(error, turn.dispatchId)
        return []
      }
    })
  )
  const waits = found.flat()
  const approvals = waits.filter((wait): wait is HomeLeadApproval => !isQuestion(wait))
  // A machine change names its machine; nothing else costs the read, or loads its code.
  if (!approvals.some((approval) => approval.proposal?.scope.startsWith('machine:'))) return waits
  try {
    const { nameApprovalMachines, readMachineNames } =
      await import('@adea-ai/workspace-ui/approval-machine-name')
    const named = nameApprovalMachines(approvals, await readMachineNames(client, workspaceId))
    return [...named, ...waits.filter(isQuestion)]
  } catch {
    // The approvals keep their generic words.
    return waits
  }
}

/** `send`'s `onFailed` for a lead approval: says why, and whether it still waits. */
export function leadAnswerFailed(
  error: unknown,
  notify: (message: string) => void
): 'over' | undefined {
  notify(leadApprovalErrorMessage(error))
  return leadApprovalClosed(error) ? 'over' : undefined
}
