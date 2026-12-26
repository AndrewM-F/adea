// Names stored before a workspace sealed them. A member's device reads each one, seals it and
// writes it back here; Adea then no longer holds the words (docs/specs/sealed-names.md).
import {
  isSealedText,
  READABLE_NAMES_PAGE,
  SEALED_TEXT_PREFIX,
  storableText,
  type ReadableNames,
  type ReadableNamesPage,
  type ResealedNames,
  type SealedTextField,
  type UserPrincipalRef,
} from '@adea-ai/types'
import { and, asc, eq, gt, inArray, lt, ne, or, sql, type SQL } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'

import { CLEARED_HASH } from './sealed-text'
import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import { requireChannelAccess } from './conversations/channels'
import {
  canWriteProjectTasks,
  requireTaskAccessScope,
  visibleTaskCondition,
  visibleTaskRowCondition,
  type TaskAccessScope,
} from './project-access'
import { artifacts, channelParticipants, channels, taskMutations, tasks } from './schema'

/** The title of an Agent's default conversation. It says nothing, and apps know it by its words. */
const DEFAULT_TITLE = 'Direct conversation'

/** What an Octy result says of itself, which a device seals as one `details` text. */
const RESULT_DETAILS = ['summary', 'url', 'name'] as const

const KINDS = ['channel', 'task', 'artifact'] as const

/** Whether a jsonb list of a task's checks holds a readable title. */
const readableChecks = (checks: SQL) =>
  sql`jsonb_path_exists(${checks}, ${`$[*].title ? (!(@ starts with "${SEALED_TEXT_PREFIX}"))`}::jsonpath)`

const readable = (text: AnyPgColumn | SQL) => sql`not starts_with(${text}, ${SEALED_TEXT_PREFIX})`

/** Older than a day: its creation is not being retried, and a job's title has arrived. */
const settled = (column: AnyPgColumn) => lt(column, sql`now() - interval '1 day'`)

/** Receipts of a task's changes that still hold its words as they were then. */
const readableReceipt = () =>
  and(
    settled(taskMutations.createdAt),
    or(
      readable(sql`(${taskMutations.resultSnapshot} ->> 'title')`),
      readable(sql`(${taskMutations.resultSnapshot} ->> 'objective')`),
      readableChecks(sql`(${taskMutations.resultSnapshot} -> 'followUps')`)
    )
  )

/** The readable words an Octy result says of itself, unless it holds them sealed already. */
const readableDetails = (provenance: Readonly<Record<string, unknown>>) =>
  provenance.kind === 'octy_result' && provenance.details === undefined
    ? Object.fromEntries(
        RESULT_DETAILS.flatMap((key) =>
          typeof provenance[key] === 'string' ? [[key, provenance[key]]] : []
        )
      )
    : {}

/** Old results also hold the file's path, which names it. Nothing reads it, so it is dropped. */
const holdsPath = (provenance: Readonly<Record<string, unknown>>) =>
  provenance.kind === 'octy_result' && provenance.path !== undefined

function namesOfTask(row: typeof tasks.$inferSelect): ReadableNames {
  const followUps = row.followUps.filter(({ title }) => !isSealedText(title))
  return {
    kind: 'task',
    id: row.id,
    version: row.version,
    ...(isSealedText(row.title) ? {} : { title: row.title }),
    ...(row.objective && !isSealedText(row.objective) ? { objective: row.objective } : {}),
    ...(followUps.length ? { followUps: followUps.map(({ id, title }) => ({ id, title })) } : {}),
  }
}

function namesOfArtifact(row: typeof artifacts.$inferSelect): ReadableNames | null {
  const details = readableDetails(row.provenance)
  if (isSealedText(row.filename) && Object.keys(details).length === 0 && !holdsPath(row.provenance))
    return null
  return {
    kind: 'artifact',
    id: row.id,
    version: row.version,
    ...(isSealedText(row.filename) ? {} : { filename: row.filename }),
    ...(Object.keys(details).length ? { details } : {}),
  }
}

// Adea cannot check that a sealed text says what the readable one did, so sealing a name takes the
// right to change it.
const namesTask = (scope: TaskAccessScope, row: typeof tasks.$inferSelect) =>
  canWriteProjectTasks(scope, row.projectId)

const namesArtifact = (scope: TaskAccessScope, row: typeof artifacts.$inferSelect) =>
  scope.privileged || (row.ownerPrincipalKind === 'user' && row.ownerPrincipalId === scope.userId)

/** Whether this person may name the conversation: an admin who can open it, as for a rename. */
async function namedChannel(
  database: AgentHqDatabase | AgentHqTransaction,
  workspaceId: string,
  principal: UserPrincipalRef,
  scope: TaskAccessScope,
  row: typeof channels.$inferSelect
) {
  if (!scope.privileged) return false
  try {
    await requireChannelAccess(database, workspaceId, row.id, principal, 'read', true)
    return true
  } catch (error) {
    if (error instanceof Error && error.message === 'Channel unavailable') return false
    throw error
  }
}

