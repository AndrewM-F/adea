import { expect, test } from 'bun:test'
import { AgentHqApiClient } from '../../src/index'

const intentId = '0f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f'

function adea(leadTurn: Record<string, unknown>) {
  const calls: string[] = []
  const client = new AgentHqApiClient({
    baseUrl: 'https://adea.test/api',
    fetchImpl: async (input, init) => {
      calls.push(
        `adea:${init?.method ?? 'GET'} ${new URL(String(input)).pathname.split('/').pop()}`
      )
      return Response.json({ leadTurn })
    },
  })
  return { calls, client }
}

const machine = (calls: string[]) =>
  new Proxy(
    {},
    {
      get: (_target, step: string) => async (_intentId: string, current?: { state?: string }) => {
        calls.push(`machine:${step}${current?.state ? `:${current.state}` : ''}`)
        return { leadTurn: current ?? {} }
      },
    }
  ) as Parameters<AgentHqApiClient['useMachineLeadTurns']>[1]

test('an approved relay drives one workspace’s lead turns on its machine, from Adea’s record', async () => {
  const { calls, client } = adea({ intentId, state: 'running', dispatchId: 'dsp' })
  client.useMachineLeadTurns('one', machine(calls))
  await client.prepareLeadTurn('one', intentId)
  await client.getLeadTurnStatus('one', intentId)
  await client.getLeadTurnChildren('one', intentId, { limit: 50 })
  await client.cancelLeadTurnChild('one', intentId, 'dlg_01JABCDEFGHJKMNPQRSTVWXYZ0')
  await client.cancelLeadTurn('one', intentId)
  expect(calls).toEqual([
    'machine:prepare',
    `adea:GET ${intentId}`,
    'machine:status:running',
    `adea:GET ${intentId}`,
    'machine:children:running',
    `adea:GET ${intentId}`,
    'machine:childCancel:running',
    `adea:GET ${intentId}`,
    'machine:cancel:running',
  ])
  // Another workspace, and this one once disconnected, stay on Adea.
  calls.length = 0
  await client.cancelLeadTurn('two', intentId)
  client.useMachineLeadTurns('one', null)
  await client.prepareLeadTurn('one', intentId)
  expect(calls).toEqual(['adea:POST cancel', 'adea:POST prepare'])
})

test('a settled, published turn is read from Adea alone', async () => {
  const { calls, client } = adea({
    intentId,
    state: 'completed',
    dispatchId: 'dsp',
    publishedMessageId: 'msg',
  })
  client.useMachineLeadTurns('one', machine(calls))
  await client.getLeadTurnStatus('one', intentId)
  expect(calls).toEqual([`adea:GET ${intentId}`])
})
