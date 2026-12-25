import { randomUUID } from 'node:crypto'
import { authorizeWorkspaceAction } from '@adea-ai/auth/authorization'
import { isSealedMessageBody, type SealedMessageBody, type UserPrincipalRef } from '@adea-ai/types'
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  notExists,
  or,
  sql,
  type SQL,
} from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import {
  parseRequestedPayer,
  parseRequestedRoleModelSelections,
  sameRequestedRoleModelSelections,
  type RequestedPayer,
  type RequestedRoleModelSelections,
} from './lead-model-selections'
import {
  createMessage,
  createMessageInGroupFence,
  messageSummary,
  requireVisibleTask,
} from './conversations'
import { holdMessageAuthor } from './conversations/shared'
import { evaluateGroupGrantWindow } from './group-participation-policy'
import { parseHandoffTarget, type HandoffTarget } from './lead-turn-handoff-target'
import {
  admissionInForceCondition,
  groupChannelIdsInForce,
  groupHistoryAccessByUser,
  groupHistoryMessageAndThreadVisibleCondition,
  loadGroupAdmission,
  resolveGroupLeadAgentId,
  type GroupHistoryAccess,
} from './group-participation-store'
import { filterVisibleMessageRows } from './message-visibility'
import {
  canReadProject,
  canWriteProject,
  resolveProjectAccessScope,
  type ProjectAccessScope,
} from './project-access'
import { accessibleChannelCondition } from './read-state'
import {
  agents,
  channelParticipants,
  channels,
  groupAdmissions,
  messages,
  workspaceMemberships,
  workspaces,
} from './schema'
import { leadPublicationRefusals } from './schema/lead-publication-refusals'
import {
  leadTurnIntentColumns,
  runsOnDevice,
  takesDirectTurns,
  type LeadTurnIntentRow,
} from './turn-agents'
import { leadTurnRuntime } from './schema/lead-turn-runtime'
import { leadTurnIntents } from './schema/lead-turns'
import { addressedAgentTurns } from './schema/addressed-agent-turns'

export { parseHandoffTarget, type HandoffTarget }

type Database = AgentHqDatabase | AgentHqTransaction
type Intent = LeadTurnIntentRow
type Input = Omit<
  Parameters<typeof createMessage>[4],
  | 'sender'
  | 'leadTurn'
  | 'executionRef'
  | 'externalSessionRef'
  | 'taskId'
  | 'threadRootMessageId'
  | 'replyToMessageId'
> & { handoffTarget?: HandoffTarget } & {
  requestedModelSelections?: RequestedRoleModelSelections
  /** The payer the person picked before the turn; prepare refuses any other disclosed funding. */
  requestedPayer?: RequestedPayer
}

/** Whether an Agent takes turns on a machine at all, whatever its lifecycle or project. */
const runsTurns = sql<boolean>`(${agents.isWorkspaceLead} or ${runsOnDevice})`

/** A group's other Agent an intent asked; undefined for the lead's own turn. */
const askedAgentOf = (intent: Intent) => (intent.promptMessageId ? intent.agentId : undefined)

/** Trusted wall time for lead boundaries; tests inject a deterministic clock. */
const liveLeadClock = () => new Date().toISOString()

/** Locks current admission authority through commit; no caller-supplied execution authority. */

function receipt(intent: Intent) {
  return Object.freeze({
    schemaVersion: 'pi-lead-intent/v1' as const,
    intentId: intent.id,
    messageId: intent.messageId,
    dispatchKey: intent.dispatchKey,
    state: 'blocked' as const,
    reasonCode: 'ADMISSION_SERVICE_UNAVAILABLE' as const,
    ...(intent.handoffTargetSessionId !== null && intent.handoffTargetGeneration !== null
      ? {
          handoffTarget: {
            runtimeSessionId: intent.handoffTargetSessionId,
            ...(intent.handoffTargetTaskId !== null ? { taskId: intent.handoffTargetTaskId } : {}),
            observedGeneration: intent.handoffTargetGeneration,
          },
        }
      : {}),
  })
}

/** Locks current admission authority through commit; no caller-supplied execution authority. */
async function lockAuthority(
  tx: AgentHqTransaction,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  requireAudienceMemberships = true,
  clock: () => string = liveLeadClock,
  // When provided, the resolved lead must equal the expected addressed
  // Agent INSIDE this same transaction: a lead change racing admission
  // denies instead of launching a different Agent.
  expectedAgentId?: string,
  // A group's other Agent this turn asked, when the turn carries its own prompt for it.
  askedAgentId?: string
) {
  const [workspace] = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(and(eq(workspaces.id, workspaceId), isNull(workspaces.deletedAt)))
    .for('share')
  const [member] = await tx
    .select({ id: workspaceMemberships.id, role: workspaceMemberships.role })
    .from(workspaceMemberships)
    .where(
      and(
        eq(workspaceMemberships.workspaceId, workspaceId),
        eq(workspaceMemberships.userId, principal.userId)
      )
    )
    .for('share')
  if (!workspace || !member) throw new Error('Lead turn unavailable')
  // Without workspace-wide `runtime.invoke` (a plain member), an effect is admitted only in a group
  // the member is effectively admitted to: the group admission check below is then the authority.
  // The turn runs as the member, on their own machine and payer, so the group grants them nothing of
  // the workspace's runtime, accounts or memory beyond this one conversation.
  const groupScopedOnly =
    requireAudienceMemberships &&
    !(
      await authorizeWorkspaceAction(
        { permission: 'runtime.invoke', principal, workspaceId },
        { findMembership: async () => member }
      )
    ).allowed
  const [channel] = await tx
    .select()
    .from(channels)
    .where(
      and(
        eq(channels.id, channelId),
        eq(channels.workspaceId, workspaceId),
        eq(channels.lifecycleState, 'active')
      )
    )
    .for('update')
  if (!channel || channel.taskId) throw new Error('Lead turn unavailable')
  if (groupScopedOnly && channel.kind !== 'group') throw new Error('Lead turn unavailable')
  // A conversation filed in a project (a topic, or a group made from one) follows that project's
  // visibility like every read and post of it: hidden reads as missing, read-only cannot act.
  if (channel.projectId) {
    const scope = await resolveProjectAccessScope(tx, workspaceId, principal.userId)
    if (
      !scope ||
      !canReadProject(scope, channel.projectId) ||
      (requireAudienceMemberships && !canWriteProject(scope, channel.projectId))
    )
      throw new Error('Lead turn unavailable')
  }
  // Trusted time is read AFTER the channel lock above, so a grant expiring
  // while this transaction waited still denies here.
  const now = clock()
  // Group admission (targetless): the caller's canonical admission must be
  // effective for EVERY entry point — createLeadTurn, inspection and replay
  // alike — never just the HTTP wrapper. A direct channel keeps its bound
  // agent; neither path weakens the other, and no handoff target is read or
  // required here. Admission and grant rows lock with the decision in this
  // same transaction, so a concurrent revocation orders before or after the
  // authority — never inside it.
  if (channel.kind === 'group') {
    const admission = await loadGroupAdmission(
      tx,
      workspaceId,
      channelId,
      { kind: 'user', userId: principal.userId },
      { forUpdate: true }
    )
    if (!admission || evaluateGroupGrantWindow(admission.grant, now) !== 'effective')
      throw new Error('Lead turn unavailable')
  }
  const groupLeadAgentId =
    channel.kind === 'group' && !channel.agentId
      ? await resolveGroupLeadAgentId(tx, workspaceId, channelId, now, {
          forUpdate: true,
          ...(askedAgentId ? { askedAgentId } : {}),
        })
      : null
  const leadAgentId = channel.kind === 'direct_agent' ? channel.agentId : groupLeadAgentId
  if (!leadAgentId) throw new Error('Lead turn unavailable')
  if (expectedAgentId !== undefined && leadAgentId !== expectedAgentId)
    throw new Error('Lead turn unavailable')
  // Tool authority is source-scoped: a group lead Agent is pinned in its
  // own home workspace (proved at enlist time), never the host's. Direct
  // channels keep their bound agent; the row read is identical either way.
  const [agent] = await tx
    .select()
    .from(agents)
    .where(
      and(
        eq(agents.id, leadAgentId),
        // A group's Agent was resolved above, by the same rules.
        ...(channel.kind === 'group' ? [] : [eq(agents.workspaceId, workspaceId)]),
        takesDirectTurns()
      )
    )
    .for('share')
  const participants = await tx
    .select()
    .from(channelParticipants)
    .where(
      and(
        eq(channelParticipants.workspaceId, workspaceId),
        eq(channelParticipants.channelId, channelId)
      )
    )
    .for('share')
  if (
    !agent ||
    !participants.some((p) => p.principalKind === 'user' && p.userId === principal.userId) ||
    !participants.some((p) => p.principalKind === 'agent' && p.agentId === agent.id)
  )
    throw new Error('Lead turn unavailable')
  if (requireAudienceMemberships) {
    const audienceUsers = participants.flatMap((p) => (p.userId ? [p.userId] : []))
    const audienceMemberships = await tx
      .select({ userId: workspaceMemberships.userId })
      .from(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, workspaceId),
          inArray(workspaceMemberships.userId, audienceUsers)
        )
      )
      .for('share')
    if (audienceMemberships.length !== audienceUsers.length)
      throw new Error('Lead turn unavailable')
  }
  const audience = participants
    .map((p) => (p.principalKind === 'user' ? `user:${p.userId}` : `agent:${p.agentId}`))
    .toSorted()
  return {
    actorUserId: principal.userId,
    agentId: agent.id,
    controlPlaneAgentId: agent.controlPlaneAgentId,
    profileId: agent.profileId,
    profileVersion: agent.profileVersion,
    profileRevision: agent.profileRevision,
    channelVersion: channel.version,
    channelVisibility: channel.visibility,
    audience,
  }
}

type LockedAuthority = Awaited<ReturnType<typeof lockAuthority>>

/**
 * Which lead profile an intent is checked against. `current` refuses an intent whose lead was
 * re-pinned since admission. `admitted` keeps the pin the run was admitted with, and is only for a
 * run the machine was already asked to run (see `dispatchedRun`): that run finishes, records its
 * status and publishes under its own pin, while nothing starts it again.
 */
type ProfilePin = 'current' | 'admitted'

const PROFILE_PIN_KEYS = ['profileId', 'profileVersion', 'profileRevision'] as const

function assertPinned(
  intent: Intent,
  authority: LockedAuthority,
  requireOriginalActor = true,
  profile: ProfilePin = 'current'
) {
  if (requireOriginalActor && intent.actorUserId !== authority.actorUserId)
    throw new Error('Lead turn version conflict')
  for (const key of [
    'agentId',
    'controlPlaneAgentId',
    ...(profile === 'current' ? PROFILE_PIN_KEYS : []),
    'channelVersion',
    'channelVisibility',
  ] as const)
    if (intent[key] !== authority[key]) throw new Error('Lead turn version conflict')
  if (JSON.stringify(intent.audience) !== JSON.stringify(authority.audience))
    throw new Error('Lead turn version conflict')
}

/**
 * Post-write group freshness for a just-written lead turn. Direct channels
 * return immediately (their authority carries no group binding); group
 * channels re-resolve the actor admission and the selected lead on fresh
 * trusted time and require the SAME lead the authority admitted. Anything
 * else throws and the caller's transaction rolls everything back.
 */
async function assertGroupLeadFreshness(
  tx: AgentHqTransaction,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  authority: Readonly<{ agentId: string }>,
  clock: () => string,
  askedAgentId?: string
): Promise<void> {
  const [channel] = await tx
    .select({ kind: channels.kind })
    .from(channels)
    .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
    .limit(1)
  if (!channel || channel.kind !== 'group') return
  const now = clock()
  const admission = await loadGroupAdmission(
    tx,
    workspaceId,
    channelId,
    { kind: 'user', userId: principal.userId },
    { forUpdate: true }
  )
  if (!admission || evaluateGroupGrantWindow(admission.grant, now) !== 'effective')
    throw new Error('Lead turn unavailable')
  const leadAgentId = await resolveGroupLeadAgentId(tx, workspaceId, channelId, now, {
    forUpdate: true,
    ...(askedAgentId ? { askedAgentId } : {}),
  })
  if (leadAgentId !== authority.agentId) throw new Error('Lead turn unavailable')
}

