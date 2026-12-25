// The record identities that snapshot capture orders by and the comparator matches on.
import type { MigrationSnapshotRecord } from '@adea-ai/types'

/**
 * Escape one composite-key part: the escape character and the separator lose
 * their special meaning, so decoding is exact. Parts without `\` or `:`
 * pass through unchanged, keeping ordinary identifiers readable.
 */
function escapeKeyPart(part: string): string {
  return part.replaceAll('\\', '\\\\').replaceAll(':', '\\:')
}

/**
 * Collision-safe tuple encoding for composite keys. Every part is escaped
 * and joined with `:`, and an absent (null) part is encoded as the two
 * fields `0:` — a flag plus an empty value. Because the field sequence can
 * be decoded exactly, no two distinct part tuples share an encoding: unlike
 * naive colon joining, `['a', 'b:c']` encodes as `a:b\:c` and `['a:b', 'c']`
 * as `a\:b:c` — the two collide when joined naively, and a collision would
 * make two different records read as one identical identity. All composite
 * keys (record stable ids and finding ids) are built through this encoding.
 */
export function tupleKey(...parts: readonly (string | null)[]): string {
  const fields: string[] = []
  for (const part of parts) {
    if (part === null) {
      fields.push('0', '')
      continue
    }
    fields.push(escapeKeyPart(part))
  }
  return fields.join(':')
}

/** Stable identity of a valid record, per family, as a collision-safe tuple. */
export function stableIdOf(record: MigrationSnapshotRecord): string {
  switch (record.family) {
    case 'agents':
      return record.agentId
    case 'channelParticipants':
      return tupleKey(record.channelId, record.principalKind, record.principalId)
    case 'channels':
      return record.channelId
    case 'contentRefs':
      return record.contentRefId
    case 'events':
      return record.eventId
    case 'executionAttempts':
      return tupleKey(record.taskId, String(record.attempt))
    case 'groupAdmissions':
      return tupleKey(record.channelId, record.principalKind, record.principalId)
    case 'groupAudienceGrants':
    case 'groupEnlistmentGrants':
    case 'groupSharingGrants':
      return tupleKey(record.channelId, record.grantId)
    case 'identityBindings':
      return tupleKey(record.provider, record.subject)
    case 'invitations':
      return record.invitationId
    case 'memberships':
      return tupleKey(record.workspaceId, record.userId)
    case 'messages':
      return record.messageId
    case 'projectMembers':
      return tupleKey(record.projectId, record.userId)
    case 'projects':
      return record.projectId
    case 'readState':
      return tupleKey(
        record.workspaceId,
        record.userId,
        record.channelId,
        record.threadRootMessageId
      )
    case 'tasks':
      return record.taskId
    case 'temporarySessions':
      return record.sessionId
    case 'workspaces':
      return record.workspaceId
    case 'artifactReferenceGrants':
      return record.grantId
    case 'leadTurnRuntime':
      return record.intentId
    case 'legacyAudienceQuarantine':
      return record.sourceParticipantId
    case 'nativeSessions':
      return record.sessionRef
    case 'runtimeNodes':
      return record.runtimeNodeId
  }
}
