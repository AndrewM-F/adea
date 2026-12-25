import { expect, test } from 'bun:test'
import { createRelayDeviceCall } from '../../src/relay-device-fetch'

type Sealed = { commandId: string; revision: number }

/** A session holding a kept keyring at revision 1, and a relay that answers each post in turn. */
function setup(answers: ((sealed: Sealed) => Response)[], kept: number | null = 1, replaced = 0) {
  const posted: Array<{ path: string; sealed: Sealed }> = []
  let reads = 0
  const call = createRelayDeviceCall({
    session: {
      sealCommand: async (input: { commandId: string; keyring: { revision: number } }) => {
        if (input.keyring.revision <= replaced) throw new Error('RELAY_PRIMARY_CHANGED')
        return {
          envelope: { commandId: input.commandId, revision: input.keyring.revision },
          open: async (result: unknown) =>
            new TextEncoder().encode((result as { plaintext: string }).plaintext),
        }
      },
    } as never,
    keptKeyring: async () => (kept === null ? null : ({ revision: kept } as never)),
    keyring: async () => {
      reads += 1
      return { revision: 2 } as never
    },
    workspaceId: 'ws',
    runtimeNodeId: 'node',
    deviceId: `rnr_${'1'.repeat(26)}`,
    sleep: async () => undefined,
    post: async (path, envelope) => {
      posted.push({ path, sealed: envelope as Sealed })
      return answers.shift()!(envelope as Sealed)
    },
  })
  return { call, posted, reads: () => reads }
}

const route = '/v1/workspaces/ws/runtime-nodes/node/relay'
const ok = () => Response.json({ plaintext: JSON.stringify({ status: 200, body: { ok: true } }) })
const refusal = (status: number, code: string) => () => Response.json({ code }, { status })
const request = { method: 'GET', path: '/v1/relay/ready' }

test('a call under the kept keyring names its revision and reads no keyring', async () => {
  const relay = setup([ok])
  expect((await relay.call(request)).body).toEqual({ ok: true })
  expect(relay.posted.map((post) => post.path)).toEqual([`${route}?keyring=1`])
  expect(relay.reads()).toBe(0)
})

test('a call the relay refused as stale reads the keyring and seals a new command once', async () => {
  const relay = setup([refusal(409, 'RELAY_KEYRING_STALE'), ok])
  await relay.call(request)
  expect(relay.posted.map((post) => post.path)).toEqual([`${route}?keyring=1`, route])
  expect(relay.posted.map((post) => post.sealed.revision)).toEqual([1, 2])
  expect(relay.posted[1]!.sealed.commandId).not.toBe(relay.posted[0]!.sealed.commandId)
  expect(relay.reads()).toBe(1)
})

test('without a kept keyring a call reads it first, as before', async () => {
  const relay = setup([ok], null)
  await relay.call(request)
  expect(relay.posted.map((post) => post.path)).toEqual([route])
  expect(relay.reads()).toBe(1)
})

test('a command its machine may have run is posted again as it was, never sealed anew', async () => {
  const relay = setup([refusal(502, 'RELAY_UNAVAILABLE'), ok])
  expect((await relay.call(request)).body).toEqual({ ok: true })
  expect(relay.posted.map((post) => post.path)).toEqual([
    `${route}?keyring=1`,
    `${route}?keyring=1`,
  ])
  expect(relay.posted[1]!.sealed).toEqual(relay.posted[0]!.sealed)
  expect(relay.reads()).toBe(0)
})

test('no re-send goes out under a keyring that is no longer the newest, nor is it sealed anew', async () => {
  // Sent again by the call itself after the answer was lost. The first post may have run, so the
  // caller hears of the lost answer, not of the refusal.
  const lost = setup([refusal(502, 'RELAY_UNAVAILABLE'), refusal(409, 'RELAY_KEYRING_STALE')])
  await expect(lost.call(request)).rejects.toMatchObject({ code: 'RELAY_UNAVAILABLE' })
  // Sent again by the call itself after a rate limit.
  const limited = setup([refusal(429, 'RATE_LIMITED'), refusal(409, 'RELAY_KEYRING_STALE')])
  await expect(limited.call(request)).rejects.toMatchObject({ code: 'RELAY_KEYRING_STALE' })
  for (const relay of [lost, limited]) {
    expect(relay.posted.map((post) => post.path)).toEqual([
      `${route}?keyring=1`,
      `${route}?keyring=1`,
    ])
    expect(relay.posted[1]!.sealed).toEqual(relay.posted[0]!.sealed)
    expect(relay.reads()).toBe(0)
  }
})

test('a kept keyring that another window replaced before sealing gives way to a fresh one', async () => {
  const relay = setup([ok], 1, 1)
  await relay.call(request)
  expect(relay.posted.map((post) => post.path)).toEqual([route])
  expect(relay.reads()).toBe(1)
})

test('a busy machine that kept the refused envelope is sent a new one, and only then', async () => {
  const busy = refusal(429, 'RATE_LIMITED')
  const repeat = refusal(409, 'RELAY_ENVELOPE_REPLAYED')
  const relay = setup([busy, repeat, ok])
  expect((await relay.call(request)).body).toEqual({ ok: true })
  const ids = relay.posted.map((post) => post.sealed.commandId)
  expect(ids[1]).toBe(ids[0]!)
  expect(ids[2]).not.toBe(ids[0])

  // It stays busy: the same few tries, not a new round of them for each new envelope.
  const stuck = setup([busy, repeat, busy, repeat, busy])
  await expect(stuck.call(request)).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429 })
  expect(stuck.posted).toHaveLength(5)

  // A copy refused as a repeat after a lost answer may have run: it is never sealed anew.
  const lost = setup([refusal(502, 'RELAY_UNAVAILABLE'), busy, repeat])
  await expect(lost.call(request)).rejects.toMatchObject({ code: 'RELAY_UNAVAILABLE', status: 502 })
  expect(lost.posted).toHaveLength(3)
  expect(new Set(lost.posted.map((post) => post.sealed.commandId)).size).toBe(1)
})
