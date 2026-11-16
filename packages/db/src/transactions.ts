import { eq, sql } from 'drizzle-orm'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import {
  assertCloudSafeEventPayload,
  type WorkspaceEventActorKind,
  type WorkspaceEventType,
  resolveWorkspaceEventContract,
} from './event-contract'
import type { JsonObject } from './schema'
import { workspaceEventDispatches, workspaceEventSequences, workspaceEvents } from './schema'

export function inTransaction<T>(
  database: AgentHqDatabase,
  operation: (transaction: AgentHqTransaction) => Promise<T>
): Promise<T> {
  return database.transaction(operation)
}

/**
 * A coherent snapshot for product reads whose authorization and result are
 * resolved in separate statements. Reuse caller-owned REPEATABLE READ or
 * SERIALIZABLE transactions as-is; reject weaker isolation rather than
 * silently changing caller transaction semantics. Root reads get an explicit
 * read-only REPEATABLE READ transaction so a revocation or concurrent write
 * cannot split authorization from the returned rows.
 */
export class ReadSnapshotIsolationError extends Error {
  constructor(isolationLevel: string) {
    super(
      `Coherent product reads require REPEATABLE READ or SERIALIZABLE isolation; received ${isolationLevel}`
    )
    this.name = 'ReadSnapshotIsolationError'
  }
}

/**
 * Transactions known to hold one snapshot for their whole life: those `inReadSnapshot` opened,
 * and caller-owned ones whose isolation it has already checked. A transaction's isolation level
 * cannot change once it has run a statement, so one check per transaction is enough, and a value
 * read inside it stays true until it ends.
 */
const snapshotTransactions = new WeakSet<object>()

/** Whether `database` is a transaction whose reads all see one snapshot. */
export function isReadSnapshot(database: AgentHqDatabase | AgentHqTransaction): boolean {
  return snapshotTransactions.has(database)
}

export function inReadSnapshot<T>(
  database: AgentHqDatabase | AgentHqTransaction,
  operation: (transaction: AgentHqTransaction) => Promise<T>
): Promise<T> {
  if ('rollback' in database) return reuseReadSnapshot(database, operation)
  return database.transaction(
    async (transaction) => {
      snapshotTransactions.add(transaction)
      // Product reads are short OLTP statements, and PostgreSQL's JIT compiler (on by default)
      // compiles any plan estimated above jit_above_cost. The channel aggregate of the read state
      // in a workspace with 1,500 channels crossed it and spent 110-125 ms compiling a 170 ms
      // query. The setting is sent ahead of the reader's first statement, unawaited, so it shares
      // that round trip; it ends with the transaction.
      // drizzle runs a statement when it is first awaited, so `.then` sends it now.
      const jitOff = transaction.execute(sql`set local jit = off`).then(() => undefined)
      const [, result] = await Promise.all([jitOff, operation(transaction)])
      return result
    },
    {
      accessMode: 'read only',
      isolationLevel: 'repeatable read',
    }
  )
}

async function reuseReadSnapshot<T>(
  transaction: AgentHqTransaction,
  operation: (transaction: AgentHqTransaction) => Promise<T>
): Promise<T> {
  if (snapshotTransactions.has(transaction)) return operation(transaction)
  const [row] = await transaction.execute<{ isolationLevel: string }>(sql`
    select current_setting('transaction_isolation') as "isolationLevel"
  `)
  const isolationLevel = row?.isolationLevel?.toLowerCase() ?? 'unknown'
  if (isolationLevel !== 'repeatable read' && isolationLevel !== 'serializable')
    throw new ReadSnapshotIsolationError(isolationLevel)
  snapshotTransactions.add(transaction)
  return operation(transaction)
}

export async function lockWorkspaceEventSequence(
  transaction: AgentHqTransaction,
  workspaceId: string
): Promise<void> {
  await transaction
    .insert(workspaceEventSequences)
    .values({ workspaceId, lastSequence: 0 })
    .onConflictDoNothing({ target: workspaceEventSequences.workspaceId })

  const [sequence] = await transaction
    .select({ workspaceId: workspaceEventSequences.workspaceId })
    .from(workspaceEventSequences)
    .where(eq(workspaceEventSequences.workspaceId, workspaceId))
    .for('update')

  if (!sequence) throw new Error('Workspace event sequence lock failed')
}

/** What a domain mutation hands to the durable event log. */
export type WorkspaceEventInput = Readonly<{
  workspaceId: string
  eventType: WorkspaceEventType
  /** Redacted, cloud-safe payload; validated against the event contract. */
  payload: JsonObject
  /** Who caused the change, when the payload names a principal. */
  actor?: Readonly<{ kind: WorkspaceEventActorKind; id: string }> | null
  /** Ties an event to a request, command, or upstream message. */
  correlationId?: string | null
  occurredAt?: Date
}>

/** The committed event as the log stores it. */
export type WorkspaceEventRecord = Readonly<{
  aggregateId: string | null
  aggregateType: string
  correlationId: string | null
  eventId: string
  eventType: WorkspaceEventType
  occurredAt: Date
  schemaVersion: number
  workspaceId: string
  workspaceSequence: number
}>

