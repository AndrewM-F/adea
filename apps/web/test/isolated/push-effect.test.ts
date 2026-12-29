// Pins the notification routes (/api/v1/account/push/*, adea#431): who may call each one, what it
// refuses before it reads the database, and that no answer names more than the caller may know. The
// principal, the database and the @adea-ai/db queries are controlled here; the queries themselves
// are proven in packages/db/tests/integration/push.test.ts.
import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test'
import { Effect } from 'effect'
import { exportJWK, generateKeyPair } from 'jose'

import { requestDatabaseLayer } from '../../src/server/effect/database'
import { withNativeAuthorityPorts } from '../helpers/native-authority-ports'

mock.module('@tanstack/solid-router', () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
}))
mock.module('server-only', () => ({}))

const deviceId = '10000000-0000-4000-8000-000000000001'
const noticeId = '10000000-0000-4000-8000-000000000002'
const workspaceId = '10000000-0000-4000-8000-000000000003'
const taskId = '10000000-0000-4000-8000-000000000004'
const address = 'https://fcm.googleapis.com/fcm/send/abc'

const fixtures = {
  principal: true,
  sessionEnded: false,
  sessionId: 'session-one' as string | undefined,
  device: { id: deviceId, platform: 'web' } as unknown,
  notices: [] as unknown,
  opened: { state: 'unavailable' } as unknown,
  deliveries: [] as unknown,
  recording: () => {},
  /** What happens elsewhere while a device registers. */
  registered: () => {},
  calls: [] as [string, ...unknown[]][],
}
const record =
  (name: string, answer: () => unknown) =>
  async (_database: unknown, ...input: unknown[]) => {
    fixtures.calls.push([name, ...input])
    return answer()
  }

mock.module(
  '../../src/server/workspace-principal',
  withNativeAuthorityPorts(() => ({
    resolveWorkspacePrincipal: async () =>
      fixtures.principal
        ? {
            clearTemporaryCredential: false,
            principal: { kind: 'user' as const, userId: 'user-one' },
            ...(fixtures.sessionId ? { sessionId: fixtures.sessionId } : {}),
            sessionRotated: false,
            temporary: false,
          }
        : null,
  }))
)
mock.module('../../src/server/auth-service', () => ({
  accountSessionEnded: async () => fixtures.sessionEnded,
}))
mock.module('../../src/server/database', () => ({
  applicationDatabase: () => ({}),
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(
      program,
      requestDatabaseLayer(() => ({}))
    ),
}))
const actualDatabase = await import('@adea-ai/db')
mock.module('@adea-ai/db', () => ({
  ...actualDatabase,
  readPushDevice: record('read', () => fixtures.device),
  registerPushDevice: record('register', () => {
    fixtures.registered()
    return fixtures.device
  }),
  removeSessionPushDevices: record('remove-session', () => undefined),
  removePushDevice: record('remove', () => undefined),
  pendingPushNotices: record('pending', () => fixtures.notices),
  openPushNotice: record('open', () => fixtures.opened),
  recordPushNotice: record('record', () => {
    fixtures.recording()
    return fixtures.deliveries
  }),
  holdPushes: record('hold', () => undefined),
  pushGlanceTargets: async () => [],
  forgetPushAddresses: record('forget', () => undefined),
}))

/** The work the Worker keeps alive after its answer. */
const kept: Promise<unknown>[] = []
const { captureWaitUntil } = await import('../../src/server/background-task')
captureWaitUntil((work) => void kept.push(work))
afterAll(() => captureWaitUntil(undefined))

type Handler = (context: { request: Request; params?: unknown }) => Promise<Response>
const routes: Record<string, Record<string, Handler>> = {}
const app = 'https://app.example.test'
const desktopOrigin = 'http://127.0.0.1:4789'
const desktop = { origin: desktopOrigin, 'x-adea-client': 'desktop' }
const saved = {
  DESKTOP_AUTH_TRUSTED_ORIGINS: process.env.DESKTOP_AUTH_TRUSTED_ORIGINS,
  PUSH_VAPID_KEY: process.env.PUSH_VAPID_KEY,
}
let webKey = ''

const load = async (name: string, path: string) => {
  const { Route } = (await import(`../../src/start/routes/api/v1/account/${path}`)) as {
    Route: { options: { server: { handlers: Record<string, Handler> } } }
  }
  routes[name] = Route.options.server.handlers
}

