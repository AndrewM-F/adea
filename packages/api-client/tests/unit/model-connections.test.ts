import { expect, test } from 'bun:test'
import { AgentHqApiClient, MachineNotConnectedError } from '../../src'

test('an approved relay routes one workspace’s model metadata to its machine', async () => {
  const calls: string[] = []
  const client = new AgentHqApiClient({
    baseUrl: 'https://adea.test/api',
    fetchImpl: async () => {
      calls.push('adea')
      return Response.json({})
    },
  })
  const machine = {
    listModelConnections: async (workspaceId: string) => {
      calls.push(`machine:${workspaceId}`)
      return { availability: 'available' as const, target: null, connections: [], canManage: true }
    },
  } as unknown as Parameters<AgentHqApiClient['useMachineModelConnections']>[1]
  client.useMachineModelConnections('one', machine)
  await client.listModelConnections('one')
  // Another workspace, and this one once disconnected, have no model connections to reach.
  await expect(client.listModelConnections('two')).rejects.toBeInstanceOf(MachineNotConnectedError)
  client.useMachineModelConnections('one', null)
  await expect(client.listModelConnections('one')).rejects.toBeInstanceOf(MachineNotConnectedError)
  expect(calls).toEqual(['machine:one'])
})

test('this computer’s models answer only while no machine is connected for the workspace', async () => {
  const calls: string[] = []
  const client = new AgentHqApiClient({ baseUrl: 'https://adea.test/api' })
  const reader = (name: string) =>
    ({
      listModelConnections: async (workspaceId: string) => {
        calls.push(`${name}:${workspaceId}`)
        return {
          availability: 'available' as const,
          target: null,
          connections: [],
          canManage: true,
        }
      },
    }) as unknown as Parameters<AgentHqApiClient['useThisMachineModelConnections']>[1]
  client.useThisMachineModelConnections('one', reader('this'))
  await client.listModelConnections('one')
  // The relay's machine wins once connected; disconnected, this computer answers again.
  client.useMachineModelConnections('one', reader('relay'))
  await client.listModelConnections('one')
  client.useMachineModelConnections('one', null)
  await client.listModelConnections('one')
  client.useThisMachineModelConnections('one', null)
  await expect(client.listModelConnections('one')).rejects.toBeInstanceOf(MachineNotConnectedError)
  expect(calls).toEqual(['this:one', 'relay:one', 'this:one'])
})

test('a page mounted again keeps this computer’s models after the page it replaced is cleaned up', async () => {
  const calls: string[] = []
  const client = new AgentHqApiClient({ baseUrl: 'https://adea.test/api' })
  const reader = {
    listModelConnections: async (workspaceId: string) => {
      calls.push(workspaceId)
      return { availability: 'available' as const, target: null, connections: [], canManage: true }
    },
  } as unknown as Parameters<AgentHqApiClient['useThisMachineModelConnections']>[1]
  // Solid runs the new page before the old one's cleanup: the older release must not remove the
  // newer registration (Settings › Octy › Refresh models then found no machine).
  const older = client.useThisMachineModelConnections('one', reader)
  const newer = client.useThisMachineModelConnections('one', reader)
  older()
  await client.listModelConnections('one')
  newer()
  await expect(client.listModelConnections('one')).rejects.toBeInstanceOf(MachineNotConnectedError)
  expect(calls).toEqual(['one'])
})
