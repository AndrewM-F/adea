import { describe, expect, test } from 'bun:test'
import { createExecutionScopeReaderHandler } from '../src/server/execution-scope-reader'

const workspaceId = 'wsp_01JABCDEF0123456789ABCDEFG'
const projectId = 'prj_01JABCDEF0123456789ABCDEFG'
const userId = '2b1a7e26-8c3f-4f4f-9a1e-77d19b7d5e11'
const plan = {
  executionPlanId: 'pln_01JABCDEF0123456789ABCDEFG',
  contentDigest: `sha256:${'a'.repeat(64)}`,
  schemaVersion: 2,
}
const NOW = Date.parse('2026-10-30T09:00:00.000Z')
const body = (overrides: Record<string, unknown> = {}) => ({
  workspaceId,
  principalId: 'svc_control-plane',
  callerPrincipalId: `user:${userId}`,
  executionScope: { schemaVersion: 1, kind: 'workspace' },
  executionPlan: plan,
  ...overrides,
})
const post = (value: unknown) =>
  new Request('https://adea.example/api/internal/pi-durable/execution-scope/current', {
    method: 'POST',
    body: typeof value === 'string' ? value : JSON.stringify(value),
  })

function handler(
  options: { verify?: (n: number) => boolean; grant?: unknown; reads?: unknown[] } = {}
) {
  let verifications = 0
  return createExecutionScopeReaderHandler({
    verify: async () => (options.verify ?? (() => true))(++verifications),
    read: async (input) => {
      options.reads?.push(input)
      return (
        options.grant === undefined ? { principalActive: true, grantActive: true } : options.grant
      ) as never
    },
    now: () => NOW,
  })
}

describe('execution scope reader', () => {
  test('answers a user caller with current facts that echo the exact request', async () => {
    const reads: unknown[] = []
    const response = await handler({ reads })(post(body()))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(await response.json()).toEqual({
      workspaceId,
      executionScope: { schemaVersion: 1, kind: 'workspace' },
      callerPrincipalId: `user:${userId}`,
      executionPlan: plan,
      principalActive: true,
      grantActive: true,
      allowedPrincipalIds: [`user:${userId}`],
      expiresAt: '2026-10-30T09:01:00.000Z',
    })
    expect(reads).toEqual([{ controlPlaneWorkspaceId: workspaceId, callerUserId: userId }])
  })

  test('the authenticated CP service is read as itself; a project scope is forwarded', async () => {
    const reads: unknown[] = []
    const response = await handler({
      reads,
      grant: { principalActive: true, grantActive: true, projectWorkspaceId: workspaceId },
    })(
      post(
        body({
          callerPrincipalId: 'svc_control-plane',
          executionScope: { schemaVersion: 1, kind: 'project', projectId },
        })
      )
    )
    expect(response.status).toBe(200)
    expect((await response.json()).projectWorkspaceId).toBe(workspaceId)
    expect(reads).toEqual([
      {
        controlPlaneWorkspaceId: workspaceId,
        controlPlaneProjectId: projectId,
        callerUserId: null,
      },
    ])
  })

  test('another service, malformed selectors, oversized bodies and failed proofs disclose nothing', async () => {
    for (const request of [
      post(body({ callerPrincipalId: 'svc_other' })),
      post(body({ extra: 1 })),
      post(body({ workspaceId: 'not-a-workspace' })),
      post(body({ executionScope: { schemaVersion: 1, kind: 'project', projectId: 'x' } })),
      post(body({ executionPlan: { ...plan, schemaVersion: 3 } })),
      post('x'.repeat(5000)),
      post('{'),
    ]) {
      const reads: unknown[] = []
      const response = await handler({ reads })(request)
      expect(response.status).toBe(404)
      expect(reads).toEqual([])
    }
    expect((await handler({ verify: () => false })(post(body()))).status).toBe(404)
    // A credential revoked between the read and the answer still discloses nothing.
    expect((await handler({ verify: (n) => n === 1 })(post(body()))).status).toBe(404)
    expect((await handler({ grant: null })(post(body()))).status).toBe(404)
    expect((await handler()(new Request('https://adea.example/x', { method: 'GET' }))).status).toBe(
      404
    )
  })
})
