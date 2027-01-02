// Correctness, security and deterministic operation bounds for the Pi device relay hot paths.
// Hermetic: in-memory relay storage, sockets and local crypto fixtures only. Counts depend only
// on executed operations so a return to repeated scans, envelope copies, re-parsing or
// re-verification fails without timing flakiness.
import { describe, expect, spyOn, test } from 'bun:test'
import { runEffectPromise } from '../src/server/effect/promise-boundary'
import {
  PI_DEVICE_RELAY_QUEUE_BYTES,
  PI_RELAY_SESSION_APPROVAL_PERSON_LIMIT,
  RELAY_APPROVALS_PERSON_LIMIT_CODE,
  parsePiDeviceRelayPresence,
  type PiRelaySessionApproval,
} from '@adea-ai/types/pi-device-relay'
import {
  handleRelayObjectRequest,
  handleRelayObjectRequestEffect,
  PiDeviceRelayHub,
  PRESENCE_MACHINES,
  RELAY_KEYRING_STALE,
} from '../src/server/pi-device-relay'
import {
  CONTENT_WORKSPACE,
  keyHolder,
  primaryKeyring,
  signedWrap,
} from './helpers/content-key-relay'

const AT = Date.parse('2026-12-31T12:00:00.000Z')
const DEVICE = `rnr_${'0'}${String(1).padStart(10, '0')}${'A'.repeat(15)}`
const deviceId = (index: number) => `rnr_${'0'}${String(index).padStart(10, '0')}${'A'.repeat(15)}`
const accept = () => ({ client: {}, server: new TestSocket() })

class TestSocket {
  sent: string[] = []
  closed: { code?: number; reason?: string } | undefined
  deserializes = 0
  serializes = 0
  #attachment: unknown = null
  onSend: ((message: string) => void) | undefined
  send(message: string) {
    if (this.closed) throw new Error('closed')
    this.sent.push(message)
    this.onSend?.(message)
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason }
  }
  serializeAttachment(value: unknown) {
    this.serializes += 1
    this.#attachment = structuredClone(value)
  }
  deserializeAttachment() {
    this.deserializes += 1
    return this.#attachment
  }
}

/** In-memory Durable Object storage that counts queries and copied queue rows. */
function memoryStorage(initial?: Map<string, unknown>) {
  const stored = new Map<string, unknown>(
    initial ? structuredClone([...initial.entries()] as [string, unknown][]) : []
  )
  const counts = { gets: 0, puts: 0, deletes: 0, lists: 0, listEntries: 0 }
  const api = {
    async get(key: string) {
      counts.gets += 1
      return structuredClone(stored.get(key))
    },
    async put(key: string, value: unknown) {
      counts.puts += 1
      stored.set(key, structuredClone(value))
    },
    async delete(key: string) {
      counts.deletes += 1
      return stored.delete(key)
    },
    async list({ prefix }: { prefix: string }) {
      counts.lists += 1
      const entries = [...stored.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .toSorted(([left], [right]) => left.localeCompare(right))
      counts.listEntries += entries.length
      return new Map(entries.map(([key, value]) => [key, structuredClone(value)]))
    },
  }
  return {
    api,
    stored,
    counts,
    reset: () => {
      counts.gets = 0
      counts.puts = 0
      counts.deletes = 0
      counts.lists = 0
      counts.listEntries = 0
    },
  }
}

function relayState(
  initial?: Map<string, unknown>,
  options: { now?: () => number; storage?: ReturnType<typeof memoryStorage> } = {}
) {
  const sockets: TestSocket[] = []
  const waiting: Promise<unknown>[] = []
  const storage = options.storage ?? memoryStorage(initial)
  const state = {
    storage: storage.api,
    sleeping: 0,
    getWebSockets: () => sockets.filter((socket) => !socket.closed),
    acceptWebSocket: (socket: TestSocket) => {
      sockets.push(socket)
    },
    waitUntil: (work: Promise<unknown>) => {
      waiting.push(work)
    },
  }
  const hub = new PiDeviceRelayHub(state, 1_000, options.now ?? (() => AT))
  return { hub, state, storage, sockets, waiting }
}

async function settle(waiting: Promise<unknown>[]) {
  while (waiting.length > 0) await Promise.all(waiting.splice(0))
}

function autoAnswer(socket: TestSocket, hub: PiDeviceRelayHub<TestSocket>, status = 200) {
  socket.onSend = (message) => {
    const match = /"id":"([^"]+)"/.exec(message)
    if (!match) return
    const response = `{"type":"response","id":"${match[1]}","status":${status},"body":"{}"}`
    queueMicrotask(() => hub.message(socket, response))
  }
}

function keyringText(revision: number, entries = 128) {
  return JSON.stringify({
    keyringVersion: 1,
    workspaceId: `wsp_${'0'.repeat(26)}`,
    revision,
    issuedAt: new Date(AT).toISOString(),
    primaryDeviceId: DEVICE,
    primarySigningKeyId: `spk_${'f'.repeat(32)}`,
    entries: Array.from({ length: entries }, (_, index) => ({
      senderKeyId: `spk_${String(index).padStart(32, '0')}`,
      kind: 'session',
      principalId: `user:member-${index % 17}`,
      signingPublicKey: `S${String(index).padStart(43, '0')}`.slice(0, 43),
      encryptionKeyId: `epk_${String(index).padStart(32, '0')}`,
      encryptionPublicKey: `E${String(index).padStart(43, '0')}`.slice(0, 43),
      approvedAt: new Date(AT).toISOString(),
    })),
  })
}

