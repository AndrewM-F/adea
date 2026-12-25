import { authorizeWorkspaceAction } from '@adea-ai/auth/authorization'
import type { SealedMessageBody, UserPrincipalRef } from '@adea-ai/types'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import { REQUESTED_FUNDING_SOURCES, type RequestedPayer } from './lead-model-selections'
import { and, eq } from 'drizzle-orm'
import { groupAddressRequests } from './schema/addressed-agent-turns'
import {
  admissionInForce,
  loadGroupAdmission,
  loadGroupSharingGrants,
} from './group-participation-store'
import { channels, messages, workspaceMemberships } from './schema'
import { lockWorkspaceMembership } from './workspaces'
import { inReadSnapshot } from './transactions'
import { readableChannelMessageIdsForUser, requireChannelAccess } from './conversations'
import { externalTurnDeliveries, type ExternalTurnDelivery } from './external-group-turns'
import { getGroupMessageForUser } from './group-channels'
import {
  AddressedTurnError,
  cancelAddressedTurn,
  claimAddressedTurn,
  dispatchAddressedTurn,
  dispatchExternalAddressedTurn,
  loadAddressedTurn,
  loadAddressedTurnReadWindow,
  type AddressedAgentTurn,
  type GroupTurnDispatchBarrier,
} from './group-turn-coordinator'

/**
 * Product surface over the durable addressed-turn coordinator (M15.02,
 * adea-ai/adea#1179). Every entry point first proves the caller can read the
 * group right now (a revoked, expired or never-admitted principal gets the
 * same `Channel unavailable` as an unknown group) and only then reaches the
 * coordinator, which re-proves the addresser, the trigger binding and the
 * Agent's enlistment inside its own transactions. Nothing here widens
 * authority: it persists, dispatches, cancels and replays through the
 * coordinator and nothing else.
 */

export type AddressedTurnState =
  | 'claimed'
  | 'dispatching'
  | 'responded'
  | 'superseded'
  | 'cancelled'
  /** The provider an external agent lives with refused the message; nothing further will run. */
  | 'failed'

/** The participant-visible projection of one retained turn. */
export type AddressedTurnView = Readonly<{
  id: string
  causalId: string
  channelId: string
  triggerMessageId: string
  agentId: string
  /** Workspace-qualified label bound to the Agent's verified home workspace. */
  addressedLabel: string
  /** Original human attribution. */
  addresserUserId: string
  dispatchRevision: number
  parentTurnId: string | null
  depth: number
  budget: Readonly<{ maxDepth: number; maxTurns: number }>
  state: AddressedTurnState
  /** True once a lead-turn intent was admitted for this claim, or its message is the provider's. */
  dispatched: boolean
  /** The lead-turn intent, shown only to the addresser who owns it. */
  leadTurnIntentId: string | null
  responseMessageId: string | null
  /** Present only for an agent that lives with a provider: what became of the message handed to it. */
  external?: ExternalTurnDelivery
  createdAt: string
  updatedAt: string
}>

export function addressedTurnView(
  turn: AddressedAgentTurn,
  reader: UserPrincipalRef,
  external?: ExternalTurnDelivery
): AddressedTurnView {
  const live = turn.state === 'claimed' || turn.state === 'dispatching'
  return Object.freeze({
    addressedLabel: turn.addressedLabel,
    addresserUserId: turn.addresserUserId,
    agentId: turn.agentId,
    budget: Object.freeze({ maxDepth: turn.maxDepth, maxTurns: turn.maxTurns }),
    causalId: turn.causalId,
    channelId: turn.channelId,
    createdAt: turn.createdAt.toISOString(),
    depth: turn.depth,
    dispatched: turn.intentId !== null || (external !== undefined && turn.state !== 'claimed'),
    ...(external ? { external: Object.freeze(external) } : {}),
    dispatchRevision: turn.dispatchRevision,
    id: turn.id,
    leadTurnIntentId: turn.addresserUserId === reader.userId ? turn.intentId : null,
    parentTurnId: turn.parentTurnId,
    responseMessageId: turn.responseMessageId,
    state: live && external?.delivery === 'failed' ? 'failed' : (turn.state as AddressedTurnState),
    triggerMessageId: turn.triggerMessageId,
    updatedAt: turn.updatedAt.toISOString(),
  })
}

