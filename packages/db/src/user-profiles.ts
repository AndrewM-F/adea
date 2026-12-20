import type { UserPrincipalRef } from '@adea-ai/types'
import { and, eq, isNull } from 'drizzle-orm'

import type { AgentHqDatabase } from './connection'
import { userProfiles, users } from './schema'

/** The account's own profile: the name and photo its person chose. Null fields were never set. */
export type UserProfileRecord = Readonly<{
  name: string | null
  photo: string | null
  updatedAt: Date | null
}>

/** What one save changes: a field left out stays, `null` clears it. */
export type UserProfilePatch = Readonly<{
  name?: string | null
  photo?: string | null
}>

const emptyProfile: UserProfileRecord = Object.freeze({ name: null, photo: null, updatedAt: null })

/** The principal's profile, or the empty profile. A disabled (deleted) account has none. */
export async function readUserProfile(
  database: AgentHqDatabase,
  principal: UserPrincipalRef
): Promise<UserProfileRecord> {
  const [row] = await database
    .select({
      name: userProfiles.displayName,
      photo: userProfiles.photo,
      updatedAt: userProfiles.updatedAt,
    })
    .from(userProfiles)
    .innerJoin(users, eq(users.id, userProfiles.userId))
    .where(and(eq(userProfiles.userId, principal.userId), isNull(users.disabledAt)))
    .limit(1)
  return row ? Object.freeze({ ...row }) : emptyProfile
}

/**
 * Saves the fields `patch` names and returns the whole profile. The caller has validated them; the
 * table's checks bound them again. Null when the account is disabled or gone: nothing is written.
 */
export async function saveUserProfile(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  patch: UserProfilePatch
): Promise<UserProfileRecord | null> {
  return database.transaction(async (transaction) => {
    const [user] = await transaction
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, principal.userId), isNull(users.disabledAt)))
      .limit(1)
      .for('update')
    if (!user) return null
    const now = new Date()
    const set = {
      ...(patch.name !== undefined ? { displayName: patch.name } : {}),
      ...(patch.photo !== undefined ? { photo: patch.photo } : {}),
      updatedAt: now,
    }
    const [row] = await transaction
      .insert(userProfiles)
      .values({
        userId: user.id,
        displayName: patch.name ?? null,
        photo: patch.photo ?? null,
        updatedAt: now,
      })
      .onConflictDoUpdate({ target: userProfiles.userId, set })
      .returning({
        name: userProfiles.displayName,
        photo: userProfiles.photo,
        updatedAt: userProfiles.updatedAt,
      })
    return row ? Object.freeze({ ...row }) : null
  })
}
