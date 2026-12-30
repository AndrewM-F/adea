import { expect, test } from 'bun:test'
import type { OpenedMessage } from '@adea-ai/types'

import { answersOutOfOrder } from '../../src/group-answers'

const says = (id: string, userId: string, bodyText?: string) =>
  ({ id, bodyText, deleted: false, sender: { kind: 'user', userId } }) as OpenedMessage
const answers = (id: string, replyToMessageId?: string) =>
  ({
    id,
    replyToMessageId,
    bodyText: 'An answer',
    deleted: false,
    sender: { kind: 'agent', agentId: 'rhea' },
  }) as OpenedMessage

test('answers right after their question, one Agent after another, need no line', () => {
  expect(
    answersOutOfOrder([says('q', 'dana', 'Which day?'), answers('a', 'q'), answers('b', 'q')]).size
  ).toBe(0)
})

test('an answer below somebody else’s question names who asked and what', () => {
  const found = answersOutOfOrder([
    says('q1', 'dana', 'Which day is\nbest?'),
    says('q2', 'morgan', 'Who writes the changelog?'),
    answers('a2', 'q2'),
    answers('a1', 'q1'),
  ])
  expect([...found]).toEqual([['a1', { askerUserId: 'dana', excerpt: 'Which day is best?' }]])
})

test('a long question is cut, a sealed one is not quoted and an unloaded one is not guessed', () => {
  const found = answersOutOfOrder([
    says('long', 'dana', 'word '.repeat(40)),
    says('sealed', 'dana'),
    says('last', 'morgan', 'Anything else?'),
    answers('a', 'long'),
    answers('b', 'sealed'),
    answers('c', 'gone'),
    answers('d'),
  ])
  expect(found.get('a')!.excerpt).toHaveLength(80)
  expect(found.get('a')!.excerpt!.endsWith('…')).toBe(true)
  expect(found.get('b')).toEqual({ askerUserId: 'dana' })
  expect(found.get('c')).toEqual({})
  expect(found.has('d')).toBe(false)
})
