/*
 * What lead turns across the workspace wait on the person for, as Home and the notifications list
 * and answer it. `home-lead-read.ts` reads it.
 */
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import type { PendingLeadApproval } from '@adea-ai/workspace-ui/lead-approval-decision'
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

/** Whether the workspace on screen has no read of its waits, and `failedIn`, the last failure, is its. */
export const leadUnread = (
  read: HomeLeadRead | undefined,
  failedIn: string | undefined,
  workspaceId: string | undefined
): boolean =>
  workspaceId !== undefined && failedIn === workspaceId && read?.workspaceId !== workspaceId

export const isQuestion = (wait: HomeLeadWait): wait is HomeLeadQuestion => 'question' in wait

const LEAD = 'lead:'

/**
 * Where the reading of a waiting turn's events ended, by dispatch id, with the requests still open
 * there. A turn waits for as long as the person takes, and its log can hold thousands of events:
 * each poll reads only what is new. A turn that no longer waits, or is not live in the workspace
 * read, is dropped.
 */
export type HomeLeadHeld = Map<string, Readonly<{ after: number; open: readonly RuntimeEvent[] }>>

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
