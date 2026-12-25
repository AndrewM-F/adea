import {
  isSealedText,
  parseSealedText,
  type ArtifactLocation,
  type ArtifactReferenceEvidence,
  type ArtifactSummary,
  type PrincipalRef,
  type UserPrincipalRef,
} from '@adea-ai/types'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'

import {
  requireTaskAccessScope,
  resolveTaskAccessScope,
  visibleTaskCondition,
  visibleTaskRowCondition,
} from './project-access'
import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import { agents, artifacts, tasks, workspaceMemberships } from './schema'
import type { JsonObject } from './schema'
import { hashSealedPayload } from './sealed-text'
import { appendWorkspaceEvent } from './transactions'
import { isWorkspaceMember } from './workspace-membership'

type Database = AgentHqDatabase | AgentHqTransaction
const ARTIFACT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
type ArtifactRow = typeof artifacts.$inferSelect
type ArtifactAvailability = ArtifactRow['availability']
type ArtifactRetentionPolicy = ArtifactRow['retentionPolicy']
type ArtifactSensitivity = ArtifactRow['sensitivity']

export type ArtifactCreateInput = Readonly<{
  agentId?: string
  availability?: ArtifactAvailability
  checksumSha256: string
  executionRef?: string
  filename: string
  /** Chosen by the device that sealed the artifact's name, which the seal is bound to. */
  id?: string
  location: ArtifactLocation
  mediaType: string
  provenance?: Readonly<Record<string, unknown>>
  retentionPolicy?: ArtifactRetentionPolicy
  sensitivity?: ArtifactSensitivity
  sizeBytes: number
  sourceArtifactRef: string
  sourcePrincipal: PrincipalRef
  taskId?: string
}>

const SECRET_KEY =
  /(?:authorization|cookie|credential|password|private.?key|secret|token|api.?key|access.?key)/i
const SECRET_VALUE =
  /(?:authorization|credential|password|secret|token|api[_-]?key|(?:aws[_-]?)?access[_-]?key(?:[_-]?id)?)\s*[=:]/i

function isUnsafeOpaqueReference(value: string): boolean {
  return (
    value.includes('\\') ||
    value.includes('://') ||
    value.includes('?') ||
    value.includes('#') ||
    value.startsWith('/') ||
    value.startsWith('~') ||
    /^[a-zA-Z]:[\\/]/.test(value) ||
    /%(?:2f|5c)/i.test(value) ||
    Array.from(value).some((character) => {
      const code = character.charCodeAt(0)
      return code < 32 || code === 127
    }) ||
    SECRET_VALUE.test(value) ||
    value.split('/').some((part) => part === '.' || part === '..')
  )
}

function isSafeProvenance(value: unknown): boolean {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return true
  // A sealed text is checked by its own shape: Adea cannot tell what it says.
  if (isSealedText(value)) return parseSealedText(value) !== undefined
  if (typeof value === 'string')
    return !(
      value.startsWith('/') ||
      value.startsWith('~') ||
      /^[a-zA-Z]:[\\/]/.test(value) ||
      SECRET_VALUE.test(value)
    )
  if (Array.isArray(value)) return value.every(isSafeProvenance)
  if (!value || typeof value !== 'object') return false
  return Object.entries(value as Record<string, unknown>).every(
    ([key, entry]) => !SECRET_KEY.test(key) && isSafeProvenance(entry)
  )
}

/**
 * An artifact's provenance without the path of a file Octy published: Adea keeps no paths of a
 * person's machine. Desktop apps from before this sent one, with only its leading slash removed,
 * and records made then still hold it. Nothing reads it: the file name and the machine are apart.
 */
function withoutMachinePath(provenance: Readonly<Record<string, unknown>>) {
  if (provenance.kind !== 'octy_result') return provenance
  const { path: _path, ...kept } = provenance
  return kept
}

function principalId(principal: PrincipalRef): string {
  switch (principal.kind) {
    case 'user':
      return principal.userId
    case 'service':
      return principal.serviceId
    case 'runtime_node':
      return principal.runtimeNodeId
    case 'agent':
      return principal.agentId
    case 'worker':
      return principal.workerId
    case 'system':
      return principal.systemId
  }
}