/** One turn as its reader sees it, with its provider delivery when it has one. */
async function turnViewFor(
  database: AgentHqDatabase,
  turn: AddressedAgentTurn,
  reader: UserPrincipalRef
): Promise<AddressedTurnView> {
  return addressedTurnView(
    turn,
    reader,
    (await externalTurnDeliveries(database, [turn])).get(turn.id)
  )
}

type Options = Readonly<{ now?: string }>

function isCanonicalUuid(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
  )
}

function safeRequestOutcomes(value: unknown): typeof groupAddressRequests.$inferSelect.outcomes {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64)
    throw new Error('Message unavailable')
  const seen = new Set<string>()
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      throw new Error('Message unavailable')
    const item = entry as Record<string, unknown>
    if (!isCanonicalUuid(item.agentId) || seen.has(item.agentId))
      throw new Error('Message unavailable')
    seen.add(item.agentId)
    if (item.status === 'unavailable' && Object.keys(item).length === 2)
      return { agentId: item.agentId, status: 'unavailable' as const }
    const payer =
      item.requestedFundingSource === undefined
        ? undefined
        : REQUESTED_FUNDING_SOURCES.find((source) => source === item.requestedFundingSource)
    if (
      (item.status === 'pending' || item.status === 'not_lead' || item.status === 'admitted') &&
      isCanonicalUuid(item.turnId) &&
      (item.requestedFundingSource === undefined || payer !== undefined) &&
      Object.keys(item).length === (payer ? 4 : 3)
    )
      return {
        agentId: item.agentId,
        status: item.status,
        turnId: item.turnId,
        ...(payer ? { requestedFundingSource: payer } : {}),
      }
    throw new Error('Message unavailable')
  })
}

/** The payer the sender picked for this recipient's admission, or null when none was picked. */
function retainedRequestPayer(
  outcomes: typeof groupAddressRequests.$inferSelect.outcomes,
  agentId?: string
): RequestedPayer | null {
  for (const outcome of outcomes) {
    if (agentId !== undefined && outcome.agentId !== agentId) continue
    if ('requestedFundingSource' in outcome && outcome.requestedFundingSource)
      return { fundingSource: outcome.requestedFundingSource }
  }
  return null
}

/** Record only an observed admission outcome for the original sender's exact retained claim. */
async function recordGroupAddressDisposition(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  messageId: string,
  principal: UserPrincipalRef,
  turnId: string,
  disposition: 'not_lead' | 'admitted'
) {
  await database.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(groupAddressRequests)
      .where(
        and(
          eq(groupAddressRequests.workspaceId, workspaceId),
          eq(groupAddressRequests.channelId, channelId),
          eq(groupAddressRequests.messageId, messageId),
          eq(groupAddressRequests.actorUserId, principal.userId)
        )
      )
      .limit(1)
      .for('update')
    if (!row) return
    const outcomes = safeRequestOutcomes(row.outcomes).map((outcome) => {
      if (
        outcome.status === 'unavailable' ||
        outcome.turnId !== turnId ||
        outcome.status === 'admitted'
      )
        return outcome
      return { ...outcome, status: disposition }
    })
    await tx
      .update(groupAddressRequests)
      .set({ outcomes })
      .where(eq(groupAddressRequests.messageId, messageId))
  })
}

