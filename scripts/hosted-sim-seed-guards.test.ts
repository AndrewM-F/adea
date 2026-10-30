import { expect, test } from 'bun:test'

import {
  assertPrivateDirectory,
  assertOperatorAttributes,
  assertResumableReceipt,
  assertSameDirectoryIdentity,
  assertPrivateOutputParent,
  assertRecoverableInitialReceipt,
  assertNoExistingAccount,
  assertOperatorRole,
  assertRehearsalDatabaseUrl,
  buildRehearsalAuthUrl,
  REHEARSAL_SEED_LOCK_KEY,
  operationDisplayName,
  reconcileApplicationIdentity,
  reconcileProviderAccount,
  withRehearsalSeedLock,
  verificationRequestSearch,
  workspaceIdempotencyKey,
} from './hosted-sim-seed-guards'

const rehearsalUrl = (username = 'sim_auth_runtime') =>
  `postgresql://${username}:secret@tokaido.proxy.rlwy.net:23573/sim_rehearsal?sslmode=require`
const rehearsalAppOrigin = 'https://agent-sim-rehearsal-app.adea-ai.workers.dev'

test('accepts only the pinned TLS rehearsal database and expected runtime login', () => {
  expect(assertRehearsalDatabaseUrl(rehearsalUrl(), 'sim_auth_runtime').database).toBe(
    'sim_rehearsal'
  )
  for (const url of [
    rehearsalUrl().replace('tokaido.proxy.rlwy.net', 'production.example.test'),
    rehearsalUrl().replace(':23573/', ':5432/'),
    rehearsalUrl().replace('/sim_rehearsal?', '/production?'),
    rehearsalUrl().replace('?sslmode=require', '?sslmode=disable'),
    rehearsalUrl().replace('?sslmode=require', '?sslmode=require&sslmode=disable'),
    rehearsalUrl().replace('?sslmode=require', '?sslmode=require&ssl=disable'),
    rehearsalUrl().replace('?sslmode=require', '?sslmode=require&host=other.example.test'),
    rehearsalUrl().replace('?sslmode=require', '?sslmode=require&hostaddr=127.0.0.1'),
    rehearsalUrl().replace('?sslmode=require', '?sslmode=require&port=5432'),
    rehearsalUrl().replace('?sslmode=require', '?sslmode=require&dbname=production'),
    rehearsalUrl('sim_app_runtime'),
  ]) {
    expect(() => assertRehearsalDatabaseUrl(url, 'sim_auth_runtime')).toThrow()
  }
})

test('runtime logins cannot be used as the workspace seed operator', () => {
  for (const role of [
    'sim_host',
    'sim_launch_runtime',
    'sim_app_runtime',
    'sim_auth_runtime',
    '',
  ]) {
    expect(() => assertOperatorRole(role, 'reviewed_rehearsal_operator')).toThrow()
  }
  expect(() => assertOperatorRole('unreviewed_operator', 'reviewed_rehearsal_operator')).toThrow()
  expect(() =>
    assertOperatorRole('reviewed_rehearsal_operator', 'reviewed_rehearsal_operator')
  ).not.toThrow()
  expect(() => assertOperatorRole('postgres', 'postgres')).not.toThrow()
  expect(() => assertOperatorRole('other_admin', 'postgres')).toThrow()
  expect(() => assertOperatorAttributes({ superuser: true, canLogin: true })).not.toThrow()
  expect(() => assertOperatorAttributes({ superuser: false, canLogin: true })).toThrow()
  expect(() => assertOperatorAttributes({ superuser: true, canLogin: false })).toThrow()
})

test('auth requests and verification links are pinned to exact parsed origins and paths', () => {
  expect(buildRehearsalAuthUrl('/sign-up/email', rehearsalAppOrigin).href).toBe(
    `${rehearsalAppOrigin}/api/auth/sign-up/email`
  )
  const tokenSearch =
    '?token=secret-token&callbackURL=https%3A%2F%2Fagent-sim-rehearsal-app.adea-ai.workers.dev'
  expect(
    verificationRequestSearch(
      `${rehearsalAppOrigin}/api/auth/verify-email${tokenSearch}`,
      rehearsalAppOrigin
    )
  ).toBe(tokenSearch)
  expect(() => buildRehearsalAuthUrl('/verify-email', rehearsalAppOrigin, '//evil.test')).toThrow()
  expect(() => buildRehearsalAuthUrl('/verify-email', rehearsalAppOrigin)).toThrow()
  expect(() => buildRehearsalAuthUrl('/sign-in/email', rehearsalAppOrigin, '?token=t')).toThrow()
  expect(() => buildRehearsalAuthUrl('/verify-email', 'http://127.0.0.1:4789')).toThrow()
  for (const url of [
    `https://evil.test/${rehearsalAppOrigin}/api/auth/verify-email?token=t`,
    `${rehearsalAppOrigin}.evil.test/api/auth/verify-email?token=t`,
    `https://user@${new URL(rehearsalAppOrigin).host}/api/auth/verify-email?token=t`,
    `${rehearsalAppOrigin}/api/auth/verify-email.evil?token=t`,
    `http://${new URL(rehearsalAppOrigin).host}/api/auth/verify-email?token=t`,
    `${rehearsalAppOrigin}/api/auth/verify-email?token=t&token=other`,
    `${rehearsalAppOrigin}/api/auth/verify-email?token=t&callbackURL=https%3A%2F%2Fevil.test`,
  ]) {
    expect(() => verificationRequestSearch(url, rehearsalAppOrigin)).toThrow()
  }
})

