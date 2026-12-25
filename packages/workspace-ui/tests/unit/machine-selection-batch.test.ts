import { expect, test } from 'bun:test'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { readMachineSelection, type MachineRelaySession } from '../../src/machine-relay'

// adea#292 (Dec 21): the picker's presence read was four requests to octy.ink (keyring, machines,
// presence, Octy host), each its own session check and database connection on Workers Free. It is
// one `relay/machines` request now, with the four routes kept for an older server.

const primaryDeviceId = `rnr_${'1'.repeat(26)}`
const laptopDeviceId = `rnr_${'2'.repeat(26)}`
const keyring = {
  primaryDeviceId,
  workspaceId: `wsp_${'0'.repeat(26)}`,
  entries: [
    { senderKeyId: 'key-1' },
    { kind: 'device', deviceId: primaryDeviceId },
    { kind: 'device', deviceId: laptopDeviceId },
  ],
}
const nodes = [
  {
    id: 'node-1',
    displayName: 'Desk',
    pairingState: 'paired',
    controlPlaneRuntimeNodeRefId: primaryDeviceId,
  },
  {
    id: 'node-2',
    displayName: 'Laptop',
    pairingState: 'paired',
    controlPlaneRuntimeNodeRefId: laptopDeviceId,
  },
]

function session(state: 'approved' | 'pending' = 'approved', pinned = true) {
  const asked: unknown[] = []
  return {
    asked,
    session: {
      pinned: async () => pinned,
      identity: async () => ({ keyId: 'key-1' }),
      approval: async () => {
        asked.push('route')
        return state === 'approved' ? { state, keyring } : { state }
      },
      approvalOf: async (stored: unknown) => {
        asked.push(stored)
        return state === 'approved' ? { state, keyring } : { state }
      },
    } as unknown as MachineRelaySession,
  }
}

function client(batch: unknown) {
  const calls: string[] = []
  return {
    calls,
    client: {
      readRelayMachines: async (workspaceId: string) => {
        calls.push(`batch:${workspaceId}`)
        if (batch instanceof Error) throw batch
        return batch
      },
      listRuntimeNodes: async () => {
        calls.push('runtime-nodes')
        return { nodes }
      },
      relayJson: async (path: string) => {
        calls.push(path.slice(path.lastIndexOf('/relay/') + 1))
        if (path.endsWith('/relay/presence'))
          return { machines: [{ deviceId: primaryDeviceId, online: true, lastSeenAt: null }] }
        if (path.endsWith('/relay/octy-host')) return { host: laptopDeviceId, updatedAt: null }
        throw new Error(`unexpected ${path}`)
      },
    } as unknown as AgentHqApiClient,
  }
}

const batch = {
  keyring: { stored: 'keyring' },
  nodes,
  presence: { machines: [{ deviceId: primaryDeviceId, online: true, lastSeenAt: null }] },
  octyHost: { host: laptopDeviceId, updatedAt: null },
}

test('one batched request reads the keyring, machines, presence and Octy host', async () => {
  const host = client(batch)
  const relay = session()
  const read = await readMachineSelection({
    client: host.client,
    workspaceId: 'workspace',
    chosenDeviceId: null,
    session: relay.session,
  })
  expect(host.calls).toEqual(['batch:workspace'])
  // The batch's keyring is verified as the keyring route's would be.
  expect(relay.asked).toEqual([{ stored: 'keyring' }])
  expect(read?.machines.map((machine) => [machine.name, machine.state])).toEqual([
    ['Desk', 'online'],
    ['Laptop', 'offline'],
  ])
  expect(read?.choice).toMatchObject({ reason: 'chosen', machine: { deviceId: laptopDeviceId } })
})

test('the batched read and the four routes give the same selection', async () => {
  const batched = await readMachineSelection({
    client: client(batch).client,
    workspaceId: 'workspace',
    chosenDeviceId: null,
    session: session().session,
  })
  const older = client(null)
  const separate = await readMachineSelection({
    client: older.client,
    workspaceId: 'workspace',
    chosenDeviceId: null,
    session: session().session,
  })
  expect(older.calls.toSorted()).toEqual([
    'batch:workspace',
    'relay/octy-host',
    'relay/presence',
    'runtime-nodes',
  ])
  expect(batched).toEqual(separate)
})

test('presence or a host the relay could not read leave machines offline and keep the choice', async () => {
  const read = await readMachineSelection({
    client: client({ ...batch, presence: null, octyHost: null }).client,
    workspaceId: 'workspace',
    chosenDeviceId: primaryDeviceId,
    session: session().session,
  })
  expect(read?.machines.every((machine) => machine.state === 'offline')).toBe(true)
  expect(read?.choice).toMatchObject({ machine: { deviceId: primaryDeviceId } })
})

test('an unapproved or unpinned session publishes nothing; an unpinned one asks nothing', async () => {
  const pending = client(batch)
  expect(
    await readMachineSelection({
      client: pending.client,
      workspaceId: 'workspace',
      chosenDeviceId: null,
      session: session('pending').session,
    })
  ).toBeNull()
  const unpinned = client(batch)
  expect(
    await readMachineSelection({
      client: unpinned.client,
      workspaceId: 'workspace',
      chosenDeviceId: null,
      session: session('approved', false).session,
    })
  ).toBeNull()
  expect(unpinned.calls).toEqual([])
})

test('machines this member may not list, or a failed batch, fail the read as the routes did', async () => {
  await expect(
    readMachineSelection({
      client: client({ ...batch, nodes: null }).client,
      workspaceId: 'workspace',
      chosenDeviceId: null,
      session: session().session,
    })
  ).rejects.toThrow('RUNTIME_NODES_UNAVAILABLE')
  await expect(
    readMachineSelection({
      client: client(new Error('503')).client,
      workspaceId: 'workspace',
      chosenDeviceId: null,
      session: session().session,
    })
  ).rejects.toThrow('503')
})
