/*
 * Lead approvals across the workspace for Home. One workspace-scoped read names the conversations
 * whose latest lead turn is live (`getActiveLeadTurns`), and each such turn's status is read from
 * its machine: Adea's own record says a turn waits only once a window has read it there, so with
 * the conversation closed it stayed "running" (adea#448). A waiting turn's events are then read
 * the way the Tasks panel reads them, and the same `pendingLeadApprovals` selector picks what still
 * waits. An open question waits on the person too (adea#494): it opens its conversation, where it
 * is answered.
 */
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import type { ChannelSummary } from '@adea-ai/types'
import {
  pendingLeadApprovals,
  pendingLeadQuestions,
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

/** An open question of a lead turn; `approvalId` is the question's request id. */
type HomeLeadQuestion = Omit<HomeLeadApproval, 'effectDigest' | 'proposal'> &
  Readonly<{ question: true }>

/** What a lead turn waits on the person for. */
export type HomeLeadWait = HomeLeadApproval | HomeLeadQuestion

/** One read of a workspace's waits, with the workspace it was made in. */
export type HomeLeadRead = Readonly<{ workspaceId: string; waits: readonly HomeLeadWait[] }>

/**
 * The waits of the workspace on screen. A browser changes workspace without remounting the shell,
 * and one whose approvals this person does not decide is never read: what the last workspace
 * waited on is not listed (or answered) in this one.
 */
export const leadWaitsIn = (
  read: HomeLeadRead | undefined,
  workspaceId: string | undefined
): readonly HomeLeadWait[] =>
  read !== undefined && read.workspaceId === workspaceId ? read.waits : []

const isQuestion = (wait: HomeLeadWait): wait is HomeLeadQuestion => 'question' in wait

const LEAD = 'lead:'
/**
 * A stop for a machine that never ends its pages. Text streams as deltas, so a turn of a few
 * minutes holds thousands of events, and what it waits on is always in its last page.
 */
const MAX_EVENT_PAGES = 200

/**
 * Where the reading of a waiting turn's events ended, by dispatch id, with the requests still open
 * there. A turn waits for as long as the person takes, and its log can hold thousands of events:
 * each poll reads only what is new. A turn that no longer waits, or is not live in the workspace
 * read, is dropped.
 */
export type HomeLeadHeld = Map<string, Readonly<{ after: number; open: readonly RuntimeEvent[] }>>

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
  channels: readonly Pick<ChannelSummary, 'id' | 'title' | 'lifecycleState'>[],
  held: HomeLeadHeld = new Map()
): Promise<HomeLeadWait[]> {
  const titles = new Map(
    channels
      .filter((channel) => channel.lifecycleState === 'active')
      .map((channel) => [channel.id, channel.title] as const)
  )
  const { leadTurns } = await client.getActiveLeadTurns(workspaceId)
  const live = new Set(leadTurns.map((turn) => turn.dispatchId))
  for (const id of held.keys()) if (!live.has(id)) held.delete(id)
  const found = await Promise.all(
    leadTurns.map(async (turn): Promise<HomeLeadWait[]> => {
      const channelTitle = titles.get(turn.channelId)
      if (channelTitle === undefined) return []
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
        // Loaded only once a read fails: Home is on the startup path.
        const { reportUnreadableLeadTurn } =
          await import('@adea-ai/workspace-ui/lead-turn-unreadable')
        reportUnreadableLeadTurn(error, turn.dispatchId)
        return []
      }
    })
  )
  const waits = found.flat()
  const approvals = waits.filter((wait): wait is HomeLeadApproval => !isQuestion(wait))
  // A machine change names its machine; nothing else costs the read, or loads its code at startup.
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

export const leadApprovalId = (approval: Pick<HomeLeadApproval, 'dispatchId' | 'approvalId'>) =>
  `${LEAD}${approval.dispatchId}:${approval.approvalId}`

/**
 * Needs you items for what lead turns wait on: an approval has Approve or Deny, as in the
 * conversation's Threads; a question only opens.
 */
export function leadApprovalItems(waits: readonly HomeLeadWait[]): HomeApproval[] {
  return waits.map((wait) => ({
    id: leadApprovalId(wait),
    who: 'Lead',
    lead: true,
    title: wait.prompt,
    detail: wait.channelTitle,
    need: isQuestion(wait) ? 'Reply' : 'Approval',
    choices: isQuestion(wait)
      ? []
      : [
          { id: 'approve', label: 'Approve', primary: true },
          { id: 'deny', label: 'Deny' },
        ],
  }))
}

/** The approval behind a Needs you item, or undefined for a question or one already gone. */
export function leadApprovalOf(
  waits: readonly HomeLeadWait[],
  id: string
): HomeLeadApproval | undefined {
  const wait = waits.find((candidate) => leadApprovalId(candidate) === id)
  return wait && !isQuestion(wait) ? wait : undefined
}

export const isLeadApprovalId = (id: string) => id.startsWith(LEAD)