function queuedEnvelope(commandId: string, expiresAt: number, size = 4096) {
  return JSON.stringify({
    targetDeviceId: DEVICE,
    commandId,
    issuedAt: new Date(AT).toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
    ciphertext: 'C'.repeat(size),
  })
}

function queueEntry(commandId: string, expiresAt: number, size = 4096) {
  const frameId = commandId.padEnd(32, '0').slice(0, 32)
  return {
    frameId,
    envelope: queuedEnvelope(commandId, expiresAt, size),
    principalId: 'user:alice',
    commandId,
    expiresAt,
  }
}

function approvalRaw(
  index: number,
  options: {
    expiresAt?: string
    denied?: boolean
    device?: boolean
    principal?: string
    label?: string
  } = {}
) {
  const base = {
    requestId: index.toString(16).padStart(32, '0'),
    principalId: options.principal ?? `user:member-${index % 4}`,
    label: options.label ?? `Browser ${index}`,
    signingPublicKey: Buffer.alloc(32, index % 251).toString('base64url'),
    encryptionPublicKey: Buffer.alloc(32, (index + 1) % 251).toString('base64url'),
    encryptionKeySignature: Buffer.alloc(64, (index + 2) % 251).toString('base64url'),
    requestedAt: new Date(AT).toISOString(),
    expiresAt: options.expiresAt ?? new Date(AT + 600_000).toISOString(),
    ...(options.device ? { deviceId: deviceId(index) } : {}),
  }
  return options.denied
    ? {
        ...base,
        deviceId: deviceId(index),
        denialSignature: Buffer.alloc(64, (index + 3) % 251).toString('base64url'),
      }
    : base
}

function approvalBody(seed: number) {
  return JSON.stringify({
    label: `Browser ${seed}`,
    signingPublicKey: Buffer.alloc(32, seed % 251).toString('base64url'),
    encryptionPublicKey: Buffer.alloc(32, (seed + 1) % 251).toString('base64url'),
    encryptionKeySignature: Buffer.alloc(64, (seed + 2) % 251).toString('base64url'),
  })
}

