import { expect, test } from 'bun:test'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import {
  connectMachine,
  readMachineSessions,
  type MachineRelaySession,
} from '../../src/machine-relay'

const primaryDeviceId = `rnr_${'1'.repeat(26)}`
const laptopDeviceId = `rnr_${'2'.repeat(26)}`

function client(
  nodes: readonly Record<string, unknown>[],
  presence: readonly Record<string, unknown>[] = []
) {
  const routed: string[] = []
  return {
    routed,
    client: {
      listRuntimeNodes: async () => ({ nodes }),
      relayJson: async (path: string) => {
        if (!path.endsWith('/relay/presence')) throw new Error(`unexpected ${path}`)
        return { machines: presence }
      },
      useMachineModelConnections: (workspaceId: string, models: unknown) =>
        routed.push(models ? `models:${workspaceId}` : 'models:adea'),
      useMachineLeadTurns: (workspaceId: string, turns: unknown) =>
        routed.push(turns ? `leads:${workspaceId}` : 'leads:adea'),
      // The lead client reads a turn's events and answers its questions.
      useMachineLeadEvents: (workspaceId: string, lead: Record<string, unknown> | null) =>
        routed.push(
          lead
            ? `events:${workspaceId}:${typeof lead.leadTurnEvents}:${typeof lead.answerQuestion}`
            : 'events:adea'
        ),
      useMachineContent: (workspaceId: string, content: unknown) =>
        routed.push(content ? `content:${workspaceId}` : 'content:adea'),
      // The synced library reads the sync route as this client; nothing here calls it.
      syncTransport: () => ({
        fetch: async () => {
          throw new Error('no network in this test')
        },
        baseUrl: 'https://adea.test',
        authHeaders: () => ({}),
      }),
    } as unknown as AgentHqApiClient,
  }
}

const session = (state: 'pending' | 'approved', scope?: 'content') =>
  ({
    pinned: async () => state === 'approved',
    identity: async () => ({ keyId: 'key-1' }),
    approval: async () =>
      state === 'approved'
        ? {
            state,
            keyring: {
              primaryDeviceId,
              workspaceId: `wsp_${'0'.repeat(26)}`,
              entries: [
                { senderKeyId: 'key-1', ...(scope ? { scope } : {}) },
                { kind: 'device', deviceId: primaryDeviceId },
                { kind: 'device', deviceId: laptopDeviceId },
              ],
            },
          }
        : { state },
  }) as unknown as MachineRelaySession

const paired = {
  id: 'node-1',
  displayName: 'Desk',
  pairingState: 'paired',
  controlPlaneRuntimeNodeRefId: primaryDeviceId,
}
const laptop = {
  id: 'node-2',
  displayName: 'Laptop',
  pairingState: 'paired',
  controlPlaneRuntimeNodeRefId: laptopDeviceId,
}

test('an approved browser runs lead turns and model connections on its main machine', async () => {
  const host = client([paired])
  const connected = await connectMachine({
    client: host.client,
    workspaceId: 'workspace',
    canManage: async () => true,
    session: session('approved'),
  })
  expect(connected.historyOpens).toBe(true)
  // Synced items open from the sync log with this session's own key, whichever machine serves.
  expect(typeof connected.synced?.refresh).toBe('function')
  expect(connected.choice).toMatchObject({
    reason: 'primary',
    machine: { deviceId: primaryDeviceId },
  })
  expect(host.routed).toEqual([
    'content:workspace',
    'models:workspace',
    'leads:workspace',
    'events:workspace:function:function',
  ])
})

test('without approval, the workspace stays on Adea and opens nothing', async () => {
  const pending = client([paired])
  expect(
    await connectMachine({
      client: pending.client,
      workspaceId: 'workspace',
      canManage: async () => true,
      session: session('pending'),
    })
  ).toEqual({ historyOpens: false, machines: [], choice: null, synced: null })
  expect(pending.routed).toEqual(['models:adea', 'leads:adea', 'events:adea', 'content:adea'])
})

