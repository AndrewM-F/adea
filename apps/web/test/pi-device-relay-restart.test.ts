import { expect, test } from 'bun:test'

import { PiDeviceRelayHub } from '../src/server/pi-device-relay'

// The platform may restart a workspace's relay object at any moment (a deploy, an eviction). Its
// memory and its open sockets go; only what it stored stays. Each test here ends one hub in the
// middle of something and starts another over the same storage, the way the platform does.

const runtimeNodeRefId = `rnr_${'2'.repeat(26)}`
const at = Date.parse('2026-10-31T12:00:00.000Z')

class FakeSocket {
  sent: string[] = []
  #attachment: unknown = null
  #waiting: (() => void)[] = []
  send(message: string) {
    this.sent.push(message)
    for (const resume of this.#waiting.splice(0)) resume()
  }
  close() {}
  serializeAttachment(value: unknown) {
    this.#attachment = structuredClone(value)
  }
  deserializeAttachment() {
    return this.#attachment
  }
  /** Resolves with the frame sent at this position, once it was sent. */
  async frame(index: number): Promise<{ id: string; commandId: string }> {
    while (this.sent.length <= index) {
      const { promise, resolve } = Promise.withResolvers<void>()
      this.#waiting.push(resolve)
      await promise
    }
    const { id, envelope } = JSON.parse(this.sent[index]!)
    return { id, commandId: JSON.parse(envelope).commandId }
  }
}

/** One life of the relay object over storage that outlives it. */
function startHub(stored: Map<string, unknown>) {
  const sockets: FakeSocket[] = []
  return new PiDeviceRelayHub(
    {
      getWebSockets: () => sockets,
      acceptWebSocket: (socket: FakeSocket) => {
        sockets.push(socket)
      },
      storage: {
        get: async (key: string) => structuredClone(stored.get(key)),
        put: async (key: string, value: unknown) => {
          stored.set(key, structuredClone(value))
        },
        delete: async (key: string) => stored.delete(key),
        list: async ({ prefix }: { prefix: string }) =>
          new Map([...stored].filter(([key]) => key.startsWith(prefix))),
      },
    },
    1_000,
    () => at
  )
}

const enqueue = (hub: PiDeviceRelayHub, commandId: string) =>
  hub.enqueue({
    deviceId: runtimeNodeRefId,
    principalId: 'user:alice',
    frame: {
      type: 'envelope',
      id: commandId.padEnd(32, 'x'),
      envelope: JSON.stringify({
        commandId,
        issuedAt: new Date(at).toISOString(),
        expiresAt: new Date(at + 600_000).toISOString(),
      }),
    },
  })

const answer = (hub: PiDeviceRelayHub, socket: FakeSocket, id: string) =>
  hub.message(socket, JSON.stringify({ type: 'response', id, status: 200, body: 'sealed' }))

test('a relay restart while a machine runs a queued command sends it again, in its turn', async () => {
  const stored = new Map<string, unknown>()
  const before = startHub(stored)
  await enqueue(before, 'cmd_first000')
  await enqueue(before, 'cmd_second00')
  const lost = new FakeSocket()
  before.connect(lost, runtimeNodeRefId, at + 3_600_000)
  void before.deliverQueued(runtimeNodeRefId)
  expect((await lost.frame(0)).commandId).toBe('cmd_first000')

  // The object restarts here: the first command is out and its answer has nowhere to go.
  const after = startHub(stored)
  expect(await after.queuedResult('user:alice', 'cmd_first000')).toMatchObject({ state: 'queued' })
  // The machine may have run it, so it can no longer be taken back.
  expect(await after.withdraw('user:alice', 'cmd_first000')).toBe(false)

  const socket = new FakeSocket()
  after.connect(socket, runtimeNodeRefId, at + 3_600_000)
  const delivered = after.deliverQueued(runtimeNodeRefId)
  for (const [index, commandId] of ['cmd_first000', 'cmd_second00'].entries()) {
    const frame = await socket.frame(index)
    expect(frame.commandId).toBe(commandId)
    answer(after, socket, frame.id)
  }
  expect(await delivered).toBe(2)
  expect(await after.queuedResult('user:alice', 'cmd_first000')).toMatchObject({
    state: 'answered',
    status: 200,
    body: 'sealed',
  })
  // Nothing is left to send a third time.
  expect([...stored.keys()].filter((key) => /^(queue|flight):/.test(key))).toEqual([])
})