describe('pi device relay hot paths', () => {
  test('audit: a keyring publication checks each socket once and reuses one encoded keyring', async () => {
    const keyring = keyringText(40)
    const initial = new Map<string, unknown>([['sender-keyring', keyring]])
    const ctx = relayState(initial)
    const sockets = Array.from({ length: 32 }, () => new TestSocket())
    for (let index = 0; index < sockets.length; index += 1) {
      const socket = sockets[index]!
      autoAnswer(socket, ctx.hub)
      ctx.hub.connect(socket, deviceId(index + 1), AT + 3_600_000)
    }
    await settle(ctx.waiting)
    for (const socket of sockets) {
      socket.sent.length = 0
      socket.deserializes = 0
    }
    ctx.storage.reset()

    const parse = spyOn(JSON, 'parse')
    let published: Awaited<ReturnType<typeof ctx.hub.publishKeyring>>
    let firstLargeParses = 0
    try {
      published = await ctx.hub.publishKeyring(keyring, 40)
    } finally {
      firstLargeParses = parse.mock.calls.filter(
        ([text]) => typeof text === 'string' && text.length > 1_000
      ).length
      parse.mockRestore()
    }
    expect(published).not.toBe('conflict')
    expect(firstLargeParses).toBeLessThanOrEqual(1)
    expect(ctx.storage.counts.gets).toBe(1)
    expect(ctx.storage.counts.puts).toBe(0)
    expect(ctx.storage.counts.lists).toBe(0)
    let deserializes = 0
    for (const socket of sockets) {
      expect(socket.deserializes).toBeLessThanOrEqual(2)
      deserializes += socket.deserializes
      expect(socket.sent).toHaveLength(1)
      const sent = JSON.parse(socket.sent[0]!)
      expect(sent.type).toBe('keyring')
      expect(sent.keyring).toBe(keyring)
      // The relay's hand-built wire text is byte-for-byte what JSON.stringify emits.
      expect(socket.sent[0]).toBe(JSON.stringify({ type: 'keyring', id: sent.id, keyring }))
      socket.deserializes = 0
      socket.sent.length = 0
    }
    expect(deserializes).toBeLessThanOrEqual(2 * sockets.length)

    ctx.storage.reset()
    const parseAgain = spyOn(JSON, 'parse')
    let againLargeParses = 0
    try {
      await ctx.hub.publishKeyring(keyring, 40)
    } finally {
      againLargeParses = parseAgain.mock.calls.filter(
        ([text]) => typeof text === 'string' && text.length > 1_000
      ).length
      parseAgain.mockRestore()
    }
    expect(againLargeParses).toBe(0)
    expect(ctx.storage.counts.puts).toBe(0)
    for (const socket of sockets) expect(socket.deserializes).toBeLessThanOrEqual(2)
  })

  test('audit: keyring walk steps keep exact wire frames and revision order', async () => {
    const stored = new Map<string, unknown>()
    for (const revision of [2, 3, 4])
      stored.set(
        `sender-keyring-revision:${String(revision).padStart(12, '0')}`,
        keyringText(revision, 4)
      )
    stored.set('sender-keyring', keyringText(4, 4))
    const ctx = relayState(stored)
    const socket = new TestSocket()
    ctx.hub.connect(socket, DEVICE, AT + 3_600_000)
    await settle(ctx.waiting)
    socket.onSend = (message) => {
      const id = /"id":"([^"]+)"/.exec(message)![1]!
      const status = socket.sent.length === 1 ? 409 : 200
      const body =
        status === 409 ? JSON.stringify({ code: 'RELAY_KEYRING_PATH_REQUIRED', revision: 1 }) : '{}'
      queueMicrotask(() =>
        ctx.hub.message(socket, JSON.stringify({ type: 'response', id, status, body }))
      )
    }
    expect(await ctx.hub.sendStoredKeyring(socket)).toBe(true)
    expect(socket.sent).toHaveLength(4)
    const expectedRevisions = [4, 2, 3, 4]
    for (const [index, text] of socket.sent.entries()) {
      const sent = JSON.parse(text)
      expect(sent.type).toBe('keyring')
      expect(JSON.parse(sent.keyring).revision).toBe(expectedRevisions[index])
      expect(text).toBe(JSON.stringify({ type: 'keyring', id: sent.id, keyring: sent.keyring }))
    }
  })

  test('audit: guarded envelopes parse a large stored keyring once and still refuse a stale one', async () => {
    const keyring = keyringText(40)
    const ctx = relayState(new Map([['sender-keyring', keyring]]))
    const socket = new TestSocket()
    autoAnswer(socket, ctx.hub)
    ctx.hub.connect(socket, DEVICE, AT + 3_600_000)
    await settle(ctx.waiting)
    socket.sent.length = 0
    socket.deserializes = 0

    const send = (id: number, revision = '40') =>
      handleRelayObjectRequest(
        ctx.hub,
        new Request('https://pi-device-relay.invalid/envelope', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-pi-relay-device': DEVICE,
            'x-pi-relay-principal': 'user:alice',
            'x-pi-relay-keyring-revision': revision,
          },
          body: JSON.stringify({
            type: 'envelope',
            id: String(id).padStart(32, '0'),
            envelope: `{"opaque":"${'A'.repeat(1024)}"}`,
          }),
        }),
        accept
      )

    const parse = spyOn(JSON, 'parse')
    let largeParses = 0
    try {
      for (let id = 1; id <= 5; id += 1) {
        const response = await send(id)
        expect(response.status).toBe(200)
        await response.body?.cancel()
      }
    } finally {
      largeParses = parse.mock.calls.filter(
        ([text]) => typeof text === 'string' && text.length > 10_000
      ).length
      parse.mockRestore()
    }
    expect(largeParses).toBe(1)
    expect(socket.sent).toHaveLength(5)
    expect(socket.deserializes).toBe(5)

    const stale = await send(6, '39')
    expect(stale.status).toBe(409)
    expect(await stale.json()).toEqual({ code: RELAY_KEYRING_STALE })
    expect(socket.sent).toHaveLength(5)
  })

  test('audit: presence parses each stored timestamp once and scans each socket once', async () => {
    const presence: Record<string, string> = {}
    for (let index = 0; index < PRESENCE_MACHINES; index += 1)
      presence[deviceId(index + 1)] = new Date(AT - index * 60_000).toISOString()
    const ctx = relayState(new Map([['machine-presence', presence]]))
    const sockets = Array.from({ length: 128 }, () => new TestSocket())
    for (let index = 0; index < sockets.length; index += 1)
      ctx.hub.connect(sockets[index]!, deviceId(index + 1), AT + 3_600_000)
    await settle(ctx.waiting)
    for (const socket of sockets) socket.deserializes = 0

    const dateParse = spyOn(Date, 'parse')
    let machines: Awaited<ReturnType<typeof ctx.hub.presence>>
    try {
      machines = await ctx.hub.presence()
    } finally {
      dateParse.mockRestore()
    }
    expect(dateParse.mock.calls.length).toBeLessThanOrEqual(PRESENCE_MACHINES)
    expect(sockets.reduce((sum, socket) => sum + socket.deserializes, 0)).toBe(sockets.length)
    expect(parsePiDeviceRelayPresence({ machines })).toEqual(machines)
    expect(machines).toHaveLength(PRESENCE_MACHINES)
    const ids = machines.map((machine) => machine.deviceId)
    expect(ids).toEqual(ids.toSorted((left, right) => left.localeCompare(right)))
    expect(machines.filter((machine) => machine.online)).toHaveLength(128)

    for (const socket of sockets) socket.deserializes = 0
    const socket = new TestSocket()
    const dateParseConnect = spyOn(Date, 'parse')
    try {
      ctx.hub.connect(socket, deviceId(300), AT + 3_600_000)
      await settle(ctx.waiting)
    } finally {
      dateParseConnect.mockRestore()
    }
    expect(dateParseConnect.mock.calls.length).toBeLessThanOrEqual(PRESENCE_MACHINES + 1)
    expect(sockets.reduce((sum, item) => sum + item.deserializes, 0)).toBe(sockets.length)
    const listed = await ctx.hub.presence()
    expect(parsePiDeviceRelayPresence({ machines: listed })).toEqual(listed)
    expect(listed).toHaveLength(PRESENCE_MACHINES)
    expect(listed.find((machine) => machine.deviceId === deviceId(300))?.online).toBe(true)
  })

  test('audit: queue metadata avoids envelope scans and preserves ordering, limits and isolation', async () => {
    const target = deviceId(1)
    const other = deviceId(9)
    const initial = new Map<string, unknown>()
    let sequence = 0
    for (let deviceIndex = 1; deviceIndex <= 8; deviceIndex += 1) {
      const device = deviceId(deviceIndex)
      for (let index = 0; index < 31; index += 1) {
        sequence += 1
        const commandId = `cmd_${String(sequence).padStart(8, '0')}`
        const key = `queue:${device}:${String(sequence).padStart(15, '0')}:${commandId.padEnd(32, '0')}`
        initial.set(key, queueEntry(commandId, AT + 600_000))
      }
    }
    // An expired command near the 1 MiB queue bound must be pruned before bytes are counted.
    const expiredCommand = 'cmd_expired0'
    initial.set(
      `queue:${target}:${String(250).padStart(15, '0')}:${expiredCommand.padEnd(32, '0')}`,
      queueEntry(expiredCommand, AT - 1_000, PI_DEVICE_RELAY_QUEUE_BYTES - 100_000)
    )
    const ctx = relayState(initial)
    const enqueue = (commandId: string, device = target) =>
      ctx.hub.enqueue({
        deviceId: device,
        principalId: 'user:alice',
        frame: {
          type: 'envelope',
          id: commandId.padEnd(32, '0'),
          envelope: queuedEnvelope(commandId, AT + 600_000),
        },
      })
    // Two warm cycles populate the command index and queue summary and prune the expired row.
    expect(await ctx.hub.withdraw('user:alice', 'cmd_00000001')).toBe(true)
    expect(await enqueue('cmd_00000001')).toMatchObject({})
    expect(await ctx.hub.withdraw('user:alice', 'cmd_00000002')).toBe(true)
    expect(await enqueue('cmd_00000002')).toMatchObject({})
    expect([...ctx.storage.stored.keys()].some((key) => key.includes(expiredCommand))).toBe(false)

    ctx.storage.reset()
    const cycles = 4
    for (let index = 3; index < 3 + cycles; index += 1) {
      const commandId = `cmd_${String(index).padStart(8, '0')}`
      expect(await ctx.hub.withdraw('user:alice', commandId)).toBe(true)
      expect(await enqueue(commandId)).toMatchObject({})
    }
    expect(ctx.storage.counts.lists).toBe(0)
    expect(ctx.storage.counts.listEntries).toBe(0)
    expect(ctx.storage.counts.puts).toBe(cycles)
    expect(ctx.storage.counts.deletes).toBe(cycles)
    expect(ctx.storage.counts.gets).toBeLessThanOrEqual(5 * cycles)
    expect([...ctx.storage.stored.keys()].filter((key) => key.startsWith('queue:'))).toHaveLength(
      8 * 31
    )
    expect(await ctx.hub.queuedResult('user:alice', 'cmd_00000003')).toMatchObject({
      state: 'queued',
      deviceId: target,
    })
    expect(await ctx.hub.queuedResult('user:mallory', 'cmd_00000003')).toBeUndefined()
    expect(await enqueue('cmd_00000003', other)).toBe('RELAY_QUEUE_FULL')

    // A fresh hub over the same storage rebuilds its index from storage, not from memory.
    const restarted = new PiDeviceRelayHub(
      { ...relayState().state, storage: memoryStorage(ctx.storage.stored).api },
      1_000,
      () => AT
    )
    expect(await restarted.queuedResult('user:alice', 'cmd_00000003')).toMatchObject({
      state: 'queued',
      deviceId: target,
    })
    expect(await restarted.withdraw('user:alice', 'cmd_00000003')).toBe(true)
    expect(await restarted.queuedResult('user:alice', 'cmd_00000003')).toBeUndefined()
  })

  test('audit: a drain reads the queue once and still honours a withdrawal during delivery', async () => {
    const target = deviceId(1)
    const initial = new Map<string, unknown>()
    for (let index = 1; index <= 32; index += 1) {
      const commandId = `cmd_${String(index).padStart(8, '0')}`
      initial.set(
        `queue:${target}:${String(index).padStart(15, '0')}:${commandId.padEnd(32, '0')}`,
        queueEntry(commandId, AT + 600_000)
      )
    }
    const ctx = relayState(initial)
    const socket = new TestSocket()
    const answer = (message: string) => {
      const id = JSON.parse(message).id as string
      ctx.hub.message(socket, JSON.stringify({ type: 'response', id, status: 200, body: '{}' }))
    }
    socket.onSend = (message) => queueMicrotask(() => answer(message))
    ctx.hub.connect(socket, target, AT + 3_600_000)
    await settle(ctx.waiting)
    ctx.storage.reset()
    expect(await ctx.hub.deliverQueued(target)).toBe(32)
    expect(ctx.storage.counts.lists).toBe(1)
    expect(ctx.storage.counts.listEntries).toBe(32)
    const sent = socket.sent.map((text) => JSON.parse(text))
    expect(sent).toHaveLength(32)
    expect(sent.map((frame) => JSON.parse(frame.envelope).commandId as string)).toEqual(
      Array.from({ length: 32 }, (_, index) => `cmd_${String(index + 1).padStart(8, '0')}`)
    )
    expect(await ctx.hub.queuedResult('user:alice', 'cmd_00000001')).toMatchObject({
      state: 'answered',
      status: 200,
    })

    const raceInitial = new Map<string, unknown>()
    const names = ['A', 'B', 'C', 'D']
    for (const [index, name] of names.entries()) {
      const commandId = `cmd_race000${name}`
      raceInitial.set(
        `queue:${target}:${String(index + 1).padStart(15, '0')}:${commandId.padEnd(32, '0')}`,
        queueEntry(commandId, AT + 600_000)
      )
    }
    const race = relayState(raceInitial)
    const raceSocket = new TestSocket()
    let auto = false
    const answerRace = (message: string) => {
      const id = JSON.parse(message).id as string
      race.hub.message(
        raceSocket,
        JSON.stringify({ type: 'response', id, status: 200, body: '{}' })
      )
    }
    raceSocket.onSend = (message) => {
      if (auto) queueMicrotask(() => answerRace(message))
    }
    race.hub.connect(raceSocket, target, AT + 3_600_000)
    await settle(race.waiting)
    const draining = race.hub.deliverQueued(target)
    while (raceSocket.sent.length < 1) await Bun.sleep(0)
    expect(JSON.parse(JSON.parse(raceSocket.sent[0]!).envelope).commandId).toBe('cmd_race000A')
    expect(await race.hub.withdraw('user:alice', 'cmd_race000C')).toBe(true)
    expect(await race.hub.withdraw('user:alice', 'cmd_race000A')).toBe(false)
    expect(
      await race.hub.enqueue({
        deviceId: target,
        principalId: 'user:alice',
        frame: {
          type: 'envelope',
          id: 'cmd_race000E'.padEnd(32, '0'),
          envelope: queuedEnvelope('cmd_race000E', AT + 600_000),
        },
      })
    ).toMatchObject({})
    auto = true
    answerRace(raceSocket.sent[0]!)
    expect(await draining).toBe(4)
    expect(
      raceSocket.sent.map((text) => JSON.parse(JSON.parse(text).envelope).commandId as string)
    ).toEqual(['cmd_race000A', 'cmd_race000B', 'cmd_race000D', 'cmd_race000E'])
  })

  test('audit: approval reads reuse validated entries and still reject malformed or stale ones', async () => {
    const raw: unknown[] = []
    for (let index = 1; index <= 16; index += 1)
      raw.push(approvalRaw(index, { device: index % 2 === 0 }))
    for (let index = 17; index <= 24; index += 1)
      raw.push(approvalRaw(index, { expiresAt: new Date(AT - 60_000).toISOString() }))
    for (let index = 25; index <= 32; index += 1) raw.push(approvalRaw(index, { denied: true }))
    const ctx = relayState(new Map([['session-approvals', raw]]))
    const allWarm = await ctx.hub.allSessionApprovals()
    const ownWarm = await ctx.hub.sessionApprovals('user:member-0')
    for (const member of [1, 2, 3]) await ctx.hub.sessionApprovals(`user:member-${member}`)
    expect(allWarm).toHaveLength(16)
    expect(ownWarm).toHaveLength(6)

    const parse = spyOn(JSON, 'parse')
    const stringify = spyOn(JSON, 'stringify')
    let all: PiRelaySessionApproval[]
    let own: PiRelaySessionApproval[]
    let parseCalls = 0
    let stringifyCalls = 0
    try {
      all = await ctx.hub.allSessionApprovals()
      own = await ctx.hub.sessionApprovals('user:member-0')
      await ctx.hub.allSessionApprovals()
      await ctx.hub.sessionApprovals('user:member-1')
    } finally {
      parseCalls = parse.mock.calls.length
      stringifyCalls = stringify.mock.calls.length
      parse.mockRestore()
      stringify.mockRestore()
    }
    expect(parseCalls).toBe(0)
    expect(stringifyCalls).toBe(0)
    expect(all).toHaveLength(16)
    expect(all.every((approval) => !approval.denialSignature)).toBe(true)
    expect(own).toHaveLength(6)
    expect(own.filter((approval) => approval.denialSignature)).toHaveLength(2)
    expect(own.every((approval) => approval.principalId === 'user:member-0')).toBe(true)

    const mutated = structuredClone(ctx.storage.stored.get('session-approvals')) as unknown[]
    // Raw index 3 is approvalRaw(4), a member-0 request: rename it to prove cache keys see edits.
    mutated[3] = { ...(mutated[3] as object), label: 'Renamed browser' }
    mutated.push({ ...(mutated[0] as object), label: 'Bad\u0001label' })
    mutated.push({ ...(mutated[2] as object), extra: true })
    mutated.push({
      ...(mutated[0] as object),
      denialSignature: Buffer.alloc(64, 1).toString('base64url'),
    })
    mutated.push({
      ...(mutated[4] as object),
      expiresAt: new Date(AT - 1).toISOString(),
    })
    ctx.storage.stored.set('session-approvals', mutated)
    const afterEdit = await ctx.hub.sessionApprovals('user:member-0')
    expect(afterEdit.find((approval) => approval.label === 'Renamed browser')).toBeDefined()
    expect(afterEdit.some((approval) => approval.label?.startsWith('Bad'))).toBe(false)
    expect((await ctx.hub.allSessionApprovals()).length).toBe(16)

    // Person-limit refusals read stored approvals once and return the person-limit code.
    const posted = await handleRelayObjectRequest(
      ctx.hub,
      new Request('https://pi-device-relay.invalid/session-approvals?principal=user:member-0', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: approvalBody(500),
      }),
      accept
    )
    await posted.body?.cancel()
    expect(posted.status).toBe(429)
    ctx.storage.reset()
    const limited = await handleRelayObjectRequest(
      ctx.hub,
      new Request('https://pi-device-relay.invalid/session-approvals?principal=user:member-0', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: approvalBody(501),
      }),
      accept
    )
    expect(limited.status).toBe(429)
    expect(await limited.json()).toEqual({ code: RELAY_APPROVALS_PERSON_LIMIT_CODE })
    expect(ctx.storage.counts.gets).toBe(1)
    expect(PI_RELAY_SESSION_APPROVAL_PERSON_LIMIT).toBe(4)
    const deniedIndex = 8
    const denied = await ctx.hub.denySessionApproval(
      'user:member-0',
      approvalRaw(deniedIndex).requestId,
      Buffer.alloc(64, 9).toString('base64url')
    )
    expect(denied).toBe(true)
    expect(
      (await ctx.hub.allSessionApprovals()).some(
        (approval) => approval.requestId === approvalRaw(deniedIndex).requestId
      )
    ).toBe(false)
    expect(
      (await ctx.hub.sessionApprovals('user:member-0')).find(
        (approval) => approval.requestId === approvalRaw(deniedIndex).requestId
      )?.denialSignature
    ).toBeDefined()
    expect(await ctx.hub.closeSessionApproval('user:member-0', approvalRaw(12).requestId)).toBe(
      true
    )
    expect(
      (await ctx.hub.allSessionApprovals()).some(
        (approval) => approval.requestId === approvalRaw(12).requestId
      )
    ).toBe(false)
  })

  test('audit: unchanged content-key wraps skip signature verification, changed ones still check', async () => {
    const primary = await keyHolder(deviceId(200))
    const reader = await keyHolder()
    const keyring = await primaryKeyring(primary, 1, [reader.entry])
    const wrap = await signedWrap(keyring, primary, reader, 1)
    const relayKeyring = JSON.stringify(keyring)
    const initial = new Map<string, unknown>([
      ['sender-keyring', relayKeyring],
      ['content-key-wraps', { [reader.signing.keyId]: [wrap] }],
    ])
    const ctx = relayState(initial)
    const publish = (wraps: readonly unknown[]) =>
      handleRelayObjectRequest(
        ctx.hub,
        new Request(`https://pi-device-relay.invalid/content-keys?workspace=${CONTENT_WORKSPACE}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ wraps }),
        }),
        accept
      )
    const unchanged = await publish([wrap])
    expect(unchanged.status).toBe(204)
    await unchanged.body?.cancel()

    const verify = spyOn(crypto.subtle, 'verify')
    const importKey = spyOn(crypto.subtle, 'importKey')
    try {
      const repeated = await publish([wrap])
      expect(repeated.status).toBe(204)
      await repeated.body?.cancel()
      expect(verify).toHaveBeenCalledTimes(0)
      expect(importKey).toHaveBeenCalledTimes(0)

      const forged = { ...wrap, ckv: 99, signature: 'A'.repeat(86) }
      const refused = await publish([forged])
      expect(refused.status).toBe(403)
      await refused.body?.cancel()
      expect(verify.mock.calls.length).toBeGreaterThan(0)
    } finally {
      verify.mockRestore()
      importKey.mockRestore()
    }
    const kept = await ctx.hub.contentKeyWraps(reader.signing.keyId)
    expect(kept).toEqual([wrap])
    const read = await handleRelayObjectRequest(
      ctx.hub,
      new Request(
        `https://pi-device-relay.invalid/content-keys?recipient=${reader.signing.keyId}`,
        { method: 'GET' }
      ),
      accept
    )
    expect(await read.json()).toEqual({ wraps: [wrap] })
  })

  test('audit: malformed and stale envelopes are refused before anything is sent', async () => {
    const ctx = relayState(new Map([['sender-keyring', keyringText(7, 4)]]))
    const socket = new TestSocket()
    autoAnswer(socket, ctx.hub)
    ctx.hub.connect(socket, DEVICE, AT + 3_600_000)
    await settle(ctx.waiting)
    socket.sent.length = 0
    const malformed = await handleRelayObjectRequest(
      ctx.hub,
      new Request('https://pi-device-relay.invalid/envelope', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pi-relay-device': DEVICE,
          'x-pi-relay-principal': 'user:alice',
        },
        body: '{"not":"a frame"',
      }),
      accept
    )
    expect(malformed.status).toBe(400)
    const stale = await handleRelayObjectRequest(
      ctx.hub,
      new Request('https://pi-device-relay.invalid/envelope', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pi-relay-device': DEVICE,
          'x-pi-relay-principal': 'user:alice',
          'x-pi-relay-keyring-revision': '6',
        },
        body: JSON.stringify({ type: 'envelope', id: 'a'.repeat(32), envelope: '{}' }),
      }),
      accept
    )
    expect(stale.status).toBe(409)
    expect(await stale.json()).toEqual({ code: RELAY_KEYRING_STALE })
    expect(socket.sent).toHaveLength(0)
  })
})

