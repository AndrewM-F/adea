import { expect, test } from 'bun:test'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { connectMachine, type MachineRelaySession } from '../../src/machine-relay'

const primaryDeviceId = 'rtn_primary'

function client(nodes: readonly Record<string, unknown>[]) {
  const routed: string[] = []
  return {
    routed,
    client: {
      listRuntimeNodes: async () => ({ nodes }),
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
              entries: [{ senderKeyId: 'key-1', ...(scope ? { scope } : {}) }],
            },
          }
        : { state },
  }) as unknown as MachineRelaySession

const paired = {
  id: 'node-1',
  pairingState: 'paired',
  controlPlaneRuntimeNodeRefId: primaryDeviceId,
}

test('an approved browser runs lead turns and model connections on its main machine', async () => {
  const host = client([paired])
  const connected = await connectMachine({
    client: host.client,
    workspaceId: 'workspace',
    canManage: async () => true,
    session: session('approved'),
  })
  expect(connected).toBe(true)
  expect(host.routed).toEqual([
    'models:workspace',
    'leads:workspace',
    'events:workspace:function:function',
    'content:workspace',
  ])
})

test('without approval or a paired main machine, the workspace stays on Adea', async () => {
  const pending = client([paired])
  expect(
    await connectMachine({
      client: pending.client,
      workspaceId: 'workspace',
      canManage: async () => true,
      session: session('pending'),
    })
  ).toBe(false)
  expect(pending.routed).toEqual(['models:adea', 'leads:adea', 'events:adea', 'content:adea'])
  const unpaired = client([{ ...paired, pairingState: 'revoked' }])
  expect(
    await connectMachine({
      client: unpaired.client,
      workspaceId: 'workspace',
      canManage: async () => true,
      session: session('approved'),
    })
  ).toBe(false)
  expect(unpaired.routed).toEqual(['models:adea', 'leads:adea', 'events:adea', 'content:adea'])
})

test("a member's content-only key opens history but never commands a machine", async () => {
  const host = client([paired])
  const connected = await connectMachine({
    client: host.client,
    workspaceId: 'workspace',
    canManage: async () => true,
    session: session('approved', 'content'),
  })
  expect(connected).toBe(true)
  expect(host.routed).toEqual(['models:adea', 'leads:adea', 'content:workspace'])
})
