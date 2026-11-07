import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { getMigrations } from 'better-auth/db/migration'
import { Pool } from 'pg'

import type { AccountDeletionHook } from '../../src/better-auth-options'
import { createRecordingAuthDelivery } from '../../src/delivery'
import { createBetterAuthService, handleAuthRequest } from '../../src/server'

// Self-service account deletion through the request path the web route calls, against a
// disposable loopback PostgreSQL schema. The application hook is a local fake here; the
// application side runs for real in packages/db/tests/integration/account-deletion.test.ts.
const databaseUrl = process.env.AUTH_POSTGRES_TEST_URL
const origin = 'https://app.example.test'
const password = 'account deletion password long enough'

let admin: Pool | undefined
let schema: string | undefined
let environment: Record<string, string> = {}

function request(
  path: string,
  init: { body?: unknown; cookie?: string; method?: string } = {}
): Request {
  const headers = new Headers({ origin })
  if (init.body !== undefined) headers.set('content-type', 'application/json')
  if (init.cookie) headers.set('cookie', init.cookie)
  return new Request(`${origin}/api/auth/${path}`, {
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    headers,
    method: init.method ?? 'POST',
  })
}

function sessionCookie(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0]!)
    .filter((value) => value.includes('session_token'))
    .join('; ')
}

async function send(
  method: 'GET' | 'POST',
  path: string,
  init: { body?: unknown; cookie?: string } = {},
  accountDeletion?: AccountDeletionHook
): Promise<Response> {
  return handleAuthRequest(method, request(path, { ...init, method }), path, environment, {
    delivery: createRecordingAuthDelivery().delivery,
    ...(accountDeletion ? { accountDeletion } : {}),
  })
}

/** Signs up a fresh account and returns its session cookie and Better Auth user id. */
async function account(label: string) {
  const email = `${label}-${crypto.randomUUID()}@example.test`
  const response = await send('POST', 'sign-up/email', {
    body: { email, name: label, password },
  })
  expect(response.status).toBe(200)
  const body = (await response.json()) as { user: { id: string } }
  return { cookie: sessionCookie(response), email, subject: body.user.id }
}

async function signedInSubject(cookie: string): Promise<string | null> {
  const response = await send('GET', 'get-session', { cookie })
  const body = (await response.json()) as { user?: { id: string } } | null
  return body?.user?.id ?? null
}

const acceptAll: AccountDeletionHook = async () => null
const refuseAll: AccountDeletionHook = async () => ({
  code: 'OWNS_WORKSPACES',
  message: 'This account owns workspaces besides its personal one.',
})

describe.skipIf(!databaseUrl)('account deletion request path (PostgreSQL)', () => {
  beforeAll(async () => {
    const target = new URL(databaseUrl!)
    if (!['localhost', '127.0.0.1', '::1'].includes(target.hostname)) {
      throw new Error('AUTH_POSTGRES_TEST_URL must use a loopback host and a disposable database')
    }
    schema = `auth_delete_${crypto.randomUUID().replaceAll('-', '')}`
    admin = new Pool({ connectionString: databaseUrl, max: 1 })
    await admin.query(`CREATE SCHEMA "${schema}"`)
    const url = new URL(databaseUrl!)
    url.searchParams.set('options', `-c search_path=${schema}`)
    environment = {
      AUTH_BASE_URL: origin,
      AUTH_DATABASE_URL: url.toString(),
      AUTH_EMAIL_VERIFICATION_REQUIRED: 'false',
      AUTH_SECRET: 'account-deletion-integration-secret-long-enough',
      AUTH_TRUSTED_ORIGINS: origin,
    }
    const service = createBetterAuthService(environment, createRecordingAuthDelivery().delivery)
    try {
      const options = (service.auth as unknown as { options: Parameters<typeof getMigrations>[0] })
        .options
      await (await getMigrations(options)).runMigrations()
    } finally {
      await service.close()
    }
  }, 60_000)

  afterAll(async () => {
    if (admin && schema) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await admin?.end()
    admin = undefined
  }, 30_000)

  test('without an application hook deletion is switched off', async () => {
    const { cookie, subject } = await account('no-hook')
    const response = await send('POST', 'delete-user', { body: { password }, cookie })
    expect(response.status).toBe(404)
    expect(await signedInSubject(cookie)).toBe(subject)
  })

  test('every delete needs the password, even from a brand-new session', async () => {
    const calls: string[] = []
    const hook: AccountDeletionHook = async ({ subject }) => {
      calls.push(subject)
      return null
    }
    const { cookie, subject } = await account('fresh')
    for (const body of [{}, { password: '' }, { password, token: 'emailed' }, { token: 'x' }]) {
      const response = await send('POST', 'delete-user', { body, cookie }, hook)
      expect(response.status).toBe(400)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(((await response.json()) as { code: string }).code).toBe('PASSWORD_REQUIRED')
    }
    const wrong = await send(
      'POST',
      'delete-user',
      { body: { password: 'not it at all' }, cookie },
      hook
    )
    expect(wrong.status).toBe(400)
    expect(((await wrong.json()) as { code: string }).code).toBe('INVALID_PASSWORD')
    expect(calls).toEqual([])
    expect(await signedInSubject(cookie)).toBe(subject)
  })

  test('a signed-out request cannot delete anything', async () => {
    const response = await send('POST', 'delete-user', { body: { password } }, acceptAll)
    expect(response.status).toBe(401)
  })

  test('an application refusal is a 409 and the account stays', async () => {
    const { cookie, email, subject } = await account('refused')
    const response = await send('POST', 'delete-user', { body: { password }, cookie }, refuseAll)
    expect(response.status).toBe(409)
    expect(((await response.json()) as { code: string }).code).toBe('OWNS_WORKSPACES')
    expect(await signedInSubject(cookie)).toBe(subject)
    const signIn = await send('POST', 'sign-in/email', { body: { email, password } })
    expect(signIn.status).toBe(200)
  })

  test('a deletion runs the hook once, then the account cannot sign in or use any old session', async () => {
    const calls: string[] = []
    const hook: AccountDeletionHook = async ({ subject }) => {
      calls.push(subject)
      return null
    }
    const { cookie, email, subject } = await account('deleted')
    const second = await send('POST', 'sign-in/email', { body: { email, password } })
    const otherCookie = sessionCookie(second)
    expect(await signedInSubject(otherCookie)).toBe(subject)

    const response = await send('POST', 'delete-user', { body: { password }, cookie }, hook)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ success: true, message: 'User deleted' })
    expect(calls).toEqual([subject])

    expect(await signedInSubject(cookie)).toBeNull()
    expect(await signedInSubject(otherCookie)).toBeNull()
    const signIn = await send('POST', 'sign-in/email', { body: { email, password } })
    expect(signIn.status).toBe(401)
    expect(sessionCookie(signIn)).toBe('')
    const rows = await admin!.query(
      `select count(*)::int as n from "${schema}"."user" where email = $1`,
      [email]
    )
    expect(rows.rows[0]).toEqual({ n: 0 })
  })
})
