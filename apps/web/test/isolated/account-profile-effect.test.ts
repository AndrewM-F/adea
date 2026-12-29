// Pins the account profile routes (/api/v1/account/profile and /profile/photo) on the Effect
// request boundary. The route modules are called directly; the principal, the application database
// and the @adea-ai/db profile store are controlled here, so every status and body is decided by
// this file. Runs in its own process because it replaces shared modules; it needs no database.
import { withNativeAuthorityPorts } from '../helpers/native-authority-ports'
import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test'
import { Effect } from 'effect'

import { requestDatabaseLayer } from '../../src/server/effect/database'

mock.module('@tanstack/solid-router', () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
}))
mock.module('server-only', () => ({}))

type Stored = {
  displayName: string | null
  name: string | null
  photo: string | null
  updatedAt: Date | null
}
const fixtures = {
  principal: true,
  temporary: false,
  email: undefined as string | undefined,
  disabled: false,
  stored: { displayName: 'Sam Carter', name: null, photo: null, updatedAt: null } as Stored,
  saves: [] as unknown[],
}

mock.module(
  '../../src/server/workspace-principal',
  withNativeAuthorityPorts(() => ({
    resolveWorkspacePrincipal: async (_request: Request) =>
      fixtures.principal
        ? {
            clearTemporaryCredential: false,
            ...(fixtures.email ? { email: fixtures.email } : {}),
            principal: { kind: 'user' as const, userId: 'user-one' },
            sessionRotated: false,
            temporary: fixtures.temporary,
          }
        : null,
  }))
)

const sentinelDatabase = { sentinel: 'account-profile-db' }
mock.module('../../src/server/database', () => ({
  applicationDatabase: () => sentinelDatabase,
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(
      program,
      requestDatabaseLayer(() => sentinelDatabase)
    ),
}))

mock.module('@adea-ai/db', () => ({
  accountAgentDirectory: async () => ({ agents: [], nextCursor: null }),
  accountConversationInbox: async () => ({ conversations: [], nextCursor: null }),
  findAccountAgent: async () => null,
  findAccountConversation: async () => null,
  accountGlance: async () => ({ needsYou: 0, working: 0 }),
  accountWorkspaceSummaries: async () => [],
  readUserProfile: async (database: unknown, principal: { userId: string }) => {
    expect(database).toBe(sentinelDatabase)
    expect(principal.userId).toBe('user-one')
    return fixtures.stored
  },
  saveUserProfile: async (_database: unknown, _principal: unknown, patch: Partial<Stored>) => {
    fixtures.saves.push(patch)
    if (fixtures.disabled) return null
    fixtures.stored = {
      ...fixtures.stored,
      ...patch,
      displayName: patch.name ?? 'Sam Carter',
      updatedAt: new Date('2026-12-20T00:00:00.000Z'),
    }
    return fixtures.stored
  },
}))

type Handler = (context: { request: Request }) => Promise<Response>
type Route = { options: { server: { handlers: Record<string, Handler> } } }
let profile: Route
let photo: Route

beforeAll(async () => {
  profile = ((await import('../../src/start/routes/api/v1/account/profile')) as { Route: Route })
    .Route
  photo = (
    (await import('../../src/start/routes/api/v1/account/profile/photo')) as { Route: Route }
  ).Route
})

afterEach(() => {
  fixtures.principal = true
  fixtures.temporary = false
  fixtures.email = undefined
  fixtures.disabled = false
  fixtures.stored = { displayName: 'Sam Carter', name: null, photo: null, updatedAt: null }
  fixtures.saves.length = 0
})

const app = 'https://app.example.test'
const unavailable = { code: 'workspace_unavailable', message: 'Workspace unavailable' }
const invalid = { code: 'invalid_request', message: 'Invalid request' }

const get = () =>
  profile.options.server.handlers.GET!({ request: new Request(`${app}/api/v1/account/profile`) })
