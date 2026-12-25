import { expect, test } from 'bun:test'

import { PEER_DEV_OPERATIONS, isPeerDevRead } from '../src/peer-dev'
import { unwrapPeerAnswer } from '../src/peer-dev-answer'

const thrown = (operation: string, answer: Parameters<typeof unwrapPeerAnswer>[0]) => {
  try {
    return unwrapPeerAnswer(answer, operation, 'Studio')
  } catch (error) {
    return error
  }
}
const lost = {
  kind: 'refused',
  reason: 'outcome_unknown',
  code: 'RELAY_OUTCOME_UNKNOWN',
} as const

test('a lost answer ends nothing for a read and is never repeated for a change', () => {
  // A terminal's output on another machine is one read after another: a short drop is asked again.
  expect(thrown('peer.terminal.read', lost)).toEqual({
    code: 'remote_unavailable',
    retryable: true,
    message: 'Studio cannot be reached',
  })
  for (const operation of ['peer.terminal.write', 'dev.session.create', 'dev.files.write'])
    expect(thrown(operation, lost)).toMatchObject({
      retryable: false,
      message: expect.stringContaining('Check the session on Studio before retrying'),
    })
})

test('a machine that lost the answer of its own app says so, whatever its status', () => {
  expect(
    thrown('dev.session.create', {
      kind: 'answered',
      status: 502,
      body: { code: 'RELAY_OUTCOME_UNKNOWN' },
    })
  ).toMatchObject({
    retryable: false,
    message: expect.stringContaining('Check the session on Studio before retrying'),
  })
})

test('nothing that changes a machine counts as a read', () => {
  const reads = Object.keys(PEER_DEV_OPERATIONS).filter(isPeerDevRead)
  expect(
    reads.filter(
      (name) =>
        !/(list|List|get|Get|read|status|Status|stat|find|search|watch|diff|history|guest|processes|metrics|ports|hello|bookmarks|runs|inventory|limits)$/.test(
          name
        )
    )
  ).toEqual([])
  expect(isPeerDevRead('toString')).toBe(false)
})