test('an approved browser opens history even when no machine can serve it', async () => {
  const unpaired = client([{ ...paired, pairingState: 'revoked' }])
  expect(
    await connectMachine({
      client: unpaired.client,
      workspaceId: 'workspace',
      canManage: async () => true,
      session: session('approved'),
    })
  ).toMatchObject({ historyOpens: true, choice: { reason: 'no_machine' } })
  expect(unpaired.routed).toEqual(['content:workspace', 'models:adea', 'leads:adea', 'events:adea'])
  const failing = client([])
  ;(failing.client as unknown as { listRuntimeNodes: () => Promise<unknown> }).listRuntimeNodes =
    async () => ({})
  expect(
    await connectMachine({
      client: failing.client,
      workspaceId: 'workspace',
      canManage: async () => true,
      session: session('approved'),
    })
  ).toMatchObject({ historyOpens: true })
  expect(failing.routed).toEqual(['content:workspace', 'models:adea', 'leads:adea', 'events:adea'])
})

test("a member's content-only key opens history but never commands a machine", async () => {
  const host = client([paired])
  const connected = await connectMachine({
    client: host.client,
    workspaceId: 'workspace',
    canManage: async () => true,
    session: session('approved', 'content'),
  })
  expect(connected.historyOpens).toBe(true)
  expect(host.routed).toEqual(['content:workspace', 'models:adea', 'leads:adea', 'events:adea'])
})

test('a chosen second machine serves the workspace, offline or not, and is never swapped', async () => {
  const host = client(
    [paired, laptop],
    [{ deviceId: primaryDeviceId, online: true, lastSeenAt: null }]
  )
  const chosen = await connectMachine({
    client: host.client,
    workspaceId: 'workspace',
    canManage: async () => true,
    chosenDeviceId: laptopDeviceId,
    session: session('approved'),
  })
  // The laptop is offline while the desk is online: the choice stays the laptop.
  expect(chosen.historyOpens).toBe(true)
  expect(chosen.choice).toMatchObject({
    reason: 'chosen',
    machine: { deviceId: laptopDeviceId, runtimeNodeId: 'node-2', state: 'offline' },
  })
  expect(chosen.machines.map((machine) => machine.name)).toEqual(['Desk', 'Laptop'])
})

test('a removed chosen machine runs no turns, and no other machine stands in', async () => {
  const host = client([paired, { ...laptop, pairingState: 'revoked' }])
  const chosen = await connectMachine({
    client: host.client,
    workspaceId: 'workspace',
    canManage: async () => true,
    chosenDeviceId: laptopDeviceId,
    session: session('approved'),
  })
  expect(chosen).toMatchObject({
    historyOpens: true,
    choice: { machine: null, reason: 'chosen_unavailable', chosenDeviceId: laptopDeviceId },
  })
  // History still opens; no machine runs turns until the person picks again.
  expect(host.routed).toEqual(['content:workspace', 'models:adea', 'leads:adea', 'events:adea'])
})

test("another machine's sessions are read on that machine, and an offline one is refused, not replaced", async () => {
  const posted: string[] = []
  const host = {
    relayEnvelope: async (path: string) => {
      posted.push(path)
      return Response.json({ code: 'RELAY_DEVICE_OFFLINE', queued: false }, { status: 409 })
    },
  } as unknown as AgentHqApiClient
  const approved = {
    ...session('approved'),
    sealCommand: async () => ({ envelope: {}, open: async () => new Uint8Array() }),
  } as unknown as MachineRelaySession
  const machine = {
    deviceId: laptopDeviceId,
    runtimeNodeId: 'node-2',
    name: 'Laptop',
    primary: false,
    state: 'offline',
    lastSeenAt: null,
  } as const
  const refused = await readMachineSessions({
    client: host,
    workspaceId: 'workspace',
    machine,
    session: approved,
  }).catch((error: { code?: string }) => error.code)
  expect(refused).toBe('RELAY_DEVICE_OFFLINE')
  expect(posted).toEqual(['/v1/workspaces/workspace/runtime-nodes/node-2/relay'])
  // A browser that is not approved asks no machine at all.
  await expect(
    readMachineSessions({
      client: host,
      workspaceId: 'workspace',
      machine,
      session: session('pending'),
    })
  ).rejects.toThrow('RELAY_SESSION_NOT_APPROVED')
  expect(posted).toHaveLength(1)
})