test('operation receipt is resumable only while incomplete and owned provider identity matches', () => {
  const receipt = {
    operationId: '7bfa37b3-6e0e-42c3-9d5d-20b7db539dcf',
    createdAt: '2026-10-30T16:00:00.000Z',
    status: 'pending' as const,
  }
  expect(() => assertResumableReceipt(receipt)).not.toThrow()
  const name = operationDisplayName(receipt.operationId)
  expect(name).toContain(receipt.operationId)
  expect(workspaceIdempotencyKey(receipt.operationId)).toContain(receipt.operationId)
  expect(
    reconcileProviderAccount(receipt, {
      id: 'provider-user-1',
      name,
      createdAt: '2026-10-30T16:00:01.000Z',
    })
  ).toBe('provider-user-1')
  expect(() =>
    reconcileProviderAccount({ ...receipt, providerUserId: 'provider-user-1' }, null)
  ).toThrow(/missing/)
  expect(() =>
    reconcileProviderAccount(
      { ...receipt, providerUserId: 'other-user' },
      {
        id: 'provider-user-1',
        name,
        createdAt: '2026-10-30T16:00:01.000Z',
      }
    )
  ).toThrow(/does not match/)
  expect(() =>
    reconcileProviderAccount(receipt, {
      id: 'collision-user',
      name: 'Someone Else',
      createdAt: '2026-10-30T16:00:01.000Z',
    })
  ).toThrow(/does not match/)
  expect(() => assertResumableReceipt({ ...receipt, status: 'complete' })).toThrow(
    /already complete/
  )
})

test('identity reconciliation refuses duplicates and private-directory replacement', () => {
  expect(reconcileApplicationIdentity('provider-user-1', [])).toBeNull()
  expect(reconcileApplicationIdentity('provider-user-1', ['app-user-1'])).toBe('app-user-1')
  expect(() => reconcileApplicationIdentity('provider-user-1', ['a', 'b'])).toThrow(/multiple/)
  expect(() =>
    assertPrivateDirectory({ isDirectory: true, isSymbolicLink: false, mode: 0o700, uid: 10 }, 10)
  ).not.toThrow()
  expect(() =>
    assertPrivateDirectory({ isDirectory: true, isSymbolicLink: true, mode: 0o700, uid: 10 }, 10)
  ).toThrow(/owner-only/)
  expect(() => assertSameDirectoryIdentity({ dev: 1, ino: 2 }, { dev: 1, ino: 3 })).toThrow(
    /changed/
  )
  expect(() =>
    assertPrivateOutputParent({ isDirectory: true, isSymbolicLink: false, mode: 0o777 })
  ).toThrow(/shared-writable/)
  expect(() =>
    assertPrivateOutputParent({ isDirectory: true, isSymbolicLink: false, mode: 0o1777 })
  ).not.toThrow()
  expect(
    assertRecoverableInitialReceipt(['receipt.7bfa37b3-6e0e-42c3-9d5d-20b7db539dcf.tmp'])
  ).toContain('.tmp')
  expect(() =>
    assertRecoverableInitialReceipt([
      'receipt.7bfa37b3-6e0e-42c3-9d5d-20b7db539dcf.tmp',
      'password',
    ])
  ).toThrow(/exactly one/)
  expect(() => assertRecoverableInitialReceipt(['receipt.bad.tmp'])).toThrow(/exactly one/)
})

test('concurrent seed operation fails while the account-scoped lock is held', async () => {
  let locked = false
  let releaseAction!: () => void
  const actionGate = new Promise<void>((resolve) => (releaseAction = resolve))
  const observedLocks: unknown[][] = []
  const transaction = async <T>(
    run: (
      query: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>
    ) => Promise<T>
  ) => {
    try {
      return await run(async (strings, ...values) => {
        observedLocks.push(values)
        expect(strings.join('')).toContain('pg_try_advisory_xact_lock')
        if (locked) return [{ acquired: false }]
        locked = true
        return [{ acquired: true }]
      })
    } finally {
      locked = false
    }
  }
  let firstActionStarted!: () => void
  const started = new Promise<void>((resolve) => (firstActionStarted = resolve))
  const first = withRehearsalSeedLock(transaction, async () => {
    firstActionStarted()
    await actionGate
    return 'done'
  })
  await started
  let secondActionCalled = false
  await expect(
    withRehearsalSeedLock(transaction, async () => {
      secondActionCalled = true
      return 'unexpected'
    })
  ).rejects.toThrow(/another rehearsal seed operation is active/i)
  expect(secondActionCalled).toBe(false)
  releaseAction()
  await expect(first).resolves.toBe('done')
  expect(observedLocks).toEqual([
    [REHEARSAL_SEED_LOCK_KEY.first, REHEARSAL_SEED_LOCK_KEY.second],
    [REHEARSAL_SEED_LOCK_KEY.first, REHEARSAL_SEED_LOCK_KEY.second],
  ])
})

test('an existing account address is a hard collision and empty inventory is allowed', () => {
  expect(() => assertNoExistingAccount([])).not.toThrow()
  expect(() => assertNoExistingAccount([{ id: 'existing-id' }])).toThrow(/collision/)
})
