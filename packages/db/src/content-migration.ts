// The content migration: the workspace's primary device re-seals every message body Adea still
// stores as text, so that no body stays readable here. Adea pages those bodies to the device and
// replaces each one with the seal the device returns, bound to that same message; it never makes
// or opens a seal, and nothing here deletes a row. The migration is workspace-wide: the primary
// device holds the workspace content key, which opens every sealed body in every channel, so it
// already reads what it would seal. Once no text body remains, the workspace is marked migrated
// and stays so.
import { isSealedMessageBody, type SealedMessageBody } from '@adea-ai/types'
import { and, asc, count, eq, gt, inArray, isNotNull, isNull, sql } from 'drizzle-orm'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import { messages, workspaceContentMigrations, workspaces } from './schema'
import { inTransaction } from './transactions'

/** The most bodies one page or one batch carries. */
export const CONTENT_MIGRATION_PAGE_LIMIT = 100
/** The most body bytes one page carries; a page always carries at least one body. */
export const CONTENT_MIGRATION_PAGE_BYTES = 4 * 1024 * 1024

type Database = AgentHqDatabase | AgentHqTransaction

export type ContentMigrationState = Readonly<{
  /** The Control Plane workspace every seal is bound to. */
  controlPlaneWorkspaceId: string
  migratedAt: Date | null
}>

export type UnsealedMessageBody = Readonly<{
  id: string
  channelId: string
  /** The page cursor: bodies are paged in message order. */
  sequence: number
  /** The version the text belongs to; the seal replaces only that version. */
  version: number
  bodyText: string
  createdAt: Date
}>

/** One body's seal, for the version of the text it was made from. */
export type MessageBodySealEntry = Readonly<{ version: number; sealed: SealedMessageBody }>

export type UnsealedMessageBodyPage = Readonly<{
  bodies: readonly UnsealedMessageBody[]
  /** The cursor for the next page, or null when this page reached the end. */
  nextAfterSequence: number | null
}>

export type ContentMigrationBatch = Readonly<{
  /** Bodies this batch replaced; a body already sealed, edited or gone is left as it is. */
  sealed: number
  /** When the workspace was marked migrated, or null while a text body remains. */
  migratedAt: Date | null
}>

export class ContentMigrationSealError extends Error {
  constructor() {
    super('Content migration seal invalid')
  }
}

const unsealed = (workspaceId: string) =>
  and(
    eq(messages.workspaceId, workspaceId),
    isNotNull(messages.bodyText),
    isNull(messages.bodySealed)
  )

/** The workspace's migration marker, or null for an unknown workspace. */
export async function readContentMigrationState(
  database: Database,
  workspaceId: string
): Promise<ContentMigrationState | null> {
  const [row] = await database
    .select({
      controlPlaneWorkspaceId: workspaces.controlPlaneWorkspaceId,
      migratedAt: workspaceContentMigrations.migratedAt,
    })
    .from(workspaces)
    .leftJoin(workspaceContentMigrations, eq(workspaceContentMigrations.workspaceId, workspaces.id))
    .where(eq(workspaces.id, workspaceId))
    .limit(1)
  return row ?? null
}

/**
 * One page of the workspace's bodies still stored as text, after the cursor. A page holds at most
 * `limit` bodies and, past its first, no more than CONTENT_MIGRATION_PAGE_BYTES of text.
 */
