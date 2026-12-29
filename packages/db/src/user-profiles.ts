import type { UserPrincipalRef } from '@adea-ai/types'
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'

import type { AgentHqDatabase } from './connection'
import { userProfiles, users } from './schema'

/**
 * What a person is called everywhere the app names them: the name they typed in Settings, else the
 * one they signed up with. `person` is `users`, or an alias of it. A correlated read of one row by
 * its primary key, so a query needs no join for it and never loads a photo.
 */
export function personName(
  person: Readonly<{ displayName: AnyPgColumn; id: AnyPgColumn }>
): SQL<string | null> {
  return sql<
    string | null
  >`coalesce((select person_profile.display_name from ${userProfiles} as person_profile where person_profile.user_id = ${person.id}), ${person.displayName})`
}

/**
 * The account's own profile: the name and photo its person chose, null when never set, and
 * `displayName`, what they are called: the chosen name, else the one from sign-up.
 */
export type UserProfileRecord = Readonly<{
  displayName: string | null
  name: string | null
  photo: string | null
  updatedAt: Date | null
}>

/** What one save changes: a field left out stays, `null` clears it. */
export type UserProfilePatch = Readonly<{
  name?: string | null
  photo?: string | null
}>

const emptyProfile: UserProfileRecord = Object.freeze({
  displayName: null,
  name: null,
  photo: null,
  updatedAt: null,
})

/** The principal's profile, or the empty profile. A disabled (deleted) account has none. */
export async function readUserProfile(
  database: AgentHqDatabase,
  principal: UserPrincipalRef
): Promise<UserProfileRecord> {
  const [row] = await database
    .select({
      displayName: personName(users),
      name: userProfiles.displayName,
      photo: userProfiles.photo,
      updatedAt: userProfiles.updatedAt,
    })
    .from(users)
    .leftJoin(userProfiles, eq(userProfiles.userId, users.id))
    .where(and(eq(users.id, principal.userId), isNull(users.disabledAt)))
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
      .select({ displayName: users.displayName, id: users.id })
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
    return row ? Object.freeze({ ...row, displayName: row.name ?? user.displayName }) : null
  })
}
