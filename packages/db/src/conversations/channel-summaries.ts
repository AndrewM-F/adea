// Channel row projection shared by channel reads and roster mutations.
import type { ChannelSummary, ConversationParticipantRef, GroupAdmission } from '@adea-ai/types'
import { and, eq, inArray } from 'drizzle-orm'
import {
  admissionInForce,
  loadGroupRosters,
  retainedArchivedGroupParticipants,
} from '../group-participation-store'
import { channelParticipants } from '../schema'
import { compareByStableKey } from '../stable-hash'
import type { ChannelRow, Database } from './shared'

export async function channelSummary(database: Database, row: ChannelRow): Promise<ChannelSummary> {
  const [summary] = await channelSummaries(database, row.workspaceId, [row])
  return summary!
}

function participantRef(
  participant: typeof channelParticipants.$inferSelect
): ConversationParticipantRef {
  return participant.principalKind === 'user'
    ? { kind: 'user', userId: participant.userId! }
    : { agentId: participant.agentId!, kind: 'agent' }
}

/**
 * Summaries for channels of one workspace, in the order given, in a fixed number of statements:
 * one participant read for every ordinary channel and one roster load for every group. Only an
 * archived legacy group with no canonical admission reads its retained audience on its own.
 */
export async function channelSummaries(
  database: Database,
  workspaceId: string,
  rows: readonly ChannelRow[]
): Promise<ChannelSummary[]> {
  const ordinaryIds = rows.filter((row) => row.kind !== 'group').map((row) => row.id)
  const groupRows = rows.filter((row) => row.kind === 'group')
  const [participantRows, rosters] = await Promise.all([
    ordinaryIds.length
      ? database
          .select()
          .from(channelParticipants)
          .where(
            and(
              eq(channelParticipants.workspaceId, workspaceId),
              inArray(channelParticipants.channelId, ordinaryIds)
            )
          )
      : [],
    loadGroupRosters(
      database,
      workspaceId,
      groupRows.map((row) => row.id)
    ),
  ])
  const participantsByChannel = new Map<string, ConversationParticipantRef[]>()
  for (const participant of participantRows) {
    const bucket = participantsByChannel.get(participant.channelId)
    if (bucket) bucket.push(participantRef(participant))
    else participantsByChannel.set(participant.channelId, [participantRef(participant)])
  }
  const now = new Date().toISOString()
  const groupParticipants = new Map<string, ConversationParticipantRef[]>()
  for (const row of groupRows)
    groupParticipants.set(
      row.id,
      await groupParticipantsFromRoster(database, row, rosters.get(row.id) ?? [], now)
    )
  return rows.map((row) =>
    channelSummaryFromRefs(
      row,
      row.kind === 'group'
        ? groupParticipants.get(row.id)!
        : (participantsByChannel.get(row.id) ?? []).toSorted(compareByStableKey)
    )
  )
}

export function channelSummaryFromParticipants(
  row: ChannelRow,
  participantRows: readonly (typeof channelParticipants.$inferSelect)[]
): ChannelSummary {
  return channelSummaryFromRefs(
    row,
    participantRows
      .map((participant): ConversationParticipantRef =>
        participant.principalKind === 'user'
          ? { kind: 'user', userId: participant.userId! }
          : { agentId: participant.agentId!, kind: 'agent' }
      )
      .toSorted(compareByStableKey)
  )
}

function channelSummaryFromRefs(
  row: ChannelRow,
  participants: readonly ConversationParticipantRef[]
): ChannelSummary {
  return Object.freeze({
    ...(row.agentId ? { agentId: row.agentId } : {}),
    createdAt: row.createdAt.toISOString(),
    id: row.id,
    isPrimaryProjectChannel: row.isPrimaryProjectChannel,
    kind: row.kind,
    lifecycleState: row.lifecycleState,
    participants: Object.freeze(participants),
    ...(row.projectId ? { projectId: row.projectId } : {}),
    sortOrder: row.sortOrder,
    ...(row.taskId ? { taskId: row.taskId } : {}),
    title: row.title,
    updatedAt: row.updatedAt.toISOString(),
    version: row.version,
    visibility: row.visibility,
    workspaceId: row.workspaceId,
  })
}

export async function groupParticipantsFromRoster(
  database: Database,
  row: ChannelRow,
  roster: readonly GroupAdmission[],
  now: string
): Promise<ConversationParticipantRef[]> {
  // An archived legacy group has no canonical admissions; its retained, still-admissible roster is
  // the read-only audience its listing shows (#1222).
  if (row.lifecycleState === 'archived' && roster.length === 0)
    return (await retainedArchivedGroupParticipants(database, row.workspaceId, row.id)).toSorted(
      compareByStableKey
    )
  return roster
    .filter((admission) => admissionInForce(admission, row.id, now))
    .map((admission) => admission.participant)
    .toSorted(compareByStableKey)
}