/**
 * One page of the records with a readable text that this person may name. A page can be empty and
 * still have a next one. The main conversation of a project is named after it and stays readable.
 */
export async function listReadableNames(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  after: string | null
): Promise<ReadableNamesPage> {
  const scope = await requireTaskAccessScope(database, workspaceId, principal, 'Names unavailable')
  const [afterKind, afterId] = after?.split(':') ?? []
  const from = Math.max(0, KINDS.indexOf(afterKind as (typeof KINDS)[number]))
  // What a plain member may change: the tasks of the projects they edit.
  const edited = [...scope.memberRoles].flatMap(([id, role]) => (role === 'editor' ? [id] : []))
  for (const kind of KINDS.slice(from)) {
    if (!scope.privileged && (kind === 'channel' || (kind === 'task' && !edited.length))) continue
    const past = (id: AnyPgColumn) => (kind === afterKind && afterId ? gt(id, afterId) : undefined)
    let rows: { id: string; names: ReadableNames | null }[]
    if (kind === 'channel') {
      const found = await database
        .select()
        .from(channels)
        .where(
          and(
            eq(channels.workspaceId, workspaceId),
            readable(channels.title),
            settled(channels.createdAt),
            eq(channels.isPrimaryProjectChannel, false),
            ne(channels.title, DEFAULT_TITLE),
            // A private chat is its participants' own, also where an admin asks.
            or(
              eq(channels.visibility, 'workspace'),
              eq(channels.kind, 'group'),
              sql`exists (select 1 from ${channelParticipants} where ${channelParticipants.channelId} = ${channels.id} and ${channelParticipants.userId} = ${principal.userId})`
            ),
            past(channels.id)
          )
        )
        .orderBy(asc(channels.id))
        .limit(READABLE_NAMES_PAGE)
      rows = []
      for (const row of found)
        rows.push({
          id: row.id,
          names: (await namedChannel(database, workspaceId, principal, scope, row))
            ? { kind, id: row.id, version: row.version, title: row.title }
            : null,
        })
    } else if (kind === 'task') {
      const found = await database
        .select()
        .from(tasks)
        .where(
          and(
            eq(tasks.workspaceId, workspaceId),
            settled(tasks.createdAt),
            or(
              readable(tasks.title),
              readable(tasks.objective),
              readableChecks(sql`${tasks.followUps}`),
              sql`exists (select 1 from ${taskMutations} where ${taskMutations.workspaceId} = ${workspaceId} and ${taskMutations.taskId} = ${tasks.id} and ${readableReceipt()})`
            ),
            visibleTaskRowCondition(scope),
            scope.privileged ? undefined : inArray(tasks.projectId, edited),
            past(tasks.id)
          )
        )
        .orderBy(asc(tasks.id))
        .limit(READABLE_NAMES_PAGE)
      rows = found.map((row) => ({
        id: row.id,
        names: namesTask(scope, row) ? namesOfTask(row) : null,
      }))
    } else {
      const found = await database
        .select()
        .from(artifacts)
        .where(
          and(
            eq(artifacts.workspaceId, workspaceId),
            settled(artifacts.createdAt),
            or(
              readable(artifacts.filename),
              sql`(${artifacts.provenance} ->> 'kind' = 'octy_result' and (${artifacts.provenance} ? 'path' or (not ${artifacts.provenance} ? 'details' and ${artifacts.provenance} ?| array['summary', 'url', 'name'])))`
            ),
            visibleTaskCondition(database, artifacts.taskId, scope),
            scope.privileged
              ? undefined
              : and(
                  eq(artifacts.ownerPrincipalKind, 'user'),
                  eq(artifacts.ownerPrincipalId, scope.userId)
                ),
            past(artifacts.id)
          )
        )
        .orderBy(asc(artifacts.id))
        .limit(READABLE_NAMES_PAGE)
      rows = found.map((row) => ({
        id: row.id,
        names: namesArtifact(scope, row) ? namesOfArtifact(row) : null,
      }))
    }
    const last = rows.at(-1)
    if (last)
      return {
        records: rows.flatMap(({ names }) => (names ? [names] : [])),
        next: `${kind}:${last.id}`,
      }
  }
  return { records: [], next: null }
}

/** Every text a record still holds readable, sealed for that record; undefined when one is not. */
function resealed(now: ReadableNames, sealed: ResealedNames): boolean {
  const holds = (text: unknown, field: SealedTextField, limit: number) =>
    isSealedText(text) && storableText(text, limit, { field, recordId: now.id })
  if (now.kind === 'channel') return holds(sealed.title, 'channel-title', 120)
  if (now.kind === 'task')
    return (
      (now.title === undefined || holds(sealed.title, 'task-title', 200)) &&
      (now.objective === undefined || holds(sealed.objective, 'task-objective', 20_000)) &&
      (now.followUps ?? []).every(({ id }) =>
        holds(sealed.followUps?.find((entry) => entry.id === id)?.title, 'task-follow-up', 200)
      )
    )
  return (
    (now.filename === undefined || holds(sealed.filename, 'artifact-name', 255)) &&
    (now.details === undefined || holds(sealed.details, 'artifact-details', 32_768))
  )
}