/** Message, message event, and blocked dispatch intent commit as one durable unit.
 *
 *  A structured handoff target is accepted only over the authenticated
 *  desktop-host channel (`options.hostMediated`, asserted by the route from
 *  a validated Desktop credential): the cloud holds no session facts, so a
 *  bare session id can never prove binding, currency, or control
 *  permission here. Unmediated target claims fail closed before anything
 *  is retained, which keeps every retained target host-channeled by
 *  construction — reads never see a forged binding. A target is a direct
 *  lead conversation's property; a group never carries one. */
export async function createLeadTurn(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  input: Input,
  // Test-only trusted clock; production callers omit it and read live wall
  // time inside the transaction. Never an HTTP caller-supplied instant.
  options: Readonly<{ clock?: () => string; hostMediated?: boolean }> = {}
) {
  const allowed = new Set([
    'artifactIds',
    'bodyContentRefId',
    'bodySealed',
    'handoffTarget',
    'id',
    'idempotencyKey',
    'mentions',
    'requestedModelSelections',
    'requestedPayer',
  ])
  if (
    Object.keys(input).some((key) => !allowed.has(key)) ||
    !input.idempotencyKey?.trim() ||
    input.idempotencyKey.length > 128
  )
    throw new Error('Invalid lead turn')
  if (input.handoffTarget !== undefined && options.hostMediated !== true)
    throw new Error('Lead turn target requires host mediation')
  const requestedModelSelections = parseRequestedRoleModelSelections(input.requestedModelSelections)
  const requestedFundingSource = parseRequestedPayer(input.requestedPayer)?.fundingSource ?? null
  const handoffTarget = parseHandoffTarget(input.handoffTarget)
  const {
    requestedModelSelections: _requested,
    requestedPayer: _requestedPayer,
    handoffTarget: _handoffTarget,
    ...messageInput
  } = input
  const clock = options.clock ?? liveLeadClock
  return database.transaction(async (tx) => {
    await holdMessageAuthor(tx, principal.userId)
    const authority = await lockAuthority(tx, workspaceId, channelId, principal, true, clock)
    if (handoffTarget) {
      // The channel is locked by the authority above, so its kind cannot change under us.
      const [channel] = await tx
        .select({ kind: channels.kind })
        .from(channels)
        .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
      if (channel?.kind !== 'direct_agent') throw new Error('Lead turn unavailable')
      // The claimed task is server-resolved authority: it must be a visible
      // task, and it is stamped on the intent so later reads can tell a
      // retargeted or phantom task from the admitted one.
      await requireVisibleTask(tx, workspaceId, handoffTarget.taskId, principal)
    }
    // A message key already belongs to its immutable target, even when the
    // newly requested target has another recoverable intent of its own.
    // Check before target recovery can return that unrelated receipt.
    const [keyed] = await tx
      .select({ messageId: messages.id, intent: leadTurnIntentColumns })
      .from(messages)
      .leftJoin(
        leadTurnIntents,
        and(
          eq(leadTurnIntents.messageId, messages.id),
          eq(leadTurnIntents.agentId, authority.agentId)
        )
      )
      .where(
        and(
          eq(messages.workspaceId, workspaceId),
          eq(messages.channelId, channelId),
          eq(messages.idempotencyKey, input.idempotencyKey.trim())
        )
      )
      .limit(1)
    // A plain message owns its key too; target recovery cannot adopt it.
    if (keyed && !keyed.intent) throw new Error('Message idempotency conflict')
    if (
      keyed?.intent &&
      (keyed.intent.handoffTargetSessionId !== (handoffTarget?.runtimeSessionId ?? null) ||
        keyed.intent.handoffTargetTaskId !== (handoffTarget?.taskId ?? null) ||
        keyed.intent.handoffTargetGeneration !== (handoffTarget?.expectedGeneration ?? null))
    )
      throw new Error('Lead turn target mismatch')
    let targetAttempt = 1
    if (handoffTarget) {
      // A replay of a retained key returns that exact admission, current or historical: a key
      // never reaches a successor created under another key.
      if (keyed?.intent) {
        assertPinned(keyed.intent, authority)
        assertSameModelSelections(keyed.intent, requestedModelSelections, requestedFundingSource)
        return {
          message: await requireIntentMessage(tx, workspaceId, keyed.intent),
          leadTurn: receipt(keyed.intent),
        }
      }
      // Canonical recovery before another admission: the newest retained intent for the exact
      // target context dedupes reload/eviction retries without any client-held request
      // identity. The COMPLETE retained target must match: same session and generation but a
      // different task is a contradictory claim about one context and fails closed, whatever
      // the runtime has done since. A different generation mints anew (ordering, never ground
      // truth: the session host alone knows current generation, and display currency is decided
      // where the live generation is known).
      //
      // The same context admits a successor only after the newest admission's runtime has
      // completed or failed, since only then is nothing left in flight that a second request
      // could duplicate. A running, unknown or cancelling runtime, and an admission whose runtime
      // has not been observed yet, recover the retained request instead.
      //
      // Serialization note: createLeadTurn is the sole inserter and holds the channel FOR UPDATE
      // lock (lockAuthority) before any insert, so concurrent same-target admissions serialize
      // and the loser always finds the winner here; the partial unique target index below is the
      // backstop, not a path with its own recovery.
      const retained = await findTargetIntent(
        tx,
        workspaceId,
        channelId,
        handoffTarget.runtimeSessionId,
        handoffTarget.expectedGeneration
      )
      if (retained) {
        assertPinned(retained, authority)
        if (retained.handoffTargetTaskId !== handoffTarget.taskId)
          throw new Error('Lead turn target mismatch')
        if (!(await runtimeSettled(tx, retained.id))) {
          assertSameModelSelections(retained, requestedModelSelections, requestedFundingSource)
          return {
            message: await requireIntentMessage(tx, workspaceId, retained),
            leadTurn: receipt(retained),
          }
        }
        targetAttempt = (retained.handoffTargetAttempt ?? 1) + 1
      }
    }
    const message = await createMessageInGroupFence(tx, workspaceId, channelId, principal, {
      ...messageInput,
      sender: principal,
      leadTurn: true,
    })
    if (message.deletedAt) throw new Error('Lead turn unavailable')
    // Post-write group freshness: the awaited write above may have waited on
    // locks until after a grant lapsed. Both the actor admission and the
    // selected lead enlistment are re-resolved on fresh trusted time and
    // must still name the authority that admitted them; denial throws and
    // rolls back the message, the intent and the event with zero rows.
    await assertGroupLeadFreshness(tx, workspaceId, channelId, principal, authority, clock)
    const [existing] = await tx
      .select(leadTurnIntentColumns)
      .from(leadTurnIntents)
      .where(
        and(
          eq(leadTurnIntents.messageId, message.id),
          eq(leadTurnIntents.agentId, authority.agentId)
        )
      )
    if (existing) {
      assertPinned(existing, authority)
      assertSameModelSelections(existing, requestedModelSelections, requestedFundingSource)
      // Final freshness covers the replay path too: the awaited intent
      // select above may have waited on locks until after a grant lapsed.
      await assertGroupLeadFreshness(tx, workspaceId, channelId, principal, authority, clock)
      return { message, leadTurn: receipt(existing) }
    }
    const id = randomUUID()
    const [intent] = await tx
      .insert(leadTurnIntents)
      .values({
        ...authority,
        id,
        dispatchKey: `lead-turn:${id}`,
        requestedModelSelections: requestedModelSelections ?? null,
        requestedFundingSource,
        ...(handoffTarget
          ? {
              handoffTargetSessionId: handoffTarget.runtimeSessionId,
              handoffTargetGeneration: handoffTarget.expectedGeneration,
              handoffTargetTaskId: handoffTarget.taskId,
              handoffTargetAttempt: targetAttempt,
            }
          : {}),
        messageId: message.id,
        workspaceId,
        channelId,
      })
      .returning()
    if (!intent) throw new Error('Lead turn unavailable')
    // Final trusted-time check after ALL intended writes (message, event,
    // intent insert): first-time lock waits are inside the boundary, so a
    // grant lapsing anywhere up to the commit still denies and rolls back
    // every effect with zero rows surviving.
    await assertGroupLeadFreshness(tx, workspaceId, channelId, principal, authority, clock)
    return { message, leadTurn: receipt(intent) }
  })
}

/** Newest retained intent for one complete target context, if any. The partial unique target
 *  index allows one intent per (workspace, channel, session, generation, attempt). */
async function findTargetIntent(
  tx: AgentHqTransaction,
  workspaceId: string,
  channelId: string,
  targetSessionId: string,
  targetGeneration: number
): Promise<Intent | undefined> {
  const [retained] = await tx
    .select({ intent: leadTurnIntentColumns })
    .from(leadTurnIntents)
    .innerJoin(messages, eq(messages.id, leadTurnIntents.messageId))
    .where(
      and(
        eq(leadTurnIntents.workspaceId, workspaceId),
        eq(leadTurnIntents.channelId, channelId),
        eq(leadTurnIntents.handoffTargetSessionId, targetSessionId),
        eq(leadTurnIntents.handoffTargetGeneration, targetGeneration),
        isNull(messages.deletedAt)
      )
    )
    .orderBy(desc(leadTurnIntents.handoffTargetAttempt))
    .limit(1)
  return retained?.intent
}

/** Whether the intent's runtime has finished for good: completed or failed. */
async function runtimeSettled(tx: AgentHqTransaction, intentId: string): Promise<boolean> {
  const [runtime] = await tx
    .select({ state: leadTurnRuntime.state })
    .from(leadTurnRuntime)
    .where(eq(leadTurnRuntime.intentId, intentId))
  return runtime?.state === 'completed' || runtime?.state === 'failed'
}

/** Explicit choices are identity too: a changed selection or payer must hit the same conflict the
 *  message-idempotency path reports, never a silent return of the old receipt. */
function assertSameModelSelections(
  intent: Intent,
  requested: RequestedRoleModelSelections | undefined,
  requestedFundingSource: string | null = null
) {
  if (
    !sameRequestedRoleModelSelections(intent.requestedModelSelections ?? undefined, requested) ||
    intent.requestedFundingSource !== requestedFundingSource
  )
    throw new Error('Lead turn model selection conflict')
}

/** Latest retained intent for one exact target session, newest generation first. */
async function findLatestTargetIntent(
  tx: AgentHqTransaction,
  workspaceId: string,
  channelId: string,
  targetSessionId: string
): Promise<Intent | undefined> {
  const [retained] = await tx
    .select({ intent: leadTurnIntentColumns })
    .from(leadTurnIntents)
    .innerJoin(messages, eq(messages.id, leadTurnIntents.messageId))
    .where(
      and(
        eq(leadTurnIntents.workspaceId, workspaceId),
        eq(leadTurnIntents.channelId, channelId),
        eq(leadTurnIntents.handoffTargetSessionId, targetSessionId),
        isNull(messages.deletedAt)
      )
    )
    .orderBy(desc(leadTurnIntents.handoffTargetGeneration), sql`${messages.sequence} desc`)
    .limit(1)
  return retained?.intent
}

async function requireIntentMessage(tx: AgentHqTransaction, workspaceId: string, intent: Intent) {
  const [message] = await tx
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.id, intent.messageId),
        eq(messages.workspaceId, workspaceId),
        isNull(messages.deletedAt)
      )
    )
  if (!message) throw new Error('Lead turn unavailable')
  // A retained turn on a message the reader cannot see is unavailable, as the message is.
  if ((await filterVisibleMessageRows(tx, [message])).length === 0)
    throw new Error('Lead turn unavailable')
  return messageSummary(tx, message)
}

/** Channel summary used only for historical access decisions. */
type HistoricalChannel = Readonly<{
  id: string
  agentId: string | null
  version: number
  lifecycleState: 'active' | 'archived'
}>

type HistoricalAccess =
  | Readonly<{ lifecycleState: 'active'; channel: HistoricalChannel; authority: LockedAuthority }>
  | Readonly<{
      lifecycleState: 'active'
      channel: HistoricalChannel
      groupHistory: ReadonlyMap<string, GroupHistoryAccess>
    }>
  | Readonly<{ lifecycleState: 'archived'; channel: HistoricalChannel }>

/**
 * The shared group history predicate (the one message reads use) applied to a lead turn's trigger
 * message: the turn, and every child job reached through it, is visible exactly when its trigger
 * is. A trigger before the reader's join point, not covered by an explicit earlier-history sharing
 * grant, hides the turn.
 */