/** Only the original sender may recover their request; message readership is rechecked around the read. */
export async function readGroupAddressRequest(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  messageId: string,
  principal: UserPrincipalRef,
  options: Readonly<{ afterAuthorityLocks?: () => Promise<void>; clock?: () => string }> = {}
) {
  return database.transaction(
    async (snapshot) => {
      if (!(await lockWorkspaceMembership(snapshot, workspaceId, principal.userId, 'authorize')))
        throw new Error('Message unavailable')
      const [channel] = await snapshot
        .select({ id: channels.id })
        .from(channels)
        .where(and(eq(channels.workspaceId, workspaceId), eq(channels.id, channelId)))
        .limit(1)
        .for('update')
      if (!channel) throw new Error('Message unavailable')
      const admission = await loadGroupAdmission(
        snapshot,
        workspaceId,
        channelId,
        { kind: 'user', userId: principal.userId },
        { forUpdate: true }
      )
      await loadGroupSharingGrants(snapshot, workspaceId, channelId, { forUpdate: true })
      const now = () => options.clock?.() ?? new Date().toISOString()
      if (!admissionInForce(admission, channelId, now())) throw new Error('Message unavailable')
      await options.afterAuthorityLocks?.()
      const message = await getGroupMessageForUser(
        snapshot,
        workspaceId,
        channelId,
        messageId,
        principal,
        { now: now() }
      )
      if (message.deleted) throw new Error('Message unavailable')
      const [request] = await snapshot
        .select()
        .from(groupAddressRequests)
        .where(
          and(
            eq(groupAddressRequests.workspaceId, workspaceId),
            eq(groupAddressRequests.channelId, channelId),
            eq(groupAddressRequests.messageId, messageId),
            eq(groupAddressRequests.actorUserId, principal.userId)
          )
        )
        .limit(1)
      await getGroupMessageForUser(snapshot, workspaceId, channelId, messageId, principal, {
        now: now(),
      })
      if (!admissionInForce(admission, channelId, now())) throw new Error('Message unavailable')
      if (!request) return null
      const outcomes = safeRequestOutcomes(request.outcomes)
      const requestedPayer = retainedRequestPayer(outcomes)
      return {
        schemaVersion: 'group-address/v1' as const,
        // The payer is the request's, not a recipient's: the receipt names it once.
        outcomes: outcomes.map((outcome) =>
          outcome.status === 'unavailable'
            ? outcome
            : { agentId: outcome.agentId, status: outcome.status, turnId: outcome.turnId }
        ),
        ...(requestedPayer ? { requestedPayer } : {}),
      }
    },
    { isolationLevel: 'repeatable read' }
  )
}

/**
 * The group must be an active group the caller can read now; anything else is "unavailable". The gates
 * are the ones `getChannelForUser` applies (channel access, which includes membership). Only the channel's kind
 * and lifecycle decide, so the channel summary that read also builds is not loaded. Given a snapshot,
 * the check joins it rather than opening its own.
 */
async function requireReadableGroup(
  database: AgentHqDatabase | AgentHqTransaction,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef
): Promise<Readonly<{ kind: 'group'; lifecycleState: 'active' }>> {
  return inReadSnapshot(database, async (snapshot) => {
    // This proves membership too, with the same refusal: polled every few seconds, it reads it once.
    const channel = await requireChannelAccess(snapshot, workspaceId, channelId, principal)
    if (channel.kind !== 'group' || channel.lifecycleState !== 'active')
      throw new Error('Channel unavailable')
    return { kind: channel.kind, lifecycleState: channel.lifecycleState }
  })
}

/**
 * Who may ask an Agent in a group. Owners and admins hold `runtime.invoke` workspace-wide. A plain
 * member holds it only inside a group they are effectively admitted to: the turn then runs as that
 * member (their own machine, their own payer, see the relay routes), so the group admission is the
 * whole grant and nothing workspace-wide is added. A member whose admission is missing, revoked,
 * expired or not yet issued gets a typed refusal before any claim is written. The caller has already
 * proven they can read the group, so naming the reason discloses nothing.
 */
