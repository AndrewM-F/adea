import { expect, test } from 'bun:test'
import { createHomeMark } from '../src/components/remote/home-mark'

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const listed = (...ids: string[]) => ids.map((approvalId) => ({ approvalId }))

function mark(load: () => Promise<unknown>) {
  const marks: boolean[] = []
  return { marks, answered: createHomeMark(load as never, (on) => marks.push(on)) }
}

test('Home’s mark goes with the last approval, also when its machine still lists it', async () => {
  const { marks, answered } = mark(async () => ({ approvals: listed('a', 'b') }))
  answered('a')
  await settle()
  expect(marks).toEqual([true])
  answered('b')
  await settle()
  expect(marks).toEqual([true, false])
})

test('the mark stays as it is while a machine could not be read', async () => {
  const missing = mark(async () => ({ approvals: [], unread: { message: 'offline' } }))
  missing.answered('a')
  const failed = mark(async () => {
    throw new Error('offline')
  })
  failed.answered('a')
  await settle()
  expect([missing.marks, failed.marks]).toEqual([[], []])
})

test('an older read that ends last does not decide', async () => {
  const ends: ((value: unknown) => void)[] = []
  const { marks, answered } = mark(() => new Promise((resolve) => ends.push(resolve)))
  answered('a')
  answered('b')
  ends[1]!({ approvals: [] })
  await settle()
  ends[0]!({ approvals: listed('c') })
  await settle()
  expect(marks).toEqual([false])
})