function groupTriggerVisible(groupHistory: ReadonlyMap<string, GroupHistoryAccess>) {
  return groupHistoryMessageAndThreadVisibleCondition({
    channelId: sql`${messages.channelId}`,
    sequence: sql`${messages.sequence}`,
    threadRootMessageId: sql`${messages.threadRootMessageId}`,
    replyToMessageId: sql`${messages.replyToMessageId}`,
    access: groupHistory,
  })
}

/** Refuses, like a missing turn, a group turn whose trigger the reader may not see. */
async function assertGroupTriggerReadable(
  tx: AgentHqTransaction,
  access: HistoricalAccess,
  messageId: string
) {
  if (!('groupHistory' in access)) return
  const [visible] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.id, messageId),
        eq(messages.channelId, access.channel.id),
        isNull(messages.deletedAt),
        groupTriggerVisible(access.groupHistory)
      )
    )
  if (!visible) throw new Error('Lead turn unavailable')
}

/**
 * Current access to archived history (REQ 045). It requires a live workspace membership and a
 * current user participant. Actor-only mutations, such as cancellation, also need the same
 * runtime.invoke permission and audience membership as lockAuthority. It compares no pinned
 * execution state, because archival bumps the channel version. It grants no new effect. A
 * conversation filed in a project also follows that project's current access, as in lockAuthority.
 */
async function lockArchivedAccess(
  tx: AgentHqTransaction,
  workspaceId: string,
  channel: Readonly<{ id: string; projectId: string | null }>,
  principal: UserPrincipalRef,
  requireAudienceMemberships: boolean
) {
  const [workspace] = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(and(eq(workspaces.id, workspaceId), isNull(workspaces.deletedAt)))
    .for('share')
  const [member] = await tx
    .select({ id: workspaceMemberships.id, role: workspaceMemberships.role })
    .from(workspaceMemberships)
    .where(
      and(
        eq(workspaceMemberships.workspaceId, workspaceId),
        eq(workspaceMemberships.userId, principal.userId)
      )
    )
    .for('share')
  if (!workspace || !member) throw new Error('Lead turn unavailable')
  if (channel.projectId) {
    const scope = await resolveProjectAccessScope(tx, workspaceId, principal.userId)
    if (
      !scope ||
      !canReadProject(scope, channel.projectId) ||
      (requireAudienceMemberships && !canWriteProject(scope, channel.projectId))
    )
      throw new Error('Lead turn unavailable')
  }
  if (
    requireAudienceMemberships &&
    !(
      await authorizeWorkspaceAction(
        { permission: 'runtime.invoke', principal, workspaceId },
        { findMembership: async () => member }
      )
    ).allowed
  )
    throw new Error('Lead turn unavailable')
  const participants = await tx
    .select({
      principalKind: channelParticipants.principalKind,
      userId: channelParticipants.userId,
    })
    .from(channelParticipants)
    .where(
      and(
        eq(channelParticipants.workspaceId, workspaceId),
        eq(channelParticipants.channelId, channel.id)
      )
    )
    .for('share')
  if (!participants.some((p) => p.principalKind === 'user' && p.userId === principal.userId))
    throw new Error('Lead turn unavailable')
  if (requireAudienceMemberships) {
    const audienceUsers = participants.flatMap((p) => (p.userId ? [p.userId] : []))
    const audienceMemberships = await tx
      .select({ userId: workspaceMemberships.userId })
      .from(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, workspaceId),
          inArray(workspaceMemberships.userId, audienceUsers)
        )
      )
      .for('share')
    if (audienceMemberships.length !== audienceUsers.length)
      throw new Error('Lead turn unavailable')
  }
}

/**
 * How an existing admission is reached. `read` reaches an active group only through the reader's
 * own effective audience grant and join point (see lockGroupHistoryRead). `bind` writes the
 * canonical dispatch binding and `cancel` requests cancellation; both admit an active group only
 * for its original claim holder, with the full current authority of lockAuthority.
 */
export type HistoricalLeadTurnAccess = 'bind' | 'cancel' | 'read'

/**
 * Read access to an active group's lead turns (adea-ai/adea#1825). The reader needs a live
 * workspace membership and a current participant row (lockArchivedAccess, without the actor-only
 * role check), and an effective canonical audience grant (groupHistoryAccessByUser, the same
 * join-point resolution message reads use). No runtime.invoke is needed: reading grants no effect.
 * The channel row is share-locked first, so an archive or roster write orders before or after the
 * decision. A missing, revoked or expired grant refuses like a missing turn; which turns are
 * visible is then decided per trigger message by groupTriggerVisible.
 */
async function lockGroupHistoryRead(
  tx: AgentHqTransaction,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef
): Promise<ReadonlyMap<string, GroupHistoryAccess>> {
  const [locked] = await tx
    .select({ id: channels.id, projectId: channels.projectId })
    .from(channels)
    .where(
      and(
        eq(channels.id, channelId),
        eq(channels.workspaceId, workspaceId),
        eq(channels.kind, 'group'),
        eq(channels.lifecycleState, 'active')
      )
    )
    .for('share')
  if (!locked) throw new Error('Lead turn unavailable')
  await lockArchivedAccess(tx, workspaceId, locked, principal, false)
  // Trusted time is read after the locks, so a grant lapsing during a lock wait still denies.
  const groupHistory = await groupHistoryAccessByUser(
    tx,
    principal.userId,
    liveLeadClock(),
    workspaceId
  )
  if (!groupHistory.has(channelId)) throw new Error('Lead turn unavailable')
  return groupHistory
}

/**
 * Canonical historical access for an existing channel. Active direct channels keep their pinned
 * checks: `cancel` requires the full audience and role check, while `read` and `bind` keep the
 * participant check. An active group's `read` is lockGroupHistoryRead, and every caller then
 * checks the turn's trigger with assertGroupTriggerReadable. Archived channels use
 * lockArchivedAccess and are never admissible for a new effect. Archived group admissions are
 * denied for every access.
 */
async function lockHistoricalChannel(
  tx: AgentHqTransaction,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  access: HistoricalLeadTurnAccess,
  claimHolderUserId: string | null,
  askedAgentId?: string
): Promise<HistoricalAccess> {
  const [channel] = await tx
    .select({
      id: channels.id,
      kind: channels.kind,
      agentId: channels.agentId,
      projectId: channels.projectId,
      taskId: channels.taskId,
      version: channels.version,
      lifecycleState: channels.lifecycleState,
    })
    .from(channels)
    .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
  // Group admissions (#1232) are reached by `bind` and `cancel` only for the original claim holder,
  // with the same current authority as an effect (effective admission, live lead, participants,
  // audience and role) through lockAuthority. A group `read` (#1825) needs the reader's own
  // effective audience grant, and sees a turn only when it may see the turn's trigger. Archived
  // group admissions stay denied for every access: the archived check pins a direct agent.
  if (
    !channel ||
    channel.taskId ||
    (channel.kind !== 'direct_agent' && channel.kind !== 'group') ||
    (channel.kind === 'group' && channel.lifecycleState !== 'active')
  )
    throw new Error('Lead turn unavailable')
  const summary: HistoricalChannel = {
    id: channel.id,
    agentId: channel.agentId,
    version: channel.version,
    lifecycleState: channel.lifecycleState,
  }
  if (channel.kind === 'group' && access === 'read')
    return {
      lifecycleState: 'active',
      channel: summary,
      groupHistory: await lockGroupHistoryRead(tx, workspaceId, channelId, principal),
    }
  if (channel.kind === 'group' && claimHolderUserId !== principal.userId)
    throw new Error('Lead turn unavailable')
  const requireAudienceMemberships = access === 'cancel' || channel.kind === 'group'
  if (channel.lifecycleState === 'active') {
    const authority = await lockAuthority(
      tx,
      workspaceId,
      channelId,
      principal,
      requireAudienceMemberships,
      liveLeadClock,
      undefined,
      askedAgentId
    )
    return { lifecycleState: 'active', channel: summary, authority }
  }
  await lockArchivedAccess(tx, workspaceId, channel, principal, access === 'cancel')
  return { lifecycleState: 'archived', channel: summary }
}

/** Pins an active admission to its live authority, or checks an archived admission's channel identity. */
function assertHistoricalIntent(
  intent: Intent,
  access: HistoricalAccess,
  profile: ProfilePin = 'current'
) {
  // A group read pins nothing: its authority is the reader's grant and the trigger's visibility,
  // which assertGroupTriggerReadable checks against the intent's own message.
  if ('groupHistory' in access) {
    if (intent.channelId !== access.channel.id) throw new Error('Lead turn unavailable')
    return
  }
  if (access.lifecycleState === 'active') {
    assertPinned(intent, access.authority, false, profile)
    return
  }
  if (access.channel.agentId !== intent.agentId || access.channel.version < intent.channelVersion)
    throw new Error('Lead turn unavailable')
}

/**
 * Addressed dispatch admission for group channels (M15.02, adea-ai/adea#1179).
 * Reuses the canonical admission boundary above — same lockAuthority (with
 * the expected addressed Agent enforced inside the transaction), same
 * freshness gates, same intent shape — but attaches the intent to the
 * ALREADY-STORED human trigger message instead of minting another human
 * message. No body is invented and no content is duplicated: the trigger
 * row stays the single source of content and context, linked by
 * `messageId`. Concurrent first-time admits converge on one row through
 * the message-unique key plus a reselect, exactly like duplicate claims.
 */
