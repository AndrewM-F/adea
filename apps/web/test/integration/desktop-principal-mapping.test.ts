// The principal mapping resolves the caller on every authenticated request. Its display-name
// backfill used to be an UPDATE round trip each time, although it almost never matches a row:
// the lookup now reports which users already store a name, and the backfill is skipped for them.
import { expect, mock, test } from 'bun:test'
import { requestDatabaseLayer } from '../../src/server/effect/database'
import { Effect } from 'effect'

const updates: Array<Readonly<{ displayName: string; userId: string }>> = []
const stored = new Map<string, string | null>([
  ['named-user', 'Operator'],
  ['unnamed-user', null],
])

mock.module('server-only', () => ({}))
const actualDb = await import('@adea-ai/db')
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  findUserPrincipalsByAuthIdentity: async (
    _database: unknown,
    identity: Readonly<{ subject: string }>,
    options: Readonly<{ onNamed?: (userId: string) => void }> = {}
  ) => {
    if (stored.get(identity.subject)) options.onNamed?.(identity.subject)
    return [{ kind: 'user' as const, userId: identity.subject }]
  },
  setUserDisplayNameIfMissing: async (
    _database: unknown,
    input: Readonly<{ displayName: string; userId: string }>
  ) => {
    updates.push(input)
  },
}))
mock.module('../../src/server/database', () => ({
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(
      program,
      requestDatabaseLayer(() => ({}))
    ),
}))

const { desktopPrincipalMapping } = await import('../../src/server/desktop-auth')
const { resolveOrProvisionDesktopPrincipal } = await import('../../src/server/desktop-principal')

const authentication = (subject: string) => ({
  identity: { provider: 'better-auth', subject },
  profile: { displayName: 'Operator', email: 'operator@example.com' },
  session: { expiresAt: '2030-01-01T00:00:00.000Z', id: 'provider-session' },
})

test('a user who already has a display name costs no backfill write', async () => {
  updates.length = 0
  expect(
    await resolveOrProvisionDesktopPrincipal(
      authentication('named-user'),
      desktopPrincipalMapping(() => ({}) as never)
    )
  ).toEqual({ kind: 'user', userId: 'named-user' })
  expect(updates).toEqual([])
})

test('a user without one is still backfilled from the account profile', async () => {
  updates.length = 0
  expect(
    await resolveOrProvisionDesktopPrincipal(
      authentication('unnamed-user'),
      desktopPrincipalMapping(() => ({}) as never)
    )
  ).toEqual({ kind: 'user', userId: 'unnamed-user' })
  expect(updates).toEqual([{ displayName: 'Operator', userId: 'unnamed-user' }])
})
