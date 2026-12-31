/*
 * Grant-gated group channels (M15 #1178).
 *
 * This module binds the pure group audience and participation policy
 * (`group-participation-policy`, refs #1178, merged #1192) to durable
 * conversation state. Grants and admissions persist in the
 * `group_audience_grants`, `group_enlistment_grants`, `group_sharing_grants`
 * and `group_admissions` tables, which are the authoritative source every
 * decision authenticates against.
 *
 * Guarantees:
 * - Atomic tenant-bounded creation. `createGroupChannelWithGrants` validates
 *   explicit human audience and Agent enlistment grants before any write,
 *   then commits the channel, grant rows, participant rows, admission rows
 *   and the creation event in one transaction.
 * - Authorized roster management. `setGroupChannelParticipantsWithGrants`
 *   and `revokeGroupGrant` require workspace owner/admin management
 *   authority — workspace membership alone rewrites nothing. A same-workspace
 *   non-manager is denied like a stranger.
 * - Canonical join points. Admissions are read from `group_admissions`
 *   inside the deciding transaction; caller-supplied priors are never
 *   trusted, so a forged or foreign join point authorizes nothing. Retained
 *   members keep their stored join point; newcomers join fail closed at the
 *   channel's current message frontier.
 * - Serialized decisions. The `*Now` helpers and the message read paths load
 *   the gate, the canonical admission, live sharing grants and the frontier
 *   in one transaction and decide there. A concurrent revocation or roster
 *   write lands either before the snapshot (denied) or after it — races fail
 *   closed, never stale-open.
 * - Revocation as a live gate. `revoked_at` denies future reads and turns
 *   immediately and holds late publication; the row and the independently
 *   owned job survive. Regrants bump the revision on the same row, so a
 *   stale retained binding stays held.
 * - Isolation by construction. Group writes fix `kind: 'group'`,
 *   `visibility: 'participants'` and null project/agent bindings, and Agents
 *   resolve only by workspace-qualified identity, never by display name.
 *
 * Turn dispatch and orchestration belong to #1179 and artifact/outbound
 * authorization to #1180; this module only gates (allow/deny/hold) and never
 * dispatches, budgets or loops.
 */
import { randomUUID } from 'node:crypto'

import type {
  ChannelSummary,
  ConversationParticipantRef,
  GroupAdmission,
  GroupAgentEnlistmentGrant,
  GroupAudienceGrant,
  GroupCompletedJob,
  GroupCreationCandidate,
  GroupHistoryEntryRef,
  GroupHistoryReadDecision,
  GroupPublicationDecision,
  GroupSharingGrant,
  GroupSummaryReadDecision,
  GroupTurnDecision,
  MessageSenderRef,
  MessageSummary,
  SealedMessageBody,
  UserPrincipalRef,
} from '@adea-ai/types'
import { and, eq, isNull, max } from 'drizzle-orm'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import { createLeadTurn } from './lead-turns'
import {
  AddressedTurnError,
  cancelTurnsOfRemovedMembers,
  claimAddressedTurn,
  requestPendingSupersededTurnCancellations,
  supersedeAddressedTurns,
} from './group-turn-coordinator'
import { addressedAgentTurns, groupAddressRequests } from './schema/addressed-agent-turns'
import { publishLeadTurnResult } from './lead-turn-runtime'
import { GroupPublicationHoldError } from './lead-turn-runtime'
import type { LeadTurnRuntimeBinding } from './lead-turn-runtime'
import { parseRequestedPayer } from './lead-model-selections'
import type { RequestedPayer, RequestedRoleModelSelections } from './lead-model-selections'
import { createMessageInGroupFence, getMessageForUser, listMessagesForUser } from './conversations'
import { holdMessageAuthor, requireActiveProject } from './conversations/shared'
import { evaluateGroupGrantWindow, validateGroupCreation } from './group-participation-policy'
import {
  admissionForParticipant,
  assertGroupChannelGate,
  authorizeGroupChannelHistoryRead,
  authorizeGroupChannelPublication,
  authorizeGroupChannelSummaryRead,
  authorizeGroupChannelTurn,
  canonicalKey,
  groupCreationPayloadHash,
  GroupCreationError,
  loadGroupAdmission,
  loadGroupRoster,
  loadGroupSharingGrants,
  participantKey,
  requireAgentEnlistmentSource,
  requireGroupManagementAuthority,
  requireGroupMembership,
  requireGroupParticipantLiveness,
  type GroupChannelGate,
} from './group-participation-store'
export {
  ABSENT_GRANT_WINDOW,
  admissionForParticipant,
  assertGroupChannelGate,
  authorizeGroupChannelHistoryRead,
  authorizeGroupChannelPublication,
  authorizeGroupChannelSummaryRead,
  authorizeGroupChannelTurn,
  groupCreationCandidatesFromGrants,
  groupCreationPayloadHash,
  GroupCreationError,
  loadGroupAdmission,
  loadGroupRoster,
  loadGroupSharingGrants,
  partitionGroupChannelHistory,
  requireGroupManagementAuthority,
  resolveAdmissionWindow,
  resolveGroupLeadAgent,
  type GroupChannelGate,
  type GroupStoreDatabase,
} from './group-participation-store'
import {
  artifacts,
  channelParticipants,
  channels,
  groupAdmissions,
  groupAudienceGrants,
  groupEnlistmentGrants,
  groupSharingGrants,
  messageArtifactReferences,
  messages,
} from './schema'
import { leadTurnIntents } from './schema/lead-turns'
import { leadTurnRuntime } from './schema/lead-turn-runtime'
import { requireProjectAccessScope, requireProjectWrite } from './project-access'
import { storableChannelTitle } from './sealed-text'
import { appendWorkspaceEvent, inTransaction } from './transactions'

type Database = AgentHqDatabase | AgentHqTransaction
type ChannelRow = typeof channels.$inferSelect

function summarizeGroupChannel(
  row: ChannelRow,
  participants: readonly ConversationParticipantRef[]
): ChannelSummary {
  const ordered = [...participants].toSorted((left, right) =>
    canonicalKey(left).localeCompare(canonicalKey(right))
  )
  return Object.freeze({
    createdAt: row.createdAt.toISOString(),
    id: row.id,
    isPrimaryProjectChannel: row.isPrimaryProjectChannel,
    kind: row.kind,
    lifecycleState: row.lifecycleState,
    participants: Object.freeze(ordered),
    ...(row.projectId ? { projectId: row.projectId } : {}),
    sortOrder: row.sortOrder,
    title: row.title,
    updatedAt: row.updatedAt.toISOString(),
    version: row.version,
    visibility: row.visibility,
    workspaceId: row.workspaceId,
  })
}

