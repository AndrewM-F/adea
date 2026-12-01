import { expect, test } from 'bun:test'
import { createRoot } from 'solid-js'

import type { RelayApprovalRequest } from '../../src/platform'
import { useRelayApprovals } from '../../src/relay-approvals'

const request = (requestId: string): RelayApprovalRequest => ({
  requestId,
  memberName: 'Dana',
  isSelf: false,
  access: 'content',
  label: 'Safari on macOS',
  sessionFingerprint: 'AAAA-BBBB',
  deviceFingerprint: 'CCCC-DDDD',
  requestedAt: '2026-10-31T00:00:00.000Z',
})

test('lists the waiting requests and answers each once', async () => {
  let waiting = [request('r1'), request('r2')]
  const answers: [string, boolean][] = []
  const service = {
    list: async () => waiting,
    answer: async (requestId: string, approve: boolean) => {
      answers.push([requestId, approve])
      waiting = waiting.filter((entry) => entry.requestId !== requestId)
    },
  }
  await createRoot(async (dispose) => {
    const relay = useRelayApprovals(service)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(relay.approvals().map(({ requestId }) => requestId)).toEqual(['r1', 'r2'])
    await relay.approve('r1')
    await relay.deny('r2')
    expect(answers).toEqual([
      ['r1', true],
      ['r2', false],
    ])
    expect(relay.approvals()).toEqual([])
    dispose()
  })
})

test('without a service there is nothing to answer', async () => {
  await createRoot(async (dispose) => {
    const relay = useRelayApprovals(undefined)
    await relay.approve('r1')
    expect(relay.approvals()).toEqual([])
    dispose()
  })
})

test('a failed answer keeps the request visible while pending and available to retry', async () => {
  let rejectAnswer!: (reason: Error) => void
  let calls = 0
  const service = {
    list: async () => [request('r1')],
    answer: () => {
      calls++
      return new Promise<void>((_, reject) => {
        rejectAnswer = reject
      })
    },
  }
  await createRoot(async (dispose) => {
    const relay = useRelayApprovals(service)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const answer = relay.approve('r1')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(relay.approvals().map(({ requestId }) => requestId)).toEqual(['r1'])
    await relay.deny('r1')
    expect(calls).toBe(1)
    rejectAnswer(new Error('offline'))
    await expect(answer).rejects.toThrow('offline')
    expect(relay.approvals().map(({ requestId }) => requestId)).toEqual(['r1'])
    dispose()
  })
})
