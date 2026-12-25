// What an Agent remembers about one person in a signed-in workspace (adea#440). Every read and write
// is scoped to the person (`owner_user_id`) and one Agent: nobody else reads a row, and no other
// Agent is given it. Adea stores each fact's text sealed and never opens it; the person's session
// seals and opens it.
import { isSealedText, type UserPrincipalRef } from '@adea-ai/types'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'

import type { AgentHqDatabase } from './connection'
import { requireChannelAccess } from './conversations/channels'
import { canReadProject, resolveTaskAccessScope, visibleTaskRowCondition } from './project-access'
import {
  agentMemory,
  agents,
  channelParticipants,
  channels,
  leadTurnIntents,
  tasks,
  workspaceMemberships,
} from './schema'
import type { SealedAgentMemoryText } from './schema/agent-memory'

export type { SealedAgentMemoryText } from './schema/agent-memory'

/** Proposals one person may have waiting for one Agent; a turn's extra proposals are refused. */
export const AGENT_MEMORY_PENDING_MAX = 20
/** Facts one Agent keeps about one person. */
export const AGENT_MEMORY_ACTIVE_MAX = 200

export type AgentMemorySource = Readonly<{
  kind: 'user' | 'conversation' | 'task'
  /** Whether the person can still open where it came from; otherwise nothing of it is shown. */
  available: boolean
  channelId?: string
  taskId?: string
  title?: string
}>

export type AgentMemoryRow = Readonly<{
  id: string
  status: 'pending' | 'active'
  revision: number
  textSealed: SealedAgentMemoryText
  createdAt: string
  updatedAt: string
  source: AgentMemorySource
}>

export type AgentMemoryView = Readonly<{
  memory: readonly AgentMemoryRow[]
  proposals: readonly AgentMemoryRow[]
}>

/** The row is missing, not this person's, or no longer at the revision they saw. */
export class AgentMemoryConflictError extends Error {
  override readonly name = 'AgentMemoryConflictError'
}
/** Too many facts or proposals are kept already. */
export class AgentMemoryLimitError extends Error {
  override readonly name = 'AgentMemoryLimitError'
}
/** The Agent or the turn is not one this person may file memory for. */
export class AgentMemoryUnavailableError extends Error {
  override readonly name = 'AgentMemoryUnavailableError'
}

type Scope = Readonly<{
  workspaceId: string
  agentId: string
  principal: UserPrincipalRef
}>

const SEAL_BASE64URL = /^[A-Za-z0-9_-]+$/
/** 2,000 characters of up to 4 bytes, its tag, in base64url. */
const SEAL_CIPHERTEXT_MAX = 11_000

/** A sealed fact text bound to `entryId`, or undefined for anything else. */
export function parseSealedAgentMemoryText(
  value: unknown,
  entryId: string
): SealedAgentMemoryText | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const seal = value as Record<string, unknown>
  if (Object.keys(seal).toSorted().join() !== 'ciphertext,ckv,field,messageId,nonce,workspaceId')
    return undefined
  if (
    typeof seal.workspaceId !== 'string' ||
    !/^[A-Za-z0-9._:-]{1,128}$/.test(seal.workspaceId) ||
    seal.messageId !== entryId ||
    seal.field !== 'agent-memory' ||
    !Number.isSafeInteger(seal.ckv) ||
    (seal.ckv as number) < 1 ||
    typeof seal.nonce !== 'string' ||
    seal.nonce.length !== 16 ||
    !SEAL_BASE64URL.test(seal.nonce) ||
    typeof seal.ciphertext !== 'string' ||
    seal.ciphertext.length > SEAL_CIPHERTEXT_MAX ||
    !SEAL_BASE64URL.test(seal.ciphertext)
  )
    return undefined
  return {
    workspaceId: seal.workspaceId,
    messageId: entryId,
    field: 'agent-memory',
    ckv: seal.ckv as number,
    nonce: seal.nonce,
    ciphertext: seal.ciphertext,
  }
}