function participantInsert(
  workspaceId: string,
  channelId: string,
  participant: ConversationParticipantRef
) {
  return {
    agentId: participant.kind === 'agent' ? participant.agentId : null,
    channelId,
    principalKind: participant.kind,
    userId: participant.kind === 'user' ? participant.userId : null,
    workspaceId,
  }
}

function admissionInsert(workspaceId: string, channelId: string, admission: GroupAdmission) {
  return {
    agentId: admission.participant.kind === 'agent' ? admission.participant.agentId : null,
    authGrantId: admission.authorization.grantId,
    authGroupId: admission.authorization.groupId,
    authRevision: admission.authorization.revision,
    channelId,
    joinedAt: admission.joinPoint.joinedAt,
    joinedSequence: admission.joinPoint.joinedSequence,
    principalKind: admission.participant.kind,
    userId: admission.participant.kind === 'user' ? admission.participant.userId : null,
    workspaceId,
  }
}

async function persistAudienceGrant(
  database: Database,
  workspaceId: string,
  channelId: string,
  grant: GroupAudienceGrant
) {
  const [existing] = await database
    .select()
    .from(groupAudienceGrants)
    .where(
      and(
        eq(groupAudienceGrants.workspaceId, workspaceId),
        eq(groupAudienceGrants.channelId, channelId),
        eq(groupAudienceGrants.grantId, grant.grantId)
      )
    )
    .limit(1)
  if (!existing) {
    await database.insert(groupAudienceGrants).values({
      channelId,
      expiresAt: grant.expiresAt,
      grantId: grant.grantId,
      issuedAt: grant.issuedAt,
      revision: grant.revision,
      revokedAt: grant.revokedAt,
      userId: grant.participant.userId,
      workspaceId,
    })
    return
  }
  // Monotonic current truth: a regrant with a higher revision supersedes;
  // anything at or below the stored revision keeps the stored row.
  if (grant.revision > existing.revision) {
    await database
      .update(groupAudienceGrants)
      .set({
        expiresAt: grant.expiresAt,
        issuedAt: grant.issuedAt,
        revision: grant.revision,
        revokedAt: grant.revokedAt,
        updatedAt: new Date(),
        userId: grant.participant.userId,
      })
      .where(eq(groupAudienceGrants.id, existing.id))
  }
}

async function persistEnlistmentGrant(
  database: Database,
  workspaceId: string,
  channelId: string,
  grant: GroupAgentEnlistmentGrant
) {
  const [existing] = await database
    .select()
    .from(groupEnlistmentGrants)
    .where(
      and(
        eq(groupEnlistmentGrants.workspaceId, workspaceId),
        eq(groupEnlistmentGrants.channelId, channelId),
        eq(groupEnlistmentGrants.grantId, grant.grantId)
      )
    )
    .limit(1)
  if (!existing) {
    await database.insert(groupEnlistmentGrants).values({
      agentId: grant.agent.agentId,
      channelId,
      expiresAt: grant.expiresAt,
      grantId: grant.grantId,
      issuedAt: grant.issuedAt,
      revision: grant.revision,
      revokedAt: grant.revokedAt,
      workspaceId,
    })
    return
  }
  if (grant.revision > existing.revision) {
    await database
      .update(groupEnlistmentGrants)
      .set({
        agentId: grant.agent.agentId,
        expiresAt: grant.expiresAt,
        issuedAt: grant.issuedAt,
        revision: grant.revision,
        revokedAt: grant.revokedAt,
        updatedAt: new Date(),
      })
      .where(eq(groupEnlistmentGrants.id, existing.id))
  }
}

async function loadChannelGate(
  database: Database,
  workspaceId: string,
  channelId: string,
  options: Readonly<{ forUpdate?: boolean }> = {}
): Promise<GroupChannelGate> {
  const channelQuery = database
    .select()
    .from(channels)
    .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
    .limit(1)
  const [channel] = options.forUpdate ? await channelQuery.for('update') : await channelQuery
  if (!channel || channel.lifecycleState !== 'active') throw new Error('Channel unavailable')
  const participantRows = await database
    .select({
      agentId: channelParticipants.agentId,
      principalKind: channelParticipants.principalKind,
      userId: channelParticipants.userId,
    })
    .from(channelParticipants)
    .where(
      and(
        eq(channelParticipants.workspaceId, workspaceId),
        eq(channelParticipants.channelId, channelId)
      )
    )
  const gate: GroupChannelGate = {
    channel: summarizeGroupChannel(
      channel,
      participantRows.map((row): ConversationParticipantRef =>
        row.principalKind === 'user'
          ? { kind: 'user', userId: row.userId! }
          : { agentId: row.agentId!, kind: 'agent' }
      )
    ),
    workspaceId,
  }
  assertGroupChannelGate(gate)
  return gate
}

/**
 * Serialized history decision: gate, canonical admission, live sharing grants
 * and the policy evaluation all see one transaction snapshot, so a concurrent
 * revocation or roster write lands before the snapshot (denied) or after it.
 */
export async function decideGroupChannelHistoryReadNow(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  participant: ConversationParticipantRef,
  entry: GroupHistoryEntryRef,
  now: string
): Promise<GroupHistoryReadDecision> {
  return inTransaction(database, async (transaction) => {
    const gate = await loadChannelGate(transaction, workspaceId, channelId)
    const roster = await loadGroupRoster(transaction, workspaceId, channelId)
    const sharingGrants = await loadGroupSharingGrants(transaction, workspaceId, channelId)
    return authorizeGroupChannelHistoryRead(gate, {
      admission: admissionForParticipant(roster, participant),
      entry,
      now,
      sharingGrants,
    })
  })
}

/** Serialized summary decision; same snapshot discipline as history reads. */
export async function decideGroupChannelSummaryReadNow(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  participant: ConversationParticipantRef,
  fromSequence: number,
  now: string
): Promise<GroupSummaryReadDecision> {
  return inTransaction(database, async (transaction) => {
    const gate = await loadChannelGate(transaction, workspaceId, channelId)
    const roster = await loadGroupRoster(transaction, workspaceId, channelId)
    const sharingGrants = await loadGroupSharingGrants(transaction, workspaceId, channelId)
    return authorizeGroupChannelSummaryRead(gate, {
      admission: admissionForParticipant(roster, participant),
      fromSequence,
      now,
      sharingGrants,
    })
  })
}

