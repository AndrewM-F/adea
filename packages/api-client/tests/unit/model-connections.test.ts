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
