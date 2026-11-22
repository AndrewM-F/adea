import { describe, expect, test } from 'bun:test'
import { admitAgentProfilePin } from '../src/server/agent-profile-pin'
import { agentProfileChange, agentProfileMapping } from '../src/server/agent-profile-route'
import { requestDatabaseLayer } from '../src/server/effect/database'
import { runWriteRequest } from '../src/server/effect/boundary'
import type { AgentHqDatabase } from '@adea-ai/db'
import { Effect } from 'effect'
import type { ApiAgentProfileInput } from '@adea-ai/api-client'
import { DEVICE_LEAD_PROFILE_PIN, type AgentSummary } from '@adea-ai/types'

const suffix = '01JABCDEF0123456789ABCDEFG'
const profileId = `prf_${suffix}`
const profileVersion = `pfv_${suffix}`
const createdAt = '2026-10-07T00:00:00.000Z'

describe('Agent profile pin admission', () => {
  test('admits the exact device lead pin', () => {
    expect(() => admitAgentProfilePin(DEVICE_LEAD_PROFILE_PIN)).not.toThrow()
  })
  test('refuses every other pin: no served Control Plane resolves workspace profiles', () => {
    for (const pin of [
      { profileId, profileVersion },
      { profileId: DEVICE_LEAD_PROFILE_PIN.profileId, profileVersion },
      { profileId, profileVersion: DEVICE_LEAD_PROFILE_PIN.profileVersion },
    ])
      expect(() => admitAgentProfilePin(pin)).toThrow(
        expect.objectContaining({ code: 'CONTROL_PLANE_UNAVAILABLE', status: 503 })
      )
  })
})

const agent: AgentSummary = {
  id: 'agent-uuid',
  workspaceId: 'workspace-uuid',
  name: 'Engineer',
  lifecycleState: 'active',
  profile: { id: profileId, version: profileVersion, state: 'available', revision: 7 },
  presentationMetadata: {},
  createdAt,
  updatedAt: createdAt,
}
const repin = { ...DEVICE_LEAD_PROFILE_PIN, expectedRevision: 7 }
function request(body: unknown = repin) {
  return new Request('https://adea.example/api/profile', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}
function routeFixture(
  options: { role?: 'owner' | 'member' | 'outsider'; missingAgent?: boolean } = {}
) {
  const writes: ApiAgentProfileInput[] = []
  const principal = { kind: 'user' as const, userId: 'user-uuid' }
  return {
    writes,
    dependencies: {
      guard: () => null,
      resolvePrincipal: async () => ({
        principal,
        clearTemporaryCredential: false,
        sessionRotated: false,
        temporary: false,
      }),
      authorize: async (_principal: unknown, permission: string) =>
        options.role !== 'outsider' &&
        (permission === 'workspace.read' || options.role !== 'member'),
      json: (body: unknown, _resolution: unknown, _request: Request, init?: ResponseInit) =>
        Response.json(body, init),
      failure: (_request: Request, code: string, message: string, status: number) =>
        Response.json({ code, message }, { status }),
      invalid: () => Response.json({ code: 'invalid_request' }, { status: 400 }),
      unavailable: (_request: Request, status = 404) =>
        Response.json({ code: 'workspace_unavailable' }, { status }),
      read: async () => (options.missingAgent ? null : agent),
      persist: async (
        _database: unknown,
        _workspaceId: string,
        _agentId: string,
        _principal: unknown,
        input: ApiAgentProfileInput
      ) => {
        writes.push(input)
        return agent
      },
    },
  }
}
// The route provides the request's database (RequestDatabase); the fixture's read and persist ignore it.
const change = (deps: ReturnType<typeof routeFixture>, body?: unknown) => {
  const incoming = request(body)
  return runWriteRequest(
    Effect.provide(
      agentProfileChange(incoming, agent.workspaceId, agent.id, deps.dependencies),
      requestDatabaseLayer(() => ({}) as AgentHqDatabase)
    ),
    { request: incoming, mapping: agentProfileMapping(incoming, deps.dependencies) }
  )
}

describe('authorized profile mutation route', () => {
  test('re-pins to the built-in device lead profile', async () => {
    const deps = routeFixture()
    const response = await change(deps)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(deps.writes).toEqual([repin])
  })
  test('the device lead pin still needs workspace.update and the current revision', async () => {
    for (const [options, input, status] of [
      [{ role: 'member' as const }, repin, 403],
      [{}, { ...repin, expectedRevision: 6 }, 409],
    ] as const) {
      const deps = routeFixture(options)
      expect((await change(deps, input)).status).toBe(status)
      expect(deps.writes).toHaveLength(0)
    }
  })
  test('refuses unauthorized or unknown Agents', async () => {
    for (const [options, status] of [
      [{ role: 'member' as const }, 403],
      [{ role: 'outsider' as const }, 404],
      [{ missingAgent: true }, 404],
    ] as const) {
      const deps = routeFixture(options)
      expect((await change(deps)).status).toBe(status)
      expect(deps.writes).toHaveLength(0)
    }
  })
  test('rejects caller-asserted state, malformed references and stale edits', async () => {
    for (const [input, status] of [
      [{ ...repin, profileState: 'available' }, 400],
      [{ ...repin, profileVersion: 'latest' }, 400],
      [DEVICE_LEAD_PROFILE_PIN, 400],
      [{ ...repin, expectedRevision: 6 }, 409],
    ] as const) {
      const deps = routeFixture()
      expect((await change(deps, input)).status).toBe(status)
      expect(deps.writes).toHaveLength(0)
    }
  })
  test('a pin no Control Plane serves is refused and never persisted', async () => {
    const deps = routeFixture()
    const response = await change(deps, { profileId, profileVersion, expectedRevision: 7 })
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: 'CONTROL_PLANE_UNAVAILABLE' })
    expect(deps.writes).toHaveLength(0)
  })
})