const post = (body: unknown) =>
  profile.options.server.handlers.POST!({
    request: new Request(`${app}/api/v1/account/profile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  })
const upload = (bytes: Uint8Array, type: string) =>
  photo.options.server.handlers.POST!({
    request: new Request(`${app}/api/v1/account/profile/photo`, {
      method: 'POST',
      headers: { 'content-type': type, 'content-length': String(bytes.byteLength) },
      body: bytes,
    }),
  })

/** A PNG header naming `width` × `height`: enough bytes for the size check. */
function png(width: number, height: number) {
  const bytes = new Uint8Array(33)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width)
  view.setUint32(20, height)
  return bytes
}

describe('GET /api/v1/account/profile', () => {
  test('answers the account profile, nulls when never set, private and no-store', async () => {
    const response = await get()
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(await response.json()).toEqual({
      profile: { displayName: 'Sam Carter', name: null, photo: null, updatedAt: null },
    })
  })

  test('names the email the account signs in with, also after a save', async () => {
    fixtures.email = 'octy@example.com'
    expect((await (await get()).json()).profile.email).toBe('octy@example.com')
    expect((await (await post({ name: 'Octy' })).json()).profile).toMatchObject({
      displayName: 'Octy',
      email: 'octy@example.com',
      name: 'Octy',
    })
  })

  test('no principal answers 401; a guest session answers 403 and reads nothing', async () => {
    fixtures.principal = false
    expect((await get()).status).toBe(401)
    fixtures.principal = true
    fixtures.temporary = true
    const guest = await get()
    expect(guest.status).toBe(403)
    expect(await guest.json()).toEqual(unavailable)
  })
})

describe('POST /api/v1/account/profile', () => {
  test('sets the name collapsed and trimmed, and clears it with an empty string', async () => {
    const set = await post({ name: '  Octy   Mahoney ' })
    expect(set.status).toBe(200)
    expect((await set.json()).profile).toMatchObject({ name: 'Octy Mahoney', photo: null })
    await post({ name: '' })
    expect(fixtures.saves).toEqual([{ name: 'Octy Mahoney' }, { name: null }])
  })

  test('clears the photo with photo: null, and never sets one', async () => {
    fixtures.stored.photo = 'data:image/png;base64,AAAA'
    const cleared = await post({ photo: null })
    expect((await cleared.json()).profile.photo).toBeNull()
    for (const body of [
      { photo: 'data:image/png;base64,AAAA' },
      { name: 'x'.repeat(41) },
      { name: 7 },
      { other: true },
      {},
      [],
      'not json',
    ]) {
      const refused = await post(body)
      expect(refused.status).toBe(400)
      expect(await refused.json()).toEqual(invalid)
    }
    expect(fixtures.saves).toEqual([{ photo: null }])
  })

  test('a guest is refused 403 and nothing is written; a deleted account answers 401', async () => {
    fixtures.temporary = true
    expect((await post({ name: 'x' })).status).toBe(403)
    expect(fixtures.saves).toEqual([])
    fixtures.temporary = false
    fixtures.disabled = true
    expect((await post({ name: 'x' })).status).toBe(401)
  })
})

describe('POST /api/v1/account/profile/photo', () => {
  test('stores a checked PNG as a data URL on the account', async () => {
    const bytes = png(192, 192)
    const response = await upload(bytes, 'image/png')
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.profile.photo).toBe(
      `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`
    )
    expect(fixtures.saves).toHaveLength(1)
  })

  test('refuses another type, bytes that are not the type named, and oversize images', async () => {
    const cases: Array<[Uint8Array, string, number, string]> = [
      [png(10, 10), 'image/gif', 415, 'profile_photo_unsupported_type'],
      [png(10, 10), 'image/svg+xml', 415, 'profile_photo_unsupported_type'],
      [png(10, 10), 'image/jpeg', 400, 'profile_photo_invalid_image'],
      [new Uint8Array([1, 2, 3]), 'image/png', 400, 'profile_photo_invalid_image'],
      [png(513, 100), 'image/png', 413, 'profile_photo_too_large'],
      [new Uint8Array(256 * 1024 + 1), 'image/png', 413, 'profile_photo_too_large'],
    ]
    for (const [bytes, type, status, code] of cases) {
      const response = await upload(bytes, type)
      expect({ type, status: response.status, code: (await response.json()).code }).toEqual({
        type,
        status,
        code,
      })
    }
    expect(fixtures.saves).toEqual([])
  })

  test('a guest cannot upload', async () => {
    fixtures.temporary = true
    expect((await upload(png(10, 10), 'image/png')).status).toBe(403)
    expect(fixtures.saves).toEqual([])
  })
})