/**
 * Puts the sealed texts in place of the readable ones, and answers how many records it did. A
 * record that changed since it was read, or that this person may not name, is left as it is. The
 * words stay the same, so neither the version nor the time of the last change moves.
 */
export async function resealNames(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  records: readonly ResealedNames[]
): Promise<number> {
  let done = 0
  // One transaction a record: a failure leaves each other record whole, readable or sealed.
  for (const record of records.slice(0, READABLE_NAMES_PAGE))
    if (
      await database.transaction((transaction) =>
        resealRecord(transaction, workspaceId, principal, record)
      )
    )
      done += 1
  return done
}

async function resealRecord(
  transaction: AgentHqTransaction,
  workspaceId: string,
  principal: UserPrincipalRef,
  record: ResealedNames
): Promise<boolean> {
  const scope = await requireTaskAccessScope(
    transaction,
    workspaceId,
    principal,
    'Names unavailable'
  )
  if (record.kind === 'channel') {
    const [row] = await transaction
      .select()
      .from(channels)
      .where(and(eq(channels.id, record.id), eq(channels.workspaceId, workspaceId)))
      .for('update')
    if (
      !row ||
      row.version !== record.version ||
      isSealedText(row.title) ||
      row.isPrimaryProjectChannel ||
      !resealed({ kind: 'channel', id: row.id, version: row.version, title: row.title }, record) ||
      !(await namedChannel(transaction, workspaceId, principal, scope, row))
    )
      return false
    await transaction
      .update(channels)
      .set({
        title: record.title!,
        ...(row.createPayloadHash === null ? {} : { createPayloadHash: CLEARED_HASH }),
        updatedAt: sql`${channels.updatedAt}`,
      })
      .where(eq(channels.id, row.id))
    return true
  }
  if (record.kind === 'task') {
    const [row] = await transaction
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.id, record.id),
          eq(tasks.workspaceId, workspaceId),
          visibleTaskRowCondition(scope)
        )
      )
      .for('update')
    if (!row || row.version !== record.version || !namesTask(scope, row)) return false
    if (!resealed(namesOfTask(row), record)) return false
    const title = isSealedText(row.title) ? row.title : record.title!
    const objective =
      row.objective && !isSealedText(row.objective) ? record.objective! : row.objective
    const followUps = row.followUps.map((entry) =>
      isSealedText(entry.title)
        ? entry
        : { ...entry, title: record.followUps!.find(({ id }) => id === entry.id)!.title }
    )
    await transaction
      .update(tasks)
      .set({ title, objective, followUps, updatedAt: sql`${tasks.updatedAt}` })
      .where(eq(tasks.id, row.id))
    // A receipt answers a repeated command. It keeps everything but the words, which are the newest.
    const words = JSON.stringify({ title, ...(objective ? { objective } : {}) })
    await transaction
      .update(taskMutations)
      .set({
        payloadHash: CLEARED_HASH,
        resultSnapshot: sql`(${taskMutations.resultSnapshot} - 'objective' - 'followUps') || ${words}::jsonb`,
        updatedAt: sql`${taskMutations.updatedAt}`,
      })
      .where(
        and(
          eq(taskMutations.workspaceId, workspaceId),
          eq(taskMutations.taskId, row.id),
          readableReceipt()
        )
      )
    return true
  }
  const [row] = await transaction
    .select()
    .from(artifacts)
    .where(
      and(
        eq(artifacts.id, record.id),
        eq(artifacts.workspaceId, workspaceId),
        visibleTaskCondition(transaction, artifacts.taskId, scope)
      )
    )
    .for('update')
  if (!row || row.version !== record.version || !namesArtifact(scope, row)) return false
  const now = namesOfArtifact(row)
  if (now?.kind !== 'artifact' || !resealed(now, record)) return false
  const dropped = new Set([
    ...Object.keys(now.details ?? {}),
    ...(holdsPath(row.provenance) ? ['path'] : []),
  ])
  const kept = Object.fromEntries(
    Object.entries(row.provenance).filter(([key]) => !dropped.has(key))
  )
  await transaction
    .update(artifacts)
    .set({
      ...(now.filename === undefined ? {} : { filename: record.filename! }),
      provenance: { ...kept, ...(now.details === undefined ? {} : { details: record.details! }) },
      createPayloadHash: CLEARED_HASH,
      updatedAt: sql`${artifacts.updatedAt}`,
    })
    .where(eq(artifacts.id, row.id))
  return true
}
