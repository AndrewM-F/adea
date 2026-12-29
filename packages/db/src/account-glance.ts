import type { AccountGlance, UserPrincipalRef } from '@adea-ai/types'
import { sql } from 'drizzle-orm'

import type { AgentHqDatabase } from './connection'
import {
  leadTurnIntents,
  leadTurnRuntime,
  messages,
  projectMembers,
  projects,
  tasks,
  workspaceMemberships,
  workspaces,
} from './schema'

/**
 * How many tasks work and how many wait on the person, across every live workspace they belong to:
 * all a phone's home screen widget and ongoing notification show (adea#498). Two numbers in one
 * statement; nothing in the answer names a task, a workspace or a person.
 *
 * It counts as the Tasks page does (`taskOverviewStatus` in packages/workspace-ui): only a task In
 * progress works or waits, and its own job, or else its conversation's latest turn, says which. One
 * whose agent finished is ready for review, which is neither. Projects follow ADR 0012, as in
 * `accountWorkspaceSummaries`.
 */
export async function accountGlance(
  database: AgentHqDatabase,
  principal: UserPrincipalRef
): Promise<AccountGlance> {
  const [row] = await database.execute<{ needsYou: number | string; working: number | string }>(sql`
    select
      count(*) filter (where said in (
        'awaiting_input', 'blocked', 'manual_intervention', 'failed', 'cancelled', 'timed_out'
      )) as "needsYou",
      count(*) filter (where said is null or said not in (
        'awaiting_input', 'blocked', 'manual_intervention', 'failed', 'cancelled', 'timed_out',
        'completed'
      )) as "working"
    from (
      select coalesce(task.lead_job_state::text, turn.state) as said
      from ${workspaceMemberships} as membership
      inner join ${workspaces} as workspace
        on workspace.id = membership.workspace_id and workspace.deleted_at is null
      inner join ${tasks} as task
        on task.workspace_id = membership.workspace_id and task.lifecycle_state = 'in_progress'
      left join lateral (
        select coalesce(runtime.state, intent.state) as state
        from ${leadTurnIntents} as intent
        inner join ${messages} as message
          on message.id = intent.message_id and message.deleted_at is null
        left join ${leadTurnRuntime} as runtime on runtime.intent_id = intent.id
        where task.lead_job_state is null
          and intent.workspace_id = task.workspace_id
          and intent.channel_id = task.channel_id
        order by message.sequence desc
        limit 1
      ) as turn on true
      where membership.user_id = ${principal.userId}
        and (
          task.project_id is null
          or membership.role in ('owner', 'admin')
          or exists (
            select 1 from ${projects} as project
            where project.id = task.project_id and project.visibility <> 'members'
          )
          or exists (
            select 1 from ${projectMembers} as project_member
            where project_member.project_id = task.project_id
              and project_member.user_id = membership.user_id
          )
        )
    ) as current_task
  `)
  return Object.freeze({
    needsYou: Number(row?.needsYou ?? 0),
    working: Number(row?.working ?? 0),
  })
}
