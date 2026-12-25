// The relay holds a workspace's approval requests in one short queue. One person asking over and
// over must not fill it and lock everybody else's new browser or machine out.
import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { Effect } from 'effect'

import {
  PI_RELAY_SESSION_APPROVAL_LIMIT,
  PI_RELAY_SESSION_APPROVAL_PERSON_LIMIT,
  PI_RELAY_SESSION_APPROVAL_TTL_MS,
} from '@adea-ai/types/pi-device-relay'
import type { AgentHqDatabase } from '@adea-ai/db'

import { requestDatabaseLayer } from '../src/server/effect/database'

mock.module('server-only', () => ({}))

const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
let person = ''
let at = 0
const membership = () => ({ role: 'member', userId: person, workspaceId: WORKSPACE_ID })

const actualDb = await import('@adea-ai/db')
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  resolveTemporaryUserSession: async () => ({ kind: 'user', userId: person }),
  findWorkspaceMembershipAndScope: async () => ({
    membership: membership(),
    scope: { workspaceId: 'wsp_01JABCDEF0123456789ABCDEFG' },
  }),
  recordWorkspaceAuthorizationDecision: async () => undefined,
}))
const actualDatabase = await import('../src/server/database')
mock.module('../src/server/database', () => ({
  ...actualDatabase,
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(
      program,
      requestDatabaseLayer(() => ({}) as unknown as AgentHqDatabase)
    ),
}))

const { handlePiDeviceRelaySessionApprovals } = await import('../src/server/pi-device-relay-routes')
const { handleRelayObjectRequest, PiDeviceRelayHub } = await import('../src/server/pi-device-relay')

/** The real route in front of the real relay object, whose storage is a map. */
let hub: InstanceType<typeof PiDeviceRelayHub>
const namespace = {
  idFromName: (name: string) => name,
  get: () => ({
    fetch: (request: Request) =>
      handleRelayObjectRequest(hub, request, () => {
        throw new Error('no socket is opened here')
      }),
  }),
}
const key = (seed: number) => Buffer.alloc(32, seed).toString('base64url')

function ask(who: string, seed: number) {
  person = who
  return handlePiDeviceRelaySessionApprovals(
    new Request(`https://adea.test/api/v1/workspaces/${WORKSPACE_ID}/relay/session-approvals`, {
      method: 'POST',
      headers: { authorization: `Temporary adea_tmp_${'A'.repeat(43)}` },
      body: JSON.stringify({
        label: 'Browser',
        signingPublicKey: key(seed),
        encryptionPublicKey: key(seed + 100),
        encryptionKeySignature: Buffer.alloc(64, seed).toString('base64url'),
      }),
    }),
    { workspaceId: WORKSPACE_ID },
    { namespace }
  )
}

beforeEach(() => {
  at = Date.parse('2026-10-31T12:00:00.000Z')
  const stored = new Map<string, unknown>()
  hub = new PiDeviceRelayHub(
    {
      getWebSockets: () => [],
      acceptWebSocket: () => undefined,
      storage: {
        get: async (name: string) => structuredClone(stored.get(name)),
        put: async (name: string, value: unknown) => {
          stored.set(name, structuredClone(value))
        },
        delete: async (name: string) => stored.delete(name),
        list: async () => new Map(),
      },
    } as unknown as ConstructorParameters<typeof PiDeviceRelayHub>[0],
    1_000,
    () => at
  )
})

describe('relay approval requests', () => {
  test('one person cannot fill the queue: they are refused, and others still get in', async () => {
    const answers: number[] = []
    for (let seed = 1; seed <= PI_RELAY_SESSION_APPROVAL_LIMIT; seed += 1)
      answers.push((await ask('mallory', seed)).status)
    expect(answers.filter((status) => status === 201)).toHaveLength(
      PI_RELAY_SESSION_APPROVAL_PERSON_LIMIT
    )
    const refused = await ask('mallory', 50)
    expect(refused.status).toBe(429)
    expect(await refused.json()).toMatchObject({ code: 'RELAY_APPROVALS_PERSON_LIMIT' })

    expect((await ask('bob', 60)).status).toBe(201)
    // Once their requests lapse, the person may ask again.
    at += PI_RELAY_SESSION_APPROVAL_TTL_MS
    expect((await ask('mallory', 50)).status).toBe(201)
  })

  test('asking again from one browser answers the request that waits', async () => {
    const first = (await (await ask('alice', 1)).json()) as { requestId: string }
    for (let again = 0; again < PI_RELAY_SESSION_APPROVAL_PERSON_LIMIT + 1; again += 1) {
      const response = await ask('alice', 1)
      expect(response.status).toBe(201)
      expect(await response.json()).toMatchObject({ requestId: first.requestId })
    }
    expect(await hub.allSessionApprovals()).toHaveLength(1)
  })

  test('a queue filled by many people still says the workspace is full', async () => {
    for (let seed = 1; seed <= PI_RELAY_SESSION_APPROVAL_LIMIT; seed += 1)
      expect((await ask(`person-${seed}`, seed)).status).toBe(201)
    const refused = await ask('bob', 60)
    expect(refused.status).toBe(429)
    expect(await refused.json()).toMatchObject({ code: 'RELAY_APPROVALS_FULL' })
  })
})
