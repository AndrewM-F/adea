import { describe, expect, test } from 'bun:test'
import {
  createRelayDeviceCall,
  createRelayQueuedDeviceCall,
  RELAY_RATE_LIMIT_MAX_WAIT_MS,
  RelayDeviceError,
  relayRetryAfterMs,
} from '../../src/relay-device-fetch'

const desk = `rnr_${'1'.repeat(26)}`

/** A session that seals by tagging, and opens only the answer to its own command. */
function fakeSession() {
  return {
    sealCommand: async (input: { commandId: string }) => ({
      envelope: { commandId: input.commandId },
      open: async (result: unknown) => {
        const value = result as { inReplyTo?: string; plaintext?: string }
        if (value.inReplyTo !== input.commandId) throw new Error('not ours')
        return new TextEncoder().encode(value.plaintext!)
      },
      keep: async () => ({ envelope: { commandId: input.commandId }, wrapped: {} }),
    }),
    openKept: async () => {
      throw new Error('unused')
    },
  }
}

/** The machine's relay answering 429 in its envelope, as the desktop forwards it: no headers. */
const limited = (retryAfterSeconds?: number, headers?: HeadersInit) =>
  Response.json(
    {
      error: {
        code: 'RATE_LIMITED',
        retryable: true,
        ...(retryAfterSeconds === undefined ? {} : { details: { retryAfterSeconds } }),
      },
    },
    { status: 429, ...(headers ? { headers } : {}) }
  )

function relay(answers: ((envelope: { commandId: string }) => Response)[]) {
  const posted: { commandId: string }[] = []
  const waits: number[] = []
  return {
    posted,
    waits,
    options: {
      session: fakeSession() as never,
      keyring: () => ({}) as never,
      workspaceId: 'ws-1',
      runtimeNodeId: 'n-desk',
      deviceId: desk,
      sleep: async (ms: number) => {
        waits.push(ms)
      },
      post: async (_path: string, envelope: unknown) => {
        const sealed = envelope as { commandId: string }
        posted.push(sealed)
        const next = answers.shift()
        if (!next) throw new Error('unexpected post')
        return next(sealed)
      },
    },
  }
}

const answered = (envelope: { commandId: string }) =>
  Response.json({
    inReplyTo: envelope.commandId,
    plaintext: JSON.stringify({ status: 200, body: { ok: true } }),
  })

describe('relay calls under a rate limit', () => {
  test('a single-attempt transport leaves a rate-limited call for the caller', async () => {
    const fake = relay([() => limited(2), answered])
    const call = createRelayDeviceCall({ ...fake.options, singleAttempt: true })
    await expect(call({ method: 'POST', path: '/v1/status' })).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      retryAfterMs: 2_000,
      resend: undefined,
    })
    expect(fake.posted).toHaveLength(1)
    expect(fake.waits).toEqual([])
  })

  test('wait the Retry-After the relay names and send the same sealed envelope again', async () => {
    const fake = relay([
      () => limited(2),
      () => limited(undefined, { 'retry-after': '1' }),
      answered,
    ])
    const answer = await createRelayDeviceCall(fake.options)({ method: 'GET', path: '/v1/status' })
    expect(answer.body).toEqual({ ok: true })
    expect(fake.waits).toEqual([2_000, 1_000])
    expect(new Set(fake.posted.map((sealed) => sealed.commandId)).size).toBe(1)
  })
  test('back off from one second when the refusal names no wait', async () => {
    const fake = relay([() => limited(), () => limited(), answered])
    await createRelayDeviceCall(fake.options)({ method: 'GET', path: '/v1/status' })
    expect(fake.waits).toEqual([1_000, 2_000])
  })
  test('stop after a bounded number of attempts and hand back the wait', async () => {
    const fake = relay([() => limited(1), () => limited(1), () => limited(4), answered])
    const refused = await createRelayDeviceCall(fake.options)({
      method: 'GET',
      path: '/v1/status',
    }).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(RelayDeviceError)
    expect(refused).toMatchObject({ code: 'RATE_LIMITED', status: 429, retryAfterMs: 4_000 })
    expect(fake.posted).toHaveLength(3)
    // Its resend waits the asked-for time itself, so a caller cannot loop on it.
    const again = await (refused as RelayDeviceError).resend!()
    expect(again.body).toEqual({ ok: true })
    expect(fake.waits).toEqual([1_000, 1_000, 4_000])
  })
  test('a wait past the cap is not waited out in the call', async () => {
    const seconds = RELAY_RATE_LIMIT_MAX_WAIT_MS / 1_000 + 50
    const fake = relay([() => limited(seconds)])
    const refused = await createRelayDeviceCall(fake.options)({
      method: 'GET',
      path: '/v1/status',
    }).catch((error: unknown) => error)
    expect(refused).toMatchObject({ code: 'RATE_LIMITED', retryAfterMs: seconds * 1_000 })
    expect(fake.waits).toEqual([])
    expect(fake.posted).toHaveLength(1)
  })
  test('an overflowing timer cannot offer a resend that fires before Retry-After', async () => {
    const fake = relay([() => limited(undefined, { 'retry-after': '999999999999999999999' })])
    const refused = await createRelayDeviceCall(fake.options)({
      method: 'GET',
      path: '/v1/status',
    }).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(RelayDeviceError)
    expect((refused as RelayDeviceError).resend).toBeUndefined()
    expect(fake.waits).toEqual([])
    expect(fake.posted).toHaveLength(1)
  })
  test('a queued call waits out a rate limit the same way', async () => {
    const records = new Map<string, unknown>()
    const fake = relay([() => limited(1), answered])
    const call = createRelayQueuedDeviceCall({
      ...fake.options,
      respond: async () => new Response(null, { status: 404 }),
      store: {
        get: async (tag: string) => records.get(tag) as never,
        put: async (tag: string, record: unknown) => void records.set(tag, record),
        delete: async (tag: string) => void records.delete(tag),
      },
    })
    const result = await call.call({ method: 'GET', path: '/v1/status' }, { tag: 't' })
    expect(result.state).toBe('answered')
    expect(fake.waits).toEqual([1_000])
  })
})

describe('relayRetryAfterMs', () => {
  test('reads seconds or an HTTP date from the header, else the body', () => {
    const now = Date.parse('2026-11-13T00:00:00.000Z')
    expect(relayRetryAfterMs(new Headers({ 'retry-after': '7' }), null, now)).toBe(7_000)
    expect(
      relayRetryAfterMs(new Headers({ 'retry-after': 'Fri, 13 Nov 2026 00:00:05 GMT' }), null, now)
    ).toBe(5_000)
    expect(
      relayRetryAfterMs(undefined, { error: { details: { retryAfterSeconds: 0.2 } } }, now)
    ).toBe(200)
    expect(relayRetryAfterMs(new Headers(), { error: {} }, now)).toBeUndefined()
    expect(relayRetryAfterMs(new Headers({ 'retry-after': 'soon' }), null, now)).toBeUndefined()
  })
})