async function requireRuntimeInvoke(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  triggerMessageId: string,
  principal: UserPrincipalRef,
  now: string
): Promise<void> {
  const [membership] = await database
    .select({ role: workspaceMemberships.role })
    .from(workspaceMemberships)
    .where(
      and(
        eq(workspaceMemberships.workspaceId, workspaceId),
        eq(workspaceMemberships.userId, principal.userId)
      )
    )
    .limit(1)
  const authorization = await authorizeWorkspaceAction(
    { permission: 'runtime.invoke', principal, workspaceId },
    { findMembership: async () => membership ?? null }
  )
  if (authorization.allowed) return
  if (membership) {
    const admission = await loadGroupAdmission(database, workspaceId, channelId, {
      kind: 'user',
      userId: principal.userId,
    })
    if (admissionInForce(admission, channelId, now)) return
  }
  // Someone else's message still reads as unknown, never as a permission question, so the refusal
  // names the permission only to the trigger's own author.
  const [trigger] = await database
    .select({ senderUserId: messages.senderUserId })
    .from(messages)
    .where(
      and(
        eq(messages.id, triggerMessageId),
        eq(messages.workspaceId, workspaceId),
        eq(messages.channelId, channelId)
      )
    )
    .limit(1)
  if (!trigger || trigger.senderUserId !== principal.userId)
    throw new AddressedTurnError('turn_trigger_forged')
  throw new AddressedTurnError('turn_runtime_not_permitted')
}

export type AddressGroupTurnInput = Readonly<{
  triggerMessageId: string
  agentId: string
  dispatchRevision: number
  parentTurnId?: string | null
  /**
   * Who the addresser asked to pay for the lead turn this admits. Same meaning as on a direct lead
   * turn: stored on the intent, part of its retry identity, enforced at prepare and start.
   */
  requestedPayer?: RequestedPayer
  /** The message's prompt sealed again for this Agent; what lets an Agent that is not the lead run. */
  promptSealed?: SealedMessageBody
}>

export type AddressGroupTurnResult = Readonly<{
  /** True when this call created the durable claim; false for a converged duplicate. */
  created: boolean
  /**
   * `admitted`: a lead-turn intent is bound to the claim, or the claim is an external agent's and its
   * owner's desktop hands it over. `not_lead`: the claim is retained but the Agent is neither the
   * group's lead nor one that can run here with a prompt of its own, so nothing was dispatched.
   */
  dispatch: 'admitted' | 'not_lead'
  turn: AddressedTurnView
}>

/**
 * Persist the addressed turn (causal ID, recipient, revision, budget) and dispatch it. The addresser is
 * always the authenticated principal; callers cannot name another, supply a budget, or address on behalf
 * of an Agent. Duplicate submissions and reconnects converge on the retained claim.
 */
