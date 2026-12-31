import { expect, test } from 'bun:test'

import { isMessageBodyStatus } from '../src'

const status = { kind: 'lead_child', role: 'reviewer', state: 'completed' }

test('a status body says only which child ended and how', () => {
  for (const state of ['completed', 'failed', 'cancelled'])
    expect({ state, ok: isMessageBodyStatus({ ...status, state }) }).toEqual({ state, ok: true })
})

test('a status body never carries words, and a malformed one is not one', () => {
  for (const value of [
    null,
    undefined,
    'lead_child',
    [status],
    { ...status, text: 'what the child wrote' },
    { kind: 'lead_child', role: 'reviewer' },
    { ...status, kind: 'note' },
    { ...status, role: 'Read my plan: it says' },
    { ...status, state: 'running' },
  ])
    expect(isMessageBodyStatus(value)).toBe(false)
})