function principalRef(kind: ArtifactRow['ownerPrincipalKind'], id: string): PrincipalRef {
  switch (kind) {
    case 'user':
      return Object.freeze({ kind, userId: id })
    case 'service':
      return Object.freeze({ kind, serviceId: id })
    case 'runtime_node':
      return Object.freeze({ kind, runtimeNodeId: id })
    case 'agent':
      return Object.freeze({ agentId: id, kind })
    case 'worker':
      return Object.freeze({ kind, workerId: id })
    case 'system':
      return Object.freeze({ kind, systemId: id })
  }
}

function summary(row: ArtifactRow): ArtifactSummary {
  const active = row.deletionState === 'active'
  return Object.freeze({
    ...(row.agentId ? { agentId: row.agentId } : {}),
    availability: row.availability,
    checksumSha256: row.checksumSha256,
    createdAt: row.createdAt.toISOString(),
    ...(row.deletedAt ? { deletedAt: row.deletedAt.toISOString() } : {}),
    deletionState: row.deletionState,
    ...(row.executionRef ? { executionRef: row.executionRef } : {}),
    filename: row.filename,
    id: row.id,
    location: Object.freeze({
      ...(row.externalHarnessId ? { externalHarnessId: row.externalHarnessId } : {}),
      ...(active ? { reference: row.locationRef } : {}),
      ...(row.runtimeNodeId ? { runtimeNodeId: row.runtimeNodeId } : {}),
      type: row.locationType,
    }),
    mediaType: row.mediaType,
    owner: principalRef(row.ownerPrincipalKind, row.ownerPrincipalId),
    provenance: Object.freeze({ ...withoutMachinePath(row.provenance as JsonObject) }),
    retentionPolicy: row.retentionPolicy,
    sensitivity: row.sensitivity,
    sizeBytes: row.sizeBytes,
    sourceArtifactRef: row.sourceArtifactRef,
    sourcePrincipal: principalRef(row.sourcePrincipalKind, row.sourcePrincipalId),
    ...(row.taskId ? { taskId: row.taskId } : {}),
    updatedAt: row.updatedAt.toISOString(),
    version: row.version,
    workspaceId: row.workspaceId,
  })
}

async function requireMembership(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef
) {
  if (!(await isWorkspaceMember(database, workspaceId, principal)))
    throw new Error('Artifact unavailable')
}

async function requireSourcePrincipal(
  database: Database,
  workspaceId: string,
  principal: PrincipalRef
) {
  const id = principalId(principal).trim()
  if (!id || isUnsafeOpaqueReference(id)) throw new Error('Artifact source principal invalid')
  if (principal.kind === 'user') {
    const [membership] = await database
      .select({ id: workspaceMemberships.id })
      .from(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, workspaceId),
          eq(workspaceMemberships.userId, principal.userId)
        )
      )
      .limit(1)
    if (!membership) throw new Error('Artifact source principal unavailable')
  }
  if (principal.kind === 'agent') {
    const [agent] = await database
      .select({ id: agents.id })
      .from(agents)
      .where(
        and(
          eq(agents.id, principal.agentId),
          eq(agents.workspaceId, workspaceId),
          eq(agents.lifecycleState, 'active')
        )
      )
      .limit(1)
    if (!agent) throw new Error('Artifact source principal unavailable')
  }
}

async function requireAssociations(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef,
  input: Pick<ArtifactCreateInput, 'agentId' | 'taskId'>
) {
  if (input.agentId) {
    const [agent] = await database
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, input.agentId), eq(agents.workspaceId, workspaceId)))
      .limit(1)
    if (!agent) throw new Error('Artifact Agent unavailable')
  }
  if (input.taskId) {
    // A task the caller cannot see answers like a missing one.
    const scope = await requireTaskAccessScope(
      database,
      workspaceId,
      principal,
      'Artifact Task unavailable'
    )
    const [task] = await database
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.id, input.taskId),
          eq(tasks.workspaceId, workspaceId),
          visibleTaskRowCondition(scope)
        )
      )
      .limit(1)
    if (!task) throw new Error('Artifact Task unavailable')
  }
}