/** Serialized turn decision against canonical admission state. */
export async function authorizeGroupChannelTurnNow(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  participant: ConversationParticipantRef,
  now: string
): Promise<GroupTurnDecision> {
  return inTransaction(database, async (transaction) => {
    const gate = await loadChannelGate(transaction, workspaceId, channelId)
    const roster = await loadGroupRoster(transaction, workspaceId, channelId)
    return authorizeGroupChannelTurn(gate, {
      admission: admissionForParticipant(roster, participant),
      now,
    })
  })
}

export type GroupChannelDirectPostInput = Readonly<{
  /** The id the sender chose, so it could seal the body for this message before posting. */
  id?: string
  artifactIds?: readonly string[]
  bodyContentRefId?: string
  bodySealed?: SealedMessageBody
  executionRef?: string
  externalSessionRef?: string
  idempotencyKey: string
  groupAddressRequest?: Readonly<{
    schemaVersion: 'group-address/v1'
    agentIds: readonly string[]
    /** "Who pays" for the group lead's turn this request admits; retained with the request. */
    requestedPayer?: RequestedPayer
  }>
  mentions?: readonly ConversationParticipantRef[]
  replyToMessageId?: string
  taskId?: string
  threadRootMessageId?: string
}>

export type GroupChannelLeadPostInput = Readonly<{
  /** The id the sender chose, so it could seal the prompt for this message before posting. */
  id?: string
  artifactIds?: readonly string[]
  bodyContentRefId?: string
  bodySealed?: SealedMessageBody
  idempotencyKey: string
  mentions?: readonly ConversationParticipantRef[]
  /** Explicit lead/child choices, forwarded exactly as the caller stated them. */
  requestedModelSelections?: RequestedRoleModelSelections
  /** The payer the person picked, with the same meaning as on a direct lead turn. */
  requestedPayer?: RequestedPayer
}>

export type GroupChannelPostInput =
  | Readonly<{ lead: GroupChannelLeadPostInput; mode: 'lead' }>
  | Readonly<{ message: GroupChannelDirectPostInput; mode: 'direct' }>

/** Test barrier hooks for the post fence; production callers omit them. */
export type GroupPostBarrier = Readonly<{
  afterGate?: () => Promise<void>
}>

/**
 * Trusted time for group boundaries. Production callers omit the clock and
 * read the live wall clock INSIDE the transaction (after locks are held), so
 * a grant expiring while the transaction waited still denies. Tests inject a
 * deterministic sequence. An HTTP caller-supplied instant is NEVER authority:
 * when no clock is given, tests pass an explicit `now` for determinism.
 */
export type GroupClock = () => string

export const liveGroupClock: GroupClock = () => new Date().toISOString()

export type GroupFenceOptions = Readonly<{
  barrier?: GroupPostBarrier
  clock?: GroupClock
  now?: string
}>

/**
 * ONE shared transaction/fence for a group turn and its actual write: the
 * current admission and grant rows are locked and decided here, then the
 * message (direct) or lead turn (nested, savepointed exactly as today) is
 * written in the same transaction. The gate reads trusted time AFTER locks
 * are held, and a FINAL expiry check runs immediately before the nested
 * write, so a grant expiring anywhere in the wait denies and the whole
 * transaction — message, intent, event — rolls back with zero rows written.
 */
export async function postGroupChannelMessageInTransaction<T extends GroupChannelPostInput>(
  transaction: AgentHqTransaction,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  sender: MessageSenderRef,
  input: T,
  options: GroupFenceOptions = {}
): Promise<
  T extends Readonly<{ mode: 'lead' }> ? Awaited<ReturnType<typeof createLeadTurn>> : MessageSummary