/** The person is a member and the Agent is one of the workspace's own, not a draft or archived. */
async function requireAgentOfMember(database: AgentHqDatabase, scope: Scope) {
  const [row] = await database
    .select({ id: agents.id })
    .from(agents)
    .innerJoin(
      workspaceMemberships,
      and(
        eq(workspaceMemberships.workspaceId, agents.workspaceId),
        eq(workspaceMemberships.userId, scope.principal.userId)
      )
    )
    .where(
      and(
        eq(agents.id, scope.agentId),
        eq(agents.workspaceId, scope.workspaceId),
        eq(agents.lifecycleState, 'active')
      )
    )
    .limit(1)
  if (!row) throw new AgentMemoryUnavailableError('Agent unavailable')
}

const ownRows = (scope: Scope) =>
  and(
    eq(agentMemory.workspaceId, scope.workspaceId),
    eq(agentMemory.agentId, scope.agentId),
    eq(agentMemory.ownerUserId, scope.principal.userId)
  )

/**
 * Where each source chat stands for this person now: its title and Task while they can still open
 * it, and nothing at all once they cannot.
 */
async function sourcesOf(
  database: AgentHqDatabase,
  scope: Scope,
  channelIds: readonly string[]
): Promise<Map<string, AgentMemorySource>> {
  const sources = new Map<string, AgentMemorySource>()
  const ids = [...new Set(channelIds)]
  if (ids.length === 0) return sources
  const access = await resolveTaskAccessScope(database, scope.workspaceId, scope.principal.userId)
  const rows = access
    ? await database
        .select({
          id: channels.id,
          kind: channels.kind,
          lifecycleState: channels.lifecycleState,
          participantId: channelParticipants.id,
          projectId: channels.projectId,
          taskId: tasks.id,
          taskTitle: tasks.title,
          title: channels.title,
          visibility: channels.visibility,
        })
        .from(channels)
        .leftJoin(
          channelParticipants,
          and(
            eq(channelParticipants.workspaceId, channels.workspaceId),
            eq(channelParticipants.channelId, channels.id),
            eq(channelParticipants.principalKind, 'user'),
            eq(channelParticipants.userId, scope.principal.userId)
          )
        )
        .leftJoin(
          tasks,
          and(
            eq(tasks.id, channels.taskId),
            eq(tasks.workspaceId, channels.workspaceId),
            visibleTaskRowCondition(access)
          )
        )
        .where(and(eq(channels.workspaceId, scope.workspaceId), inArray(channels.id, ids)))
    : []
  const found = new Map(rows.map((row) => [row.id, row]))
  for (const channelId of ids) {
    const row = found.get(channelId)
    // The rule of `requireChannelAccess`, for all of them in one read; keep the two in step. Who may
    // read a group is its admission records' to say, so a group still asks there.
    const available =
      row !== undefined &&
      canReadProject(access!, row.projectId) &&
      (row.kind === 'group'
        ? await requireChannelAccess(database, scope.workspaceId, channelId, scope.principal).then(
            () => true,
            () => false
          )
        : row.lifecycleState === 'active' &&
          (row.visibility !== 'participants' || row.participantId !== null))
    sources.set(
      channelId,
      !available
        ? { kind: 'conversation', available: false }
        : row.taskTitle !== null
          ? {
              kind: 'task',
              available: true,
              channelId,
              // What a sealed title is bound to, so the reader can open it.
              ...(isSealedText(row.taskTitle) ? { taskId: row.taskId! } : {}),
              title: row.taskTitle,
            }
          : { kind: 'conversation', available: true, channelId, title: row.title }
    )
  }
  return sources
}

