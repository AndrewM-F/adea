import { DEVICE_LEAD_PROFILE_PIN } from '@adea-ai/types'
import { and, eq, getTableColumns, isNull, or, sql, type SQL } from 'drizzle-orm'

import { agents, leadTurnIntents } from './schema'

/**
 * Which Agents take turns on their person's machine (adea-ai/adea#506): the workspace lead, and any
 * other Agent of the workspace pinned to the profile every machine has. An Agent that lives with a
 * provider answers there instead, and one with a profile no machine has cannot run.
 */

/** Agents other than the lead that run on a machine, by their own row. Lifecycle is apart. */
export const runsOnDevice = sql<boolean>`(${agents.profileId} = ${DEVICE_LEAD_PROFILE_PIN.profileId} and not exists (
  select 1 from app.external_agent_bindings as provider_binding
  where provider_binding.agent_id = ${agents.id}
))`

/** Whether an Agent takes turns in its own direct chats, active and outside any project. */
export function takesDirectTurns(): SQL {
  return and(
    or(eq(agents.isWorkspaceLead, true), runsOnDevice),
    eq(agents.lifecycleState, 'active'),
    isNull(agents.projectId)
  )!
}

/**
 * The message id a turn runs under on its machine: its message's own, or the one its prompt was
 * sealed again for. The machine's answer and events are sealed to this id.
 */
export function hostMessageId(
  intent: Readonly<{ messageId: string; promptMessageId: string | null }>
): string {
  return intent.promptMessageId ?? intent.messageId
}

const { promptSealed: _promptSealed, ...withoutPrompt } = getTableColumns(leadTurnIntents)

/**
 * An intent as status, lists and authority read it: everything but the sealed prompt, which can be
 * large and which only the hand-over to the machine needs.
 */
export const leadTurnIntentColumns = withoutPrompt
export type LeadTurnIntentRow = Omit<typeof leadTurnIntents.$inferSelect, 'promptSealed'>