> {
  const readNow = () => options.clock?.() ?? options.now ?? liveGroupClock()
  if (sender.kind === 'user') await holdMessageAuthor(transaction, sender.userId)
  // ONE lock order everywhere (channel before admission/grant): the roster
  // rewrite locks the channel row first too, so a concurrent post and
  // rewrite serialize instead of deadlocking.
  const gate = await loadChannelGate(transaction, workspaceId, channelId, { forUpdate: true })
  const participant: ConversationParticipantRef | null =
    sender.kind === 'user'
      ? { kind: 'user', userId: sender.userId }
      : sender.kind === 'agent'
        ? { agentId: sender.agentId, kind: 'agent' }
        : null
  const admission =
    participant === null
      ? null
      : await loadGroupAdmission(transaction, workspaceId, channelId, participant, {
          forUpdate: true,
        })
  const decision = authorizeGroupChannelTurn(gate, { admission, now: readNow() })
  if (decision.action !== 'allow') throw new Error('Channel unavailable')
  await options.barrier?.afterGate?.()
  // Final check re-reads the canonical admission: a removal committed
  // during the wait denies here, before any write runs.
  const current =
    participant === null
      ? null
      : await loadGroupAdmission(transaction, workspaceId, channelId, participant, {
          forUpdate: true,
        })
  const final = authorizeGroupChannelTurn(gate, { admission: current, now: readNow() })
  if (final.action !== 'allow') throw new Error('Channel unavailable')
  // Genuinely new human input retires live addressed turns; a retry of a
  // message that already exists (same channel + idempotency key) is a replay
  // and must leave live work alone. The channel row is locked above, so the
  // key cannot appear between this check and the write below.
  const requestKey = (
    input.mode === 'lead'
      ? (input as Readonly<{ lead: GroupChannelLeadPostInput; mode: 'lead' }>).lead
      : (input as Readonly<{ message: GroupChannelDirectPostInput; mode: 'direct' }>).message
  ).idempotencyKey?.trim()
  const isNewInput =
    sender.kind === 'user' &&
    !!requestKey &&
    (
      await transaction
        .select({ id: messages.id })
        .from(messages)
        .where(
          and(
            eq(messages.workspaceId, workspaceId),
            eq(messages.channelId, channelId),
            eq(messages.idempotencyKey, requestKey)
          )
        )
        .limit(1)
    ).length === 0
  if (input.mode === 'lead') {
    const lead = (input as Readonly<{ lead: GroupChannelLeadPostInput; mode: 'lead' }>).lead
    const posted = await createLeadTurn(transaction, workspaceId, channelId, principal, lead, {
      clock: options.clock ?? liveGroupClock,
    })
    // Post-write check re-reads too: removal or revocation during the
    // awaited write denies and rolls back ALL effects with zero rows.
    const settledLead =
      participant === null
        ? null
        : await loadGroupAdmission(transaction, workspaceId, channelId, participant, {
            forUpdate: true,
          })
    const settled = authorizeGroupChannelTurn(gate, { admission: settledLead, now: readNow() })
    if (settled.action !== 'allow') throw new Error('Channel unavailable')
    if (isNewInput) await supersedeAddressedTurns(transaction, workspaceId, channelId, principal)
    return posted as T extends Readonly<{ mode: 'lead' }>
      ? Awaited<ReturnType<typeof createLeadTurn>>
      : MessageSummary
  }
  const direct = (input as Readonly<{ message: GroupChannelDirectPostInput; mode: 'direct' }>)
    .message
  const addressRequest = direct.groupAddressRequest
  if (addressRequest) {
    if (
      sender.kind !== 'user' ||
      sender.userId !== principal.userId ||
      addressRequest.schemaVersion !== 'group-address/v1' ||
      !Array.isArray(addressRequest.agentIds) ||
      addressRequest.agentIds.length < 1 ||
      addressRequest.agentIds.length > 64 ||
      new Set(addressRequest.agentIds).size !== addressRequest.agentIds.length ||
      !addressRequest.agentIds.every(
        (id) =>
          typeof id === 'string' &&
          id === id.toLowerCase() &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
      )
    )
      throw new Error('Message body invalid')
  }
  let addressPayer: RequestedPayer | undefined
  try {
    addressPayer = parseRequestedPayer(addressRequest?.requestedPayer)
  } catch {
    throw new Error('Message body invalid')
  }
  const posted = await createMessageInGroupFence(transaction, workspaceId, channelId, principal, {
    ...direct,
    sender,
  })
  const settledDirect =
    participant === null
      ? null
      : await loadGroupAdmission(transaction, workspaceId, channelId, participant, {
          forUpdate: true,
        })
  const settled = authorizeGroupChannelTurn(gate, { admission: settledDirect, now: readNow() })
  if (settled.action !== 'allow') throw new Error('Channel unavailable')
  // Superseding human input (M15.02): a newer human message retires live
  // addressed turns in this same transaction, so stale claims never
  // outlive the conversation that replaced them. Agent posts never
  // supersede — only human input prioritizes — and neither does an
  // idempotent retry of a message that already exists.
  if (isNewInput) await supersedeAddressedTurns(transaction, workspaceId, channelId, principal)
  if (addressRequest && isNewInput) {
    const outcomes: (
      | {
          agentId: string
          status: 'pending'
          turnId: string
          requestedFundingSource?: RequestedPayer['fundingSource']
        }
      | { agentId: string; status: 'unavailable' }
    )[] = []
    const retainedBindings = new Map<string, { grantId: string | null; revision: number | null }>()
    for (const agentId of addressRequest.agentIds) {
      try {
        const agentAdmission = await loadGroupAdmission(
          transaction,
          workspaceId,
          channelId,
          { kind: 'agent', agentId },
          { forUpdate: true }
        )
        if (
          !agentAdmission ||
          evaluateGroupGrantWindow(agentAdmission.grant, readNow()) !== 'effective'
        ) {
          outcomes.push({ agentId, status: 'unavailable' })
          continue
        }
        const claimed = await claimAddressedTurn(transaction, workspaceId, principal, {
          addressedBy: { kind: 'user', userId: principal.userId },
          agentId,
          channelId,
          dispatchRevision: 1,
          triggerMessageId: posted.id,
        })
        if (claimed.status !== 'claimed') throw new Error('Message address claim conflict')
        retainedBindings.set(claimed.turn.id, {
          grantId: claimed.turn.authGrantId,
          revision: claimed.turn.authRevision,
        })
        outcomes.push({
          agentId,
          status: 'pending',
          turnId: claimed.turn.id,
          ...(addressPayer ? { requestedFundingSource: addressPayer.fundingSource } : {}),
        })
      } catch (error) {
        if (
          !(error instanceof AddressedTurnError) ||
          ![
            'turn_agent_not_enlisted',
            'turn_agent_revoked',
            'turn_agent_expired',
            'turn_agent_not_yet_issued',
            'turn_external_not_owner',
            'turn_budget_exhausted',
            'turn_binding_mismatch',
            'agent_unknown',
          ].includes(error.reason)
        )
          throw error
        outcomes.push({ agentId, status: 'unavailable' })
      }
    }
    // Grant rows are held until commit. Time may nevertheless pass while later recipients
    // are processed, so expire only claims created in this still-uncommitted message.
    for (let index = 0; index < outcomes.length; index += 1) {
      const outcome = outcomes[index]!
      if (outcome.status !== 'pending') continue
      const agentAdmission = await loadGroupAdmission(
        transaction,
        workspaceId,
        channelId,
        { kind: 'agent', agentId: outcome.agentId },
        { forUpdate: true }
      )
      const binding = retainedBindings.get(outcome.turnId)
      if (
        !agentAdmission ||
        evaluateGroupGrantWindow(agentAdmission.grant, readNow()) !== 'effective' ||
        !binding ||
        agentAdmission.authorization?.grantId !== binding.grantId ||
        agentAdmission.authorization?.revision !== binding.revision
      ) {
        const removed = await transaction
          .delete(addressedAgentTurns)
          .where(
            and(
              eq(addressedAgentTurns.id, outcome.turnId),
              eq(addressedAgentTurns.triggerMessageId, posted.id),
              eq(addressedAgentTurns.workspaceId, workspaceId),
              eq(addressedAgentTurns.state, 'claimed')
            )
          )
          .returning({ id: addressedAgentTurns.id })
        if (removed.length !== 1) throw new Error('Message address claim conflict')
        outcomes[index] = { agentId: outcome.agentId, status: 'unavailable' }
      }
    }
    await transaction.insert(groupAddressRequests).values({
      messageId: posted.id,
      workspaceId,
      channelId,
      actorUserId: principal.userId,
      outcomes,
    })
    const finalAdmission = await loadGroupAdmission(
      transaction,
      workspaceId,
      channelId,
      { kind: 'user', userId: principal.userId },
      { forUpdate: true }
    )
    if (
      authorizeGroupChannelTurn(gate, { admission: finalAdmission, now: readNow() }).action !==
      'allow'
    )
      throw new Error('Channel unavailable')
  }
  return posted as T extends Readonly<{ mode: 'lead' }>
    ? Awaited<ReturnType<typeof createLeadTurn>>
    : MessageSummary
}

/**
 * Fenced group post: gate and write share one transaction (see above). The
 * post-commit wrapper also requests any eligible runtime cancellations.
 */
export async function postGroupChannelMessage<T extends GroupChannelPostInput>(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  sender: MessageSenderRef,
  input: T,
  options: GroupFenceOptions = {}
): Promise<
  T extends Readonly<{ mode: 'lead' }> ? Awaited<ReturnType<typeof createLeadTurn>> : MessageSummary