export async function addressGroupTurn(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  input: AddressGroupTurnInput,
  options: Options & Readonly<{ barrier?: GroupTurnDispatchBarrier }> = {}
): Promise<AddressGroupTurnResult> {
  await requireReadableGroup(database, workspaceId, channelId, principal)
  const [request] = await database
    .select({
      actorUserId: groupAddressRequests.actorUserId,
      outcomes: groupAddressRequests.outcomes,
    })
    .from(groupAddressRequests)
    .where(
      and(
        eq(groupAddressRequests.workspaceId, workspaceId),
        eq(groupAddressRequests.channelId, channelId),
        eq(groupAddressRequests.messageId, input.triggerMessageId)
      )
    )
    .limit(1)
  // Explicit requests belong to their sender. Workspace management authority
  // grants cancellation, not recovery or admission on another sender's behalf.
  if (request && request.actorUserId !== principal.userId)
    throw new AddressedTurnError('turn_trigger_forged')
  await requireRuntimeInvoke(
    database,
    workspaceId,
    channelId,
    input.triggerMessageId,
    principal,
    options.now ?? new Date().toISOString()
  )
  // The sender's "Who pays" travels with the retained request, so an admission retried after a
  // reload keeps it; a retry naming a different payer is the same conflict a direct lead turn reports.
  const retainedPayer = request
    ? retainedRequestPayer(safeRequestOutcomes(request.outcomes), input.agentId)
    : null
  if (
    retainedPayer &&
    input.requestedPayer &&
    input.requestedPayer.fundingSource !== retainedPayer.fundingSource
  )
    throw new Error('Lead turn model selection conflict')
  const requestedPayer = input.requestedPayer ?? retainedPayer ?? undefined
  if (
    input.dispatchRevision === 1 &&
    request?.outcomes.some(
      (entry) => entry.agentId === input.agentId && entry.status === 'unavailable'
    )
  )
    throw new AddressedTurnError('turn_agent_not_enlisted')
  const claimInput = {
    addressedBy: { kind: 'user', userId: principal.userId },
    agentId: input.agentId,
    channelId,
    dispatchRevision: input.dispatchRevision,
    parentTurnId: input.parentTurnId ?? null,
    triggerMessageId: input.triggerMessageId,
  } as const
  const coordinatorOptions = {
    ...(options.now === undefined ? null : { now: options.now }),
  }
  const claim = await claimAddressedTurn(
    database,
    workspaceId,
    principal,
    claimInput,
    coordinatorOptions
  )
  try {
    if (!(await dispatchExternalAddressedTurn(database, workspaceId, claim.turn)))
      await dispatchAddressedTurn(database, workspaceId, principal, claimInput, {
        ...coordinatorOptions,
        ...(options.barrier ? { barrier: options.barrier } : null),
        ...(requestedPayer ? { requestedPayer } : null),
        ...(input.promptSealed ? { promptSealed: input.promptSealed } : null),
      })
  } catch (error) {
    if (error instanceof AddressedTurnError && error.reason === 'turn_not_lead') {
      const retained = (await loadAddressedTurn(database, workspaceId, claim.turn.id)) ?? claim.turn
      await recordGroupAddressDisposition(
        database,
        workspaceId,
        channelId,
        input.triggerMessageId,
        principal,
        retained.id,
        'not_lead'
      )
      return {
        created: claim.status === 'claimed',
        dispatch: 'not_lead',
        turn: addressedTurnView(retained, principal),
      }
    }
    throw error
  }
  const retained = (await loadAddressedTurn(database, workspaceId, claim.turn.id)) ?? claim.turn
  await recordGroupAddressDisposition(
    database,
    workspaceId,
    channelId,
    input.triggerMessageId,
    principal,
    retained.id,
    'admitted'
  )
  return {
    created: claim.status === 'claimed',
    dispatch: 'admitted',
    turn: await turnViewFor(database, retained, principal),
  }
}

/** The read paths' deliberate "not visible to you" outcome (`Message unavailable`, `Channel unavailable`, …). */
function isUnavailableError(error: unknown): boolean {
  return error instanceof Error && /^[A-Za-z ]+ unavailable$/.test(error.message)
}

export const ADDRESSED_TURN_PAGE_LIMIT = 100
export const ADDRESSED_TURN_PAGE_MAX = 200
const ADDRESSED_TURN_READ_WINDOW = 100
const ADDRESSED_TURN_READ_SCAN_LIMIT = 1_000

class AddressedTurnHistoryScanExhaustedError extends Error {
  constructor() {
    super('Addressed turn history scan exhausted')
    this.name = 'AddressedTurnHistoryScanExhaustedError'
  }
}

export type AddressedTurnPage = Readonly<{
  turns: readonly AddressedTurnView[]
  /** Pass as `after` to continue in committed order; null at the end. */
  nextAfter: string | null
}>

/**
 * Reconnect and replay read: the channel's turns in committed order, for a reader who can read the group
 * now. A turn whose trigger message the reader's join point (or lack of a sharing grant) holds back is
 * omitted entirely, so the roster of turns is never a back channel to withheld history.
 */
export function listAddressedTurnsForUser(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  options: Options & Readonly<{ after?: string; limit?: number }> = {}
): Promise<AddressedTurnPage> {
  // One snapshot holds the group check, every window read and every settle, so a page is one view.
  return inReadSnapshot(database, (snapshot) =>
    readAddressedTurnPage(snapshot, workspaceId, channelId, principal, options)
  )
}