export async function listUnsealedMessageBodies(
  database: AgentHqDatabase,
  workspaceId: string,
  page: Readonly<{ afterSequence?: number; limit?: number }> = {}
): Promise<UnsealedMessageBodyPage> {
  const limit = Math.min(
    Math.max(page.limit ?? CONTENT_MIGRATION_PAGE_LIMIT, 1),
    CONTENT_MIGRATION_PAGE_LIMIT
  )
  // The page is chosen by size first, so text past the byte budget is never loaded.
  const rows = await database
    .select({
      id: messages.id,
      sequence: messages.sequence,
      bytes: sql<number>`octet_length(${messages.bodyText})`.mapWith(Number),
    })
    .from(messages)
    .where(and(unsealed(workspaceId), gt(messages.sequence, page.afterSequence ?? 0)))
    .orderBy(asc(messages.sequence))
    .limit(limit + 1)
  const chosen: string[] = []
  let bytes = 0
  for (const row of rows.slice(0, limit)) {
    bytes += row.bytes
    if (chosen.length > 0 && bytes > CONTENT_MIGRATION_PAGE_BYTES) break
    chosen.push(row.id)
  }
  const bodies =
    chosen.length === 0
      ? []
      : await database
          .select({
            id: messages.id,
            channelId: messages.channelId,
            sequence: messages.sequence,
            version: messages.version,
            bodyText: messages.bodyText,
            createdAt: messages.createdAt,
          })
          .from(messages)
          .where(and(unsealed(workspaceId), inArray(messages.id, chosen)))
          .orderBy(asc(messages.sequence))
  return {
    // A body sealed or edited between the two reads has left the page.
    bodies: bodies.map((body) => ({ ...body, bodyText: body.bodyText! })),
    nextAfterSequence: chosen.length < rows.length ? rows[chosen.length - 1]!.sequence : null,
  }
}

/** How many of the workspace's bodies are still stored as text. */
export async function countUnsealedMessageBodies(
  database: Database,
  workspaceId: string
): Promise<number> {
  const [row] = await database
    .select({ remaining: count() })
    .from(messages)
    .where(unsealed(workspaceId))
  return row?.remaining ?? 0
}

/**
 * Replaces each named body's text with the seal the primary device made for it, and marks the
 * workspace migrated once no text body remains. Every seal must be a body seal bound to this
 * workspace and to the message it replaces, or nothing in the batch is written. A body that is
 * already sealed, edited since it was paged or deleted is skipped, so a retried batch changes
 * nothing and an edit made meanwhile stands.
 */
export async function sealUnsealedMessageBodies(
  database: AgentHqDatabase,
  workspaceId: string,
  entries: readonly MessageBodySealEntry[]
): Promise<ContentMigrationBatch> {
  if (
    entries.length < 1 ||
    entries.length > CONTENT_MIGRATION_PAGE_LIMIT ||
    !entries.every(
      (entry) =>
        Number.isSafeInteger(entry?.version) &&
        entry.version > 0 &&
        isSealedMessageBody(entry.sealed) &&
        entry.sealed.field === 'body'
    )
  )
    throw new ContentMigrationSealError()
  const seals = entries.map((entry) => entry.sealed)
  if (new Set(seals.map((seal) => seal.messageId)).size !== seals.length)
    throw new ContentMigrationSealError()
  return inTransaction(database, async (transaction) => {
    const state = await readContentMigrationState(transaction, workspaceId)
    if (!state || seals.some((seal) => seal.workspaceId !== state.controlPlaneWorkspaceId))
      throw new ContentMigrationSealError()
    let sealed = 0
    for (const { version, sealed: seal } of entries) {
      const replaced = await transaction
        .update(messages)
        .set({ bodySealed: seal, bodyText: null })
        .where(
          and(eq(messages.id, seal.messageId), eq(messages.version, version), unsealed(workspaceId))
        )
        .returning({ id: messages.id })
      sealed += replaced.length
    }
    return { sealed, migratedAt: await completeContentMigration(transaction, workspaceId) }
  })
}

/**
 * Marks the workspace migrated when no body is stored as text, and returns when it was marked;
 * null while a text body remains. A workspace marked once keeps its first mark.
 */
export async function completeContentMigration(
  database: Database,
  workspaceId: string
): Promise<Date | null> {
  // The check and the mark are one statement, so no text body is counted out between them.
  await database.execute(
    sql`insert into ${workspaceContentMigrations} (workspace_id) select ${workspaceId}::uuid where not exists (select 1 from ${messages} where ${unsealed(workspaceId)}) on conflict do nothing`
  )
  const state = await readContentMigrationState(database, workspaceId)
  return state?.migratedAt ?? null
}