> {
  const posted = await database.transaction((transaction) =>
    postGroupChannelMessageInTransaction(
      transaction,
      workspaceId,
      channelId,
      principal,
      sender,
      input,
      options
    )
  )
  // The claim flips with the message, but a runtime cancellation takes its
  // own lead-intent transaction and must wait until that commit releases the
  // channel lock. Retrying all pending superseded claims also repairs a
  // process failure in the gap after commit.
  if (sender.kind === 'user')
    await requestPendingSupersededTurnCancellations(database, workspaceId, channelId, principal)
  return posted
}

/**
 * Live-clock publication decision for a completed group job. Loads the gate
 * and the canonical roster in one transaction and evaluates on trusted time
 * (injected clock, explicit instant, else the live wall clock), so a grant
 * expiring while the read waited still holds. Read-only: a hold carries no
 * write to roll back, and the independently owned job is untouched.
 */
export async function decideGroupChannelPublicationNow(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  job: GroupCompletedJob,
  publisher: ConversationParticipantRef,
  options: GroupFenceOptions = {}
): Promise<GroupPublicationDecision> {
  return inTransaction(database, async (transaction) => {
    const gate = await loadChannelGate(transaction, workspaceId, channelId)
    const roster = await loadGroupRoster(transaction, workspaceId, channelId)
    const now = options.clock?.() ?? options.now ?? liveGroupClock()
    return authorizeGroupChannelPublication(gate, {
      admission: admissionForParticipant(roster, publisher),
      job,
      now,
      publisher,
    })
  })
}

/**
 * Join-point-filtered message history for one group channel. Enforcement
 * lives in the shared read (`listMessagesForUser`); this wrapper pins the
 * group and passes the decision instant through. Hidden earlier entries can
 * shorten a page, so clients keep paging with `nextAfterSequence` (or
 * `nextBeforeSequence` when reading back from the tail).
 */
export async function listGroupChannelMessagesForUser(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  options: Readonly<{
    afterSequence?: number
    beforeSequence?: number
    limit?: number
    tail?: boolean
    threadRootMessageId?: string
  }>,
  fence: GroupFenceOptions = {}
) {
  const instant = fence.clock ? fence.clock() : fence.now
  return listMessagesForUser(database, workspaceId, channelId, principal, {
    ...options,
    ...(instant === undefined ? null : { now: instant }),
  })
}

/**
 * One group message through the shared read: a denied entry answers exactly
 * like a missing one, so the gate is not a history oracle.
 */
export async function getGroupMessageForUser(
  database: AgentHqDatabase | AgentHqTransaction,
  workspaceId: string,
  channelId: string,
  messageId: string,
  principal: UserPrincipalRef,
  fence: GroupFenceOptions = {}
): Promise<MessageSummary> {
  const instant = fence.clock ? fence.clock() : fence.now
  const message = await getMessageForUser(
    database,
    workspaceId,
    messageId,
    principal,
    instant === undefined ? {} : { now: instant }
  )
  if (message.channelId !== channelId) throw new Error('Message unavailable')
  return message
}

async function nextGroupChannelSortOrder(database: Database, workspaceId: string) {
  const [position] = await database
    .select({ value: max(channels.sortOrder) })
    .from(channels)
    .where(eq(channels.workspaceId, workspaceId))
  return (position?.value ?? -1) + 1
}

export type GroupChannelCreateInput = Readonly<{
  candidates: readonly GroupCreationCandidate[]
  /** Pre-generated channel id; grants must already be bound to it. Defaults to a fresh UUID. */
  channelId?: string
  idempotencyKey: string
  now: string
  /** The active project the group starts in. Only people who can see the project can read it. */
  projectId?: string
  title: string
}>

/**
 * Atomically create a tenant-bounded group with explicit human audience and
 * Agent enlistment grants. Validation runs before any write: a rejected
 * roster throws `GroupCreationError` with zero database writes. A validated
 * roster commits the channel, grant rows, participant rows, canonical
 * admission rows and the creation event in one transaction. An idempotent
 * replay returns the existing channel with its persisted canonical roster.
 */
export async function createGroupChannelWithGrants(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  input: GroupChannelCreateInput
): Promise<{ channel: ChannelSummary; roster: readonly GroupAdmission[] }> {
  const idempotencyKey = input.idempotencyKey.trim()
  const title = input.title.trim()
  const channelId = input.channelId ?? randomUUID()
  if (
    !idempotencyKey ||
    idempotencyKey.length > 128 ||
    !storableChannelTitle(title, input.channelId)
  )
    throw new Error('Invalid group request')
  const validation = validateGroupCreation({
    candidates: input.candidates,
    groupId: channelId,
    now: input.now,
    workspaceId,
  })
  if (!validation.ok) throw new GroupCreationError(validation.rejections)
  const roster = validation.roster
  const payloadHash = groupCreationPayloadHash(title, workspaceId, roster, input.projectId)

  return database.transaction(async (transaction) => {
    await requireGroupMembership(transaction, workspaceId, principal)
    if (input.projectId) {
      requireProjectWrite(
        await requireProjectAccessScope(transaction, workspaceId, principal, 'Project unavailable'),
        input.projectId,
        'Project unavailable'
      )
      await requireActiveProject(transaction, workspaceId, input.projectId)
    }
    // Standing is proven per authority: humans through host membership,
    // Agents through their own source workspace (never host equality).
    for (const [candidateIndex, candidate] of input.candidates.entries()) {
      if (candidate.kind === 'human')
        await requireGroupParticipantLiveness(transaction, workspaceId, candidate.participant)
      else
        await requireAgentEnlistmentSource(
          transaction,
          candidateIndex,
          candidate.agentId,
          candidate.workspaceId,
          principal
        )
    }
    // No conflict arbiter: concurrent retries carry the same explicit id,
    // so the primary key itself can collide before the idempotency key is
    // visible. Any conflict falls through to the replay path, which loads
    // the existing row and accepts only an identical payload.
    const [created] = await transaction
      .insert(channels)
      .values({
        createPayloadHash: payloadHash,
        id: channelId,
        idempotencyKey,
        kind: 'group',
        projectId: input.projectId ?? null,
        sortOrder: await nextGroupChannelSortOrder(transaction, workspaceId),
        title,
        visibility: 'participants',
        workspaceId,
      })
      .onConflictDoNothing()
      .returning()
    if (!created) {
      const [existing] = await transaction
        .select()
        .from(channels)
        .where(
          and(eq(channels.workspaceId, workspaceId), eq(channels.idempotencyKey, idempotencyKey))
        )
        .limit(1)
      if (!existing || existing.kind !== 'group' || existing.createPayloadHash !== payloadHash)
        throw new Error('Channel idempotency conflict')
      const gate = await loadChannelGate(transaction, workspaceId, existing.id)
      const persisted = await loadGroupRoster(transaction, workspaceId, existing.id)
      return { channel: gate.channel, roster: persisted }
    }
    for (const candidate of input.candidates) {
      if (candidate.kind === 'human') {
        if (!candidate.audienceGrant) throw new Error('Group grant missing after validation')
        await persistAudienceGrant(transaction, workspaceId, created.id, candidate.audienceGrant)
      } else {
        if (!candidate.enlistmentGrant) throw new Error('Group grant missing after validation')
        await persistEnlistmentGrant(
          transaction,
          workspaceId,
          created.id,
          candidate.enlistmentGrant
        )
      }
    }
    await transaction
      .insert(channelParticipants)
      .values(
        roster.map((admission) => participantInsert(workspaceId, created.id, admission.participant))
      )
    await transaction
      .insert(groupAdmissions)
      .values(roster.map((admission) => admissionInsert(workspaceId, created.id, admission)))
    await appendWorkspaceEvent(transaction, {
      eventType: 'channel.created',
      payload: { actorUserId: principal.userId, channelId: created.id, kind: 'group' },
      workspaceId,
    })
    return {
      channel: summarizeGroupChannel(
        created,
        roster.map((admission) => admission.participant)
      ),
      roster,
    }
  })
}

