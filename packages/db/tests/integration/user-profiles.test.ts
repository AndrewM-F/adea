// The account's own profile (name and photo): read, partial saves, the table's bounds, and its end
// with the account. Needs DATABASE_URL.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { UserPrincipalRef } from '@adea-ai/types'
import { eq, inArray } from 'drizzle-orm'

import { deleteAccountForAuthIdentity } from '../../src/account-deletion'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createUserWithAuthIdentity, getUserDisplayName } from '../../src/identity'
import { authIdentities, userProfiles, users } from '../../src/schema'
import { readUserProfile, saveUserProfile } from '../../src/user-profiles'

const connectionUrl = process.env.DATABASE_URL
const PHOTO = 'data:image/webp;base64,UklGRg=='

describe.skipIf(!connectionUrl)('user profiles', () => {
  let connection: DatabaseConnection
  const userIds: string[] = []

  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => {
    if (userIds.length) {
      await connection.db.delete(authIdentities).where(inArray(authIdentities.userId, userIds))
      await connection.db.delete(users).where(inArray(users.id, userIds))
    }
    await connection.close()
  })

  async function user(
    displayName?: string
  ): Promise<{ principal: UserPrincipalRef; subject: string }> {
    const subject = `profile-${crypto.randomUUID()}`
    const principal = await createUserWithAuthIdentity(connection.db, {
      identity: { provider: 'better-auth', subject },
      ...(displayName ? { profile: { displayName } } : {}),
    })
    userIds.push(principal.userId)
    return { principal, subject }
  }

  test('an account with no profile reads nulls; saves change only the fields named', async () => {
    const { principal } = await user()
    expect(await readUserProfile(connection.db, principal)).toEqual({
      displayName: null,
      name: null,
      photo: null,
      updatedAt: null,
    })
    const named = await saveUserProfile(connection.db, principal, { name: 'Octy' })
    expect(named).toMatchObject({ name: 'Octy', photo: null })
    await saveUserProfile(connection.db, principal, { photo: PHOTO })
    expect(await readUserProfile(connection.db, principal)).toMatchObject({
      name: 'Octy',
      photo: PHOTO,
    })
    await saveUserProfile(connection.db, principal, { photo: null })
    expect(await readUserProfile(connection.db, principal)).toMatchObject({
      name: 'Octy',
      photo: null,
    })
  })

  test('is called by the typed name, else by the one from sign-up', async () => {
    const { principal } = await user('Sam Carter')
    const called = async () => [
      (await readUserProfile(connection.db, principal)).displayName,
      await getUserDisplayName(connection.db, principal),
    ]
    expect(await called()).toEqual(['Sam Carter', 'Sam Carter'])
    const saved = await saveUserProfile(connection.db, principal, { name: 'Sam' })
    expect(saved).toMatchObject({ displayName: 'Sam', name: 'Sam' })
    expect(await called()).toEqual(['Sam', 'Sam'])
    const cleared = await saveUserProfile(connection.db, principal, { name: null })
    expect(cleared).toMatchObject({ displayName: 'Sam Carter', name: null })
    expect(await called()).toEqual(['Sam Carter', 'Sam Carter'])
  })

  test('the table refuses a photo that is not a bounded image data URL', async () => {
    const { principal } = await user()
    for (const photo of [
      'https://example.test/me.png',
      'data:image/svg+xml;base64,AA',
      `data:image/png;base64,${'A'.repeat(350_001)}`,
    ])
      await expect(saveUserProfile(connection.db, principal, { photo })).rejects.toThrow()
    await expect(
      saveUserProfile(connection.db, principal, { name: 'x'.repeat(41) })
    ).rejects.toThrow()
  })

  test('a deleted account loses its profile and can no longer save one', async () => {
    const { principal, subject } = await user()
    await saveUserProfile(connection.db, principal, { name: 'Gone', photo: PHOTO })
    await deleteAccountForAuthIdentity(connection.db, { provider: 'better-auth', subject })
    const rows = await connection.db
      .select()
      .from(userProfiles)
      .where(eq(userProfiles.userId, principal.userId))
    expect(rows).toEqual([])
    expect(await saveUserProfile(connection.db, principal, { name: 'Back' })).toBeNull()
    expect((await readUserProfile(connection.db, principal)).name).toBeNull()
  })
})
