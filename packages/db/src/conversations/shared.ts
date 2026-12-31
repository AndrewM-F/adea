// Conversation internals shared by channels and messages: row types, and the
// project, author and export-bound checks both sides enforce. Participant standing
// has its own module; the existing imports remain available here.
import type { MessageSummary } from '@adea-ai/types'
import { and, eq, sql } from 'drizzle-orm'

import type { AgentHqDatabase, AgentHqTransaction } from '../connection'
import {
  channels,
  groupAdmissions,
  groupAudienceGrants,
  groupEnlistmentGrants,
  groupSharingGrants,
  messages,
  projects,
  users,
} from '../schema'

export {
  requireActiveAgent,
  requireGroupAgentSender,
  requireGroupMutationStanding,
  requireGroupSender,
  requireGroupUserAdmission,
  requireMembership,
  validateParticipants,
  validateSender,
} from './participant-authorization'

export type Database = AgentHqDatabase | AgentHqTransaction
export type ChannelRow = typeof channels.$inferSelect
export type MessageRow = typeof messages.$inferSelect
export type MessagePageOptions = Readonly<{
  afterSequence?: number
  authorizationRecordLimit?: number
  /** Read the page immediately before this sequence (exclusive), newest-first, returned ascending. */
  beforeSequence?: number
  limit?: number
  now?: string
  /** Read the newest page (the conversation's tail), returned ascending. */
  tail?: boolean
  threadRootMessageId?: string
}>

export type PortableExportMessagePage = Readonly<{
  bodyByteBudget: number
  bodyJsonBytes: number
  bodyWithinByteBudget: boolean
  bodyWithheldRows: number
  messages: readonly MessageSummary[]
  nextAfterSequence?: number
}>

export type PortableExportMessageProofPage = Readonly<{
  bodyByteBudget: number
  bodyJsonBytes: number
  bodyWithinByteBudget: boolean
  bodyWithheldRows: number
  messages: readonly MessageSummary[]
}>

/**
 * Holds the person a message is written as until it is saved. A guest who signs in to an account
 * hands over what they wrote, and that waits for this message or this message waits for it. Then
 * the guest is gone: the write is told apart as one to ask for again, now as the account. Taken
 * before the channel lock, as the sign-in locks the person before anything of theirs.
 */
export async function holdMessageAuthor(transaction: AgentHqTransaction, userId: string) {
  const [author] = await transaction
    .select({ disabledAt: users.disabledAt })
    .from(users)
    .where(eq(users.id, userId))
    .for('share')
  if (author?.disabledAt)
    // The SQLSTATE PostgreSQL gives a write that lost to a concurrent one.
    throw Object.assign(new Error('Message author signed in to an account'), { code: '40001' })
}

export async function requireActiveProject(
  database: Database,
  workspaceId: string,
  projectId: string
) {
  const [project] = await database
    .select()
    .from(projects)
    .where(
      and(
        eq(projects.id, projectId),
        eq(projects.workspaceId, workspaceId),
        eq(projects.lifecycleState, 'active')
      )
    )
    .limit(1)
  if (!project) throw new Error('Project unavailable')
  return project
}

export class ChannelParticipantOverflowError extends Error {
  constructor() {
    super('Channel participants exceed the portable export bound')
    this.name = 'ChannelParticipantOverflowError'
  }
}

/**
 * Refuse a group whose authorization records exceed `limit` per family, before the roster and
 * sharing history are materialized. The records are never truncated: an authorization decision
 * made from part of them could allow what the whole forbids.
 */
export async function assertGroupAuthorizationBound(
  database: Database,
  workspaceId: string,
  channelId: string,
  limit: number
): Promise<void> {
  for (const table of [
    groupAdmissions,
    groupAudienceGrants,
    groupEnlistmentGrants,
    groupSharingGrants,
  ]) {
    const rows = await database
      .select({ id: table.id })
      .from(table)
      .where(and(eq(table.workspaceId, workspaceId), eq(table.channelId, channelId)))
      .limit(limit + 1)
    if (rows.length > limit) throw new ChannelParticipantOverflowError()
  }
}

/**
 * `assertGroupAuthorizationBound` for several groups of one workspace, in four statements however
 * many groups there are. Each group's records are still counted only up to `limit + 1` per family,
 * so a vast group is refused without being read in full, and any group over the bound refuses the
 * whole call with the same error the single check throws.
 */
export async function assertGroupAuthorizationBounds(
  database: Database,
  workspaceId: string,
  channelIds: readonly string[],
  limit: number
): Promise<void> {
  const ids = [...new Set(channelIds)]
  if (!ids.length) return
  const requested = sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `
  )
  for (const table of [
    groupAdmissions,
    groupAudienceGrants,
    groupEnlistmentGrants,
    groupSharingGrants,
  ]) {
    const over = (await database.execute(sql`
      select requested.id
      from unnest(array[${requested}]) as requested(id)
      where (
        select count(*) from (
          select 1 from ${table}
          where ${table.workspaceId} = ${workspaceId} and ${table.channelId} = requested.id
          limit ${limit + 1}
        ) as bounded
      ) > ${limit}
      limit 1
    `)) as unknown as readonly unknown[]
    if (over.length > 0) throw new ChannelParticipantOverflowError()
  }
}
