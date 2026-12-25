import { and, eq, exists, isNull, or, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import {
  groupHistoryAccessByUser,
  groupHistoryMessageAndThreadVisibleCondition,
  type GroupHistoryAccess,
  userChannelVisibility,
} from './group-participation-store'
import { type ProjectAccessScope, visibleProjectCondition } from './project-access'
import { channels, leadTurnIntents, messages, tasks } from './schema'

type Database = AgentHqDatabase | AgentHqTransaction

/**
 * SQL predicate keeping the `tasks` rows whose conversation this reader may see. A job the lead
 * spun off is titled from the conversation that asked for it, so it follows that conversation: its
 * participants (a private topic), its current audience and join points (a group) and its project,
 * whatever the reader's workspace role. The lead turn names the conversation, so relinking the task
 * does not change who reads it. Every other task passes, and stays governed by its project alone.
 */
export function visibleLeadJobCondition(
  database: Database,
  scope: ProjectAccessScope,
  historyAccess: ReadonlyMap<string, GroupHistoryAccess>
): SQL {
  const asked = alias(channels, 'lead_job_channel')
  return or(
    isNull(tasks.leadIntentId),
    exists(
      database
        .select({ id: leadTurnIntents.id })
        .from(leadTurnIntents)
        .innerJoin(asked, eq(asked.id, leadTurnIntents.channelId))
        .innerJoin(messages, eq(messages.id, leadTurnIntents.messageId))
        .where(
          and(
            eq(leadTurnIntents.id, tasks.leadIntentId),
            eq(leadTurnIntents.workspaceId, tasks.workspaceId),
            visibleProjectCondition(asked.projectId, scope),
            userChannelVisibility({
              channelId: sql`${asked.id}`,
              inForceGroupIds: [...historyAccess.keys()],
              kind: sql`${asked.kind}`,
              userId: scope.userId,
              visibility: sql`${asked.visibility}`,
            }),
            sql`(${asked.kind} <> 'group' or ${groupHistoryMessageAndThreadVisibleCondition({
              access: historyAccess,
              channelId: sql`${messages.channelId}`,
              replyToMessageId: sql`${messages.replyToMessageId}`,
              sequence: sql`${messages.sequence}`,
              threadRootMessageId: sql`${messages.threadRootMessageId}`,
            })})`
          )
        )
    )
  )!
}

/** `visibleLeadJobCondition` with the reader's current group access read for it. */
export async function readVisibleLeadJobCondition(
  database: Database,
  workspaceId: string,
  scope: ProjectAccessScope
): Promise<SQL> {
  return visibleLeadJobCondition(
    database,
    scope,
    await groupHistoryAccessByUser(database, scope.userId, new Date().toISOString(), workspaceId)
  )
}

/** Refuses, like a missing task, a lead job's task whose conversation the reader may not see. */
export async function requireVisibleLeadJob(
  database: Database,
  task: Readonly<{ id: string; leadIntentId: string | null; workspaceId: string }>,
  scope: ProjectAccessScope,
  unavailable: string
): Promise<void> {
  if (!task.leadIntentId) return
  const [visible] = await database
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        eq(tasks.id, task.id),
        await readVisibleLeadJobCondition(database, task.workspaceId, scope)
      )
    )
    .limit(1)
  if (!visible) throw new Error(unavailable)
}