beforeAll(async () => {
  await load('status', 'push')
  await load('devices', 'push/devices')
  await load('device', 'push/devices/$deviceId')
  await load('pending', 'push/devices/$deviceId/notices')
  await load('notice', 'push/notices/$noticeId')
  await load('activity', 'push/activity')
  const pair = await generateKeyPair('ES256', { extractable: true })
  webKey = JSON.stringify(await exportJWK(pair.privateKey))
})

afterEach(() => {
  fixtures.principal = true
  fixtures.sessionEnded = false
  fixtures.sessionId = 'session-one'
  fixtures.device = { id: deviceId, platform: 'web' }
  fixtures.notices = []
  fixtures.opened = { state: 'unavailable' }
  fixtures.registered = () => {}
  fixtures.recording = () => {}
  fixtures.calls.length = 0
  kept.length = 0
  for (const [name, value] of Object.entries(saved))
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
})

function call(
  route: string,
  method: string,
  {
    body,
    headers = {},
    params,
  }: { body?: unknown; headers?: Record<string, string>; params?: unknown } = {}
) {
  const request = new Request(`${app}/api/v1/account/push`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return routes[route]![method]!({ request, params })
}

const register = (body: unknown) => call('devices', 'POST', { body })
const open = async () => (await call('notice', 'GET', { params: { noticeId } })).json()

const every: [string, string, object][] = [
  ['status', 'GET', {}],
  ['devices', 'POST', { body: { platform: 'web', address } }],
  ['device', 'DELETE', { params: { deviceId } }],
  ['pending', 'GET', { params: { deviceId } }],
  ['notice', 'GET', { params: { noticeId } }],
  ['activity', 'POST', { body: { kind: 'completed', eventKey: 'a'.repeat(43) } }],
]

describe('notification routes', () => {
  test('refuse a signed-out caller and an untrusted desktop before any query', async () => {
    process.env.PUSH_VAPID_KEY = webKey
    for (const [route, method, input] of every) {
      const untrusted = await call(route, method, {
        ...input,
        headers: { origin: 'https://attacker.example', 'x-adea-client': 'desktop' },
      })
      expect(untrusted.status).toBe(403)
      fixtures.principal = false
      expect((await call(route, method, input)).status).toBe(401)
      fixtures.principal = true
    }
    expect(fixtures.calls).toEqual([])
  })

  test('say what this deployment can send to, and never its private key', async () => {
    expect(await (await call('status', 'GET')).json()).toEqual({
      platforms: [],
      publicKey: null,
      device: null,
    })
    process.env.PUSH_VAPID_KEY = webKey
    const response = await call('status', 'GET')
    const text = await response.text()
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(JSON.parse(text).platforms).toEqual(['web'])
    expect(text).not.toContain(JSON.parse(webKey).d)
  })

  test('register only what a configured service can reach', async () => {
    expect((await register({ platform: 'web', address })).status).toBe(404)
    process.env.PUSH_VAPID_KEY = webKey
    expect((await register({ platform: 'web', address: 'https://evil.test/x' })).status).toBe(400)
    expect(fixtures.calls).toEqual([])
    expect((await register({ platform: 'web', address })).status).toBe(200)
    fixtures.device = null
    expect((await register({ platform: 'web', address })).status).toBe(401)
  })

  test('register only for a sign-in whose end can end the registration', async () => {
    process.env.PUSH_VAPID_KEY = webKey
    // A desktop session names no sign-in of a browser or phone app.
    fixtures.sessionId = undefined
    expect((await register({ platform: 'web', address })).status).toBe(403)
    expect(fixtures.calls).toEqual([])
    fixtures.sessionId = 'session-one'
    expect((await register({ platform: 'web', address })).status).toBe(200)
    expect(fixtures.calls[0]?.[2]).toMatchObject({ sessionId: 'session-one' })
  })

  test('keep no registration of a sign-in that ended while it was made', async () => {
    process.env.PUSH_VAPID_KEY = webKey
    fixtures.registered = () => {
      fixtures.principal = false
      fixtures.sessionEnded = true
    }
    expect((await register({ platform: 'web', address })).status).toBe(401)
    expect(fixtures.calls.map(([name]) => name)).toEqual(['register', 'remove-session'])
    expect(fixtures.calls[1]?.[1]).toBe('session-one')
  })

  test('keep the registration when nobody can say whether its sign-in still stands', async () => {
    process.env.PUSH_VAPID_KEY = webKey
    // A failed read of the sign-in names nobody, as a sign-in that ended does.
    fixtures.registered = () => {
      fixtures.principal = false
    }
    expect((await register({ platform: 'web', address })).status).toBe(200)
    expect(fixtures.calls.map(([name]) => name)).toEqual(['register'])
  })

  test('tell a device that was removed to stop', async () => {
    fixtures.notices = null
    const response = await call('pending', 'GET', { params: { deviceId } })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ registered: false, notices: [] })
    expect((await call('pending', 'GET', { params: { deviceId: 'x' } })).status).toBe(400)
  })

  test('open a notice where the server says, and say no more of one it refuses', async () => {
    expect(await open()).toEqual({ state: 'unavailable', href: '/home' })
    fixtures.opened = {
      state: 'open',
      kind: 'awaiting_approval',
      link: { workspaceId, taskId },
    }
    expect(await open()).toEqual({
      state: 'open',
      kind: 'awaiting_approval',
      href: `/tasks/${workspaceId}/${taskId}`,
    })
  })

  test('take activity from the desktop app alone, for its own person alone', async () => {
    process.env.PUSH_VAPID_KEY = webKey
    const body = { kind: 'completed', eventKey: 'a'.repeat(43) }
    expect((await call('activity', 'POST', { body })).status).toBe(403)
    const other = { ...body, userId: 'user-two' }
    expect((await call('activity', 'POST', { body: other, headers: desktop })).status).toBe(400)
    expect(fixtures.calls).toEqual([])
    expect((await call('activity', 'POST', { body, headers: desktop })).status).toBe(200)
    expect(fixtures.calls[0]).toEqual([
      'record',
      { kind: 'completed', eventKey: `desktop:${body.eventKey}`, link: {}, userId: 'user-one' },
    ])
  })

  test('answer the desktop app before a slow service has, and go on without the request', async () => {
    process.env.PUSH_VAPID_KEY = webKey
    const push = { deviceId, platform: 'web', address, channel: null, noticeId, kind: 'completed' }
    fixtures.deliveries = [push]
    const service = Promise.withResolvers<Response>()
    const sending = spyOn(globalThis, 'fetch').mockImplementation((() => service.promise) as never)
    try {
      const body = { kind: 'completed', eventKey: 'a'.repeat(43) }
      const answer = call('activity', 'POST', { body, headers: desktop })
      expect(await Promise.race([answer.then(({ status }) => status), Bun.sleep(500)])).toBe(200)
      expect(fixtures.calls.map(([name]) => name)).toEqual(['record'])
      service.resolve(new Response(null, { status: 503, headers: { 'retry-after': '3600' } }))
      await Promise.all(kept)
      expect(fixtures.calls.at(-1)).toEqual(['hold', [push]])
    } finally {
      service.resolve(new Response())
      sending.mockRestore()
      fixtures.deliveries = []
    }
  })

  test('say so when the activity could not be recorded, so the desktop app asks again', async () => {
    process.env.PUSH_VAPID_KEY = webKey
    fixtures.recording = () => {
      throw new Error('unavailable')
    }
    const body = { kind: 'completed', eventKey: 'a'.repeat(43) }
    await expect(call('activity', 'POST', { body, headers: desktop })).rejects.toThrow(
      'unavailable'
    )
  })

  test('leave an update its busy service did not take for the next summary', async () => {
    process.env.PUSH_VAPID_KEY = webKey
    const push = { deviceId, platform: 'web', address, channel: null, noticeId, kind: 'completed' }
    fixtures.deliveries = [push]
    const sending = spyOn(globalThis, 'fetch').mockImplementation(
      (async () => new Response(null, { status: 429, headers: { 'retry-after': '3600' } })) as never
    )
    try {
      const body = { kind: 'completed', eventKey: 'a'.repeat(43) }
      const response = await call('activity', 'POST', { body, headers: desktop })
      expect(response.status).toBe(200)
      await Promise.all(kept)
      expect(fixtures.calls.at(-1)).toEqual(['hold', [push]])
    } finally {
      sending.mockRestore()
      fixtures.deliveries = []
    }
  })
})