function normalizeLocation(location: ArtifactLocation): Required<Pick<ArtifactLocation, 'type'>> & {
  externalHarnessId?: string
  reference: string
  runtimeNodeId?: string
} {
  const reference = location.reference?.trim() ?? ''
  if (!reference || reference.length > 1024 || isUnsafeOpaqueReference(reference))
    throw new Error('Artifact location reference invalid')
  const runtimeNodeId = location.runtimeNodeId?.trim()
  const externalHarnessId = location.externalHarnessId?.trim()
  if (
    (runtimeNodeId && isUnsafeOpaqueReference(runtimeNodeId)) ||
    (externalHarnessId && isUnsafeOpaqueReference(externalHarnessId))
  )
    throw new Error('Artifact location invalid')
  if (
    (location.type === 'object_store' && (runtimeNodeId || externalHarnessId)) ||
    (location.type === 'runtime_node' && (!runtimeNodeId || externalHarnessId)) ||
    (location.type === 'external_harness' && (runtimeNodeId || !externalHarnessId))
  )
    throw new Error('Artifact location invalid')
  return {
    ...(externalHarnessId ? { externalHarnessId } : {}),
    reference,
    ...(runtimeNodeId ? { runtimeNodeId } : {}),
    type: location.type,
  }
}

function normalizeInput(owner: UserPrincipalRef, input: ArtifactCreateInput) {
  const filename = input.filename.trim()
  if (!filename || filename.includes('/') || filename.includes('\\'))
    throw new Error('Artifact filename invalid')
  const mediaType = input.mediaType.trim().toLowerCase()
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mediaType))
    throw new Error('Artifact media type invalid')
  const checksumSha256 = input.checksumSha256.trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(checksumSha256)) throw new Error('Artifact checksum invalid')
  if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0)
    throw new Error('Artifact size invalid')
  const sourceArtifactRef = input.sourceArtifactRef.trim()
  if (
    !sourceArtifactRef ||
    sourceArtifactRef.length > 512 ||
    isUnsafeOpaqueReference(sourceArtifactRef)
  )
    throw new Error('Artifact source reference invalid')
  const provenance = { ...withoutMachinePath(input.provenance ?? {}) }
  if (!isSafeProvenance(provenance)) throw new Error('Artifact provenance invalid')
  const executionRef = input.executionRef?.trim() || null
  if (executionRef && isUnsafeOpaqueReference(executionRef))
    throw new Error('Artifact execution reference invalid')
  const location = normalizeLocation(input.location)
  return {
    agentId: input.agentId ?? null,
    availability: input.availability ?? 'pending',
    checksumSha256,
    executionRef,
    filename,
    location,
    mediaType,
    ownerPrincipalId: owner.userId,
    ownerPrincipalKind: owner.kind,
    provenance,
    retentionPolicy: input.retentionPolicy ?? 'standard',
    sensitivity: input.sensitivity ?? 'workspace',
    sizeBytes: input.sizeBytes,
    sourceArtifactRef,
    sourcePrincipalId: principalId(input.sourcePrincipal).trim(),
    sourcePrincipalKind: input.sourcePrincipal.kind,
    taskId: input.taskId ?? null,
  } as const
}

