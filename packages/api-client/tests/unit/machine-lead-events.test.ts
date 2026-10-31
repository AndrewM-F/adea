import { expect, test } from 'bun:test'
import { AgentHqApiClient, MachineNotConnectedError } from '../../src/index'

test('a lead turn reads its events from the machine only once the relay is approved', async () => {
  const client = new AgentHqApiClient({
    baseUrl: 'https://adea.test/api',
    fetchImpl: async () => {
      throw new Error('lead-turn events never go to Adea')
    },
  })
  const turn = { dispatchId: 'dsp_1', messageId: 'msg_1' }
  expect(client.leadTurnEvents('workspace', turn)).toBeUndefined()

  const requests: unknown[] = []
  client.useMachineLeadEvents('workspace', {
    leadTurnEvents: async (request) => {
      requests.push(request)
      return { contractVersion: 1, dispatchId: 'dsp_1', events: [], nextSeq: 4, complete: false }
    },
    answerQuestion: async () => {
      throw new Error('unused')
    },
  })
  const source = client.leadTurnEvents('workspace', turn)
  expect(await source?.events(4, 7000)).toMatchObject({ nextSeq: 4, complete: false })
  expect(requests).toEqual([{ dispatchId: 'dsp_1', messageId: 'msg_1', afterSeq: 4, waitMs: 7000 }])
  expect(client.leadTurnEvents('other', turn)).toBeUndefined()

  client.useMachineLeadEvents('workspace', null)
  expect(client.leadTurnEvents('workspace', turn)).toBeUndefined()
})

test("a lead turn's question is answered on the machine only once the relay is approved", async () => {
  const client = new AgentHqApiClient({
    baseUrl: 'https://adea.test/api',
    fetchImpl: async () => {
      throw new Error('question answers never go to Adea')
    },
  })
  const request = {
    dispatchId: 'dsp_1',
    messageId: 'msg_1',
    requestId: `pi-question:${'a'.repeat(32)}`,
    answers: [{ questionId: 'q1', text: 'yes' }],
  }
  const unconnected = await client
    .answerLeadQuestion('workspace', request)
    .catch((error: unknown) => error)
  expect(unconnected).toBeInstanceOf(MachineNotConnectedError)
  expect(unconnected).toMatchObject({ message: 'MACHINE_NOT_CONNECTED' })

  const asked: unknown[] = []
  const result = { outcome: 'answered', requestId: request.requestId }
  client.useMachineLeadEvents('workspace', {
    leadTurnEvents: async () => {
      throw new Error('unused')
    },
    answerQuestion: async (value) => {
      asked.push(value)
      return result as never
    },
  })
  expect(await client.answerLeadQuestion('workspace', request)).toBe(result as never)
  expect(asked).toEqual([request])
  await expect(client.answerLeadQuestion('other', request)).rejects.toBeInstanceOf(
    MachineNotConnectedError
  )
  client.useMachineLeadEvents('workspace', null)
  await expect(client.answerLeadQuestion('workspace', request)).rejects.toBeInstanceOf(
    MachineNotConnectedError
  )
})