async function readAddressedTurnPage(
  database: AgentHqDatabase | AgentHqTransaction,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  options: Options & Readonly<{ after?: string; limit?: number }>
): Promise<AddressedTurnPage> {
  await requireReadableGroup(database, workspaceId, channelId, principal)
  const limit = Math.min(options.limit ?? ADDRESSED_TURN_PAGE_LIMIT, ADDRESSED_TURN_PAGE_MAX)
  if (!Number.isInteger(limit) || limit < 1) throw new AddressedTurnError('turn_cursor_invalid')
  const fence = options.now === undefined ? {} : { now: options.now }
  const readable = new Map<string, boolean>()
  // Settle every trigger of a window in one read snapshot. Each id passes the gates the single
  // message read applies; a refusal that is not about one message (the reader lost the workspace or
  // the group) hides every id, exactly as it failed every single read. Any other failure (a database
  // error, a lost connection) propagates: swallowing it would drop turns from the page while the
  // cursor moves past them, and a paging client would never see them again.
  const settle = async (messageIds: readonly string[]) => {
    const unknown = [...new Set(messageIds)].filter((id) => !readable.has(id))
    if (unknown.length === 0) return
    const allowed = await readableChannelMessageIdsForUser(
      database,
      workspaceId,
      channelId,
      principal,
      unknown,
      fence
    ).catch((error: unknown) => {
      if (isUnavailableError(error)) return new Set<string>()
      throw error
    })
    for (const id of unknown) readable.set(id, allowed.has(id))
  }
  const canRead = async (messageId: string) => {
    await settle([messageId])
    return readable.get(messageId) === true
  }

  let cursorId: string | null = null
  if (options.after !== undefined) {
    const cursor = await loadAddressedTurn(database, workspaceId, options.after)
    if (!cursor || cursor.channelId !== channelId || !(await canRead(cursor.triggerMessageId)))
      throw new AddressedTurnError('turn_cursor_invalid')
    cursorId = cursor.id
  }

  const visible: AddressedAgentTurn[] = []
  let scanned = 0
  let exhausted = false
  while (scanned < ADDRESSED_TURN_READ_SCAN_LIMIT) {
    const windowLimit = Math.min(
      ADDRESSED_TURN_READ_WINDOW,
      ADDRESSED_TURN_READ_SCAN_LIMIT - scanned
    )
    const window = await loadAddressedTurnReadWindow(
      database,
      workspaceId,
      channelId,
      cursorId,
      windowLimit
    )
    if (window.length === 0) {
      exhausted = true
      break
    }
    await settle(window.map((turn) => turn.triggerMessageId))
    for (const turn of window) {
      cursorId = turn.id
      scanned += 1
      if (readable.get(turn.triggerMessageId) === true) visible.push(turn)
      if (visible.length > limit) break
    }
    if (visible.length > limit) break
    if (window.length < windowLimit) {
      exhausted = true
      break
    }
  }

  if (visible.length <= limit && !exhausted) {
    // At the scan ceiling we cannot claim the page is final without proving that no more rows exist.
    // Probe one row only; if present, fail closed so a caller does not page past unreadable history.
    const moreRows = await loadAddressedTurnReadWindow(
      database,
      workspaceId,
      channelId,
      cursorId,
      1
    )
    if (moreRows.length > 0) throw new AddressedTurnHistoryScanExhaustedError()
  }

  const page = visible.slice(0, limit)
  const more = visible.length > limit
  const external = await externalTurnDeliveries(database, page)
  return {
    nextAfter: more ? (page.at(-1)?.id ?? null) : null,
    turns: page.map((turn) => addressedTurnView(turn, principal, external.get(turn.id))),
  }
}

export type CancelGroupTurnResult = Readonly<{
  runtimeCancelRequested: boolean
  turn: AddressedTurnView
}>

/** Cancel one turn of this group (addresser or workspace manager); the turn must belong to the channel. */
export async function cancelGroupTurn(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  turnId: string
): Promise<CancelGroupTurnResult> {
  await requireReadableGroup(database, workspaceId, channelId, principal)
  const turn = await loadAddressedTurn(database, workspaceId, turnId)
  if (!turn || turn.channelId !== channelId) throw new AddressedTurnError('turn_claim_unresolved')
  const outcome = await cancelAddressedTurn(database, workspaceId, principal, turnId)
  const retained = (await loadAddressedTurn(database, workspaceId, turnId)) ?? turn
  return {
    runtimeCancelRequested: outcome.runtimeCancelRequested,
    turn: await turnViewFor(database, retained, principal),
  }
}