export async function admitAddressedLeadTurn(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  input: Readonly<{
    triggerMessageId: string
    expectedAgentId: string
    requestedModelSelections?: RequestedRoleModelSelections
    /**
     * The payer the addresser picked, with the same meaning as on a direct lead turn: stored on the
     * intent, part of its retry identity, and enforced at prepare and the confirmed start.
     */
    requestedPayer?: RequestedPayer
    /**
     * Coordinator claim this admission serves. When provided, the claim
     * row locks FIRST in this same transaction and must be live
     * (`claimed`/`dispatching`); it flips to `dispatching` and binds the
     * minted intent atomically with it. Terminal transitions and the
     * executable admission therefore share one serialization boundary:
     * a cancel/supersede that commits first wins with zero mint, and one
     * that arrives after loses the row race with zero effect — never a
     * terminal claim with a live uncancelled intent.
     */
    claim?: Readonly<{ id: string }>
    /**
     * The message's prompt sealed again by the asker for `expectedAgentId`, when that Agent is not
     * the group's lead: the turn runs under this seal's message id. The first one stored is kept.
     */
    promptSealed?: SealedMessageBody
  }>,
  options: Readonly<{ clock?: () => string }> = {}
): Promise<{ leadTurn: ReturnType<typeof receipt>; triggerMessageId: string }> {
  const requestedModelSelections = parseRequestedRoleModelSelections(input.requestedModelSelections)
  const requestedFundingSource = parseRequestedPayer(input.requestedPayer)?.fundingSource ?? null
  const promptSealed = input.promptSealed
  if (
    promptSealed &&
    (!isSealedMessageBody(promptSealed) ||
      promptSealed.field !== 'prompt' ||
      promptSealed.messageId === input.triggerMessageId)
  )
    throw new Error('Invalid lead turn')
  const askedAgentId = promptSealed ? input.expectedAgentId : undefined
  const clock = options.clock ?? liveLeadClock
  return database.transaction(async (tx) => {
    // Canonical lock order: CHANNEL before claims, everywhere. The human
    // post path holds the channel row across its supersede, so admission
    // takes the same order — never the reverse — and the two serialize
    // instead of deadlocking. Lock modes below do not matter for the
    // order guarantee; first-conflicting-lock-wins decides the sequence.
    const [channel] = await tx
      .select({ id: channels.id })
      .from(channels)
      .where(
        and(
          eq(channels.id, channelId),
          eq(channels.workspaceId, workspaceId),
          eq(channels.lifecycleState, 'active')
        )
      )
      .limit(1)
      .for('update')
    if (!channel) throw new Error('Lead turn unavailable')
    if (input.claim) {
      const [locked] = await tx
        .select()
        .from(addressedAgentTurns)
        .where(
          and(
            eq(addressedAgentTurns.id, input.claim.id),
            eq(addressedAgentTurns.workspaceId, workspaceId)
          )
        )
        .limit(1)
        .for('update')
      // Full claim-to-admission binding: the claim must name this exact
      // channel, this exact trigger, the expected Agent, and an addresser
      // the current principal may act as (addresser or manager).
      // Anything less fails before any authority is read.
      if (
        !locked ||
        locked.channelId !== channelId ||
        locked.triggerMessageId !== input.triggerMessageId ||
        locked.agentId !== input.expectedAgentId ||
        (locked.state !== 'claimed' && locked.state !== 'dispatching')
      )
        throw new Error('Lead turn unavailable')
      if (locked.addresserUserId !== principal.userId) {
        const [membership] = await tx
          .select({ role: workspaceMemberships.role })
          .from(workspaceMemberships)
          .where(
            and(
              eq(workspaceMemberships.workspaceId, workspaceId),
              eq(workspaceMemberships.userId, principal.userId)
            )
          )
          .limit(1)
        if (membership?.role !== 'owner' && membership?.role !== 'admin')
          throw new Error('Lead turn unavailable')
      }
    }
    const authority = await lockAuthority(
      tx,
      workspaceId,
      channelId,
      principal,
      true,
      clock,
      input.expectedAgentId,
      askedAgentId
    )
    const [trigger] = await tx
      .select({ id: messages.id, bodySealed: messages.bodySealed })
      .from(messages)
      .where(
        and(
          eq(messages.id, input.triggerMessageId),
          eq(messages.workspaceId, workspaceId),
          eq(messages.channelId, channelId),
          isNull(messages.deletedAt)
        )
      )
      .limit(1)
      .for('share')
    if (!trigger) throw new Error('Lead turn unavailable')
    // The second seal is of this message, for the same workspace's machines.
    if (promptSealed && trigger.bodySealed?.workspaceId !== promptSealed.workspaceId)
      throw new Error('Lead turn unavailable')
    // Its id is new: one that names a message, or another turn's prompt (a unique index), would
    // make the machine refuse that other turn.
    if (promptSealed) {
      const [taken] = await tx
        .select({ id: messages.id })
        .from(messages)
        .where(eq(messages.id, promptSealed.messageId))
        .limit(1)
      if (taken) throw new Error('Lead turn unavailable')
    }
    const ofThisAgent = and(
      eq(leadTurnIntents.messageId, trigger.id),
      eq(leadTurnIntents.agentId, authority.agentId)
    )
    const fresh = () =>
      assertGroupLeadFreshness(
        tx,
        workspaceId,
        channelId,
        principal,
        authority,
        clock,
        askedAgentId
      )
    await fresh()
    const [existing] = await tx
      .select(leadTurnIntentColumns)
      .from(leadTurnIntents)
      .where(ofThisAgent)
    if (existing) {
      assertPinned(existing, authority)
      assertSameModelSelections(existing, requestedModelSelections, requestedFundingSource)
      if (input.claim) {
        // Replay binds exactly like insert (gap a): without this, a
        // recovery claim would return an executable intent while leaving
        // intentId null and the claim available for a second dispatch.
        const rebound = await tx
          .update(addressedAgentTurns)
          .set({ intentId: existing.id, state: 'dispatching' })
          .where(
            and(
              eq(addressedAgentTurns.id, input.claim.id),
              eq(addressedAgentTurns.workspaceId, workspaceId),
              sql`${addressedAgentTurns.state} in ('claimed', 'dispatching')`
            )
          )
          .returning({ id: addressedAgentTurns.id })
        if (!rebound[0]) throw new Error('Lead turn unavailable')
      }
      await fresh()
      return { leadTurn: receipt(existing), triggerMessageId: trigger.id }
    }
    const id = randomUUID()
    const [inserted] = await tx
      .insert(leadTurnIntents)
      .values({
        ...authority,
        id,
        dispatchKey: `lead-turn:${id}`,
        requestedModelSelections: requestedModelSelections ?? null,
        requestedFundingSource,
        promptSealed: promptSealed ?? null,
        messageId: trigger.id,
        workspaceId,
        channelId,
      })
      .onConflictDoNothing()
      .returning()
    const intent =
      inserted ??
      (await tx.select(leadTurnIntentColumns).from(leadTurnIntents).where(ofThisAgent))[0]
    if (!intent) throw new Error('Lead turn unavailable')
    assertPinned(intent, authority)
    // A concurrent first admission won the insert: it must have asked for the same choices.
    if (!inserted)
      assertSameModelSelections(intent, requestedModelSelections, requestedFundingSource)
    if (input.claim) {
      // Bound on BOTH paths: a replayed intent binds exactly like a fresh
      // one, so a recovery claim never returns an executable intent while
      // leaving intentId null and state claimed.
      const bound = await tx
        .update(addressedAgentTurns)
        .set({ intentId: intent.id, state: 'dispatching' })
        .where(
          and(
            eq(addressedAgentTurns.id, input.claim.id),
            eq(addressedAgentTurns.workspaceId, workspaceId),
            sql`${addressedAgentTurns.state} in ('claimed', 'dispatching')`
          )
        )
        .returning({ id: addressedAgentTurns.id })
      if (!bound[0]) throw new Error('Lead turn unavailable')
    }
    await fresh()
    return { leadTurn: receipt(intent), triggerMessageId: trigger.id }
  })
}

/** Inspection is authorized against live authority, never a persisted grant. */
export async function getLeadTurnForUser(
  database: Database,
  workspaceId: string,
  messageId: string,
  principal: UserPrincipalRef
) {
  return database.transaction(async (tx) => {
    const [message] = await tx
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.id, messageId),
          eq(messages.workspaceId, workspaceId),
          isNull(messages.deletedAt)
        )
      )
    if (!message) throw new Error('Lead turn unavailable')
    // A turn on a message the reader cannot see is unavailable, as the message is.
    if ((await filterVisibleMessageRows(tx, [message])).length === 0)
      throw new Error('Lead turn unavailable')
    const access = await lockHistoricalChannel(
      tx,
      workspaceId,
      message.channelId,
      principal,
      'read',
      null
    )
    const [liveMessage] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)))
      .for('share')
    if (!liveMessage) throw new Error('Lead turn unavailable')
    const [intent] = await tx
      .select(leadTurnIntentColumns)
      .from(leadTurnIntents)
      .where(
        and(eq(leadTurnIntents.messageId, messageId), eq(leadTurnIntents.workspaceId, workspaceId))
      )
      // A group message may have asked several Agents: the lead's turn stands for the message.
      .orderBy(
        sql`(${leadTurnIntents.promptMessageId} is not null)`,
        asc(leadTurnIntents.createdAt)
      )
      .limit(1)
    if (!intent) return null
    // A dispatched run is read, bound and cancelled under the profile it was admitted with.
    assertHistoricalIntent(
      intent,
      access,
      (await dispatchedRun(tx, intent.id)) ? 'admitted' : 'current'
    )
    await assertGroupTriggerReadable(tx, access, intent.messageId)
    return receipt(intent)
  })
}

/**
 * Re-reads an intent after its channel authority lock was granted. Under READ COMMITTED a row read
 * before a lock wait can be stale once the wait ends; the writers that change an intent (the
 * rollback fence among them) take the channel lock first, so a read made under that lock sees every
 * committed change. The scope of the row must not have moved.
 */
async function reloadIntentUnderLock(tx: AgentHqTransaction, workspaceId: string, scoped: Intent) {
  const [current] = await tx
    .select(leadTurnIntentColumns)
    .from(leadTurnIntents)
    .where(and(eq(leadTurnIntents.id, scoped.id), eq(leadTurnIntents.workspaceId, workspaceId)))
  if (
    !current ||
    current.channelId !== scoped.channelId ||
    current.actorUserId !== scoped.actorUserId ||
    current.messageId !== scoped.messageId
  )
    throw new Error('Lead turn unavailable')
  return current
}

/**
 * Whether the machine was already asked to run this admission: dispatch is pending or bound. Such a
 * run keeps the lead profile it was admitted with (adea-ai/adea#260). Read under the caller's locks.
 */
async function dispatchedRun(tx: AgentHqTransaction, intentId: string): Promise<boolean> {
  return wasDispatched(await lockedRuntimeRow(tx, intentId))
}

type LockedRuntimeRow = typeof leadTurnRuntime.$inferSelect

/** The admission's stored runtime row, held by a share lock until the transaction ends. */
async function lockedRuntimeRow(
  tx: AgentHqTransaction,
  intentId: string
): Promise<LockedRuntimeRow | undefined> {
  const [row] = await tx
    .select()
    .from(leadTurnRuntime)
    .where(eq(leadTurnRuntime.intentId, intentId))
    .for('share')
  return row
}

const wasDispatched = (row: LockedRuntimeRow | undefined) =>
  Boolean(row && (row.dispatchId !== null || row.state === 'dispatch_pending'))

/** Trusted server repository boundary. Pins and current audience are held through operation commit. */
export async function withAuthorizedLeadTurn<T>(
  database: Database,
  workspaceId: string,
  intentId: string,
  principal: UserPrincipalRef,
  mutation: boolean,
  operation: (
    tx: AgentHqTransaction,
    intent: Intent,
    message: typeof messages.$inferSelect,
    controlPlaneWorkspaceId: string
  ) => Promise<T>,
  /**
   * `admittedRun` lets an already-dispatched run finish under its admitted lead profile (its
   * publication). Every other effect, starting work included, takes the current profile.
   */
  options: Readonly<{ admittedRun?: boolean }> = {}
) {
  return database.transaction(async (tx) => {
    const [scoped] = await tx
      .select(leadTurnIntentColumns)
      .from(leadTurnIntents)
      .where(and(eq(leadTurnIntents.id, intentId), eq(leadTurnIntents.workspaceId, workspaceId)))
    if (!scoped || (mutation && scoped.actorUserId !== principal.userId))
      throw new Error('Lead turn unavailable')
    const authority = await lockAuthority(
      tx,
      workspaceId,
      scoped.channelId,
      principal,
      mutation,
      liveLeadClock,
      undefined,
      askedAgentOf(scoped)
    )
    // The row above was read before the authority lock was granted, so a rollback fence committed
    // while this transaction waited is not in it. Everything below uses the row read under the lock.
    const intent = await reloadIntentUnderLock(tx, workspaceId, scoped)
    assertPinned(
      intent,
      authority,
      mutation,
      options.admittedRun && (await dispatchedRun(tx, intent.id)) ? 'admitted' : 'current'
    )
    const [message] = await tx
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.id, intent.messageId),
          eq(messages.workspaceId, workspaceId),
          isNull(messages.deletedAt)
        )
      )
      .for('share')
    const [workspace] = await tx
      .select({ id: workspaces.controlPlaneWorkspaceId })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
    if (!message || message.senderUserId !== intent.actorUserId || !workspace)
      throw new Error('Lead turn unavailable')
    if ((await filterVisibleMessageRows(tx, [message])).length === 0)
      throw new Error('Lead turn unavailable')
    return operation(tx, intent, message, workspace.id)
  })
}

/** Exact-target read: the latest retained intent for one session, never a task-wide latest.
 *  Reload recovery uses the retained target identity, never browser session state. */
export async function getLatestLeadTurnForTarget(
  database: Database,
  workspaceId: string,
  channelId: string,
  targetSessionId: string,
  principal: UserPrincipalRef
) {
  return database.transaction(async (tx) => {
    await lockAuthority(tx, workspaceId, channelId, principal, false)
    const retained = await findLatestTargetIntent(tx, workspaceId, channelId, targetSessionId)
    if (!retained) return null
    return withAuthorizedLeadTurn(
      tx,
      workspaceId,
      retained.id,
      principal,
      false,
      async (_tx, intent) => receipt(intent)
    )
  })
}

export type HistoricalLeadTurnChannel = Readonly<{
  id: string
  version: number
  lifecycleState: 'active' | 'archived'
}>

/**
 * Canonical boundary for an existing admission that is read, bound or cancelled. It never admits a
 * new effect. `read` reaches a direct channel's participants and an active group's effectively
 * granted audience, for turns whose trigger they may see. `bind` lets any current direct participant record the dispatch
 * binding, and lets an active group's original claim holder record it with current group authority.
 * `cancel` is the original actor's cancellation, with the same group and audience checks. Archived
 * direct channels stay observable and reconcilable; their new effects remain denied by
 * withAuthorizedLeadTurn.
 */
