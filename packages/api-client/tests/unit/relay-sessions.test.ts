import { expect, test } from 'bun:test'
import { createRelayMachineSessions } from '../../src/relay-sessions'

const session = {
  externalSessionId: 'xs_1',
  runtimeConnectionId: 'rc_1',
  state: 'active',
  recoverable: true,
  display: { origin: 'native_discovery', displayName: 'Fix the build' },
  freshness: { state: 'fresh', observedAt: '2026-10-31T12:00:00.000Z' },
  capabilitySummary: { version: 1, operations: [], controls: {} },
  limitations: [],
}

/** A machine that answers each sealed read with the page it is given, echoing the request. */
function machine(data: unknown, asked: unknown[] = []) {
  return async (request: { path: string; body?: unknown }) => {
    const body = request.body as { requestId: string; correlation: unknown; parameters: unknown }
    asked.push({ path: request.path, parameters: body.parameters })
    return {
      status: 200,
      body: { requestId: body.requestId, correlation: body.correlation, data },
      attestation: { result: null, plaintext: '' },
    }
  }
}

test("a machine's sessions are read there, read only, and only in the shape the contract allows", async () => {
  const asked: unknown[] = []
  const sessions = createRelayMachineSessions({
    call: machine({ externalSessions: [session], page: { nextCursor: 'c2' } }, asked) as never,
    workspaceId: 'wsp_1',
  })
  expect(await sessions.list({ limit: 20 })).toEqual({
    sessions: [
      {
        externalSessionId: 'xs_1',
        runtimeConnectionId: 'rc_1',
        state: 'active',
        recoverable: true,
        origin: 'native_discovery',
        displayName: 'Fix the build',
        observedAt: '2026-10-31T12:00:00.000Z',
      },
    ],
    nextCursor: 'c2',
  })
  expect(asked).toEqual([{ path: '/v1/external-sessions/list', parameters: { limit: 20 } }])
  await expect(sessions.list({ limit: 101 })).rejects.toThrow('RELAY_SESSIONS_REQUEST_INVALID')

  const odd = createRelayMachineSessions({
    call: machine({ externalSessions: [{ ...session, state: 'running' }], page: {} }) as never,
    workspaceId: 'wsp_1',
  })
  await expect(odd.list()).rejects.toThrow('RELAY_SESSIONS_RESPONSE_INVALID')
})