export type GroupChannelSetParticipantsInput = Readonly<{
  candidates: readonly GroupCreationCandidate[]
  expectedVersion: number
  now: string
}>

/**
 * Grant-gated roster replacement for one group channel in a single
 * transaction with optimistic concurrency. Management authority (workspace
 * owner/admin) is required — same-workspace membership alone is denied.
 * Every listed participant must present an effective explicit grant. Join
 * points come from canonical stored admissions: retained members keep theirs,
 * newcomers join fail closed at the channel's current message frontier, so a
 * roster write never over-grants earlier history and no caller-supplied prior
 * is ever trusted.
 */
export async function setGroupChannelParticipantsWithGrants(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  input: GroupChannelSetParticipantsInput
): Promise<{ channel: ChannelSummary; roster: readonly GroupAdmission[] }> {
  const validation = validateGroupCreation({
    candidates: input.candidates,
    groupId: channelId,
    now: input.now,
    workspaceId,
  })
  if (!validation.ok) throw new GroupCreationError(validation.rejections)
  return database.transaction((transaction) =>
    setGroupChannelParticipantsInTransaction(transaction, workspaceId, channelId, principal, {
      candidates: input.candidates,
      expectedVersion: input.expectedVersion,
      now: input.now,
      roster: validation.roster,
    })
  )
}

/** Test barrier hooks for the roster rewrite; production callers omit them. */
export type GroupRosterBarrier = Readonly<{
  afterChannelLock?: () => Promise<void>
  afterSourceAuthorityLocks?: () => Promise<void>
  afterAgentLock?: () => Promise<void>
}>

const peopleOf = (admissions: readonly GroupAdmission[]) =>
  admissions.flatMap(({ participant }) =>
    participant.kind === 'agent' ? [] : [participant.userId]
  )

/**
 * Roster-rewrite core inside the caller's transaction. Holds the channel row
 * lock across the frontier read and the admission writes; a barrier hook
 * lets parked race tests observe the locked window deterministically.
 */
export async function setGroupChannelParticipantsInTransaction(
  transaction: AgentHqTransaction,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  validated: Readonly<{
    candidates: readonly GroupCreationCandidate[]
    expectedVersion: number
    now: string
    roster: readonly GroupAdmission[]
  }>,
  barrier: GroupRosterBarrier = {}
): Promise<{
  channel: ChannelSummary
  /** The people this write removed, for the event that tells their open windows. */
  removedUserIds: readonly string[]
  roster: readonly GroupAdmission[]
}> {
  await requireGroupManagementAuthority(transaction, workspaceId, principal)
  const [channel] = await transaction
    .select()
    .from(channels)
    .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
    .limit(1)
    .for('update')
  if (!channel || channel.kind !== 'group' || channel.lifecycleState !== 'active')
    throw new Error('Channel unavailable')
  // The row lock serializes the frontier read below against concurrent
  // message writers (their channel-sequence advance updates this row), so
  // a newcomer join point always lands after every committed message.
  await barrier.afterChannelLock?.()
  if (channel.version !== validated.expectedVersion) throw new Error('Channel version conflict')
  for (const [candidateIndex, candidate] of validated.candidates.entries()) {
    if (candidate.kind === 'human')
      await requireGroupParticipantLiveness(transaction, workspaceId, candidate.participant)
    else
      await requireAgentEnlistmentSource(
        transaction,
        candidateIndex,
        candidate.agentId,
        candidate.workspaceId,
        principal,
        {
          afterSourceAuthorityLocks: barrier.afterSourceAuthorityLocks,
          afterAgentLock: barrier.afterAgentLock,
        }
      )
  }
  const stored = await loadGroupRoster(transaction, workspaceId, channelId)
  const storedByParticipant = new Map(
    stored.map((admission) => [participantKey(workspaceId, admission.participant), admission])
  )
  const frontier = channel.latestMessageSequence
  const roster = validated.roster.map((admission) => {
    const canonical = storedByParticipant.get(participantKey(workspaceId, admission.participant))
    // A member keeps their history frontier only while the grant that admits
    // them is the same one (id and revision). A different binding is a new
    // admission, for example a regrant after a withdrawal, and starts at the
    // present: whatever was said while their access was withdrawn stays
    // hidden unless earlier history is explicitly authorized.
    if (
      canonical &&
      canonical.authorization.grantId === admission.authorization.grantId &&
      canonical.authorization.revision === admission.authorization.revision
    )
      return { ...admission, joinPoint: canonical.joinPoint }
    // Strictly after the observed frontier: the decision allows sequences
    // at or after the join point, so joining AT the frontier would leak the
    // boundary message posted before admission.
    return { ...admission, joinPoint: { joinedAt: validated.now, joinedSequence: frontier + 1 } }
  })
  for (const candidate of validated.candidates) {
    if (candidate.kind === 'human') {
      if (!candidate.audienceGrant) throw new Error('Group grant missing after validation')
      await persistAudienceGrant(transaction, workspaceId, channelId, candidate.audienceGrant)
    } else {
      if (!candidate.enlistmentGrant) throw new Error('Group grant missing after validation')
      await persistEnlistmentGrant(transaction, workspaceId, channelId, candidate.enlistmentGrant)
    }
  }
  await transaction
    .delete(channelParticipants)
    .where(
      and(
        eq(channelParticipants.workspaceId, workspaceId),
        eq(channelParticipants.channelId, channelId)
      )
    )
  if (roster.length > 0)
    await transaction
      .insert(channelParticipants)
      .values(
        roster.map((admission) => participantInsert(workspaceId, channelId, admission.participant))
      )
  await transaction
    .delete(groupAdmissions)
    .where(
      and(eq(groupAdmissions.workspaceId, workspaceId), eq(groupAdmissions.channelId, channelId))
    )
  if (roster.length > 0)
    await transaction
      .insert(groupAdmissions)
      .values(roster.map((admission) => admissionInsert(workspaceId, channelId, admission)))
  // An answer to someone who left is never posted, so their live turns end here instead of reading
  // "Dispatched" to everyone else for good.
  const staying = new Set(peopleOf(roster))
  const removedUserIds = peopleOf(stored).filter((userId) => !staying.has(userId))
  await cancelTurnsOfRemovedMembers(transaction, workspaceId, channelId, removedUserIds)
  const [updated] = await transaction
    .update(channels)
    .set({ updatedAt: new Date(), version: channel.version + 1 })
    .where(
      and(
        eq(channels.id, channelId),
        eq(channels.workspaceId, workspaceId),
        eq(channels.version, validated.expectedVersion)
      )
    )
    .returning()
  if (!updated) throw new Error('Channel version conflict')
  return {
    channel: summarizeGroupChannel(
      updated,
      roster.map((admission) => admission.participant)
    ),
    removedUserIds,
    roster,
  }
}

