// Settings › Machines › Octy on This computer reads this computer's own models over the desktop
// bridge, for any workspace, signed in or not: each call names its workspace first.
import { expect, mock, test } from 'bun:test'

const calls: unknown[] = []
let refusal: string | undefined
mock.module('../src/lib/desktop-bridge', () => ({
  invoke: async (command: string, args: unknown) => {
    calls.push({ command, args })
    if (refusal) throw new Error(refusal)
    return { availability: 'available', connections: [] }
  },
}))

const { createDesktopLocalAgentPort, createDesktopThisMachineModels } =
  await import('../src/lib/desktop-local-agent')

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

test('a refused model call keeps the machine’s reason code', async () => {
  // The bridge passes only the message on; Providers reads `code` to say the key was refused.
  refusal = 'PROVIDER_POLICY_DENIED'
  try {
    const port = createDesktopLocalAgentPort()
    const direct = createDesktopThisMachineModels()
    expect(await port.call('models', 'createModelConnection', ['w']).catch((e) => e)).toMatchObject(
      {
        code: 'PROVIDER_POLICY_DENIED',
      }
    )
    expect(await direct.listModelConnections('w').catch((e) => e)).toMatchObject({
      code: 'PROVIDER_POLICY_DENIED',
    })
    // A sentence is not a code.
    refusal = 'desktop command failed'
    expect(await direct.listModelConnections('w').catch((e) => e.code)).toBeUndefined()
  } finally {
    refusal = undefined
  }
})