export async function createArtifact(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  input: ArtifactCreateInput
): Promise<ArtifactSummary> {
  return database.transaction(async (transaction) => {
    await requireMembership(transaction, workspaceId, principal)
    await requireSourcePrincipal(transaction, workspaceId, input.sourcePrincipal)
    await requireAssociations(transaction, workspaceId, principal, input)
    const normalized = normalizeInput(principal, input)
    const createPayloadHash = hashSealedPayload(normalized)
    const [created] = await transaction
      .insert(artifacts)
      .values({
        ...normalized,
        ...(input.id ? { id: input.id } : {}),
        createPayloadHash,
        externalHarnessId: normalized.location.externalHarnessId ?? null,
        locationRef: normalized.location.reference,
        locationType: normalized.location.type,
        provenance: normalized.provenance as JsonObject,
        runtimeNodeId: normalized.location.runtimeNodeId ?? null,
        workspaceId,
      })
      .onConflictDoNothing({ target: [artifacts.workspaceId, artifacts.sourceArtifactRef] })
      .returning()
    if (created) {
      await appendWorkspaceEvent(transaction, {
        eventType: 'artifact.created',
        payload: { actorUserId: principal.userId, artifactId: created.id },
        workspaceId,
      })
      return summary(created)
    }
    const [existing] = await transaction
      .select()
      .from(artifacts)
      .where(
        and(
          eq(artifacts.workspaceId, workspaceId),
          eq(artifacts.sourceArtifactRef, normalized.sourceArtifactRef)
        )
      )
      .limit(1)
    if (!existing || existing.createPayloadHash !== createPayloadHash)
      throw new Error('Artifact source conflict')
    return summary(existing)
  })
}

export async function listArtifactsForUser(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  options: Readonly<{ includeDeleted?: boolean }> = {}
): Promise<ArtifactSummary[]> {
  // The scope proves membership too, with the same refusal.
  const scope = await requireTaskAccessScope(
    database,
    workspaceId,
    principal,
    'Artifact unavailable'
  )
  const rows = await database
    .select()
    .from(artifacts)
    .where(
      and(
        eq(artifacts.workspaceId, workspaceId),
        // An artifact of a task the reader cannot see is hidden with it.
        visibleTaskCondition(database, artifacts.taskId, scope),
        ...(options.includeDeleted ? [] : [eq(artifacts.deletionState, 'active')])
      )
    )
    .orderBy(asc(artifacts.createdAt), asc(artifacts.id))
  return rows.map(summary)
}

/** The most artifacts one page returns, and the cap a caller may ask for. */
export const ARTIFACT_PAGE_SIZE = 200

export type ArtifactPage = Readonly<{
  artifacts: ArtifactSummary[]
  /** The cursor of the next, older page; absent when this one reached the end. */
  next?: string
}>

/** Where a page cursor sits: the last row of the page before it. */
type ArtifactCursor = Readonly<{ createdAt: string; id: string }>

/**
 * A cursor's instant, at the database's precision: microseconds, in UTC, in a form PostgreSQL
 * parses back exactly.
 *
 * It is deliberately not a JavaScript `Date`: that carries milliseconds, and a cursor rounded to
 * the millisecond skips every row sharing the boundary row's millisecond but not its microsecond —
 * rows the next page still owes.
 */
const CURSOR_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/