export type GroupGrantKind = 'audience' | 'enlistment' | 'sharing'

/**
 * Revoke one persisted grant effective immediately. Requires group-management
 * authority. The row survives with its revocation instant, so future reads
 * and turns deny at once while late publication holds and the independently
 * owned job is untouched. Revoking an already-revoked grant reports
 * `revoked: false` and changes nothing.
 */
export async function revokeGroupGrant(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  input: Readonly<{ grantId: string; kind: GroupGrantKind; revokedAt: string }>
): Promise<{ revoked: boolean }> {
  let removedUserId: string | undefined
  const result = await database.transaction(async (transaction) => {
    await requireGroupManagementAuthority(transaction, workspaceId, principal)
    const [channel] = await transaction
      .select({ id: channels.id })
      .from(channels)
      .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
      .limit(1)
    if (!channel || !input.grantId.trim()) throw new Error('Channel unavailable')
    const table =
      input.kind === 'audience'
        ? groupAudienceGrants
        : input.kind === 'enlistment'
          ? groupEnlistmentGrants
          : groupSharingGrants
    const [revoked] = await transaction
      .update(table)
      .set({ revokedAt: input.revokedAt, updatedAt: new Date() })
      .where(
        and(
          eq(table.workspaceId, workspaceId),
          eq(table.channelId, channelId),
          eq(table.grantId, input.grantId),
          isNull(table.revokedAt)
        )
      )
      .returning({ id: table.id })
    if (revoked && input.kind === 'audience') {
      const [grant] = await transaction
        .select({ userId: groupAudienceGrants.userId })
        .from(groupAudienceGrants)
        .where(eq(groupAudienceGrants.id, revoked.id))
      removedUserId = grant?.userId
      // Together with the revocation, so a connection lost here leaves no turn reading "Dispatched"
      // for good. It waits for no turn another writer holds: those end right after the commit.
      if (removedUserId)
        await cancelTurnsOfRemovedMembers(
          transaction,
          workspaceId,
          channelId,
          [removedUserId],
          true
        )
    }
    if (revoked) return { revoked: true }
    const [existing] = await transaction
      .select({ id: table.id })
      .from(table)
      .where(
        and(
          eq(table.workspaceId, workspaceId),
          eq(table.channelId, channelId),
          eq(table.grantId, input.grantId)
        )
      )
      .limit(1)
    if (!existing) throw new Error('Grant unavailable')
    return { revoked: false }
  })
  // After the commit, holding nothing: a revocation never waits for the channel lock, and this
  // statement takes only the claims it ends, the ones another writer held a moment ago.
  const revokedUserId = removedUserId
  if (revokedUserId) {
    await cancelTurnsOfRemovedMembers(database, workspaceId, channelId, [revokedUserId])
    // Also apart from the revocation: the event log's own lock is one a message being posted holds.
    await database.transaction(async (transaction) => {
      const [channel] = await transaction
        .select({ version: channels.version, visibility: channels.visibility })
        .from(channels)
        .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
        .limit(1)
      if (!channel) return
      await appendWorkspaceEvent(transaction, {
        eventType: 'channel.updated',
        payload: {
          actorUserId: principal.userId,
          channelId,
          previousVisibility: channel.visibility,
          removedUserIds: [revokedUserId],
          version: channel.version,
          visibility: channel.visibility,
        },
        workspaceId,
      })
    })
  }
  return result
}

/**
 * Persist an audience-aware sharing grant for earlier history or summaries.
 * Requires group-management authority and a live grant window; the grant
 * authorizes earlier material only for its exact participant and scope, in
 * the group it names. A higher revision supersedes; anything at or below the
 * stored revision keeps the stored row.
 */
export async function shareGroupHistory(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  grant: GroupSharingGrant
): Promise<void> {
  if (grant.groupId !== channelId) throw new Error('Invalid group request')
  await database.transaction(async (transaction) => {
    await requireGroupManagementAuthority(transaction, workspaceId, principal)
    const [channel] = await transaction
      .select({ id: channels.id })
      .from(channels)
      .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
      .limit(1)
    if (!channel) throw new Error('Channel unavailable')
    const [existing] = await transaction
      .select()
      .from(groupSharingGrants)
      .where(
        and(
          eq(groupSharingGrants.workspaceId, workspaceId),
          eq(groupSharingGrants.channelId, channelId),
          eq(groupSharingGrants.grantId, grant.grantId)
        )
      )
      .limit(1)
    if (!existing) {
      await transaction.insert(groupSharingGrants).values({
        agentId: grant.participant.kind === 'agent' ? grant.participant.agentId : null,
        channelId,
        expiresAt: grant.expiresAt,
        grantId: grant.grantId,
        issuedAt: grant.issuedAt,
        principalKind: grant.participant.kind,
        revision: grant.revision,
        revokedAt: grant.revokedAt,
        scope: grant.scope,
        userId: grant.participant.kind === 'user' ? grant.participant.userId : null,
        workspaceId,
      })
      return
    }
    if (grant.revision > existing.revision) {
      await transaction
        .update(groupSharingGrants)
        .set({
          agentId: grant.participant.kind === 'agent' ? grant.participant.agentId : null,
          expiresAt: grant.expiresAt,
          issuedAt: grant.issuedAt,
          principalKind: grant.participant.kind,
          revision: grant.revision,
          revokedAt: grant.revokedAt,
          scope: grant.scope,
          updatedAt: new Date(),
          userId: grant.participant.kind === 'user' ? grant.participant.userId : null,
        })
        .where(eq(groupSharingGrants.id, existing.id))
    }
  })
}

