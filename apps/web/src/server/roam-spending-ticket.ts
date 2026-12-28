import {
  type RoamSpendingDependencies,
  roamSpendingProgram,
  RoamSpendingRefused,
} from './roam-spending-request'

type Ticket = Readonly<{
  ticket: string
  expiresAt: string
  alias: string
  maximumInputTokens: number
  maximumOutputTokens: number
}>

/**
 * A short-lived ticket for the metered model endpoint, for the signed-in member. Roam holds one key
 * for all its chats, so a ticket can't stand for one chat: a person has one allowance in a workspace
 * for each UTC day, on all their computers together. The day is this server's, never the caller's.
 * Control Plane decides whether there is an allowance; the provider key stays there.
 */
export const roamSpendingTicketProgram = (
  request: Request,
  workspaceId: string,
  dependencies: RoamSpendingDependencies = {}
) =>
  roamSpendingProgram(
    request,
    workspaceId,
    dependencies,
    (now) => ({
      scope: 'model-endpoint:issue-ticket',
      operation: 'model-endpoint.issue-ticket',
      path: 'tickets',
      parameters: { chatId: dayAllowance(now) },
    }),
    (answer, endpoint) => ({ ...parseTicket(answer), endpoint }),
    // Only 403 says that the workspace pays for its chats and has nothing left for this person now,
    // so that a computer does not go on at somebody else's expense.
    { 403: 'workspace_spending_not_approved', 404: 'workspace_spending_not_set_up' }
  )

/** Control Plane gives a person one allowance for each name it is asked with. */
const dayAllowance = (now: number) => `roam-day:${new Date(now).toISOString().slice(0, 10)}`

const isLimit = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) > 0

function parseTicket(value: unknown): Ticket {
  const { ticket, expiresAt, alias, maximumInputTokens, maximumOutputTokens } = value as Record<
    string,
    unknown
  >
  if (
    typeof ticket !== 'string' ||
    typeof expiresAt !== 'string' ||
    typeof alias !== 'string' ||
    Number.isNaN(Date.parse(expiresAt)) ||
    !isLimit(maximumInputTokens) ||
    !isLimit(maximumOutputTokens)
  )
    throw new RoamSpendingRefused({ status: 503 })
  return { ticket, expiresAt, alias, maximumInputTokens, maximumOutputTokens }
}
