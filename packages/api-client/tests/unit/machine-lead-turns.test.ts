import { expect, test } from 'bun:test'
import { AgentHqApiClient, MachineNotConnectedError } from '../../src/index'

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
        // Nothing waits queued for an offline machine in these turns.
        if (step === 'queued') return false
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
    // The record the status step just read names the dispatch; the next read needs no other.
    'machine:children:running',
    `adea:GET ${intentId}`,
    'machine:childCancel:running',
    `adea:GET ${intentId}`,
    'machine:cancel:running',
  ])
  // Another workspace, and this one once disconnected, cannot drive a turn at all.
  calls.length = 0
  await expect(client.cancelLeadTurn('two', intentId)).rejects.toBeInstanceOf(
    MachineNotConnectedError
  )
  client.useMachineLeadTurns('one', null)
  await expect(client.prepareLeadTurn('one', intentId)).rejects.toBeInstanceOf(
    MachineNotConnectedError
  )
  expect(calls).toEqual([])
})

test('a prepared turn is read on its machine, which alone says whether it can start', async () => {
  const { calls, client } = adea({ intentId, state: 'prepared' })
  client.useMachineLeadTurns('one', machine(calls))
  await client.getLeadTurnStatus('one', intentId)
  expect(calls).toEqual([`adea:GET ${intentId}`, 'machine:status:prepared'])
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

test('a retained final refusal stops publication reads after a client reload; an unresolved turn still retries', async () => {
  const refused = adea({
    intentId,
    state: 'completed',
    dispatchId: 'dsp',
    publicationRefusal: {
      code: 'PI_LEAD_PUBLICATION_REFUSED',
      reasonCode: 'RESULT_NOT_PUBLISHABLE',
      refusalId: `sha256:${'a'.repeat(64)}`,
    },
  })
  refused.client.useMachineLeadTurns('one', machine(refused.calls))
  await refused.client.getLeadTurnStatus('one', intentId)
  expect(refused.calls).toEqual([`adea:GET ${intentId}`])
  const pending = adea({ intentId, state: 'completed', dispatchId: 'dsp' })
  pending.client.useMachineLeadTurns('one', machine(pending.calls))
  await pending.client.getLeadTurnStatus('one', intentId)
  expect(pending.calls).toEqual([`adea:GET ${intentId}`, 'machine:status:completed'])
})

test('an unprepared turn whose prepare waits queued for its machine is read there, after a reload too', async () => {
  const { calls, client } = adea({ intentId, state: 'blocked' })
  const turns = machine(calls)
  client.useMachineLeadTurns(
    'one',
    new Proxy(turns, {
      get: (target, step: string) =>
        step === 'queued' ? async () => true : Reflect.get(target, step),
    })
  )
  await client.getLeadTurnStatus('one', intentId)
  expect(calls).toEqual([`adea:GET ${intentId}`, 'machine:status:blocked'])
  // Nothing queued: an unprepared turn is Adea's record alone.
  calls.length = 0
  client.useMachineLeadTurns('one', turns)
  await client.getLeadTurnStatus('one', intentId)
  expect(calls).toEqual([`adea:GET ${intentId}`])
})

test('a live turn’s machine reads share the record its status read, until one fails', async () => {
  const { calls, client } = adea({ intentId, state: 'running', dispatchId: 'dsp' })
  let fail = false
  client.useMachineLeadTurns(
    'one',
    new Proxy(machine(calls), {
      get: (target, step: string) =>
        fail && step === 'progress'
          ? async () => {
              throw new Error('refused')
            }
          : Reflect.get(target, step),
    })
  )
  await client.getLeadTurnStatus('one', intentId)
  await client.getLeadTurnProgress('one', intentId, 0)
  await client.getLeadTurnChildren('one', intentId)
  expect(calls.filter((call) => call.startsWith('adea:'))).toHaveLength(1)
  // A refused read drops the record: the next one starts from Adea's.
  fail = true
  await expect(client.getLeadTurnProgress('one', intentId, 0)).rejects.toThrow('refused')
  await client.getLeadTurnChildren('one', intentId)
  expect(calls.filter((call) => call.startsWith('adea:'))).toHaveLength(2)
  // What changes the turn always reads its record first.
  await client.cancelLeadTurn('one', intentId)
  expect(calls.filter((call) => call.startsWith('adea:'))).toHaveLength(3)
})

test('an ended turn’s record is not reused', async () => {
  const { calls, client } = adea({ intentId, state: 'completed', dispatchId: 'dsp' })
  client.useMachineLeadTurns('one', machine(calls))
  await client.getLeadTurnProgress('one', intentId, 0)
  await client.getLeadTurnChildren('one', intentId)
  expect(calls.filter((call) => call.startsWith('adea:'))).toHaveLength(2)
})

test('only so many live turns’ records are kept, the most recently read ones', async () => {
  const { calls, client } = adea({ intentId, state: 'running', dispatchId: 'dsp' })
  client.useMachineLeadTurns('one', machine(calls))
  const read = async (turn: number) => {
    calls.length = 0
    await client.getLeadTurnChildren('one', `turn-${turn}`)
    return calls.filter((call) => call.startsWith('adea:')).length
  }
  for (let turn = 0; turn < 40; turn += 1) expect(await read(turn)).toBe(1)
  expect(await read(39)).toBe(0)
  expect(await read(8)).toBe(0)
  // Turn 7 was forgotten to make room, so its record is read again.
  expect(await read(7)).toBe(1)
})

test('a live turn’s status polls go straight to its machine while its record is recent', async () => {
  const { calls, client } = adea({ intentId, state: 'running', dispatchId: 'dsp' })
  client.useMachineLeadTurns('one', machine(calls))
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  try {
    // Each recorded answer is Adea's newest record, so a steady poll reads Adea's own only once.
    for (let poll = 0; poll < 10; poll += 1) {
      await client.getLeadTurnStatus('one', intentId)
      now += 5_000
    }
    expect(calls.filter((call) => call.startsWith('adea:'))).toHaveLength(1)
    expect(calls.filter((call) => call.startsWith('machine:status'))).toHaveLength(10)
    // A window nobody uses polls every 30 s, and needs no other read either.
    for (let poll = 0; poll < 4; poll += 1) {
      await client.getLeadTurnStatus('one', intentId)
      now += 30_000
    }
    expect(calls.filter((call) => call.startsWith('adea:'))).toHaveLength(1)
    // After a pause the record may be old news.
    now += 60_000
    await client.getLeadTurnStatus('one', intentId)
    expect(calls.filter((call) => call.startsWith('adea:'))).toHaveLength(2)
  } finally {
    Date.now = realNow
  }
})
