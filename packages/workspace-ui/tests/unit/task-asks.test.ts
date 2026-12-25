import { expect, test } from 'bun:test'

import { createTaskAsks, openAsk, sameAsks } from '../../src/task-asks'

const event = (kind: string, payload: unknown) => ({ kind, payload }) as never
const question = (requestId: string, prompt: string) =>
  event('question.requested', { requestId, questions: [{ id: 'q', prompt }] })
test('an ask is one bounded line, and a settled one is not asked', () => {
  expect(openAsk([question('a', 'Which\n  branch?')])).toBe('Which branch?')
  expect(openAsk([question('a', 'x'.repeat(300))])).toHaveLength(200)
  expect(
    openAsk([question('a', 'Which?'), event('question.resolved', { requestId: 'a' })])
  ).toBeUndefined()
  expect(
    openAsk([
      event('approval.requested', {
        requestId: 'b',
        prompt: 'Run npm test',
        effectDigest: `sha256:${'a'.repeat(64)}`,
        eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
      }),
    ])
  ).toBe('Run npm test')
})

test('a later read takes only what is new, and a machine out of reach says nothing', async () => {
  const log = [question('a', 'First?')]
  const from: number[] = []
  const read = createTaskAsks()
  const all = [
    {
      id: 'on',
      run: 'd-on',
      source: {
        events: async (after: number) => {
          from.push(after)
          return { events: log.slice(after), nextSeq: log.length, complete: false }
        },
      },
    },
    { id: 'off', run: 'd-off', source: undefined },
    { id: 'err', run: 'd-err', source: { events: () => Promise.reject(new Error('offline')) } },
  ]
  const first = await read(all)
  expect([...first]).toEqual([['on', 'First?']])
  expect(sameAsks(first, await read(all))).toBe(first)
  log.push(event('question.resolved', { requestId: 'a' }), question('b', 'Second?'))
  expect([...(await read(all))]).toEqual([['on', 'Second?']])
  expect(from).toEqual([0, 1, 1, 1, 3])
})
