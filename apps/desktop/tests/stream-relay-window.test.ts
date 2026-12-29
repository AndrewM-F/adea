// A relay stream's window bounds abandonment, not use: a terminal stays attached for hours and an
// idle one sends nothing. The window is renewed while the page that bound the stream listens.
import { expect, jest, test } from 'bun:test'

import type { DevStreamGrant } from '../../../packages/types/src/dev-runtime'

import { createFileStreamRelay, type RelayFrame } from '../shell/src/dev-runtime/stream-relay'

const identity = {
  channelId: '00000000-0000-4000-8000-0000000000c1',
  clientCredentialId: '00000000-0000-4000-8000-0000000000c2',
}
const START = Date.parse('2026-11-15T12:00:00.000Z')
const MINUTE = 60_000

function grantFor(grantId: string, direction: 'read' | 'write'): DevStreamGrant {
  return {
    schemaVersion: 1,
    grantId,
    protocol: 'terminal-bytes-v1',
    channelId: identity.channelId,
    scope: {
      accountId: '00000000-0000-4000-8000-000000000001',
      workspaceId: '00000000-0000-4000-8000-000000000002',
      runtimeNodeId: '00000000-0000-4000-8000-000000000003',
    },
    resource: { kind: 'terminal', id: '00000000-0000-4000-8000-0000000000a1', generation: 1 },
    direction,
    fromSequence: '0',
    expiresAt: new Date(START + MINUTE).toISOString(),
    maxFrameBytes: 64 * 1024,
  }
}

function harness(options: { listening?: () => boolean }) {
  const clock = { at: START }
  const grants = new Map<string, DevStreamGrant>()
  const published: { streamId: string; frame: RelayFrame }[] = []
  const received: unknown[] = []
  const relay = createFileStreamRelay({
    authority: {
      attachStream: ({ attach }) => grants.get((attach as { grantId: string }).grantId)!,
    } as never,
    providerFor: () => (session) => {
      session.onFrame = (frame) => received.push(frame)
    },
    publish: (_event, payload) => published.push(payload as (typeof published)[number]),
    ...(options.listening ? { listening: options.listening } : {}),
    now: () => clock.at,
  })
  const open = async (grantId: string, direction: 'read' | 'write') => {
    grants.set(grantId, grantFor(grantId, direction))
    return relay.open({ identity, attach: { grantId } })
  }
  const input = (streamId: string) =>
    relay.frame({
      identity,
      streamId,
      frame: {
        type: 'input',
        sequence: '0',
        generation: 1,
        bytes: Buffer.from('ls\n').toString('base64'),
      },
    })
  const closes = () => published.filter((entry) => entry.frame.type === 'close')
  return { clock, relay, open, input, closes, received }
}

const WRITE = '00000000-0000-4000-8000-0000000000d1'
const OTHER = '00000000-0000-4000-8000-0000000000d2'

test('an attach from a page whose event connection is down is refused, and taken once it is back', async () => {
  // Its opened frame would go nowhere, and the pane would wait for it.
  let listening = false
  const state = harness({ listening: () => listening })
  expect(await state.open(WRITE, 'write')).toMatchObject({ status: 'refused', code: 'timeout' })
  expect(state.input(WRITE)).toMatchObject({ status: 'refused', code: 'not_found' })
  listening = true
  expect((await state.open(OTHER, 'write')).status).toBe('granted')
})

test('a stream whose page still listens outlives its window, and its first late input is taken', async () => {
  const state = harness({ listening: () => true })
  expect((await state.open(WRITE, 'write')).status).toBe('granted')
  // Idle well past the attach expiry plus the grace, with other streams sweeping meanwhile.
  state.clock.at = START + 30 * MINUTE
  expect((await state.open(OTHER, 'read')).status).toBe('granted')
  state.relay.sweep()
  expect(state.closes()).toEqual([])
  expect(state.input(WRITE)).toEqual({ status: 'accepted' })
  expect(state.received).toHaveLength(1)
})

test('a stream nobody listens to is reclaimed after its window and says so', async () => {
  let listening = true
  const state = harness({ listening: () => listening })
  await state.open(WRITE, 'write')
  state.clock.at = START + 30 * MINUTE
  state.relay.sweep()
  expect(state.closes()).toEqual([])
  // The page went away: the renewed window runs out and the stream is announced as expired.
  listening = false
  state.clock.at += 4 * MINUTE
  state.relay.sweep()
  expect(state.closes()).toEqual([])
  state.clock.at += 2 * MINUTE
  state.relay.sweep()
  expect(state.closes()).toEqual([
    {
      streamId: WRITE,
      frame: { type: 'close', code: 'expired', reason: 'relay stream abandoned' },
    },
  ])
  expect(state.input(WRITE)).toMatchObject({ status: 'refused', code: 'not_found' })
})

test('without a listening probe every stream still ends with its window', async () => {
  const state = harness({})
  await state.open(WRITE, 'write')
  state.clock.at = START + 7 * MINUTE
  expect(state.input(WRITE)).toMatchObject({ status: 'refused', code: 'not_found' })
  expect(state.closes()).toHaveLength(1)
})

test('arms its own sweep for the next expiry and keeps no timer once stopped', async () => {
  jest.useFakeTimers()
  jest.setSystemTime(new Date(START))
  try {
    const state = harness({})
    expect((await state.open(WRITE, 'write')).status).toBe('granted')
    await jest.advanceTimersByTimeAsync(6 * MINUTE - 1)
    expect(state.closes()).toEqual([])
    state.clock.at = START + 6 * MINUTE
    await jest.advanceTimersByTimeAsync(1)
    expect(state.closes()).toHaveLength(1)

    const stopped = harness({})
    expect((await stopped.open(OTHER, 'write')).status).toBe('granted')
    stopped.relay.stop()
    await jest.advanceTimersByTimeAsync(7 * MINUTE)
    expect(stopped.closes()).toEqual([])
  } finally {
    jest.useRealTimers()
  }
})
