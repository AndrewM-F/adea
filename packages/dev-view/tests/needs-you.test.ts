// Dec 11 feedback: a session that needs the person shows the app's dot on its tab and on its agent
// panes' headers; focusing one of those panes clears both, until the session waits again.
import { beforeEach, expect, test } from 'bun:test'

import {
  markNeedsYouSeen,
  needsYouSeen,
  needsYouUnseen,
  reportNeedsYou,
  resetNeedsYou,
} from '../src/layout/needs-you'

beforeEach(() => resetNeedsYou())

test('a waiting session shows its dot until the person looks', () => {
  reportNeedsYou(['s1', 's2'])
  expect(needsYouUnseen(['s1'])).toBe(true)
  markNeedsYouSeen('s1')
  expect(needsYouUnseen(['s1'])).toBe(false)
  expect(needsYouUnseen(['s2'])).toBe(true)
  expect(needsYouUnseen(['s1', 's2'])).toBe(true)
})

test('a session that stops waiting and waits again shows its dot again', () => {
  reportNeedsYou(['s1'])
  markNeedsYouSeen('s1')
  reportNeedsYou(['s1'])
  expect(needsYouUnseen(['s1'])).toBe(false)
  reportNeedsYou([])
  reportNeedsYou(['s1'])
  expect(needsYouUnseen(['s1'])).toBe(true)
})

test('looking at a session that does not wait marks nothing', () => {
  markNeedsYouSeen('s1')
  reportNeedsYou(['s1'])
  expect(needsYouUnseen(['s1'])).toBe(true)
  markNeedsYouSeen(undefined)
  expect(needsYouUnseen([])).toBe(false)
})

test('the notifications read the same seen waits, and a new wait is unseen again', () => {
  reportNeedsYou(['s1'])
  expect(needsYouSeen('s1')).toBe(false)
  markNeedsYouSeen('s1')
  expect(needsYouSeen('s1')).toBe(true)
  // The wait ended and came back: the person has not seen this one.
  reportNeedsYou([])
  expect(needsYouSeen('s1')).toBe(false)
  reportNeedsYou(['s1'])
  expect(needsYouSeen('s1')).toBe(false)
})
