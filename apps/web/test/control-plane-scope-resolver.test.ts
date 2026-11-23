// Pins the Control Plane scope resolver (ADR 0013) after it moved onto the Effect read helper
// (adea#286 slice 12). The database calls are replaced; the resolver, its Effect read and the
// facade are the real ones. The resolver is lazy: it touches no database until it is called, which
// is what keeps "authorize the Adea workspace first, then resolve scope ids" true for every caller.
import { describe, expect, mock, test } from 'bun:test'

mock.module('server-only', () => ({}))

type Call = { name: string; args: unknown[] }
const calls: Call[] = []
let scopeAnswer: unknown = null
let scopeFailure: unknown = undefined

const actualDb = await import('@adea-ai/db')
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  controlPlaneScopeIds: async (...args: unknown[]) => {
    calls.push({ name: 'controlPlaneScopeIds', args })
    if (scopeFailure !== undefined) throw scopeFailure
    return scopeAnswer
  },
  markWorkspaceControlPlaneUsed: async (...args: unknown[]) => {
    calls.push({ name: 'markWorkspaceControlPlaneUsed', args })
  },
}))

const { controlPlaneScopeResolver } = await import('../src/server/control-plane-scope')
// The request's client as RequestDatabase builds it, over the same mocked application database.
const { makeRequestDatabase } = await import('../src/server/effect/database')
const requestClient = makeRequestDatabase(() => {
  calls.push({ name: 'applicationDatabase', args: [] })
  return { label: 'db' } as never
}).client

const SCOPE = { workspaceId: 'wsp_01JABCDEF0123456789ABCDEFG', projectId: undefined }

describe('controlPlaneScopeResolver', () => {
  test('touches no database until the scope is resolved', () => {
    calls.length = 0
    controlPlaneScopeResolver('11111111-1111-4111-8111-111111111111', undefined, requestClient)
    expect(calls).toEqual([])
  })

  test('a mapped workspace answers its scope with the write hook bound to that workspace', async () => {
    calls.length = 0
    scopeAnswer = SCOPE
    scopeFailure = undefined
    const scope = await controlPlaneScopeResolver('ws-1', undefined, requestClient)()
    expect(scope).toMatchObject({ workspaceId: SCOPE.workspaceId })
    expect(typeof scope?.beforeMutation).toBe('function')
    expect(calls.map((call) => call.name)).toEqual(['applicationDatabase', 'controlPlaneScopeIds'])
    await scope?.beforeMutation?.()
    expect(calls.at(-1)).toMatchObject({
      name: 'markWorkspaceControlPlaneUsed',
      args: [{ label: 'db' }, 'ws-1'],
    })
  })

  test('an unmapped workspace answers null, and a project scope is looked up with its project', async () => {
    scopeAnswer = null
    scopeFailure = undefined
    expect(await controlPlaneScopeResolver('ws-1', undefined, requestClient)()).toBeNull()
    calls.length = 0
    scopeAnswer = SCOPE
    await controlPlaneScopeResolver('ws-1', 'prj-1', requestClient)()
    expect(calls.find((call) => call.name === 'controlPlaneScopeIds')?.args[1]).toEqual({
      workspaceId: 'ws-1',
      projectId: 'prj-1',
    })
  })

  test('a database fault rejects with the original error, not an absence', async () => {
    const boom = new Error('database is down')
    scopeFailure = boom
    await expect(controlPlaneScopeResolver('ws-1', undefined, requestClient)()).rejects.toBe(boom)
    scopeFailure = undefined
  })
})