const auditQueueFrame = (id: string, frameId: string) => ({
  type: 'envelope' as const,
  id: frameId.repeat(32),
  envelope: queuedEnvelope(id, AT + 600_000, 20),
})
const enqueueAuditRequest = (
  hub: PiDeviceRelayHub<TestSocket>,
  id: string,
  frameId: string,
  signal?: AbortSignal
) => {
  const request = new Request('https://pi-device-relay.invalid/envelope', {
    method: 'POST',
    signal,
    headers: {
      'x-pi-relay-device': DEVICE,
      'x-pi-relay-principal': 'user:alice',
      'x-pi-relay-queue': '1',
    },
    body: JSON.stringify(auditQueueFrame(id, frameId)),
  })
  return runEffectPromise(handleRelayObjectRequestEffect(hub, request, accept), request.signal)
}

async function cancelledAfterCommit() {
  const ctx = relayState()
  expect((await enqueueAuditRequest(ctx.hub, 'cmd_before00', 'a')).status).toBe(202)
  let entered!: () => void
  let release!: () => void
  const committed = new Promise<void>((resolve) => (entered = resolve))
  const blocked = new Promise<void>((resolve) => (release = resolve))
  const original = ctx.storage.api.put
  ctx.storage.api.put = async (key, value) => {
    await original(key, value)
    if (
      key.startsWith('queue:') &&
      (value as { commandId?: string }).commandId === 'cmd_aborted0'
    ) {
      entered()
      await blocked
    }
  }
  const abort = new AbortController()
  const pending = enqueueAuditRequest(ctx.hub, 'cmd_aborted0', 'f', abort.signal)
  const caught = pending.then(
    () => 'fulfilled',
    () => 'cancelled'
  )
  try {
    await committed
    expect(
      [...ctx.storage.stored.values()].some(
        (value) => (value as { commandId?: string })?.commandId === 'cmd_aborted0'
      )
    ).toBe(true)
    abort.abort()
    release()
    expect(await caught).toBe('cancelled')
    expect(
      [...ctx.storage.stored.values()].some(
        (value) => (value as { commandId?: string })?.commandId === 'cmd_aborted0'
      )
    ).toBe(true)
  } finally {
    release()
    ctx.storage.api.put = original
  }
  return ctx
}