/** This person's facts and waiting proposals for one Agent, oldest first. */
export async function readAgentMemory(
  database: AgentHqDatabase,
  scope: Scope
): Promise<AgentMemoryView> {
  await requireAgentOfMember(database, scope)
  const rows = await database
    .select()
    .from(agentMemory)
    .where(and(ownRows(scope), inArray(agentMemory.status, ['pending', 'active'])))
    .orderBy(asc(agentMemory.createdAt), asc(agentMemory.id))
  const sources = await sourcesOf(
    database,
    scope,
    rows.flatMap((row) => (row.sourceChannelId ? [row.sourceChannelId] : []))
  )
  const view = (row: (typeof rows)[number]): AgentMemoryRow => ({
    id: row.id,
    status: row.status as 'pending' | 'active',
    revision: row.revision,
    textSealed: row.textSealed!,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    source:
      row.sourceKind === 'user'
        ? { kind: 'user', available: true }
        : row.sourceChannelId
          ? sources.get(row.sourceChannelId)!
          : { kind: 'conversation', available: false },
  })
  return {
    memory: rows.filter((row) => row.status === 'active').map(view),
    proposals: rows.filter((row) => row.status === 'pending').map(view),
  }
}

async function countOwn(
  database: AgentHqDatabase,
  scope: Scope,
  status: 'pending' | 'active'
): Promise<number> {
  const [row] = await database
    .select({ count: sql<number>`count(*)::int` })
    .from(agentMemory)
    .where(and(ownRows(scope), eq(agentMemory.status, status)))
  return row?.count ?? 0
}

/** A fact the person typed; the same key saves it once. */
export async function saveAgentMemory(
  database: AgentHqDatabase,
  scope: Scope,
  input: Readonly<{ id: string; textSealed: SealedAgentMemoryText; key: string }>
): Promise<AgentMemoryView> {
  await requireAgentOfMember(database, scope)
  if ((await countOwn(database, scope, 'active')) >= AGENT_MEMORY_ACTIVE_MAX)
    throw new AgentMemoryLimitError('Memory is full')
  await database
    .insert(agentMemory)
    .values({
      id: input.id,
      workspaceId: scope.workspaceId,
      agentId: scope.agentId,
      ownerUserId: scope.principal.userId,
      status: 'active',
      textSealed: input.textSealed,
      sourceKind: 'user',
      proposalKey: `manual:${input.key}`,
    })
    .onConflictDoNothing()
  return readAgentMemory(database, scope)
}

/**
 * Files what the Agent proposed in one of this person's turns, for their review. The turn must be
 * theirs, in this workspace, with this Agent. Each proposal files once, by its key, even after it
 * was rejected or forgotten; over the cap the rest are left out. Answers how many were filed.
 */
