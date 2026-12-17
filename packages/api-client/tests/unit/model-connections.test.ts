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

test('a workspace that leaves or joins this machine drops the old route’s drivers and says so', async () => {
  // Dec 17: a desktop opened its workspace on this machine while the cloud was slow, then signed
  // in. The drivers registered from this machine's port stayed, and every model read failed.
  const client = new AgentHqApiClient({ baseUrl: 'https://adea.test/api' })
  const changed: string[] = []
  const stop = client.onLocalAgentChange((workspaceId) => changed.push(workspaceId))
  const port = {} as unknown as Parameters<AgentHqApiClient['useLocalAgent']>[1]
  const models = {
    listModelConnections: async () => ({
      availability: 'available' as const,
      target: null,
      connections: [],
      canManage: true,
    }),
  } as unknown as Parameters<AgentHqApiClient['useMachineModelConnections']>[1]
  client.useLocalAgent('one', port)
  client.useMachineModelConnections('one', models)
  // The same port again is no change.
  client.useLocalAgent('one', port)
  await client.listModelConnections('one')
  expect(changed).toEqual(['one'])
  client.useLocalAgent('one', null)
  expect(changed).toEqual(['one', 'one'])
  await expect(client.listModelConnections('one')).rejects.toBeInstanceOf(MachineNotConnectedError)
  stop()
  client.useLocalAgent('one', port)
  expect(changed).toEqual(['one', 'one'])
})
