// Needs you and the notifications draw each item's age. Items came grouped by where they are from,
// so "3h" stood above "2m" and a new request could land under what had waited for days.
import { expect, test } from 'bun:test'
import { newestFirst, stampNeedsYou } from '../src/lib/home-data'

const item = (id: string, since?: string) => ({
  id,
  who: 'You',
  title: id,
  choices: [],
  ...(since ? { since } : {}),
})

test('what needs you is listed newest first, whatever asked', () => {
  const seen = new Map([['lead:a', '2026-12-02T07:00:00Z']])
  const now = Date.parse('2026-12-02T10:00:00Z')
  const listed = stampNeedsYou(
    [
      item('lead:a'),
      item('relay:b', '2026-12-02T09:58:00Z'),
      item('memory:c'),
      item('session:d'),
      item('harness-approval:e', '2026-12-02T11:30:00+02:00'),
    ],
    seen,
    now
  )
  // Two first seen together keep their order.
  expect(listed.map(({ id }) => id)).toEqual([
    'memory:c',
    'session:d',
    'relay:b',
    'harness-approval:e',
    'lead:a',
  ])
  // Pi Roam's requests, which Home adds, take their place among them.
  expect(
    newestFirst([item('roam-request:f', '2026-12-02T09:45:00Z'), ...listed]).map(({ id }) => id)
  ).toEqual(['memory:c', 'session:d', 'relay:b', 'roam-request:f', 'harness-approval:e', 'lead:a'])
})