export async function proposeAgentMemory(
  database: AgentHqDatabase,
  scope: Scope,
  input: Readonly<{
    intentId: string
    proposals: readonly Readonly<{
      key: string
      id: string
      textSealed: SealedAgentMemoryText
    }>[]
  }>
): Promise<number> {
  await requireAgentOfMember(database, scope)
  const [intent] = await database
    .select({ channelId: leadTurnIntents.channelId })
    .from(leadTurnIntents)
    .where(
      and(
        eq(leadTurnIntents.id, input.intentId),
        eq(leadTurnIntents.workspaceId, scope.workspaceId),
        eq(leadTurnIntents.agentId, scope.agentId),
        eq(leadTurnIntents.actorUserId, scope.principal.userId)
      )
    )
    .limit(1)
  if (!intent) throw new AgentMemoryUnavailableError('Turn unavailable')
  return database.transaction(async (transaction) => {
    // One person's filings for one Agent take turns, so the cap holds under concurrent reads.
    await transaction.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`agent-memory:${scope.agentId}:${scope.principal.userId}`}))`
    )
    const [pending] = await transaction
      .select({ count: sql<number>`count(*)::int` })
      .from(agentMemory)
      .where(and(ownRows(scope), eq(agentMemory.status, 'pending')))
    let room = AGENT_MEMORY_PENDING_MAX - (pending?.count ?? 0)
    let filed = 0
    for (const proposal of input.proposals) {
      if (room <= 0) break
      const [row] = await transaction
        .insert(agentMemory)
        .values({
          id: proposal.id,
          workspaceId: scope.workspaceId,
          agentId: scope.agentId,
          ownerUserId: scope.principal.userId,
          status: 'pending',
          textSealed: proposal.textSealed,
          sourceKind: 'conversation',
          sourceChannelId: intent.channelId,
          proposalKey: `turn:${input.intentId}:${proposal.key}`,
        })
        .onConflictDoNothing()
        .returning({ id: agentMemory.id })
      if (row) {
        filed += 1
        room -= 1
      }
    }
    return filed
  })
}

/** Changes one of this person's rows at the revision they saw, or throws a conflict. */
async function changeOwn(
  database: AgentHqDatabase,
  scope: Scope,
  entryId: string,
  expectedRevision: number,
  from: readonly ('pending' | 'active')[],
  set: Partial<typeof agentMemory.$inferInsert>
) {
  const [row] = await database
    .update(agentMemory)
    .set({ ...set, revision: sql`${agentMemory.revision} + 1`, updatedAt: new Date() })
    .where(
      and(
        ownRows(scope),
        eq(agentMemory.id, entryId),
        eq(agentMemory.revision, expectedRevision),
        inArray(agentMemory.status, [...from])
      )
    )
    .returning({ id: agentMemory.id })
  if (!row) throw new AgentMemoryConflictError('Memory changed')
}

/**
 * The person's review of one proposal, at the revision they saw: accept saves exactly what they
 * reviewed (their edit when they made one), reject keeps no text. Anything stale changes nothing.
 */
export async function reviewAgentMemory(
  database: AgentHqDatabase,
  scope: Scope,
  entryId: string,
  review: Readonly<
    | { decision: 'accept'; expectedRevision: number; textSealed?: SealedAgentMemoryText }
    | { decision: 'reject'; expectedRevision: number }
  >
): Promise<AgentMemoryView> {
  await requireAgentOfMember(database, scope)
  if (review.decision === 'accept') {
    if ((await countOwn(database, scope, 'active')) >= AGENT_MEMORY_ACTIVE_MAX)
      throw new AgentMemoryLimitError('Memory is full')
    await changeOwn(database, scope, entryId, review.expectedRevision, ['pending'], {
      status: 'active',
      ...(review.textSealed ? { textSealed: review.textSealed } : {}),
    })
  } else
    await changeOwn(database, scope, entryId, review.expectedRevision, ['pending'], {
      status: 'rejected',
      textSealed: null,
    })
  return readAgentMemory(database, scope)
}

/** Edits one fact the Agent keeps, at the revision the person saw. */
export async function editAgentMemory(
  database: AgentHqDatabase,
  scope: Scope,
  entryId: string,
  input: Readonly<{ textSealed: SealedAgentMemoryText; expectedRevision: number }>
): Promise<AgentMemoryView> {
  await requireAgentOfMember(database, scope)
  await changeOwn(database, scope, entryId, input.expectedRevision, ['active', 'pending'], {
    textSealed: input.textSealed,
  })
  return readAgentMemory(database, scope)
}

/** Forgets one fact: its text is gone at once and no later turn is given it. */
export async function forgetAgentMemory(
  database: AgentHqDatabase,
  scope: Scope,
  entryId: string
): Promise<AgentMemoryView> {
  await requireAgentOfMember(database, scope)
  await database
    .update(agentMemory)
    .set({ status: 'forgotten', textSealed: null, updatedAt: new Date() })
    .where(
      and(
        ownRows(scope),
        eq(agentMemory.id, entryId),
        inArray(agentMemory.status, ['pending', 'active'])
      )
    )
  return readAgentMemory(database, scope)
}

/** Forgets every fact and proposal this Agent keeps about this person, and no other Agent's. */
export async function resetAgentMemory(
  database: AgentHqDatabase,
  scope: Scope
): Promise<AgentMemoryView> {
  await requireAgentOfMember(database, scope)
  await database
    .update(agentMemory)
    .set({ status: 'forgotten', textSealed: null, updatedAt: new Date() })
    .where(and(ownRows(scope), inArray(agentMemory.status, ['pending', 'active'])))
  return readAgentMemory(database, scope)
}
