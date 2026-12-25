import { describe, expect, test } from 'bun:test'
import {
  createRelayDeviceCall,
  RELAY_LOST_ANSWER_WAITS_MS,
  RelayDeviceError,
} from '../../src/relay-device-fetch'

type Sealed = { commandId: string }

/** A session that seals by tagging, and opens only the answer to its own command. */
const session = {
  sealCommand: async (input: Sealed) => ({
    envelope: { commandId: input.commandId },
    open: async (result: unknown) => {
      const value = result as { inReplyTo?: string; plaintext?: string }
      if (value.inReplyTo !== input.commandId) throw new Error('not ours')
      return new TextEncoder().encode(value.plaintext!)
    },
    keep: async () => ({ envelope: {}, wrapped: {} }),
  }),
}

function relay(answers: ((envelope: Sealed) => Response)[]) {
  const posted: string[] = []
  const paths: string[] = []
  const waits: number[] = []
  return {
    posted,
    paths,
    waits,
    options: {
      session: session as never,
      keyring: () => ({}) as never,
      workspaceId: 'ws-1',
      runtimeNodeId: 'n-desk',
      deviceId: `rnr_${'1'.repeat(26)}`,
      sleep: async (ms: number) => {
        waits.push(ms)
      },
      post: async (path: string, envelope: unknown) => {
        paths.push(path)
        const sealed = envelope as Sealed
        posted.push(sealed.commandId)
        const next = answers.shift()
        if (!next) throw new Error('unexpected post')
        return next(sealed)
      },
    },
  }
}

const lost = () => Response.json({ code: 'RELAY_UNAVAILABLE' }, { status: 502 })
const offline = () => Response.json({ code: 'RELAY_DEVICE_OFFLINE' }, { status: 409 })
const answered = (envelope: Sealed) =>
  Response.json({
    inReplyTo: envelope.commandId,
    plaintext: JSON.stringify({ status: 200, body: { ok: true } }),
  })
const request = { method: 'POST', path: '/v1/start' }

describe('a relay call whose answer was lost with the machine’s connection', () => {
  test('posts the same sealed command again, so the machine answers the one it ran', async () => {
    const fake = relay([lost, answered])
    const answer = await createRelayDeviceCall(fake.options)(request)
    expect(answer.body).toEqual({ ok: true })
    expect(fake.posted).toHaveLength(2)
    expect(new Set(fake.posted).size).toBe(1)
    expect(fake.waits).toEqual([RELAY_LOST_ANSWER_WAITS_MS[0]!])
  })

  test('gives up after a bounded number of posts and still offers the resend', async () => {
    const posts = RELAY_LOST_ANSWER_WAITS_MS.length + 1
    const fake = relay([...Array.from({ length: posts }, () => lost), answered])
    const failed = await createRelayDeviceCall(fake.options)(request).catch(
      (error: unknown) => error
    )
    expect(failed).toBeInstanceOf(RelayDeviceError)
    expect(failed).toMatchObject({ code: 'RELAY_UNAVAILABLE', status: 502 })
    expect(fake.posted).toHaveLength(posts)
    expect((await (failed as RelayDeviceError).resend!()).body).toEqual({ ok: true })
    expect(new Set(fake.posted).size).toBe(1)
  })

  test('a machine that went offline since does not make the lost command read as unsent', async () => {
    const fake = relay([lost, offline])
    await expect(createRelayDeviceCall(fake.options)(request)).rejects.toMatchObject({
      code: 'RELAY_UNAVAILABLE',
      status: 502,
    })
    expect(fake.posted).toHaveLength(2)
  })

  test('a command that takes long says so, on every post of it', async () => {
    const fake = relay([lost, answered, answered])
    const call = createRelayDeviceCall(fake.options)
    await call({ ...request, long: true })
    await call(request)
    expect(fake.paths.map((path) => path.split('?')[1])).toEqual([
      'wait=long',
      'wait=long',
      undefined,
    ])
  })

  test('a machine that was offline from the start is not asked again', async () => {
    const fake = relay([offline])
    await expect(createRelayDeviceCall(fake.options)(request)).rejects.toMatchObject({
      code: 'RELAY_DEVICE_OFFLINE',
    })
    expect(fake.waits).toEqual([])
  })

  test('a single-attempt transport leaves the lost answer for its caller', async () => {
    const fake = relay([lost])
    await expect(
      createRelayDeviceCall({ ...fake.options, singleAttempt: true })(request)
    ).rejects.toMatchObject({ status: 502 })
    expect(fake.posted).toHaveLength(1)
  })
})