describe('relay durable queue cancellation', () => {
  test('an aborted HTTP request after a durable queue put leaves the command visible and withdrawable', async () => {
    const ctx = await cancelledAfterCommit()
    expect(await ctx.hub.queuedResult('user:alice', 'cmd_aborted0')).toMatchObject({
      state: 'queued',
      deviceId: DEVICE,
    })
    expect(await ctx.hub.queuedResult('user:someone-else', 'cmd_aborted0')).toBeUndefined()
    expect(await ctx.hub.withdraw('user:alice', 'cmd_aborted0')).toBe(true)
    expect(await ctx.hub.queuedResult('user:alice', 'cmd_aborted0')).toBeUndefined()
    expect(
      [...ctx.storage.stored.values()].some(
        (value) => (value as { commandId?: string })?.commandId === 'cmd_aborted0'
      )
    ).toBe(false)
  })

  test('the next ordinary enqueue and reconnect preserve durable order after a cancelled put', async () => {
    const ctx = await cancelledAfterCommit()
    expect((await enqueueAuditRequest(ctx.hub, 'cmd_after000', '0')).status).toBe(202)
    const queue = [...ctx.storage.stored.entries()]
      .filter(([key]) => key.startsWith('queue:'))
      .toSorted(([a], [b]) => a.localeCompare(b))
    expect(queue.map(([, value]) => (value as { commandId: string }).commandId)).toEqual([
      'cmd_before00',
      'cmd_aborted0',
      'cmd_after000',
    ])
    const socket = new TestSocket()
    autoAnswer(socket, ctx.hub)
    ctx.hub.connect(socket, DEVICE, AT + 3_600_000)
    await settle(ctx.waiting)
    expect(await ctx.hub.deliverQueued(DEVICE)).toBe(3)
    expect(socket.sent.map((text) => JSON.parse(JSON.parse(text).envelope).commandId)).toEqual([
      'cmd_before00',
      'cmd_aborted0',
      'cmd_after000',
    ])
    expect(await ctx.hub.deliverQueued(DEVICE)).toBe(0)
  })

  test.each(['cancelled', 'failed-before', 'failed-after'] as const)(
    'a %s withdrawal follows durable truth when the paused drain resumes',
    async (mode) => {
      const ctx = relayState()
      for (const [id, frame] of [
        ['cmd_before00', 'a'],
        ['cmd_withdraw', 'b'],
        ['cmd_after000', 'c'],
      ] as const)
        expect((await enqueueAuditRequest(ctx.hub, id, frame)).status).toBe(202)
      const socket = new TestSocket()
      let firstSent!: () => void
      const sent = new Promise<void>((resolve) => (firstSent = resolve))
      socket.onSend = () => firstSent()
      ctx.hub.connect(socket, DEVICE, AT + 3_600_000)
      await settle(ctx.waiting)
      const drain = ctx.hub.deliverQueued(DEVICE)
      await sent
      const original = ctx.storage.api.delete
      let entered!: () => void
      let release!: () => void
      const committed = new Promise<void>((resolve) => (entered = resolve))
      const blocked = new Promise<void>((resolve) => (release = resolve))
      ctx.storage.api.delete = async (key) => {
        const target = key.startsWith('queue:') && key.endsWith('b'.repeat(32))
        if (target && mode === 'failed-before') throw new Error('fixture delete failure')
        const deleted = await original(key)
        if (target) {
          if (mode === 'failed-after') throw new Error('fixture delete failure')
          entered()
          await blocked
        }
        return deleted
      }
      const abort = new AbortController()
      const request = new Request(
        'https://pi-device-relay.invalid/queued?principal=user:alice&command=cmd_withdraw',
        {
          method: 'DELETE',
          signal: abort.signal,
        }
      )
      const pending = runEffectPromise(
        handleRelayObjectRequestEffect(ctx.hub, request, accept),
        request.signal
      )
      const caught = pending.then(
        () => 'fulfilled',
        (error: unknown) => error
      )
      try {
        if (mode === 'cancelled') {
          await committed
          abort.abort()
          release()
          expect(await caught).not.toBe('fulfilled')
        } else {
          expect(await caught).toMatchObject({ message: 'fixture delete failure' })
        }
        expect(
          [...ctx.storage.stored.values()].some(
            (value) => (value as { commandId?: string })?.commandId === 'cmd_withdraw'
          )
        ).toBe(mode === 'failed-before')
        ctx.storage.api.delete = original
        autoAnswer(socket, ctx.hub)
        const frame = JSON.parse(socket.sent[0]!)
        ctx.hub.message(
          socket,
          JSON.stringify({ type: 'response', id: frame.id, status: 200, body: '{}' })
        )
        expect(await drain).toBe(mode === 'failed-before' ? 3 : 2)
        expect(socket.sent.map((text) => JSON.parse(JSON.parse(text).envelope).commandId)).toEqual(
          mode === 'failed-before'
            ? ['cmd_before00', 'cmd_withdraw', 'cmd_after000']
            : ['cmd_before00', 'cmd_after000']
        )
        const result = await ctx.hub.queuedResult('user:alice', 'cmd_withdraw')
        if (mode === 'failed-before') expect(result).toMatchObject({ state: 'answered' })
        else expect(result).toBeUndefined()
        expect(await ctx.hub.deliverQueued(DEVICE)).toBe(0)
      } finally {
        release()
        ctx.storage.api.delete = original
        autoAnswer(socket, ctx.hub)
        if (socket.sent.length > 0) {
          const frame = JSON.parse(socket.sent[0]!)
          ctx.hub.message(
            socket,
            JSON.stringify({ type: 'response', id: frame.id, status: 200, body: '{}' })
          )
        }
        await drain
      }
    }
  )

  test.each([false, true])(
    'a storage put failure (after commit: %s) is propagated and later reads use durable truth',
    async (committed) => {
      const ctx = relayState()
      expect((await enqueueAuditRequest(ctx.hub, 'cmd_before00', 'a')).status).toBe(202)
      const original = ctx.storage.api.put
      ctx.storage.api.put = async (key, value) => {
        if (
          key.startsWith('queue:') &&
          (value as { commandId?: string }).commandId === 'cmd_failed00'
        ) {
          if (committed) await original(key, value)
          throw new Error('fixture storage failure')
        }
        await original(key, value)
      }
      try {
        await expect(enqueueAuditRequest(ctx.hub, 'cmd_failed00', 'f')).rejects.toThrow(
          'fixture storage failure'
        )
      } finally {
        ctx.storage.api.put = original
      }
      const visible = await ctx.hub.queuedResult('user:alice', 'cmd_failed00')
      if (committed) expect(visible).toMatchObject({ state: 'queued', deviceId: DEVICE })
      else expect(visible).toBeUndefined()
      expect((await enqueueAuditRequest(ctx.hub, 'cmd_after000', '0')).status).toBe(202)
      const queue = [...ctx.storage.stored.entries()]
        .filter(([key]) => key.startsWith('queue:'))
        .toSorted(([a], [b]) => a.localeCompare(b))
      expect(queue.map(([, value]) => (value as { commandId: string }).commandId)).toEqual(
        committed
          ? ['cmd_before00', 'cmd_failed00', 'cmd_after000']
          : ['cmd_before00', 'cmd_after000']
      )
    }
  )
  test('aborting a live request releases its old socket before handover and does not send again', async () => {
    const ctx = relayState()
    const oldSocket = new TestSocket()
    let firstSent!: () => void
    const sent = new Promise<void>((resolve) => (firstSent = resolve))
    oldSocket.onSend = () => firstSent()
    ctx.hub.connect(oldSocket, DEVICE, AT + 3_600_000)
    await settle(ctx.waiting)
    const abort = new AbortController()
    const pending = enqueueAuditRequest(ctx.hub, 'cmd_live0000', 'a', abort.signal)
    const caught = pending.then(
      () => 'fulfilled',
      () => 'cancelled'
    )
    await sent
    abort.abort()
    expect(await caught).toBe('cancelled')
    expect(oldSocket.sent).toHaveLength(1)
    expect(await ctx.hub.queuedResult('user:alice', 'cmd_live0000')).toBeUndefined()
    const newSocket = new TestSocket()
    autoAnswer(newSocket, ctx.hub)
    ctx.hub.connect(newSocket, DEVICE, AT + 3_600_000, true)
    await settle(ctx.waiting)
    expect(oldSocket.closed?.reason).toBe('replaced')
    const reply = await enqueueAuditRequest(ctx.hub, 'cmd_live0001', 'b')
    expect(reply.status).toBe(200)
    expect(newSocket.sent.map((text) => JSON.parse(JSON.parse(text).envelope).commandId)).toEqual([
      'cmd_live0001',
    ])
    expect(oldSocket.sent).toHaveLength(1)
  })
})
