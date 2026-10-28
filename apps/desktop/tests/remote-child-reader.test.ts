import { expect, test } from 'bun:test'
import { createRemoteChildReader } from '../shell/src/dev-runtime/project-session/remote-child-reader'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const selector = {
  intentId: '00000000-0000-4000-8000-000000000004',
  delegationId: 'dlg_01ARZ3NDEKTSV4RRFFQ69G5FAV',
}
const session = {
  credential: 'fixture-only-not-a-real-session-credential',
  sessionId: 'fixture-session',
  expiresAt: '2100-01-01T00:00:00Z',
}
const payload = () => ({
  leadTurn: {
    schemaVersion: 'adea-lead-turn/v1',
    intentId: selector.intentId,
    availability: 'available',
  },
  childRemoteOwner: {
    delegationId: selector.delegationId,
    childExecutionId: 'exe_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    childAttemptId: 'att_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    runtimeConnectionId: 'rtc_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    nativeSessionId: 'ses_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    ownerInstanceId: '00000000-0000-4000-8000-000000000005',
    permission: 'none',
  },
})

test('desktop obtains the owner from its authenticated product endpoint', async () => {
  const read = createRemoteChildReader({
    cloudOrigin: 'https://product.example',
    shellOrigin: 'http://127.0.0.1:4789',
    scope,
    loadSession: async () => session,
    fetch: async (url, options) => {
      expect(String(url)).toBe(
        `https://product.example/api/v1/workspaces/${scope.workspaceId}/lead-turns/${selector.intentId}/children?targetDelegationId=${selector.delegationId}`
      )
      expect(options?.redirect).toBe('error')
      expect(new Headers(options?.headers).get('authorization')).toBe(
        `Desktop ${session.credential}`
      )
      return Response.json(payload())
    },
  })
  const { permission: _permission, ...owner } = payload().childRemoteOwner
  expect(await read(selector)).toEqual({
    workspaceId: scope.workspaceId,
    remote: { intentId: selector.intentId, ...owner },
  })
})

test('desktop refuses missing credentials, rejected reads and forged product evidence', async () => {
  for (const fault of [
    'missing',
    'expired',
    'revoked',
    'intent',
    'delegation',
    'permission',
    'extra',
    'oversized',
  ] as const) {
    const read = createRemoteChildReader({
      cloudOrigin: 'https://product.example',
      shellOrigin: 'http://127.0.0.1:4789',
      scope,
      loadSession: async () =>
        fault === 'missing'
          ? null
          : {
              ...session,
              expiresAt: fault === 'expired' ? '2000-01-01T00:00:00Z' : session.expiresAt,
            },
      fetch: async () => {
        const value = payload()
        if (fault === 'revoked') return new Response('', { status: 403 })
        if (fault === 'oversized') return new Response('x'.repeat(65537))
        if (fault === 'intent') value.leadTurn.intentId = '00000000-0000-4000-8000-000000000099'
        if (fault === 'delegation')
          value.childRemoteOwner.delegationId = 'dlg_01ARZ3NDEKTSV4RRFFQ69G5FAW'
        if (fault === 'permission') value.childRemoteOwner.permission = 'control'
        if (fault === 'extra') Object.assign(value.childRemoteOwner, { admissionDigest: 'private' })
        return Response.json(value)
      },
    })
    await expect(read(selector)).rejects.toThrow('REMOTE_CHILD_UNAVAILABLE')
  }
})