/** A row's `created_at` at full precision, for the cursor. */
const cursorInstant = sql<string>`to_char(${artifacts.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

/** The cursor for the page after `row`, ordered oldest-last as the paged read is. */
export function encodeArtifactCursor(row: Readonly<{ createdAt: string; id: string }>): string {
  return Buffer.from(`${row.createdAt}|${row.id}`, 'utf8').toString('base64url')
}

/** The position a cursor names, or undefined when it is not one this read issued. */
export function decodeArtifactCursor(cursor: string): ArtifactCursor | undefined {
  let text: string
  try {
    text = Buffer.from(cursor, 'base64url').toString('utf8')
  } catch {
    return undefined
  }
  const separator = text.indexOf('|')
  if (separator <= 0) return undefined
  const createdAt = text.slice(0, separator)
  const id = text.slice(separator + 1)
  if (id.length === 0 || !CURSOR_INSTANT.test(createdAt)) return undefined
  return { createdAt, id }
}

/** The filters a page and an id batch share, so both see exactly the same artifacts. */
function artifactVisibilityConditions(
  database: AgentHqDatabase,
  workspaceId: string,
  scope: Awaited<ReturnType<typeof requireTaskAccessScope>>,
  includeDeleted: boolean
) {
  return [
    eq(artifacts.workspaceId, workspaceId),
    // An artifact of a task the reader cannot see is hidden with it.
    visibleTaskCondition(database, artifacts.taskId, scope),
    ...(includeDeleted ? [] : [eq(artifacts.deletionState, 'active')]),
  ]
}

/**
 * One page of a workspace's artifacts, newest first.
 *
 * The unpaged read above answered every caller with the whole table, and artifacts accumulate per
 * task execution: a long-lived workspace paid for its entire history every time a panel opened.
 * This read is bounded by `ARTIFACT_PAGE_SIZE` and keyset-paged on `(created_at, id)`, so a page
 * costs the same whatever the history is.
 */
export async function listArtifactsForUserPage(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  options: Readonly<{ limit?: number; before?: string; includeDeleted?: boolean }> = {}
): Promise<ArtifactPage> {
  // The scope proves membership too, with the same refusal.
  const scope = await requireTaskAccessScope(
    database,
    workspaceId,
    principal,
    'Artifact unavailable'
  )
  const limit = Math.min(Math.max(options.limit ?? ARTIFACT_PAGE_SIZE, 1), ARTIFACT_PAGE_SIZE)
  const before = options.before === undefined ? undefined : decodeArtifactCursor(options.before)
  if (options.before !== undefined && before === undefined)
    throw new RangeError('Artifact cursor is not one this read issued')
  const rows = await database
    .select({ cursorTime: cursorInstant, row: artifacts })
    .from(artifacts)
    .where(
      and(
        ...artifactVisibilityConditions(
          database,
          workspaceId,
          scope,
          options.includeDeleted === true
        ),
        ...(before
          ? [
              sql`(${artifacts.createdAt}, ${artifacts.id}) < (${before.createdAt}::timestamptz, ${before.id}::uuid)`,
            ]
          : [])
      )
    )
    // `nulls last` is how the page index is declared; a plain `desc` cannot be read from it and
    // sorts every artifact of the workspace. Neither column is ever null, so the order is the same.
    .orderBy(sql`${artifacts.createdAt} desc nulls last`, sql`${artifacts.id} desc nulls last`)
    // One extra row answers "is there an older page" without a second query.
    .limit(limit + 1)
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  return {
    artifacts: page.map(({ row }) => summary(row)),
    ...(rows.length > limit && last !== undefined
      ? { next: encodeArtifactCursor({ createdAt: last.cursorTime, id: last.row.id }) }
      : {}),
  }
}

/**
 * The named artifacts of a workspace, for the references a page did not cover.
 *
 * Pages bound the list; a message can still name an artifact far older than the last page, and the
 * attachment row must resolve it rather than show it unavailable. Bounded like a page.
 */
export async function listArtifactsForUserIds(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  ids: readonly string[],
  options: Readonly<{ includeDeleted?: boolean }> = {}
): Promise<ArtifactSummary[]> {
  if (ids.length === 0) return []
  if (ids.length > ARTIFACT_PAGE_SIZE)
    throw new RangeError(`At most ${ARTIFACT_PAGE_SIZE} artifact ids may be read at once`)
  // The scope proves membership too, with the same refusal.
  const scope = await requireTaskAccessScope(
    database,
    workspaceId,
    principal,
    'Artifact unavailable'
  )
  const rows = await database
    .select()
    .from(artifacts)
    .where(
      and(
        ...artifactVisibilityConditions(
          database,
          workspaceId,
          scope,
          options.includeDeleted === true
        ),
        inArray(artifacts.id, [...ids])
      )
    )
    .orderBy(asc(artifacts.createdAt), asc(artifacts.id))
  return rows.map(summary)
}

export async function getArtifactForUser(
  database: AgentHqDatabase,
  workspaceId: string,
  artifactId: string,
  principal: UserPrincipalRef,
  options: Readonly<{ includeDeleted?: boolean }> = {}
): Promise<ArtifactSummary | null> {
  const scope = await resolveTaskAccessScope(database, workspaceId, principal.userId)
  if (!scope) return null
  const [row] = await database
    .select({ artifact: artifacts })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.id, artifactId),
        eq(artifacts.workspaceId, workspaceId),
        visibleTaskCondition(database, artifacts.taskId, scope),
        ...(options.includeDeleted ? [] : [eq(artifacts.deletionState, 'active')])
      )
    )
    .limit(1)
  return row ? summary(row.artifact) : null
}

/**
 * Read the identity facts a cross-workspace artifact-reference gate needs,
 * without user-scope access. The audience workspace holds no membership in
 * the source workspace, so retrieval evidence is read by identity after the
 * caller resolved the reference; the policy still decides, and only the
 * projected identity fields cross this boundary — never filename, location or
 * provenance.
 */
export async function readArtifactReferenceEvidenceById(
  database: Database,
  workspaceId: string,
  artifactId: string
): Promise<ArtifactReferenceEvidence | null> {
  // Identity lookups fail closed on non-UUID ids: a URL or arbitrary locator
  // presented as an artifact id finds no evidence and never reaches SQL.
  if (!ARTIFACT_ID.test(artifactId) || !ARTIFACT_ID.test(workspaceId)) return null
  const [row] = await database
    .select()
    .from(artifacts)
    .where(
      and(
        eq(artifacts.id, artifactId),
        eq(artifacts.workspaceId, workspaceId),
        eq(artifacts.deletionState, 'active')
      )
    )
    .limit(1)
  if (!row) return null
  const projected = summary(row)
  return Object.freeze({
    availability: projected.availability,
    checksumSha256: projected.checksumSha256,
    deletionState: projected.deletionState,
    id: projected.id,
    sensitivity: projected.sensitivity,
    version: projected.version,
    workspaceId: projected.workspaceId,
  })
}

async function requireArtifact(
  transaction: AgentHqTransaction,
  workspaceId: string,
  artifactId: string
) {
  const [row] = await transaction
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.id, artifactId), eq(artifacts.workspaceId, workspaceId)))
    .limit(1)
  if (!row || row.deletionState === 'deleted') throw new Error('Artifact unavailable')
  return row
}

export async function setArtifactAvailability(
  database: AgentHqDatabase,
  workspaceId: string,
  artifactId: string,
  principal: UserPrincipalRef,
  availability: ArtifactAvailability,
  expectedVersion: number
): Promise<ArtifactSummary> {
  return database.transaction(async (transaction) => {
    await requireMembership(transaction, workspaceId, principal)
    const row = await requireArtifact(transaction, workspaceId, artifactId)
    if (row.version !== expectedVersion) throw new Error('Artifact version conflict')
    const [updated] = await transaction
      .update(artifacts)
      .set({ availability, updatedAt: new Date(), version: row.version + 1 })
      .where(and(eq(artifacts.id, artifactId), eq(artifacts.version, expectedVersion)))
      .returning()
    if (!updated) throw new Error('Artifact version conflict')
    await appendWorkspaceEvent(transaction, {
      eventType: 'artifact.availability_changed',
      payload: { actorUserId: principal.userId, artifactId, availability },
      workspaceId,
    })
    return summary(updated)
  })
}

export async function deleteArtifact(
  database: AgentHqDatabase,
  workspaceId: string,
  artifactId: string,
  principal: UserPrincipalRef,
  expectedVersion: number
): Promise<ArtifactSummary> {
  return database.transaction(async (transaction) => {
    await requireMembership(transaction, workspaceId, principal)
    const row = await requireArtifact(transaction, workspaceId, artifactId)
    if (row.version !== expectedVersion) throw new Error('Artifact version conflict')
    const deletedAt = new Date()
    const [updated] = await transaction
      .update(artifacts)
      .set({
        availability: 'unavailable',
        deletedAt,
        deletedByPrincipalId: principal.userId,
        deletedByPrincipalKind: 'user',
        deletionState: 'deleted',
        updatedAt: deletedAt,
        version: row.version + 1,
      })
      .where(and(eq(artifacts.id, artifactId), eq(artifacts.version, expectedVersion)))
      .returning()
    if (!updated) throw new Error('Artifact version conflict')
    await appendWorkspaceEvent(transaction, {
      eventType: 'artifact.deleted',
      payload: { actorUserId: principal.userId, artifactId },
      workspaceId,
    })
    return summary(updated)
  })
}