export async function withHistoricalLeadTurn<T>(
  database: Database,
  workspaceId: string,
  intentId: string,
  principal: UserPrincipalRef,
  purpose: HistoricalLeadTurnAccess,
  operation: (
    tx: AgentHqTransaction,
    intent: Intent,
    message: typeof messages.$inferSelect,
    controlPlaneWorkspaceId: string,
    channel: HistoricalLeadTurnChannel,
    /** The stored runtime row this proof read and share-locked; a reader need not read it again. */
    runtime: LockedRuntimeRow | undefined
  ) => Promise<T>
) {
  return database.transaction(async (tx) => {
    const [scoped] = await tx
      .select(leadTurnIntentColumns)
      .from(leadTurnIntents)
      .where(and(eq(leadTurnIntents.id, intentId), eq(leadTurnIntents.workspaceId, workspaceId)))
    if (!scoped || (purpose === 'cancel' && scoped.actorUserId !== principal.userId))
      throw new Error('Lead turn unavailable')
    const access = await lockHistoricalChannel(
      tx,
      workspaceId,
      scoped.channelId,
      principal,
      purpose,
      scoped.actorUserId,
      askedAgentOf(scoped)
    )
    // Reload under the channel lock: a rollback fence committed while this transaction waited for
    // it must be visible to everything the operation reports.
    const intent = await reloadIntentUnderLock(tx, workspaceId, scoped)
    // A dispatched run is read, bound and cancelled under the profile it was admitted with.
    const runtime = await lockedRuntimeRow(tx, intent.id)
    assertHistoricalIntent(intent, access, wasDispatched(runtime) ? 'admitted' : 'current')
    await assertGroupTriggerReadable(tx, access, intent.messageId)
    const [message] = await tx
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.id, intent.messageId),
          eq(messages.workspaceId, workspaceId),
          isNull(messages.deletedAt)
        )
      )
      .for('share')
    const [workspace] = await tx
      .select({ id: workspaces.controlPlaneWorkspaceId })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
    if (!message || message.senderUserId !== intent.actorUserId || !workspace)
      throw new Error('Lead turn unavailable')
    // A retained turn on a message the reader cannot see is unavailable, as the message is.
    if ((await filterVisibleMessageRows(tx, [message])).length === 0)
      throw new Error('Lead turn unavailable')
    return operation(
      tx,
      intent,
      message,
      workspace.id,
      {
        id: access.channel.id,
        version: access.channel.version,
        lifecycleState: access.channel.lifecycleState,
      },
      runtime
    )
  })
}

/**
 * The proof of a turn that is only read, in one statement: a top-level prompt in an active direct
 * conversation outside any project. `read` and `cancel` stand in for `withHistoricalLeadTurn`,
 * `effect` for a `withAuthorizedLeadTurn` mutation whose turn is not fenced. One statement sees one
 * instant of the database, so it needs none of the locks that keep the separate reads of the full
 * proof consistent, and it never waits behind a turn being admitted. A write proves its own turn,
 * under its own locks, whatever this answered.
 *
 * It only ever says yes, and only where the full proof would: anything else (a group, an archived
 * or project conversation, a reply, or any condition not met) answers undefined, and the caller
 * makes the full proof, which decides and refuses as before. Keep the two in step.
 */
export async function readDirectLeadTurnAtOnce(
  database: Database,
  workspaceId: string,
  intentId: string,
  principal: UserPrincipalRef,
  purpose: 'cancel' | 'effect' | 'read' = 'read'
) {
  const participantOf = and(
    eq(channelParticipants.workspaceId, channels.workspaceId),
    eq(channelParticipants.channelId, channels.id)
  )
  const [row] = await database
    .select({
      intent: leadTurnIntentColumns,
      runtime: leadTurnRuntime,
      agent: agents,
      channelVersion: channels.version,
      channelVisibility: channels.visibility,
      controlPlaneWorkspaceId: workspaces.controlPlaneWorkspaceId,
      role: workspaceMemberships.role,
      participants: sql<
        readonly string[]
      >`(select coalesce(jsonb_agg(case when ${channelParticipants.principalKind} = 'user' then 'user:' || ${channelParticipants.userId} else 'agent:' || ${channelParticipants.agentId} end), '[]'::jsonb) from ${channelParticipants} where ${participantOf})`,
      outsiders: sql<boolean>`exists (select 1 from ${channelParticipants} where ${participantOf} and ${channelParticipants.userId} is not null and not exists (select 1 from ${workspaceMemberships} audience_member where audience_member.workspace_id = ${channels.workspaceId} and audience_member.user_id = ${channelParticipants.userId}))`,
      refused: sql<boolean>`exists (select 1 from ${leadPublicationRefusals} where ${leadPublicationRefusals.intentId} = ${leadTurnIntents.id})`,
    })
    .from(leadTurnIntents)
    .innerJoin(
      workspaces,
      and(eq(workspaces.id, leadTurnIntents.workspaceId), isNull(workspaces.deletedAt))
    )
    .innerJoin(
      workspaceMemberships,
      and(
        eq(workspaceMemberships.workspaceId, workspaces.id),
        eq(workspaceMemberships.userId, principal.userId)
      )
    )
    .innerJoin(
      channels,
      and(
        eq(channels.id, leadTurnIntents.channelId),
        eq(channels.workspaceId, workspaces.id),
        eq(channels.kind, 'direct_agent'),
        eq(channels.lifecycleState, 'active'),
        isNull(channels.taskId),
        isNull(channels.projectId)
      )
    )
    .innerJoin(
      agents,
      and(
        eq(agents.id, channels.agentId),
        eq(agents.workspaceId, workspaces.id),
        takesDirectTurns()
      )
    )
    .innerJoin(
      messages,
      and(
        eq(messages.id, leadTurnIntents.messageId),
        eq(messages.workspaceId, workspaces.id),
        eq(messages.channelId, channels.id),
        eq(messages.senderUserId, leadTurnIntents.actorUserId),
        isNull(messages.deletedAt),
        isNull(messages.replyToMessageId),
        isNull(messages.threadRootMessageId)
      )
    )
    .leftJoin(leadTurnRuntime, eq(leadTurnRuntime.intentId, leadTurnIntents.id))
    .where(and(eq(leadTurnIntents.id, intentId), eq(leadTurnIntents.workspaceId, workspaceId)))
  if (!row) return undefined
  const { agent, intent } = row
  const runtime = row.runtime ?? undefined
  if (purpose !== 'read') {
    // Only the turn's own actor, with the workspace's `runtime.invoke` and every audience member
    // still in the workspace, as `lockAuthority` asks.
    if (intent.actorUserId !== principal.userId || row.outsiders) return undefined
    if (purpose === 'effect' && intent.rollbackFencedAt) return undefined
    const { allowed } = await authorizeWorkspaceAction(
      { permission: 'runtime.invoke', principal, workspaceId },
      { findMembership: async () => ({ role: row.role }) }
    )
    if (!allowed) return undefined
  }
  const audience = row.participants.toSorted()
  if (!audience.includes(`user:${principal.userId}`) || !audience.includes(`agent:${agent.id}`))
    return undefined
  try {
    assertPinned(
      intent,
      {
        actorUserId: principal.userId,
        agentId: agent.id,
        controlPlaneAgentId: agent.controlPlaneAgentId,
        profileId: agent.profileId,
        profileVersion: agent.profileVersion,
        profileRevision: agent.profileRevision,
        channelVersion: row.channelVersion,
        channelVisibility: row.channelVisibility,
        audience,
      },
      false,
      purpose !== 'effect' && wasDispatched(runtime) ? 'admitted' : 'current'
    )
  } catch {
    return undefined
  }
  return {
    controlPlaneWorkspaceId: row.controlPlaneWorkspaceId,
    intent,
    refused: row.refused,
    runtime,
  }
}

/**
 * The `read` proof of `withHistoricalLeadTurn` for an active group, in two statements: a turn on a
 * top-level message, in a group outside any project. An open group polls its running turn, and the
 * full proof costs fifteen statements each time. The first statement reads the turn with the
 * reader's workspace membership and participant row; the second reads the reader's audience grant and
 * join point (`groupHistoryAccessByUser`, which every group read uses) after it, so access taken
 * away in between still refuses.
 *
 * Like `readDirectLeadTurnAtOnce` it only ever says yes, and only where the full proof would.
 */
async function readGroupLeadTurnAtOnce(
  database: Database,
  workspaceId: string,
  intentId: string,
  principal: UserPrincipalRef
) {
  const [row] = await database
    .select({
      intent: leadTurnIntentColumns,
      runtime: leadTurnRuntime,
      controlPlaneWorkspaceId: workspaces.controlPlaneWorkspaceId,
      sequence: messages.sequence,
      refused: sql<boolean>`exists (select 1 from ${leadPublicationRefusals} where ${leadPublicationRefusals.intentId} = ${leadTurnIntents.id})`,
    })
    .from(leadTurnIntents)
    .innerJoin(
      workspaces,
      and(eq(workspaces.id, leadTurnIntents.workspaceId), isNull(workspaces.deletedAt))
    )
    .innerJoin(
      workspaceMemberships,
      and(
        eq(workspaceMemberships.workspaceId, workspaces.id),
        eq(workspaceMemberships.userId, principal.userId)
      )
    )
    .innerJoin(
      channels,
      and(
        eq(channels.id, leadTurnIntents.channelId),
        eq(channels.workspaceId, workspaces.id),
        eq(channels.kind, 'group'),
        eq(channels.lifecycleState, 'active'),
        isNull(channels.taskId),
        isNull(channels.projectId)
      )
    )
    .innerJoin(
      channelParticipants,
      and(
        eq(channelParticipants.workspaceId, workspaces.id),
        eq(channelParticipants.channelId, channels.id),
        eq(channelParticipants.principalKind, 'user'),
        eq(channelParticipants.userId, principal.userId)
      )
    )
    .innerJoin(
      messages,
      and(
        eq(messages.id, leadTurnIntents.messageId),
        eq(messages.workspaceId, workspaces.id),
        eq(messages.channelId, channels.id),
        eq(messages.senderUserId, leadTurnIntents.actorUserId),
        isNull(messages.deletedAt),
        isNull(messages.replyToMessageId),
        isNull(messages.threadRootMessageId)
      )
    )
    .leftJoin(leadTurnRuntime, eq(leadTurnRuntime.intentId, leadTurnIntents.id))
    .where(and(eq(leadTurnIntents.id, intentId), eq(leadTurnIntents.workspaceId, workspaceId)))
    .limit(1)
  if (!row) return undefined
  const history = (
    await groupHistoryAccessByUser(database, principal.userId, liveLeadClock(), workspaceId)
  ).get(row.intent.channelId)
  if (!history || !(history.includesEarlierHistory || row.sequence >= history.joinedSequence))
    return undefined
  return {
    controlPlaneWorkspaceId: row.controlPlaneWorkspaceId,
    intent: row.intent,
    refused: row.refused,
    runtime: row.runtime ?? undefined,
  }
}

/** A polled turn without the full proof, where its conversation allows it: direct, or a group read. */
export async function readLeadTurnAtOnce(
  database: Database,
  workspaceId: string,
  intentId: string,
  principal: UserPrincipalRef,
  purpose: 'cancel' | 'effect' | 'read' = 'read'
) {
  const direct = await readDirectLeadTurnAtOnce(database, workspaceId, intentId, principal, purpose)
  if (direct || purpose !== 'read') return direct
  return readGroupLeadTurnAtOnce(database, workspaceId, intentId, principal)
}

/**
 * The `bind` proof of `withHistoricalLeadTurn` for a dispatched turn, as the condition of the one
 * statement that records what its machine observed: true only where `readDirectLeadTurnAtOnce`
 * answers `read` for a dispatched turn, which in a direct conversation is all that `bind` asks.
 * Keep the three in step.
 */
