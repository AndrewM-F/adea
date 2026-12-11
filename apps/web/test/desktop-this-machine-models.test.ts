// Settings › Machines › Octy on This computer reads this computer's own models over the desktop
// bridge, for any workspace, signed in or not: each call names its workspace first.
import { expect, mock, test } from 'bun:test'

const calls: unknown[] = []
mock.module('../src/lib/desktop-bridge', () => ({
  invoke: async (command: string, args: unknown) => {
    calls.push({ command, args })
    return { availability: 'available', connections: [] }
  },
}))

const { createDesktopThisMachineModels } = await import('../src/lib/desktop-local-agent')

test('this computer’s models go to its local agent over the bridge', async () => {
  const models = createDesktopThisMachineModels()
  await models.listModelConnections('w-signed-in')
  expect(calls).toEqual([
    {
      command: 'local_agent_invoke',
      args: { area: 'models', method: 'listModelConnections', args: ['w-signed-in'] },
    },
  ])
  // Never thenable: awaiting the client itself calls nothing.
  expect((models as unknown as { then?: unknown }).then).toBeUndefined()
})