/**
 * The acting principal, when the payload names one. Domain events record the
 * acting user as `actorUserId` (or `ownerUserId` for provisioning); the log
 * keeps that as structured actor metadata so consumers do not parse payloads.
 */
function derivedActor(payload: JsonObject): Readonly<{ kind: 'user'; id: string }> | null {
  const candidate = payload.actorUserId ?? payload.ownerUserId
  return typeof candidate === 'string' ? { kind: 'user', id: candidate } : null
}

/**
 * Allocate the workspace's next `count` sequences inside the caller's transaction and return the
 * first. The upsert takes a row lock, so concurrent writers to one workspace serialize and receive
 * distinct ordered sequences; a rollback releases the increment together with the rest of the
 * transaction, so committed events have no gaps.
 */
async function allocateWorkspaceSequences(
  transaction: AgentHqTransaction,
  workspaceId: string,
  count: number
): Promise<number> {
  const [allocated] = await transaction
    .insert(workspaceEventSequences)
    .values({ workspaceId, lastSequence: count })
    .onConflictDoUpdate({
      target: workspaceEventSequences.workspaceId,
      set: { lastSequence: sql`${workspaceEventSequences.lastSequence} + ${count}` },
    })
    .returning({ lastSequence: workspaceEventSequences.lastSequence })

  if (!allocated) throw new Error('Workspace event sequence allocation failed')
  return allocated.lastSequence - count + 1
}

/**
 * Append one durable workspace event as part of a domain mutation.
 *
 * The event, its per-workspace sequence, and its dispatch record commit
 * atomically with the mutation: either the change and its event both exist, or
 * neither does. The payload is validated against the event contract, so a
 * private body, a key envelope, or a transient delta cannot enter the log.
 */
export async function appendWorkspaceEvent(
  transaction: AgentHqTransaction,
  event: WorkspaceEventInput
): Promise<WorkspaceEventRecord> {
  const [record] = await appendWorkspaceEvents(transaction, event.workspaceId, [event])
  if (!record) throw new Error(`Workspace event ${event.eventType} was not appended`)
  return record
}

/**
 * Append several events to one workspace's log, in the order given, with the
 * same guarantees as `appendWorkspaceEvent`. The sequences are allocated, and
 * the events and their dispatch records written, in one statement each, so a
 * cascade over many rows costs three round trips instead of three per event.
 */
export async function appendWorkspaceEvents(
  transaction: AgentHqTransaction,
  workspaceId: string,
  events: readonly WorkspaceEventInput[]
): Promise<WorkspaceEventRecord[]> {
  if (events.length === 0) return []
  const prepared = events.map((event) => {
    if (event.workspaceId !== workspaceId)
      throw new Error('Workspace events in one append must share a workspace')
    const contract = resolveWorkspaceEventContract(event.eventType)
    assertCloudSafeEventPayload(event.eventType, event.payload)
    const aggregateId = contract.aggregateIdKey
      ? String(event.payload[contract.aggregateIdKey])
      : null
    return { aggregateId, contract, event, actor: event.actor ?? derivedActor(event.payload) }
  })

  const first = await allocateWorkspaceSequences(transaction, workspaceId, events.length)
  const inserted = await transaction
    .insert(workspaceEvents)
    .values(
      prepared.map(({ actor, aggregateId, contract, event }, index) => ({
        actorId: actor?.id ?? null,
        actorKind: actor?.kind ?? null,
        aggregateId,
        aggregateType: contract.aggregateType,
        ...(event.correlationId ? { correlationId: event.correlationId } : {}),
        eventType: event.eventType,
        ...(event.occurredAt ? { occurredAt: event.occurredAt } : {}),
        payload: event.payload,
        schemaVersion: contract.schemaVersion,
        workspaceId,
        workspaceSequence: first + index,
      }))
    )
    .returning({
      id: workspaceEvents.id,
      occurredAt: workspaceEvents.occurredAt,
      workspaceSequence: workspaceEvents.workspaceSequence,
    })
  // RETURNING order is not a documented guarantee, so rows are matched by sequence.
  const bySequence = new Map(inserted.map((row) => [row.workspaceSequence, row]))
  const records = prepared.map(({ aggregateId, contract, event }, index) => {
    const workspaceSequence = first + index
    const row = bySequence.get(workspaceSequence)
    if (!row) throw new Error(`Workspace event ${event.eventType} was not appended`)
    return {
      aggregateId,
      aggregateType: contract.aggregateType,
      correlationId: event.correlationId ?? null,
      eventId: row.id,
      eventType: event.eventType,
      occurredAt: row.occurredAt,
      schemaVersion: contract.schemaVersion,
      workspaceId,
      workspaceSequence,
    }
  })

  await transaction.insert(workspaceEventDispatches).values(
    records.map((record) => ({
      eventId: record.eventId,
      workspaceId,
      workspaceSequence: record.workspaceSequence,
    }))
  )
  return records
}