/**
 * A held group publication carries the typed reason instead of failing silently. The class lives with
 * the publication boundary that raises it and is re-exported here so the package entry keeps one
 * name for it.
 */
export { GroupPublicationHoldError } from './lead-turn-runtime'

export type GroupLeadPublicationInput = Readonly<{
  /** Opaque runtime binding, forwarded verbatim to the lead-turn result service. */
  binding: LeadTurnRuntimeBinding
  /** Exact destination channel: must equal the job's canonical channel. */
  channelId: string
  /** Canonical job: the retained lead-turn intent id. */
  intentId: string
  /** The answer the machine sealed for the prompt it answers. */
  bodySealed: SealedMessageBody
}>

/**
 * Result/artifact projection gate: every artifact linked to the job's
 * source message must resolve to a live, workspace-bound row. A claimed link
 * with no readable row fails closed — it never passes as artifact-free.
 * Workspace-scoped like the group audience itself; project-scoped artifact
 * authorization stays with the artifact lanes.
 */
async function requireGroupResultArtifacts(
  database: Database,
  workspaceId: string,
  messageId: string,
  options: Readonly<{ forUpdate?: boolean }> = {}
): Promise<void> {
  const links = await database
    .select({ artifactId: messageArtifactReferences.artifactId })
    .from(messageArtifactReferences)
    .where(eq(messageArtifactReferences.messageId, messageId))
  for (const link of links) {
    const query = database
      .select({ deletionState: artifacts.deletionState })
      .from(artifacts)
      .where(and(eq(artifacts.id, link.artifactId), eq(artifacts.workspaceId, workspaceId)))
      .limit(1)
    const [row] = options.forUpdate ? await query.for('update') : await query
    if (!row || row.deletionState !== 'active')
      throw new Error('Group publication artifact unresolved')
  }
}

/**
 * Publish a completed group lead job through the lead-turn result service
 * (`publishLeadTurnResult`) — no competing store
 * or outbox. Before invoking, this caller binds, from canonical rows: the
 * job (retained intent), the original actor (publisher must be the intent's
 * actor), the accepted group revision (the publisher's current admission
 * binding, bound to the destination channel), the exact destination channel
 * (must equal the intent's channel, and be a group), and the
 * audience-authorized projection (the publisher's participation must be
 * effective at completion and now). The SAME frozen job snapshot is then
 * re-decided inside the service's canonical locks via the check closure, so
 * a roster mutation between binding and publication lands as a typed hold
 * instead of publishing under superseded authority. Group membership never
 * implies source authority and vice versa: each is checked on its own rows.
 */
export async function publishGroupLeadResult(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  input: GroupLeadPublicationInput,
  options: GroupFenceOptions & Readonly<{ beforeService?: () => Promise<void> }> = {}
): Promise<string> {
  const now = options.clock?.() ?? options.now ?? liveGroupClock()
  const [intent] = await database
    .select()
    .from(leadTurnIntents)
    .where(
      and(eq(leadTurnIntents.id, input.intentId), eq(leadTurnIntents.workspaceId, workspaceId))
    )
    .limit(1)
  if (!intent || intent.channelId !== input.channelId) throw new Error('Channel unavailable')
  const publisher: ConversationParticipantRef = { kind: 'user', userId: principal.userId }
  if (intent.actorUserId !== principal.userId)
    throw new GroupPublicationHoldError('publication_authority_mismatch')
  const bound = await inTransaction(database, async (transaction) => {
    const gate = await loadChannelGate(transaction, workspaceId, input.channelId, {
      forUpdate: true,
    })
    const roster = await loadGroupRoster(transaction, workspaceId, input.channelId, {
      forUpdate: true,
    })
    const admission = admissionForParticipant(roster, publisher)
    if (!admission) throw new GroupPublicationHoldError('publication_unauthorized_at_completion')
    const [runtime] = await transaction
      .select({ observedAt: leadTurnRuntime.observedAt })
      .from(leadTurnRuntime)
      .where(eq(leadTurnRuntime.intentId, intent.id))
      .limit(1)
    const job: GroupCompletedJob = {
      authorization: admission.authorization,
      completedAt: runtime?.observedAt?.toISOString() ?? now,
      jobId: intent.id,
      participant: publisher,
    }
    const decision = authorizeGroupChannelPublication(gate, {
      admission,
      job,
      now,
      publisher,
    })
    if (decision.action !== 'publish') throw new GroupPublicationHoldError(decision.reason)
    await requireGroupResultArtifacts(transaction, workspaceId, intent.messageId)
    return job
  })
  await options.beforeService?.()
  return publishLeadTurnResult(
    database,
    workspaceId,
    intent.id,
    principal,
    input.binding,
    { bodySealed: input.bodySealed },
    async (transaction) => {
      // The check reads through the service transaction, so it joins the locks
      // the service already holds (channel, roster and grants, the lead Agent,
      // the lead turn row) and checks out no second pool connection. Its
      // artifact locks last until the publication commits. A revocation
      // therefore orders wholly before or after this publication, and expiry is
      // judged at the fresh trusted instant below.
      const freshNow = options.clock?.() ?? options.now ?? liveGroupClock()
      const gate = await loadChannelGate(transaction, workspaceId, input.channelId)
      const roster = await loadGroupRoster(transaction, workspaceId, input.channelId)
      const decision = authorizeGroupChannelPublication(gate, {
        admission: admissionForParticipant(roster, publisher),
        job: bound,
        now: freshNow,
        publisher,
      })
      if (decision.action !== 'publish') throw new GroupPublicationHoldError(decision.reason)
      await requireGroupResultArtifacts(transaction, workspaceId, intent.messageId, {
        forUpdate: true,
      })
    }
  )
}
