import { describe, expect, test } from 'bun:test'

import { EXTERNAL_AGENT_NUDGE_FRAME } from '@adea-ai/api-client/external-agents'

import {
  EXTERNAL_AGENT_RELAY_MAX_SOCKETS,
  EXTERNAL_AGENT_RELAY_REPLACED_CLOSE_CODE,
  EXTERNAL_AGENT_RELAY_REVOKED_CLOSE_CODE,
  ExternalAgentRelayHub,
  type ExternalAgentRelayNamespace,
  type ExternalAgentRelaySocket,
  type ExternalAgentRelayState,
  handleExternalAgentRelayRequest,
  matchExternalAgentStreamPath,
  nudgeExternalAgentRelay,
  pushExternalAgentRelayStatus,
  revokeExternalAgentRelay,
} from '../src/server/external-agent-relay'

type FakeSocket = ExternalAgentRelaySocket & {
  sent: string[]
  closed: { code?: number; reason?: string } | null
  failSend: boolean
}

function makeSocket(failSend = false): FakeSocket {
  return {
    sent: [],
    closed: null,
    failSend,
    send(message: string) {
      if (this.failSend) throw new Error('broken')
      this.sent.push(message)
    },
    close(code?: number, reason?: string) {
      this.closed = { code, reason }
    },
  }
}

function fakeState() {
  const sockets: FakeSocket[] = []
  const state: ExternalAgentRelayState<FakeSocket> = {
    getWebSockets: () => sockets.filter((s) => s.closed === null),
    acceptWebSocket: (socket) => {
      sockets.push(socket)
    },
  }
  return { state, sockets }
}

describe('ExternalAgentRelayHub', () => {
  test('connect accepts WebSocket, nudge sends content-free frame, revoke closes with 4403', () => {
    const { state } = fakeState()
    const hub = new ExternalAgentRelayHub(state)
    const sock1 = makeSocket()
    const sock2 = makeSocket()
    hub.connect(sock1)
    hub.connect(sock2)

    expect(hub.nudge()).toBe(2)
    expect(sock1.sent).toEqual([EXTERNAL_AGENT_NUDGE_FRAME])
    expect(sock2.sent).toEqual([EXTERNAL_AGENT_NUDGE_FRAME])
    expect(JSON.parse(sock1.sent[0]!)).toEqual({ type: 'replies_waiting' })

    // Ping/pong fallback
    hub.message(sock1, 'ping')
    expect(sock1.sent).toEqual([EXTERNAL_AGENT_NUDGE_FRAME, 'pong'])

    // Revoke closes all sockets with 4403
    expect(hub.revoke()).toBe(2)
    expect(sock1.closed?.code).toBe(EXTERNAL_AGENT_RELAY_REVOKED_CLOSE_CODE)
    expect(sock2.closed?.code).toBe(EXTERNAL_AGENT_RELAY_REVOKED_CLOSE_CODE)
  })

  test('evicts oldest socket when exceeding max concurrent sockets', () => {
    const { state } = fakeState()
    const hub = new ExternalAgentRelayHub(state)
    const created = Array.from({ length: EXTERNAL_AGENT_RELAY_MAX_SOCKETS + 1 }, () => makeSocket())
    for (const sock of created) hub.connect(sock)
    expect(created[0]!.closed?.code).toBe(EXTERNAL_AGENT_RELAY_REPLACED_CLOSE_CODE)
    expect(state.getWebSockets()).toHaveLength(EXTERNAL_AGENT_RELAY_MAX_SOCKETS)
  })

  test('nudge closes dead sockets without failing healthy ones', () => {
    const { state } = fakeState()
    const hub = new ExternalAgentRelayHub(state)
    const dead = makeSocket(true)
    const healthy = makeSocket(false)
    hub.connect(dead)
    hub.connect(healthy)

    expect(hub.nudge()).toBe(1)
    expect(dead.closed?.code).toBe(1011)
    expect(healthy.sent).toEqual([EXTERNAL_AGENT_NUDGE_FRAME])
  })

  test('handleExternalAgentRelayRequest routes /connect, /nudge, /revoke, and rejects non-upgrade', async () => {
    const { state } = fakeState()
    const hub = new ExternalAgentRelayHub(state)
    const noUpgrade = await handleExternalAgentRelayRequest(
      hub,
      new Request('https://external-agent-relay/connect'),
      () => ({ client: {} as WebSocket, server: makeSocket() })
    )
    expect(noUpgrade.status).toBe(426)

    const sock = makeSocket()
    const upgraded = await handleExternalAgentRelayRequest(
      hub,
      new Request('https://external-agent-relay/connect', { headers: { upgrade: 'websocket' } }),
      () => ({ client: {} as WebSocket, server: sock })
    )
    expect(upgraded.status).toBe(101)

    const nudged = await handleExternalAgentRelayRequest(
      hub,
      new Request('https://external-agent-relay/nudge', { method: 'POST' }),
      () => ({ client: {} as WebSocket, server: makeSocket() })
    )
    expect(nudged.status).toBe(200)
    expect(await nudged.json()).toEqual({ nudged: 1 })

    const statusFrame = JSON.stringify({ type: 'status', statusId: 's1' })
    const statusRes = await handleExternalAgentRelayRequest(
      hub,
      new Request('https://external-agent-relay/status', { method: 'POST', body: statusFrame }),
      () => ({ client: {} as WebSocket, server: makeSocket() })
    )
    expect(statusRes.status).toBe(200)
    expect(await statusRes.json()).toEqual({ sent: 1 })
    expect(sock.sent).toEqual([EXTERNAL_AGENT_NUDGE_FRAME, statusFrame])

    const revoked = await handleExternalAgentRelayRequest(
      hub,
      new Request('https://external-agent-relay/revoke', { method: 'POST' }),
      () => ({ client: {} as WebSocket, server: makeSocket() })
    )
    expect(revoked.status).toBe(200)
    expect(await revoked.json()).toEqual({ closed: 1 })
  })

  test('nudgeExternalAgentRelay and revokeExternalAgentRelay are best-effort and never throw', async () => {
    const calls: string[] = []
    const namespace: ExternalAgentRelayNamespace = {
      idFromName: (name) => name,
      get: (id) => ({
        fetch: async (request) => {
          calls.push(`${String(id)}:${new URL(request.url).pathname}`)
          if (String(id) === 'boom') throw new Error('do unavailable')
          return new Response(null, { status: 200 })
        },
      }),
    }
    await nudgeExternalAgentRelay(undefined, 'c1')
    await nudgeExternalAgentRelay(namespace, 'c1')
    await nudgeExternalAgentRelay(namespace, 'boom')
    await pushExternalAgentRelayStatus(namespace, 'c1', '{"type":"status"}')
    await revokeExternalAgentRelay(namespace, 'c1')
    expect(calls).toEqual(['c1:/nudge', 'boom:/nudge', 'c1:/status', 'c1:/revoke'])
  })

  test('matchExternalAgentStreamPath validates UUID connection ids', () => {
    const id = '11111111-2222-3333-4444-555555555555'
    expect(
      matchExternalAgentStreamPath(`/api/v1/account/external-agents/${id}/replies/stream`)
    ).toBe(id)
    expect(
      matchExternalAgentStreamPath('/api/v1/account/external-agents/not-a-uuid/replies/stream')
    ).toBeNull()
    expect(matchExternalAgentStreamPath(`/api/v1/account/external-agents/${id}/replies`)).toBeNull()
  })
})
