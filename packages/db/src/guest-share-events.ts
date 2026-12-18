import { eq } from 'drizzle-orm'

import type { Database } from './conversations/shared'
import { conversationGuestShareEvents, workspaceGuestSharePolicies } from './schema'

/**
 * The guest link audit trail and the workspace switch (#409 F5), kept apart from `guest-shares.ts`
 * so the workspace lifecycle can record the links it stops without importing the conversation
 * readers. An event holds ids and a time only: never a token, a key or anything a share shows.
 */

export type GuestShareEventKind = (typeof conversationGuestShareEvents.$inferInsert)['kind']

/** How long the audit trail keeps an event. */
export const GUEST_SHARE_EVENT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000

export type GuestShareEventSubject = Readonly<{
  workspaceId: string
  shareId: string | null
  ownerUserId: string | null
}>

/** Appends one event per subject, in the caller's transaction when it has one. */
export async function recordGuestShareEvents(
  database: Database,
  kind: GuestShareEventKind,
  subjects: readonly GuestShareEventSubject[],
  actorUserId: string | null,
  now = new Date()
): Promise<void> {
  if (subjects.length === 0) return
  await database.insert(conversationGuestShareEvents).values(
    subjects.map((subject) => ({
      workspaceId: subject.workspaceId,
      shareId: subject.shareId,
      ownerUserId: subject.ownerUserId,
      actorUserId,
      kind,
      createdAt: now,
    }))
  )
}

/**
 * Whether the workspace allows guest links. No policy row means it does. A caller that must not race
 * the switch holds the workspace row first, as `setGuestSharePolicy` does.
 */
export async function guestSharesAllowed(
  database: Database,
  workspaceId: string
): Promise<boolean> {
  const [policy] = await database
    .select({ enabled: workspaceGuestSharePolicies.guestSharesEnabled })
    .from(workspaceGuestSharePolicies)
    .where(eq(workspaceGuestSharePolicies.workspaceId, workspaceId))
    .limit(1)
  return policy?.enabled ?? true
}