export function directDispatchedTurnProof(
  database: Database,
  workspaceId: string,
  intentId: string,
  principal: UserPrincipalRef
) {
  const participant = sql`case when ${channelParticipants.principalKind} = 'user' then 'user:' || ${channelParticipants.userId} else 'agent:' || ${channelParticipants.agentId} end`
  // The intent keeps its audience in code unit order, as `lockAuthority` sorts it.
  const audience = sql`(select coalesce(jsonb_agg(${participant} order by (${participant}) collate "C"), '[]'::jsonb) from ${channelParticipants} where ${channelParticipants.workspaceId} = ${channels.workspaceId} and ${channelParticipants.channelId} = ${channels.id})`
  return exists(
    database
      .select({ one: sql`1` })
      .from(leadTurnIntents)
      .innerJoin(
        workspaces,
        and(eq(workspaces.id, leadTurnIntents.workspaceId), isNull(workspaces.deletedAt))
      )
      .innerJoin(
        workspaceMemberships,
        and(
          eq(workspaceMemberships.workspaceId, workspaces.id),
          eq(workspaceMemberships.userId, principal.userId)
        )
      )
      .innerJoin(
        channels,
        and(
          eq(channels.id, leadTurnIntents.channelId),
          eq(channels.workspaceId, workspaces.id),
          eq(channels.kind, 'direct_agent'),
          eq(channels.lifecycleState, 'active'),
          isNull(channels.taskId),
          isNull(channels.projectId),
          eq(channels.version, leadTurnIntents.channelVersion),
          sql`${channels.visibility}::text = ${leadTurnIntents.channelVisibility}`
        )
      )
      .innerJoin(
        agents,
        and(
          eq(agents.id, channels.agentId),
          eq(agents.id, leadTurnIntents.agentId),
          eq(agents.controlPlaneAgentId, leadTurnIntents.controlPlaneAgentId),
          eq(agents.workspaceId, workspaces.id),
          takesDirectTurns()
        )
      )
      .innerJoin(
        messages,
        and(
          eq(messages.id, leadTurnIntents.messageId),
          eq(messages.workspaceId, workspaces.id),
          eq(messages.channelId, channels.id),
          eq(messages.senderUserId, leadTurnIntents.actorUserId),
          isNull(messages.deletedAt),
          isNull(messages.replyToMessageId),
          isNull(messages.threadRootMessageId)
        )
      )
      .where(
        and(
          eq(leadTurnIntents.id, intentId),
          eq(leadTurnIntents.workspaceId, workspaceId),
          sql`${leadTurnIntents.audience} = ${audience}`,
          sql`${leadTurnIntents.audience} @> jsonb_build_array(${`user:${principal.userId}`}::text, 'agent:' || ${agents.id})`
        )
      )
  )
}

/**
 * The `bind` proof of `withHistoricalLeadTurn` for a dispatched turn in an active group, as the
 * condition of the one statement that records what its machine observed. In a group `bind` asks what
 * an effect does (`lockAuthority` with every audience member still in the workspace), of the turn's
 * own actor: their admission in force, the one effective lead (or the other Agent they asked) the turn
 * is pinned to, and the version, visibility and audience it was admitted with. One statement sees one instant of the database, so a
 * revocation orders before or after it.
 *
 * It only ever says yes, and only where the full proof would: a group in a project, a turn on a
 * reply, or a second lead enlisted there, effective or not, is for the full proof.
 */
export function groupDispatchedTurnProof(
  database: Database,
  workspaceId: string,
  intentId: string,
  principal: UserPrincipalRef,
  now: string = liveLeadClock()
) {
  const participant = sql`case when ${channelParticipants.principalKind} = 'user' then 'user:' || ${channelParticipants.userId} else 'agent:' || ${channelParticipants.agentId} end`
  const inGroup = sql`${channelParticipants.workspaceId} = ${channels.workspaceId} and ${channelParticipants.channelId} = ${channels.id}`
  const audience = sql`(select coalesce(jsonb_agg(${participant} order by (${participant}) collate "C"), '[]'::jsonb) from ${channelParticipants} where ${inGroup})`
  const admitted = sql`${groupAdmissions.workspaceId} = ${channels.workspaceId} and ${groupAdmissions.channelId} = ${channels.id}`
  return exists(
    database
      .select({ one: sql`1` })
      .from(leadTurnIntents)
      .innerJoin(
        workspaces,
        and(eq(workspaces.id, leadTurnIntents.workspaceId), isNull(workspaces.deletedAt))
      )
      .innerJoin(
        workspaceMemberships,
        and(
          eq(workspaceMemberships.workspaceId, workspaces.id),
          eq(workspaceMemberships.userId, principal.userId)
        )
      )
      .innerJoin(
        channels,
        and(
          eq(channels.id, leadTurnIntents.channelId),
          eq(channels.workspaceId, workspaces.id),
          eq(channels.kind, 'group'),
          eq(channels.lifecycleState, 'active'),
          isNull(channels.agentId),
          isNull(channels.taskId),
          isNull(channels.projectId),
          eq(channels.version, leadTurnIntents.channelVersion),
          sql`${channels.visibility}::text = ${leadTurnIntents.channelVisibility}`
        )
      )
      .innerJoin(
        agents,
        and(
          eq(agents.id, leadTurnIntents.agentId),
          eq(agents.controlPlaneAgentId, leadTurnIntents.controlPlaneAgentId),
          or(
            eq(agents.isWorkspaceLead, true),
            // Another Agent the person asked, with a prompt of its own (`askedAgentOf`).
            and(
              isNotNull(leadTurnIntents.promptMessageId),
              eq(agents.workspaceId, workspaces.id),
              runsOnDevice
            )
          ),
          eq(agents.lifecycleState, 'active'),
          isNull(agents.projectId)
        )
      )
      .innerJoin(
        messages,
        and(
          eq(messages.id, leadTurnIntents.messageId),
          eq(messages.workspaceId, workspaces.id),
          eq(messages.channelId, channels.id),
          eq(messages.senderUserId, leadTurnIntents.actorUserId),
          isNull(messages.deletedAt),
          isNull(messages.replyToMessageId),
          isNull(messages.threadRootMessageId)
        )
      )
      .where(
        and(
          eq(leadTurnIntents.id, intentId),
          eq(leadTurnIntents.workspaceId, workspaceId),
          eq(leadTurnIntents.actorUserId, principal.userId),
          sql`${leadTurnIntents.audience} = ${audience}`,
          sql`${leadTurnIntents.audience} @> jsonb_build_array(${`user:${principal.userId}`}::text, 'agent:' || ${agents.id})`,
          sql`not exists (select 1 from ${channelParticipants} where ${inGroup} and ${channelParticipants.userId} is not null and not exists (select 1 from ${workspaceMemberships} audience_member where audience_member.workspace_id = ${channels.workspaceId} and audience_member.user_id = ${channelParticipants.userId}))`,
          sql`exists (select 1 from ${groupAdmissions} where ${admitted} and ${groupAdmissions.userId} = ${principal.userId} and ${admissionInForceCondition('user', now)})`,
          sql`exists (select 1 from ${groupAdmissions} where ${admitted} and ${groupAdmissions.agentId} = ${agents.id} and ${admissionInForceCondition('agent', now)})`,
          sql`(not ${agents.isWorkspaceLead} or ${agents.workspaceId} = ${workspaces.id} or not exists (select 1 from ${groupAdmissions} where ${admitted} and ${groupAdmissions.agentId} <> ${agents.id} and exists (select 1 from ${agents} other_lead where other_lead.id = ${groupAdmissions.agentId} and other_lead.is_workspace_lead)))`
        )
      )
  )
}

/** Reload recovery uses canonical topic identity and current participant authority, never browser session state. */
export async function getLatestLeadTurnForChannel(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef
) {
  const [latest] = await recentLeadTurnsForChannel(
    database,
    workspaceId,
    channelId,
    principal,
    1,
    false
  )
  return latest ?? null
}

/**
 * Whether a channel is the reader's own active direct conversation with an Agent that takes no turns
 * on a machine (one that lives with a provider, say), so that conversation has none to list. Anything
 * else (an outsider, a hidden project's topic, a task or group channel) is refused as before.
 */
async function isOwnDirectConversationWithoutLead(
  tx: AgentHqTransaction,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef
): Promise<boolean> {
  const [row] = await tx
    .select({ projectId: channels.projectId, takesTurns: runsTurns })
    .from(channels)
    .innerJoin(
      workspaces,
      and(eq(workspaces.id, channels.workspaceId), isNull(workspaces.deletedAt))
    )
    .innerJoin(
      workspaceMemberships,
      and(
        eq(workspaceMemberships.workspaceId, channels.workspaceId),
        eq(workspaceMemberships.userId, principal.userId)
      )
    )
    .innerJoin(
      channelParticipants,
      and(
        eq(channelParticipants.workspaceId, channels.workspaceId),
        eq(channelParticipants.channelId, channels.id),
        eq(channelParticipants.principalKind, 'user'),
        eq(channelParticipants.userId, principal.userId)
      )
    )
    .innerJoin(agents, eq(agents.id, channels.agentId))
    .where(
      and(
        eq(channels.id, channelId),
        eq(channels.workspaceId, workspaceId),
        eq(channels.kind, 'direct_agent'),
        eq(channels.lifecycleState, 'active'),
        isNull(channels.taskId)
      )
    )
  if (!row || row.takesTurns) return false
  if (!row.projectId) return true
  const scope = await resolveProjectAccessScope(tx, workspaceId, principal.userId)
  return !!scope && canReadProject(scope, row.projectId)
}

/** The most recent lead turns in a channel the member can read, newest first. */
export async function listRecentLeadTurnsForChannel(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  limit: number
) {
  return recentLeadTurnsForChannel(database, workspaceId, channelId, principal, limit, true)
}

type RecentLeadTurnReceipt = ReturnType<typeof receipt>

/** A conversation's latest lead turn for one reader; no `turn` where it has none. */
export type LatestLeadTurn = Readonly<{
  channelId: string
  turn: Readonly<{
    intentId: string
    /** As the turn's status has it: `blocked` until the turn is prepared. */
    state: string
  }> | null
}>

/**
 * `withRecentLeadTurnsForChannel` for one or many conversations, in one statement: the ones that are
 * the reader's own active direct conversations, their turns top-level prompts. One statement sees
 * one instant of the database, so it needs none of the full proof's locks. (A conversation filed in
 * a project takes one more read, of the projects the reader may see.)
 *
 * It only ever says yes, and only where the full proof would: a conversation it leaves out (a group,
 * an archived one, a reply, or any condition not met by any listed turn) is for the caller to prove
 * in full, which decides and refuses as before. Keep the two in step.
 */
