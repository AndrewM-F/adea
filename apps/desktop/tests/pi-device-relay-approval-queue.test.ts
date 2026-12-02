import { describe, expect, test } from 'bun:test'

import { createRelayApprovalQueue } from '../shell/src/pi-device/relay-approval-queue'
import type { RelaySessionApprovalPrompt } from '../shell/src/pi-device/relay-keyring'

const prompt = (
  requestId: string,
  kind: RelaySessionApprovalPrompt['kind'] = 'session'
): RelaySessionApprovalPrompt => ({
  requestId,
  kind,
  memberName: 'Dana',
  isSelf: false,
  access: 'content',
  label: 'Safari on iPhone',
  sessionFingerprint: 'AAAA-BBBB',
  deviceFingerprint: 'CCCC-DDDD',
  requestedAt: '2026-10-31T12:00:00.000Z',
})

describe('relay approval queue', () => {
  test('a waiting request is listed until the person answers it', async () => {
    const queue = createRelayApprovalQueue()
    const first = queue.confirm(prompt('one'))
    const second = queue.confirm(prompt('two'))
    expect(queue.list().map((request) => request.requestId)).toEqual(['one', 'two'])
    expect(queue.answer('one', true)).toBe(true)
    expect(queue.answer('two', false)).toBe(true)
    expect(await first).toBe(true)
    expect(await second).toBe('denied')
    expect(queue.list()).toEqual([])
  })

  test('an answer to a request that is not waiting is refused', () => {
    const queue = createRelayApprovalQueue()
    expect(queue.answer('missing', true)).toBe(false)
  })

  test('no answer in time is a decline', async () => {
    const queue = createRelayApprovalQueue({ timeoutMs: 5 })
    expect(await queue.confirm(prompt('late'))).toBe(false)
    expect(queue.list()).toEqual([])
  })

  test('a request asked again declines its earlier question', async () => {
    const queue = createRelayApprovalQueue()
    const earlier = queue.confirm(prompt('same'))
    const later = queue.confirm(prompt('same'))
    expect(await earlier).toBe(false)
    expect(queue.list()).toHaveLength(1)
    queue.answer('same', true)
    expect(await later).toBe(true)
  })

  test("another of the member's machines waits and is answered the same way", async () => {
    const queue = createRelayApprovalQueue()
    const machine = queue.confirm(prompt('machine', 'device'))
    const session = queue.confirm(prompt('browser'))
    expect(queue.list().map((request) => [request.requestId, request.kind])).toEqual([
      ['machine', 'device'],
      ['browser', 'session'],
    ])
    queue.answer('machine', true)
    queue.answer('browser', false)
    expect(await machine).toBe(true)
    expect(await session).toBe('denied')
  })
})
