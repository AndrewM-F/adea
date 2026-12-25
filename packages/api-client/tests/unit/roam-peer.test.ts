import { expect, test } from 'bun:test'

import type { PeerDevRequest } from '@adea-ai/types/peer-dev'
import type { PeerDevAnswer } from '@adea-ai/types/peer-dev-answer'

import { createPeerRoamSend } from '../../src/roam-peer'

const ok = (body: unknown): PeerDevAnswer => ({ kind: 'answered', status: 200, body })
const refused = (
  reason: Extract<PeerDevAnswer, { kind: 'refused' }>['reason'],
  code = 'CODE'
): PeerDevAnswer => ({ kind: 'refused', reason, code })

function sender(answer: (request: PeerDevRequest) => PeerDevAnswer | Promise<PeerDevAnswer>) {
  const sent: PeerDevRequest[] = []
  const send = createPeerRoamSend({
    send: async (request) => {
      sent.push(request)
      return answer(request)
    },
    busyMs: 1,
  })
  return { send, sent }
}

test('a request is one peer.roam request, and its answer is passed on as it is', async () => {
  const { send, sent } = sender(() => ok({ ok: 1 }))
  expect(await send('call', { id: 'a', op: 'x', input: {} })).toEqual({ ok: 1 })
  expect(sent).toEqual([
    { v: 1, operation: 'peer.roam', body: { kind: 'call', id: 'a', op: 'x', input: {} } },
  ])
})

const codeOf = async (answer: PeerDevAnswer) =>
  ((await sender(() => answer).send('call', { id: 'a' })) as { error: object }).error

test('a refusal on the way keeps its meaning', async () => {
  expect(await codeOf(refused('revoked'))).toEqual({ code: 'forbidden', reason: 'revoked' })
  expect(await codeOf(refused('pending'))).toEqual({ code: 'forbidden', reason: 'pending' })
  // A phone without a connection cannot read its machines either; its access has not ended.
  expect(await codeOf(refused('revoked', 'RELAY_MACHINE_UNKNOWN'))).toEqual({
    code: 'unavailable',
    reason: 'host_unknown',
  })
  expect(await codeOf(refused('host_offline'))).toEqual({
    code: 'unavailable',
    reason: 'host_offline',
  })
  expect(await codeOf(refused('invalid', 'PEER_DEV_INVALID'))).toEqual({
    code: 'unsupported',
    reason: 'outdated',
  })
  expect(await codeOf({ kind: 'answered', status: 403, body: null })).toEqual({ code: 'forbidden' })
  expect(await codeOf({ kind: 'answered', status: 507, body: null })).toEqual({ code: 'too_large' })
})

test('a busy machine is asked again; an unknown outcome never is', async () => {
  let left = 2
  const busy = sender(() => (left-- > 0 ? refused('busy') : ok({ ok: true })))
  expect(await busy.send('call', { id: 'a' })).toEqual({ ok: true })
  expect(busy.sent).toHaveLength(3)
  const lost = sender(() => refused('outcome_unknown'))
  expect(await lost.send('call', { id: 'a' })).toEqual({
    error: { code: 'unavailable', reason: 'outcome_unknown' },
  })
  expect(lost.sent).toHaveLength(1)
})

test('what cannot be carried is refused before it is sent', async () => {
  const { send, sent } = sender(() => ok({ ok: 1 }))
  expect(await send('call', { id: 'a', input: 'x'.repeat(200_000) })).toEqual({
    error: { code: 'too_large' },
  })
  expect(sent).toHaveLength(0)
})

test('four calls run at once, a stop does not wait, and a cancelled call is never sent', async () => {
  const release: (() => void)[] = []
  const { send, sent } = sender(({ body }) =>
    body.kind === 'call'
      ? new Promise((resolve) => release.push(() => resolve(ok({ ok: body.id }))))
      : ok({ ok: true })
  )
  const calls = ['1', '2', '3', '4', '5', '6'].map((id) => send('call', { id }))
  await Bun.sleep(1)
  expect(sent).toHaveLength(4)
  expect(await send('cancel', { id: '5' })).toEqual({ ok: true })
  release.shift()?.()
  await Bun.sleep(1)
  release.forEach((free) => free())
  await Bun.sleep(1)
  release.forEach((free) => free())
  expect(await Promise.all(calls)).toEqual([
    { ok: '1' },
    { ok: '2' },
    { ok: '3' },
    { ok: '4' },
    { error: { code: 'cancelled' } },
    { ok: '6' },
  ])
  expect(sent.some(({ body }) => body.kind === 'call' && body.id === '5')).toBe(false)
})

test('nothing is followed while nobody is looking', async () => {
  const shown = Promise.withResolvers<void>()
  let asked = 0
  const send = createPeerRoamSend({
    send: async () => {
      asked += 1
      return ok({ frames: [] })
    },
    shown: () => shown.promise,
  })
  const next = send('next', { stream: 's', after: 0 })
  await Bun.sleep(5)
  expect(asked).toBe(0)
  shown.resolve()
  expect(await next).toEqual({ frames: [] })
})