export async function recentDirectLeadTurnsAtOnce(
  database: Database,
  workspaceId: string,
  channelIds: readonly string[],
  principal: UserPrincipalRef,
  limit: number,
  allowOwnDirectWithoutLead: boolean,
  /** What the reader may see, when the caller read it in the same transaction. */
  known?: ProjectAccessScope,
  /** Also the latest turn that reached a machine, which may be older than the listed ones. */
  withDispatched = false
) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RECENT_LEAD_TURNS)
    throw new Error('LEAD_TURN_LIMIT_INVALID')
  const recent = alias(leadTurnIntents, 'recent_lead_turn')
  const recentMessage = alias(messages, 'recent_lead_turn_message')
  const recentIds = database
    .select({ id: recent.id })
    .from(recent)
    .innerJoin(recentMessage, eq(recentMessage.id, recent.messageId))
    .where(
      and(
        eq(recent.workspaceId, workspaceId),
        eq(recent.channelId, channels.id),
        isNull(recentMessage.deletedAt)
      )
    )
    .orderBy(desc(recentMessage.sequence))
    .limit(limit)
  const reached = alias(leadTurnIntents, 'reached_lead_turn')
  const reachedMessage = alias(messages, 'reached_lead_turn_message')
  const reachedRuntime = alias(leadTurnRuntime, 'reached_lead_turn_runtime')
  const reachedIds = database
    .select({ id: reached.id })
    .from(reached)
    .innerJoin(reachedMessage, eq(reachedMessage.id, reached.messageId))
    .innerJoin(reachedRuntime, eq(reachedRuntime.intentId, reached.id))
    .where(
      and(
        eq(reached.workspaceId, workspaceId),
        eq(reached.channelId, channels.id),
        isNull(reachedMessage.deletedAt),
        isNotNull(reachedRuntime.dispatchId)
      )
    )
    .orderBy(desc(reachedMessage.sequence))
    .limit(1)
  const listedIds = withDispatched
    ? sql`array(${recentIds}) || array(${reachedIds})`
    : sql`array(${recentIds})`
  const rows = channelIds.length
    ? await database
        .select({
          agent: agents,
          takesTurns: runsTurns,
          channelId: channels.id,
          channelVersion: channels.version,
          channelVisibility: channels.visibility,
          controlPlaneWorkspaceId: workspaces.controlPlaneWorkspaceId,
          intent: leadTurnIntentColumns,
          participants: sql<
            readonly string[]
          >`(select coalesce(jsonb_agg(case when ${channelParticipants.principalKind} = 'user' then 'user:' || ${channelParticipants.userId} else 'agent:' || ${channelParticipants.agentId} end), '[]'::jsonb) from ${channelParticipants} where ${channelParticipants.workspaceId} = ${channels.workspaceId} and ${channelParticipants.channelId} = ${channels.id})`,
          projectId: channels.projectId,
          refused: sql<boolean>`exists (select 1 from ${leadPublicationRefusals} where ${leadPublicationRefusals.intentId} = ${leadTurnIntents.id})`,
          runtime: leadTurnRuntime,
          sequence: messages.sequence,
        })
        .from(channels)
        .innerJoin(
          workspaces,
          and(eq(workspaces.id, channels.workspaceId), isNull(workspaces.deletedAt))
        )
        .innerJoin(
          workspaceMemberships,
          and(
            eq(workspaceMemberships.workspaceId, workspaces.id),
            eq(workspaceMemberships.userId, principal.userId)
          )
        )
        .innerJoin(
          agents,
          and(eq(agents.id, channels.agentId), eq(agents.workspaceId, workspaces.id))
        )
        .leftJoin(leadTurnIntents, sql`${leadTurnIntents.id} = any(${listedIds})`)
        .leftJoin(
          messages,
          and(
            eq(messages.id, leadTurnIntents.messageId),
            eq(messages.workspaceId, channels.workspaceId),
            eq(messages.channelId, channels.id),
            eq(messages.senderUserId, leadTurnIntents.actorUserId),
            isNull(messages.deletedAt),
            isNull(messages.replyToMessageId),
            isNull(messages.threadRootMessageId)
          )
        )
        .leftJoin(leadTurnRuntime, eq(leadTurnRuntime.intentId, leadTurnIntents.id))
        .where(
          and(
            eq(channels.workspaceId, workspaceId),
            inArray(channels.id, [...channelIds]),
            eq(channels.kind, 'direct_agent'),
            eq(channels.lifecycleState, 'active'),
            isNull(channels.taskId)
          )
        )
    : []
  const scope =
    known ??
    (rows.some((row) => row.projectId)
      ? await resolveProjectAccessScope(database, workspaceId, principal.userId)
      : null)
  const proven = new Map<
    string,
    {
      controlPlaneWorkspaceId: string
      turns: {
        intent: Intent
        refused: boolean
        runtime: LockedRuntimeRow | undefined
        sequence: number
      }[]
    }
  >()
  const left = new Set<string>()
  const unproven = new Set<string>()
  for (const { agent, channelId, intent, projectId, sequence, takesTurns, ...row } of rows) {
    if (left.has(channelId)) continue
    const audience = row.participants.toSorted()
    const runtime = row.runtime ?? undefined
    const readable = () => {
      if (!audience.includes(`user:${principal.userId}`)) return false
      if (projectId && !(scope && canReadProject(scope, projectId))) return false
      // The reader's own chat with an Agent that takes no turns lists none.
      if (!takesTurns) return allowOwnDirectWithoutLead
      if (
        agent.lifecycleState !== 'active' ||
        agent.projectId ||
        !audience.includes(`agent:${agent.id}`)
      )
        return false
      if (!intent) return true
      if (sequence === null) return false
      try {
        assertPinned(
          intent,
          {
            actorUserId: principal.userId,
            agentId: agent.id,
            controlPlaneAgentId: agent.controlPlaneAgentId,
            profileId: agent.profileId,
            profileVersion: agent.profileVersion,
            profileRevision: agent.profileRevision,
            channelVersion: row.channelVersion,
            channelVisibility: row.channelVisibility,
            audience,
          },
          false,
          wasDispatched(runtime) ? 'admitted' : 'current'
        )
        return true
      } catch {
        return false
      }
    }
    if (!readable()) {
      // Told apart from the turn it waits behind, which is proven on its own.
      if (withDispatched && intent && !wasDispatched(runtime)) {
        unproven.add(channelId)
        continue
      }
      // One refused turn refuses its conversation's list, as the full proof does.
      left.add(channelId)
      proven.delete(channelId)
      continue
    }
    const { controlPlaneWorkspaceId, refused } = row
    const entry = proven.get(channelId) ?? { controlPlaneWorkspaceId, turns: [] }
    proven.set(channelId, entry)
    if (intent && takesTurns) entry.turns.push({ intent, refused, runtime, sequence: sequence! })
  }
  // It waits behind nothing: an ended turn is not where its conversation is.
  for (const channelId of unproven)
    if (!proven.get(channelId)?.turns.some(({ runtime }) => isUnderWay(runtime)))
      proven.delete(channelId)
  for (const { turns } of proven.values()) turns.sort((one, two) => two.sequence - one.sequence)
  return proven
}

const UNDER_WAY = ['dispatch_pending', 'starting', 'running', 'awaiting_input', 'cancelling']
const isUnderWay = (runtime?: { dispatchId: string | null; state: string } | null) =>
  Boolean(runtime?.dispatchId && UNDER_WAY.includes(runtime.state))

/**
 * The turn a conversation is at, of its turns newest first: the newest, unless that is a message
 * not yet on its machine, waiting behind a turn still under way. Then it is the turn under way.
 */
function followedTurn<T extends { runtime?: { dispatchId: string | null; state: string } | null }>(
  turns: readonly T[]
): T | undefined {
  const [newest] = turns
  if (!newest || newest.runtime?.dispatchId) return newest
  return turns.find(({ runtime }) => isUnderWay(runtime)) ?? newest
}

/**
 * The turn each conversation is at (`followedTurn`), as the conversation's own list read has it, a
 * refused conversation left out. What one statement cannot prove is proven in full, one by one.
 */
async function latestLeadTurns(
  tx: AgentHqTransaction,
  workspaceId: string,
  channelIds: readonly string[],
  principal: UserPrincipalRef,
  scope: ProjectAccessScope
): Promise<Map<string, LatestLeadTurn>> {
  const ids = [...new Set(channelIds)]
  const found = new Map<string, LatestLeadTurn>()
  const direct = await recentDirectLeadTurnsAtOnce(
    tx,
    workspaceId,
    ids,
    principal,
    1,
    true,
    scope,
    true
  )
  for (const [channelId, { turns }] of direct) {
    const latest = followedTurn(turns)
    const turn = latest
      ? { intentId: latest.intent.id, state: latest.runtime?.state ?? 'blocked' }
      : null
    found.set(channelId, { channelId, turn })
  }
  for (const channelId of ids) {
    if (found.has(channelId)) continue
    try {
      // A savepoint: a conversation the reader may not read does not refuse the rest.
      const [latest] = await recentLeadTurnsForChannel(
        tx,
        workspaceId,
        channelId,
        principal,
        1,
        true
      )
      if (!latest) {
        found.set(channelId, { channelId, turn: null })
        continue
      }
      // The newest turn, and the newest that reached a machine: often the same one.
      const turns = await tx
        .select({ intentId: leadTurnIntents.id, runtime: leadTurnRuntime })
        .from(leadTurnIntents)
        .innerJoin(messages, eq(messages.id, leadTurnIntents.messageId))
        .leftJoin(leadTurnRuntime, eq(leadTurnRuntime.intentId, leadTurnIntents.id))
        .where(
          and(
            eq(leadTurnIntents.workspaceId, workspaceId),
            eq(leadTurnIntents.channelId, channelId),
            isNull(messages.deletedAt),
            or(eq(leadTurnIntents.id, latest.intentId), isNotNull(leadTurnRuntime.dispatchId))
          )
        )
        .orderBy(desc(messages.sequence))
        .limit(2)
      const followed = followedTurn(turns)
      const own = turns.find(({ intentId }) => intentId === latest.intentId)
      const readable =
        followed && followed !== own
          ? await tx
              .transaction((savepoint) =>
                proveHistoricalLeadTurnReads(savepoint, workspaceId, channelId, principal, [
                  followed.intentId,
                ])
              )
              .then((outcomes) => outcomes.get(followed.intentId)?.ok === true)
          : false
      const { intentId, runtime } = (readable ? followed : own) ?? {
        intentId: latest.intentId,
        runtime: null,
      }
      found.set(channelId, { channelId, turn: { intentId, state: runtime?.state ?? 'blocked' } })
    } catch {
      // Refused for this reader.
    }
  }
  return found
}

/** At most this many conversations' waiting lead turns are reported by one awaiting read. */
export const MAX_AWAITING_LEAD_TURNS = 20
/** At most this many conversations are followed by one read of an open Tasks view. */
export const MAX_FOLLOWED_LEAD_CHANNELS = 24

/**
 * The lead turns across a workspace that wait on the reader: in each active conversation, its
 * latest dispatched lead turn when that turn is `awaiting_input`. A later message still waiting for
 * its machine (often queued behind this very turn) does not hide it. One workspace-scoped query
 * finds the candidates, so a workspace where nothing waits costs one transaction of a few
 * statements whatever the number of conversations (Home's lead sweep used to read twenty
 * conversations one by one). The candidates then pass the same proof each conversation's own
 * list read makes, together where one statement can prove them (`latestLeadTurns`): a conversation
 * the reader may not read, or whose latest turn for this reader is another one, is left out rather
 * than refusing the rest. Most recently active conversations first.
 */
export function listAwaitingLeadTurnsForUser(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  limit = MAX_AWAITING_LEAD_TURNS
) {
  return listLatestLeadTurnsInStates(
    database,
    workspaceId,
    principal,
    sql`${leadTurnRuntime.state} = 'awaiting_input'`,
    limit
  )
}

/**
 * The conversations whose latest dispatched turn is running or waits on the reader, the same way: the turns
 * whose jobs are live, so the Tasks view can observe them (and Adea record each job as a Task)
 * without opening every conversation.
 */
export function listActiveLeadTurnsForUser(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  limit = MAX_AWAITING_LEAD_TURNS
) {
  return listLatestLeadTurnsInStates(
    database,
    workspaceId,
    principal,
    sql`${leadTurnRuntime.state} in ('running', 'awaiting_input')`,
    limit
  )
}

/**
 * Each active conversation's latest live lead turn, where it is dispatched and in `inStates`, and
 * the order a list takes them in. `inStates` is written as constants, not parameters: only then can
 * every plan of the statement use a partial index over the live states.
 */
function latestLeadTurnsInStates(
  database: Database,
  workspaceId: string,
  inStates: SQL,
  /** Which channels count, so another person's conversations never use up a list's limit. */
  accessible?: SQL
) {
  const newer = alias(leadTurnIntents, 'newer_lead_turn')
  const newerMessage = alias(messages, 'newer_lead_turn_message')
  const newerRuntime = alias(leadTurnRuntime, 'newer_lead_turn_runtime')
  // The live turns are found first and alone: `offset 0` keeps the planner from asking for a later
  // turn of every turn the workspace ever had before it knows which few are live. A cached plan,
  // which cannot see how large this workspace is, does exactly that without it.
  const live = database
    .select({
      channelId: leadTurnIntents.channelId,
      latestMessage: sql<number>`${channels.latestMessageSequence}`.as('latest_message'),
      dispatchId: leadTurnRuntime.dispatchId,
      intentId: sql<string>`${leadTurnIntents.id}`.as('intent_id'),
      messageId: leadTurnIntents.messageId,
      sequence: messages.sequence,
    })
    .from(leadTurnRuntime)
    .innerJoin(leadTurnIntents, eq(leadTurnIntents.id, leadTurnRuntime.intentId))
    .innerJoin(messages, eq(messages.id, leadTurnIntents.messageId))
    .innerJoin(
      channels,
      and(
        eq(channels.id, leadTurnIntents.channelId),
        eq(channels.workspaceId, workspaceId),
        eq(channels.lifecycleState, 'active')
      )
    )
    .where(
      sql`${and(
        eq(leadTurnIntents.workspaceId, workspaceId),
        accessible,
        inStates,
        isNotNull(leadTurnRuntime.dispatchId),
        isNull(messages.deletedAt)
      )} offset 0`
    )
    .as('live_turn')
  // A turn's prompt is in the turn's channel, so only the channel's messages after this turn are
  // read, then the turn of each: never every turn the conversation ever had.
  const later = database
    .select({ id: newerMessage.id })
    .from(newerMessage)
    .where(
      sql`${and(
        eq(newerMessage.channelId, live.channelId),
        gt(newerMessage.sequence, live.sequence),
        isNull(newerMessage.deletedAt)
      )} offset 0`
    )
    .as('later_message')
  const query = database
    .select({
      channelId: live.channelId,
      intentId: live.intentId,
      messageId: live.messageId,
      dispatchId: live.dispatchId,
    })
    .from(live)
    .where(
      // The conversation's latest dispatched turn: no later one in the same channel. A message still
      // waiting for its machine does not hide the turn it waits behind.
      notExists(
        database
          .select({ id: newer.id })
          .from(later)
          .innerJoin(newer, and(eq(newer.messageId, later.id), eq(newer.workspaceId, workspaceId)))
          .innerJoin(
            newerRuntime,
            and(eq(newerRuntime.intentId, newer.id), isNotNull(newerRuntime.dispatchId))
          )
      )
    )
  return { query, order: [desc(live.latestMessage), asc(live.channelId)] }
}

