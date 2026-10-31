import { expect, test } from 'bun:test'
import { AgentHqApiClient, MachineNotConnectedError } from '../../src'

test('without its machine a session reads only Adea’s record, and every lead command is refused', async () => {
  const requests: Request[] = []
  const client = new AgentHqApiClient({
    baseUrl: '/api',
    fetchImpl: async (input, init) => {
      requests.push(new Request(`https://test${input}`, init))
      return Response.json({ leadTurn: { state: 'running', dispatchId: 'dsp' } })
    },
  })
  await client.getLeadTurnStatus('workspace/1', 'intent/1')
  await client.getChannelLeadTurn('workspace/1', 'channel/1')
  await client.getChannelLeadTurns('workspace/1', 'channel/1', { limit: 5 })
  for (const command of [
    () => client.prepareLeadTurn('workspace/1', 'intent/1'),
    () => client.dispatchLeadTurn('workspace/1', 'intent/1'),
    () => client.getLeadTurnProgress('workspace/1', 'intent/1', 7),
    () => client.getLeadTurnChildren('workspace/1', 'intent/1'),
    () => client.publishLeadTurnChildren('workspace/1', 'intent/1'),
    () => client.cancelLeadTurn('workspace/1', 'intent/1'),
  ])
    await expect(command()).rejects.toBeInstanceOf(MachineNotConnectedError)
  expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual([
    'GET /api/v1/workspaces/workspace%2F1/lead-turns/intent%2F1',
    'GET /api/v1/workspaces/workspace%2F1/channels/channel%2F1/lead-turn',
    'GET /api/v1/workspaces/workspace%2F1/channels/channel%2F1/lead-turns',
  ])
  expect(new URL(requests.at(-1)!.url).search).toBe('?limit=5')
  await expect(client.getLeadTurnProgress('w', 'i', -1)).rejects.toThrow(
    'Invalid lead progress cursor'
  )
})
