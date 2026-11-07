/**
 * Wire parsers for the group grant routes (M15.01, adea-ai/adea#1178).
 *
 * The routes act on members, never on grant tokens: the standing read never
 * publishes a grant id or revision, so a client names the member (and, for a
 * share, the scope) and the server resolves the stored grant. Every parser is
 * strict: an unknown key, a malformed id or an out-of-range window is refused,
 * and nothing a caller writes can stand in for a grant, a revision or an
 * instant.
 *
 * Pure and database-free, so the unit lane covers it directly.
 */
import { isGroupSharingScope } from '@adea-ai/types'
import type { ConversationParticipantRef, GroupSharingScope } from '@adea-ai/types'

import { parseConversationParticipant } from './conversation-request'

/** The longest share window a caller may ask for: one year. `null` never expires. */
export const GROUP_SHARE_MAX_WINDOW_MS = 365 * 24 * 60 * 60 * 1000

/** Revoke the participation grant of one member, or one sharing grant of theirs. */
export type GroupRevokeRequest = Readonly<{
  participant: ConversationParticipantRef
  /** Present: revoke the member's sharing grant of this scope. Absent: their participation. */
  scope: GroupSharingScope | null
}>

/** Share earlier material of one scope with one member. */
export type GroupShareRequest = Readonly<{
  /** Milliseconds the share lives, or `null` when it does not expire. */
  expiresInMs: number | null
  participant: ConversationParticipantRef
  scope: GroupSharingScope
}>

function plainRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function onlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key))
}

/** A participant with exactly its own keys: `{kind:'user',userId}` or `{kind:'agent',agentId}`. */
function strictParticipant(value: unknown): ConversationParticipantRef | null {
  const record = plainRecord(value)
  if (!record) return null
  const keys = record.kind === 'user' ? ['kind', 'userId'] : ['kind', 'agentId']
  if (!onlyKeys(record, keys)) return null
  return parseConversationParticipant(record)
}

export function parseGroupRevokeRequest(value: unknown): GroupRevokeRequest | null {
  const record = plainRecord(value)
  if (!record || !onlyKeys(record, ['participant', 'scope'])) return null
  const participant = strictParticipant(record.participant)
  if (!participant) return null
  if (record.scope === undefined) return { participant, scope: null }
  if (!isGroupSharingScope(record.scope)) return null
  return { participant, scope: record.scope }
}

export function parseGroupShareRequest(value: unknown): GroupShareRequest | null {
  const record = plainRecord(value)
  if (!record || !onlyKeys(record, ['expiresInMs', 'participant', 'scope'])) return null
  const participant = strictParticipant(record.participant)
  if (!participant || !isGroupSharingScope(record.scope)) return null
  // The window is required and explicit: `null` is a deliberate "never expires".
  const window = record.expiresInMs
  if (window === null) return { expiresInMs: null, participant, scope: record.scope }
  if (
    typeof window !== 'number' ||
    !Number.isSafeInteger(window) ||
    window < 1 ||
    window > GROUP_SHARE_MAX_WINDOW_MS
  )
    return null
  return { expiresInMs: window, participant, scope: record.scope }
}

const MAX_SOURCE_WORKSPACES_IN_QUERY = 16

/**
 * The source workspaces of a foreign-Agent candidate read, from repeated
 * `sourceWorkspaceId` query parameters. More than the bound is refused rather
 * than truncated, so a caller never mistakes a cut list for a complete one.
 */
export function readCandidateSourceWorkspaceIds(url: URL): readonly string[] | null {
  const values = url.searchParams.getAll('sourceWorkspaceId')
  if (values.length === 0 || values.length > MAX_SOURCE_WORKSPACES_IN_QUERY) return null
  if ([...url.searchParams.keys()].some((key) => key !== 'sourceWorkspaceId')) return null
  return values
}