/**
 * What an open Tasks view polls, in one transaction: the active turns, and beside them the latest
 * turn of each conversation in `channelIds` (its In progress tasks'), a refused one left out.
 */
export function readFollowedLeadTurns(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  channelIds: readonly string[]
) {
  if (channelIds.length > MAX_FOLLOWED_LEAD_CHANNELS) throw new Error('LEAD_TURN_LIMIT_INVALID')
  return readLatestLeadTurnsInStates(
    database,
    workspaceId,
    principal,
    sql`${leadTurnRuntime.state} in ('running', 'awaiting_input')`,
    MAX_AWAITING_LEAD_TURNS,
    channelIds
  )
}

async function listLatestLeadTurnsInStates(
  ...input: [
    database: AgentHqDatabase,
    workspaceId: string,
    principal: UserPrincipalRef,
    inStates: SQL,
    limit: number,
  ]
) {
  const { leadTurns } = await readLatestLeadTurnsInStates(...input, [])
  return leadTurns.map(({ state: _state, ...turn }) => turn)
}

async function readLatestLeadTurnsInStates(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  inStates: SQL,
  limit: number,
  channelIds: readonly string[]
) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_AWAITING_LEAD_TURNS)
    throw new Error('LEAD_TURN_LIMIT_INVALID')
  // Open windows ask this all day and mostly nothing waits: one read then answers a member, and the
  // transaction below runs only when a conversation may be listed or the reader is no member.
  if (channelIds.length === 0) {
    const [quiet] = await database
      .select({
        waiting: exists(latestLeadTurnsInStates(database, workspaceId, inStates).query.limit(1)),
      })
      .from(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, workspaceId),
          eq(workspaceMemberships.userId, principal.userId)
        )
      )
    if (quiet?.waiting === false) return { leadTurns: [], latest: [] }
  }
  return database.transaction(async (tx) => {
    const scope = await resolveProjectAccessScope(tx, workspaceId, principal.userId)
    if (!scope) throw new Error('Lead turn unavailable')
    // Only the reader's own conversations count toward the limit; each is still proven below.
    const inForce = await groupChannelIdsInForce(
      tx,
      principal.userId,
      new Date().toISOString(),
      workspaceId
    )
    const accessible = accessibleChannelCondition(workspaceId, principal, scope, [...inForce])
    const live = latestLeadTurnsInStates(tx, workspaceId, inStates, accessible)
    const candidates = await live.query.orderBy(...live.order).limit(limit)
    const latest = await latestLeadTurns(
      tx,
      workspaceId,
      [...candidates.map((candidate) => candidate.channelId), ...channelIds],
      principal,
      scope
    )
    return {
      leadTurns: candidates.flatMap(({ dispatchId, ...candidate }) => {
        const turn = latest.get(candidate.channelId)?.turn
        // Left out: a conversation not the reader's to answer, or a later turn in it.
        return turn?.intentId === candidate.intentId
          ? [{ ...candidate, dispatchId: dispatchId!, state: turn.state }]
          : []
      }),
      latest: channelIds.flatMap((channelId) => latest.get(channelId) ?? []),
    }
  })
}

/**
 * The most recent lead turns in a channel the member can read, newest first, with `operation` run
 * in the same transaction once every listed turn has passed the set proof. A display read of the
 * whole list costs one transaction this way, where reading each turn on its own repeated the
 * channel lock and the proof once per turn and per read (adea Hyperdrive query budget).
 * `allowOwnDirectWithoutLead` is the threads list's empty answer for an own direct conversation
 * with a non-lead Agent; the latest-turn read keeps the refusal.
 */
export async function withRecentLeadTurnsForChannel<T>(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  limit: number,
  allowOwnDirectWithoutLead: boolean,
  operation: (tx: AgentHqTransaction, receipts: readonly RecentLeadTurnReceipt[]) => Promise<T>
): Promise<T> {
  return recentLeadTurnsForChannel(
    database,
    workspaceId,
    channelId,
    principal,
    limit,
    allowOwnDirectWithoutLead,
    operation
  )
}

async function recentLeadTurnsForChannel(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  limit: number,
  allowOwnDirectWithoutLead: boolean
): Promise<RecentLeadTurnReceipt[]>
async function recentLeadTurnsForChannel<T>(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  limit: number,
  allowOwnDirectWithoutLead: boolean,
  operation: (tx: AgentHqTransaction, receipts: readonly RecentLeadTurnReceipt[]) => Promise<T>
): Promise<T>
async function recentLeadTurnsForChannel<T>(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  limit: number,
  allowOwnDirectWithoutLead: boolean,
  operation?: (tx: AgentHqTransaction, receipts: readonly RecentLeadTurnReceipt[]) => Promise<T>
): Promise<T | RecentLeadTurnReceipt[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RECENT_LEAD_TURNS)
    throw new Error('LEAD_TURN_LIMIT_INVALID')
  const finish = (tx: AgentHqTransaction, receipts: RecentLeadTurnReceipt[]) =>
    operation ? operation(tx, receipts) : Promise.resolve(receipts)
  return database.transaction(async (tx) => {
    let access: Awaited<ReturnType<typeof lockHistoricalChannel>>
    try {
      access = await lockHistoricalChannel(tx, workspaceId, channelId, principal, 'read', null)
    } catch (error) {
      // The threads list answers an own direct conversation with a non-lead Agent as empty. The
      // latest-turn read keeps the refusal: it is asked for one turn, not a conversation's list.
      if (
        allowOwnDirectWithoutLead &&
        (await isOwnDirectConversationWithoutLead(tx, workspaceId, channelId, principal))
      )
        return finish(tx, [])
      throw error
    }
    // A group lists only turns whose trigger the reader may see, before the limit applies, so
    // hidden earlier turns neither fill the page nor refuse the list.
    const recent = await tx
      .select({ id: leadTurnIntents.id })
      .from(leadTurnIntents)
      .innerJoin(messages, eq(messages.id, leadTurnIntents.messageId))
      .where(
        and(
          eq(leadTurnIntents.workspaceId, workspaceId),
          eq(leadTurnIntents.channelId, channelId),
          isNull(messages.deletedAt),
          ...('groupHistory' in access ? [groupTriggerVisible(access.groupHistory)] : [])
        )
      )
      .orderBy(sql`${messages.sequence} desc`)
      .limit(limit)
    // One set proof under the channel lock already held, instead of a savepoint per turn that
    // locked the channel again. The first refused turn, in this order, still refuses the list.
    const outcomes = await proveHistoricalLeadTurnReads(
      tx,
      workspaceId,
      channelId,
      principal,
      recent.map(({ id }) => id),
      access
    )
    const receipts = recent.map(({ id }) => {
      const outcome = outcomes.get(id)!
      if (!outcome.ok) throw outcome.error
      return outcome.receipt
    })
    return finish(tx, receipts)
  })
}

export type HistoricalLeadTurnReadOutcome =
  | Readonly<{ ok: true; receipt: ReturnType<typeof receipt> }>
  | Readonly<{ error: Error; ok: false }>

/**
 * The set form of `withHistoricalLeadTurn(..., 'read', receipt)` for turns of one channel.
 *
 * Each turn passes the same checks in the same order, against reads made once for the whole set
 * under one channel lock: the intent exists in the workspace and belongs to the channel, its pins
 * match the locked authority (under the profile it was admitted with when a run was dispatched),
 * a group reader may see its trigger, the trigger is live and sent by the intent's actor, and the
 * trigger's reply and thread ancestry is visible. A refusal is the error the single read throws.
 * The channel lock is taken here unless the caller already holds it as `access`.
 */
export async function proveHistoricalLeadTurnReads(
  tx: AgentHqTransaction,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  intentIds: readonly string[],
  lockedAccess?: HistoricalAccess
): Promise<ReadonlyMap<string, HistoricalLeadTurnReadOutcome>> {
  const outcomes = new Map<string, HistoricalLeadTurnReadOutcome>()
  const ids = [...new Set(intentIds)]
  if (ids.length === 0) return outcomes
  const access =
    lockedAccess ??
    (await lockHistoricalChannel(tx, workspaceId, channelId, principal, 'read', null))
  if (access.channel.id !== channelId) throw new Error('Lead turn unavailable')
  const intents = new Map(
    (
      await tx
        .select(leadTurnIntentColumns)
        .from(leadTurnIntents)
        .where(and(eq(leadTurnIntents.workspaceId, workspaceId), inArray(leadTurnIntents.id, ids)))
    ).map((intent) => [intent.id, intent])
  )
  const scopedIds = [...intents.values()]
    .filter((intent) => intent.channelId === channelId)
    .map((intent) => intent.id)
  const dispatched = new Set(
    scopedIds.length
      ? (
          await tx
            .select({
              dispatchId: leadTurnRuntime.dispatchId,
              intentId: leadTurnRuntime.intentId,
              state: leadTurnRuntime.state,
            })
            .from(leadTurnRuntime)
            .where(inArray(leadTurnRuntime.intentId, scopedIds))
            .for('share')
        )
          .filter((row) => row.dispatchId !== null || row.state === 'dispatch_pending')
          .map((row) => row.intentId)
      : []
  )
  const messageIds = [...new Set(scopedIds.map((id) => intents.get(id)!.messageId))]
  const groupVisibleTriggers =
    'groupHistory' in access && messageIds.length
      ? new Set(
          (
            await tx
              .select({ id: messages.id })
              .from(messages)
              .where(
                and(
                  inArray(messages.id, messageIds),
                  eq(messages.channelId, access.channel.id),
                  isNull(messages.deletedAt),
                  groupTriggerVisible(access.groupHistory)
                )
              )
          ).map((row) => row.id)
        )
      : null
  const triggers = new Map(
    (messageIds.length
      ? await tx
          .select()
          .from(messages)
          .where(
            and(
              inArray(messages.id, messageIds),
              eq(messages.workspaceId, workspaceId),
              isNull(messages.deletedAt)
            )
          )
          .for('share')
      : []
    ).map((message) => [message.id, message])
  )
  const [workspace] = await tx
    .select({ id: workspaces.controlPlaneWorkspaceId })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
  // The ancestry gate is decided per message scope, as each single read decided it for its own.
  const byScope = new Map<string, (typeof messages.$inferSelect)[]>()
  for (const message of triggers.values()) {
    const scope = `${message.workspaceId}:${message.channelId}`
    byScope.set(scope, [...(byScope.get(scope) ?? []), message])
  }
  const ancestryVisible = new Set<string>()
  for (const rows of byScope.values())
    for (const row of await filterVisibleMessageRows(tx, rows)) ancestryVisible.add(row.id)

  for (const id of ids) {
    try {
      const intent = intents.get(id)
      if (!intent || intent.channelId !== channelId) throw new Error('Lead turn unavailable')
      assertHistoricalIntent(intent, access, dispatched.has(intent.id) ? 'admitted' : 'current')
      if (groupVisibleTriggers && !groupVisibleTriggers.has(intent.messageId))
        throw new Error('Lead turn unavailable')
      const message = triggers.get(intent.messageId)
      if (!message || message.senderUserId !== intent.actorUserId || !workspace)
        throw new Error('Lead turn unavailable')
      if (!ancestryVisible.has(message.id)) throw new Error('Lead turn unavailable')
      outcomes.set(id, { ok: true, receipt: receipt(intent) })
    } catch (error) {
      outcomes.set(id, { error: error as Error, ok: false })
    }
  }
  return outcomes
}

export const MAX_RECENT_LEAD_TURNS = 20
