import { expect, test } from 'bun:test'
import {
  createRelayDeviceCall,
  createRelayQueuedDeviceCall,
  RelayDeviceError,
} from '../../src/relay-device-fetch'
import {
  chooseAddresserMachine,
  chooseRelayMachine,
  readOctyHost,
  readRelayPresence,
  relayMachines,
  soleServingMachine,
  writeOctyHost,
} from '../../src/relay-machines'
import { RelaySessionError } from '../../src/relay-session'

const desk = `rnr_${'1'.repeat(26)}`
const laptop = `rnr_${'2'.repeat(26)}`
const vps = `rnr_${'3'.repeat(26)}`
const old = `rnr_${'4'.repeat(26)}`
const now = new Date('2026-10-31T12:00:00.000Z')

const nodes = [
  {
    id: 'n-laptop',
    controlPlaneRuntimeNodeRefId: laptop,
    displayName: 'Laptop',
    pairingState: 'paired',
    softwareVersion: '0.158.0',
    install: 'desktop' as const,
  },
  { id: 'n-desk', controlPlaneRuntimeNodeRefId: desk, displayName: 'Desk', pairingState: 'paired' },
  {
    id: 'n-vps',
    controlPlaneRuntimeNodeRefId: vps,
    displayName: 'VPS',
    pairingState: 'paired',
    softwareVersion: '0.157.2',
    install: 'server' as const,
  },
  { id: 'n-old', controlPlaneRuntimeNodeRefId: old, displayName: 'Old', pairingState: 'revoked' },
  {
    id: 'n-none',
    controlPlaneRuntimeNodeRefId: null,
    displayName: 'Unpaired',
    pairingState: 'paired',
  },
]
const deskKey = `dpk_${'d'.repeat(32)}`
// A version 1 keyring: the desk is its genesis and, so far, its only manager.
const keyring = {
  keyringVersion: 1,
  primaryDeviceId: desk,
  primarySigningKeyId: deskKey,
  entries: [
    { kind: 'device', deviceId: desk, senderKeyId: deskKey },
    { kind: 'device', deviceId: laptop },
    { kind: 'device', deviceId: vps, revokedAt: '2026-10-31T11:00:00.000Z' },
    { kind: 'device', deviceId: old },
    { kind: 'session' },
  ],
} as never
const presence = [
  { deviceId: desk, online: false, lastSeenAt: '2026-10-31T09:00:00.000Z' },
  { deviceId: laptop, online: true, lastSeenAt: '2026-10-31T11:59:00.000Z' },
]
const machines = relayMachines({ nodes, keyring, presence, now })

test('machines list by name, with their role and presence, and mark revoked machines', () => {
  expect(
    machines.map(({ name, manager, state, lastSeenAt }) => ({ name, manager, state, lastSeenAt }))
  ).toEqual([
    { name: 'Desk', manager: true, state: 'offline', lastSeenAt: '2026-10-31T09:00:00.000Z' },
    { name: 'Laptop', manager: false, state: 'online', lastSeenAt: '2026-10-31T11:59:00.000Z' },
    { name: 'Old', manager: false, state: 'revoked', lastSeenAt: null },
    { name: 'VPS', manager: false, state: 'revoked', lastSeenAt: null },
  ])
  // A paired machine no manager has approved yet cannot run turns.
  const unapproved = relayMachines({
    nodes,
    keyring: {
      keyringVersion: 1,
      primaryDeviceId: desk,
      primarySigningKeyId: deskKey,
      entries: [{ kind: 'device', deviceId: desk, senderKeyId: deskKey }],
    } as never,
    presence,
    now,
  })
  expect(unapproved.find((machine) => machine.deviceId === laptop)?.state).toBe('not_approved')
})

test('a machine that said which install it runs carries it with its version', () => {
  expect(machines.map(({ name, install }) => ({ name, install }))).toEqual([
    { name: 'Desk', install: undefined },
    { name: 'Laptop', install: { kind: 'desktop', version: '0.158.0' } },
    { name: 'Old', install: undefined },
    { name: 'VPS', install: { kind: 'server', version: '0.157.2' } },
  ])
})

test('with no choice, the workspace’s first machine runs Octy, even while it is offline', () => {
  // The desk is the keyring's genesis: the default for every member and every device, over the
  // machine used last and this one.
  const choice = chooseRelayMachine(machines, null, {
    lastUsedDeviceId: laptop,
    thisDeviceId: laptop,
  })
  expect(choice.reason).toBe('first_machine')
  expect(choice.machine?.deviceId).toBe(desk)
  expect(choice.machine?.state).toBe('offline')
})

test('off runs Octy nowhere, and no machine stands in', () => {
  expect(chooseRelayMachine(machines, 'off')).toEqual({ machine: null, reason: 'off' })
})

test('without a first machine, the one used last runs turns, else this one, else one online', () => {
  // The first machine was removed: what is left falls back as before.
  const rest = machines.map(({ genesis: _first, ...machine }) => machine)
  expect(chooseRelayMachine(rest, null, { lastUsedDeviceId: desk })).toMatchObject({
    reason: 'last_used',
    machine: { deviceId: desk },
  })
  expect(chooseRelayMachine(rest, null, { thisDeviceId: desk })).toMatchObject({
    reason: 'this_machine',
    machine: { deviceId: desk },
  })
  // No manager is preferred: the online laptop is the one that can run a turn now.
  expect(chooseRelayMachine(rest, null)).toMatchObject({
    reason: 'available',
    machine: { deviceId: laptop },
  })
  // A last-used machine that was revoked since is passed over, never chosen.
  expect(chooseRelayMachine(rest, null, { lastUsedDeviceId: vps })).toMatchObject({
    reason: 'available',
    machine: { deviceId: laptop },
  })
})

test('the Octy host reads and writes through the workspace relay route', async () => {
  const calls: Array<[string, RequestInit]> = []
  const request = async (path: string, init: RequestInit) => {
    calls.push([path, init])
    return (
      init.method === 'PUT'
        ? { host: laptop, updatedAt: '2026-12-12T16:00:00.000Z' }
        : { host: null, updatedAt: null }
    ) as never
  }
  expect(await readOctyHost(request, 'w 1')).toEqual({ host: null, updatedAt: null })
  expect(await writeOctyHost(request, 'w 1', laptop)).toEqual({
    host: laptop,
    updatedAt: '2026-12-12T16:00:00.000Z',
  })
  expect(calls.map(([path, init]) => [path, init.method, init.body])).toEqual([
    ['/v1/workspaces/w%201/relay/octy-host', 'GET', undefined],
    ['/v1/workspaces/w%201/relay/octy-host', 'PUT', JSON.stringify({ host: laptop })],
  ])
  // An answer outside the surface is no answer.
  expect(await readOctyHost(async () => ({ host: 'desk' }) as never, 'w')).toBeUndefined()
})

test('an explicit second machine is used, and an offline choice is never replaced', () => {
  expect(chooseRelayMachine(machines, laptop)).toMatchObject({
    reason: 'chosen',
    machine: { deviceId: laptop },
  })
  const offline = relayMachines({
    nodes,
    keyring,
    presence: [{ deviceId: laptop, online: false, lastSeenAt: null }],
    now,
  })
  // The laptop is offline: the choice stays the laptop, and no other machine stands in.
  expect(chooseRelayMachine(offline, laptop)).toMatchObject({
    reason: 'chosen',
    machine: { deviceId: laptop, state: 'offline' },
  })
})

test('a revoked or unknown machine cannot be chosen, and no other machine stands in', () => {
  for (const chosen of [vps, old, `rnr_${'9'.repeat(26)}`])
    expect(chooseRelayMachine(machines, chosen)).toEqual({
      machine: null,
      reason: 'chosen_unavailable',
      chosenDeviceId: chosen,
    })
  expect(chooseRelayMachine([], null)).toEqual({ machine: null, reason: 'no_machine' })
})

test('an unusable choice falls back only to the one approved machine that can run turns', () => {
  // Desk and Laptop can both run turns: two candidates, so the person picks.
  const stale = chooseRelayMachine(machines, old)
  expect(soleServingMachine(machines, stale)).toBeUndefined()
  // Only the laptop is left approved: it is the clear choice.
  const onlyLaptop = machines.filter((machine) => machine.deviceId !== desk)
  expect(soleServingMachine(onlyLaptop, chooseRelayMachine(onlyLaptop, old))).toMatchObject({
    deviceId: laptop,
  })
  // A usable choice, Octy off, and no approved machine at all never fall back.
  expect(soleServingMachine(onlyLaptop, chooseRelayMachine(onlyLaptop, laptop))).toBeUndefined()
  expect(soleServingMachine(onlyLaptop, chooseRelayMachine(onlyLaptop, 'off'))).toBeUndefined()
  const none = machines.filter((machine) => machine.state === 'revoked')
  expect(soleServingMachine(none, chooseRelayMachine(none, null))).toBeUndefined()
})

// A plain member's machine list: Adea lists only the machines they paired (#388).
const own = (online: boolean) =>
  machines
    .filter((machine) => machine.deviceId !== desk)
    .map(({ genesis: _first, ...machine }) =>
      machine.deviceId === laptop
        ? { ...machine, state: online ? ('online' as const) : ('offline' as const) }
        : machine
    )

test('a member’s group turn runs on a machine they paired, never on the Octy host', () => {
  const member = { canInvoke: false, conversation: 'group' } as const
  // The workspace's Octy host is the owner's desk; the member's own laptop runs their turn.
  expect(chooseAddresserMachine(own(true), desk, member)).toMatchObject({
    reason: 'own_machine',
    machine: { deviceId: laptop, state: 'online' },
  })
  // Octy turned off for the workspace does not stop the member's own machine.
  expect(chooseAddresserMachine(own(true), 'off', member).reason).toBe('own_machine')
  // Offline, theirs stays the choice: the one seen most recently, still not the host.
  const second = {
    ...own(false).find((machine) => machine.deviceId === laptop)!,
    runtimeNodeId: 'n-second',
    deviceId: `rnr_${'5'.repeat(26)}`,
    name: 'Second',
    lastSeenAt: '2026-10-31T08:00:00.000Z',
  }
  expect(chooseAddresserMachine([second, ...own(false)], desk, member)).toMatchObject({
    reason: 'own_machine',
    machine: { deviceId: laptop, state: 'offline' },
  })
})

test('a member with no machine of their own is told so, and nothing is chosen for them', () => {
  const member = { canInvoke: false, conversation: 'group' } as const
  expect(chooseAddresserMachine([], desk, member)).toEqual({
    machine: null,
    reason: 'no_own_machine',
  })
  // Removed or unapproved machines cannot run a turn.
  const unusable = machines.filter((machine) => machine.state === 'revoked')
  expect(chooseAddresserMachine(unusable, null, member)).toEqual({
    machine: null,
    reason: 'no_own_machine',
  })
})

test('an owner or admin, and any direct conversation, keep the Octy host', () => {
  for (const host of [desk, laptop, null, 'off', vps] as const) {
    expect(
      chooseAddresserMachine(machines, host, { canInvoke: true, conversation: 'group' })
    ).toEqual(chooseRelayMachine(machines, host))
    expect(
      chooseAddresserMachine(machines, host, { canInvoke: true, conversation: 'direct' })
    ).toEqual(chooseRelayMachine(machines, host))
    expect(
      chooseAddresserMachine(machines, host, { canInvoke: false, conversation: 'direct' })
    ).toEqual(chooseRelayMachine(machines, host))
  }
})

test('presence that does not parse is no presence', async () => {
  expect(
    await readRelayPresence(async () => ({ machines: [{ deviceId: 'x' }] }) as never, 'w')
  ).toEqual([])
  expect(await readRelayPresence(async <T>() => ({ machines: presence }) as T, 'w')).toEqual(
    presence
  )
})

/** A session that seals by tagging, and opens only the answer to its own command. */
function fakeSession() {
  return {
    sealCommand: async (input: {
      commandId: string
      plaintext: Uint8Array
      lifetimeMs?: number
    }) => ({
      envelope: { commandId: input.commandId, lifetimeMs: input.lifetimeMs },
      open: async (result: unknown) => {
        const value = result as { inReplyTo?: string; plaintext?: string }
        if (value.inReplyTo !== input.commandId) throw new Error('not ours')
        return new TextEncoder().encode(value.plaintext!)
      },
    }),
  }
}

const options = (post: (path: string, envelope: unknown) => Promise<Response>) => ({
  session: fakeSession() as never,
  keyring: () => ({}) as never,
  post,
  workspaceId: 'ws-1',
  runtimeNodeId: 'n-desk',
  deviceId: desk,
})

test('a plain call to an offline machine is refused with the offline code', async () => {
  const call = createRelayDeviceCall(
    options(async () =>
      Response.json({ code: 'RELAY_DEVICE_OFFLINE', queued: false }, { status: 409 })
    )
  )
  const refused = await call({ method: 'GET', path: '/v1/status' }).catch((error) => error)
  expect(refused).toBeInstanceOf(RelayDeviceError)
  expect(refused.code).toBe('RELAY_DEVICE_OFFLINE')
})

/** A session whose kept commands open by tag, as a reloaded page's session would. */
function keepingSession() {
  const base = fakeSession()
  return {
    sealCommand: async (input: {
      commandId: string
      plaintext: Uint8Array
      lifetimeMs?: number
    }) => {
      const sealed = await base.sealCommand(input)
      return {
        ...sealed,
        keep: async (context: Record<string, unknown>) => ({
          envelope: sealed.envelope,
          wrapped: {
            iv: 'iv',
            ciphertext: Buffer.from(JSON.stringify(context)).toString('base64url'),
          },
        }),
      }
    },
    openKept: async (
      kept: { envelope: { commandId: string }; wrapped: { ciphertext: string } },
      result: unknown
    ) => {
      const value = result as { inReplyTo?: string; plaintext?: string; issuedAt?: string }
      if (value.inReplyTo !== kept.envelope.commandId) throw new Error('not ours')
      return {
        plaintext: new TextEncoder().encode(value.plaintext!),
        answeredAt: value.issuedAt!,
        context: JSON.parse(Buffer.from(kept.wrapped.ciphertext, 'base64url').toString()),
      }
    },
  }
}

function memoryQueue() {
  const records = new Map<string, unknown>()
  return {
    records,
    get: async (tag: string) => records.get(tag) as never,
    put: async (tag: string, record: unknown) => {
      records.set(tag, record)
    },
    delete: async (tag: string) => {
      records.delete(tag)
    },
  }
}

test('a queued call waits for its machine, is found again after a reload, and opens only its own answer', async () => {
  const posted: { path: string; envelope: { commandId: string; lifetimeMs?: number } }[] = []
  let answered: unknown = null
  const responses: string[] = []
  const store = memoryQueue()
  const queuedOptions = () => ({
    ...options(async (path, envelope) => {
      posted.push({ path, envelope: envelope as never })
      return Response.json(
        { code: 'RELAY_DEVICE_OFFLINE', queued: true, expiresAt: '2026-10-31T12:15:00.000Z' },
        { status: 202 }
      )
    }),
    session: keepingSession() as never,
    store,
    respond: async (path: string, init: RequestInit) => {
      responses.push(`${init.method} ${path}`)
      if (init.method === 'DELETE') return Response.json({ withdrawn: true })
      return answered
        ? Response.json({ state: 'answered', deviceId: desk, status: 200, result: answered })
        : Response.json({ state: 'queued', deviceId: desk, expiresAt: '2026-10-31T12:15:00.000Z' })
    },
  })
  const queued = await createRelayQueuedDeviceCall(queuedOptions()).call(
    { method: 'POST', path: '/v1/answers', body: { ok: true } },
    { tag: 'answer:1', context: { requestId: 'req_1' }, lifetimeMs: 10 * 60_000 }
  )
  if (queued.state !== 'queued') throw new Error('expected queued')
  expect(posted[0]?.path).toBe('/v1/workspaces/ws-1/runtime-nodes/n-desk/relay?queue=1')
  expect(posted[0]?.envelope.lifetimeMs).toBe(10 * 60_000)
  expect(store.records.has('answer:1')).toBe(true)
  expect(await queued.collect()).toBeNull()

  // The page reloads: the kept command is found by its tag and its answer opens.
  const reloaded = createRelayQueuedDeviceCall(queuedOptions())
  expect(await reloaded.resume('answer:2')).toBeNull()
  const resumed = await reloaded.resume('answer:1')
  expect(resumed?.commandId).toBe(queued.commandId)
  answered = {
    inReplyTo: queued.commandId,
    issuedAt: '2026-10-31T12:09:00.000Z',
    plaintext: JSON.stringify({ status: 200, body: { done: 1 } }),
  }
  const answer = await resumed!.collect()
  expect(answer?.body).toEqual({ done: 1 })
  expect(answer?.answeredAt).toBe('2026-10-31T12:09:00.000Z')
  expect(answer?.context).toEqual({ requestId: 'req_1' })
  // An answered command is forgotten.
  expect(store.records.has('answer:1')).toBe(false)
  expect(responses).toEqual([
    `GET /v1/workspaces/ws-1/relay/queued/${queued.commandId}`,
    `GET /v1/workspaces/ws-1/relay/queued/${queued.commandId}`,
  ])

  // An answer to another command does not open; a withdrawn one is forgotten too.
  const again = await reloaded.call({ method: 'GET', path: '/v1/status' }, { tag: 'status' })
  if (again.state !== 'queued') throw new Error('expected queued')
  answered = {
    inReplyTo: 'cmd_other',
    issuedAt: '2026-10-31T12:09:00.000Z',
    plaintext: '{"status":200}',
  }
  await expect(again.collect()).rejects.toThrow('RELAY_RESULT_INVALID')
  const third = await reloaded.call({ method: 'GET', path: '/v1/status' }, { tag: 'status' })
  if (third.state !== 'queued') throw new Error('expected queued')
  expect(await third.withdraw()).toBe(true)
  expect(store.records.has('status')).toBe(false)
})

test('a queued command the relay no longer holds is expired and forgotten', async () => {
  const store = memoryQueue()
  const call = createRelayQueuedDeviceCall({
    ...options(async () =>
      Response.json({ queued: true, expiresAt: '2026-10-31T12:15:00.000Z' }, { status: 202 })
    ),
    session: keepingSession() as never,
    store,
    respond: async () => new Response(null, { status: 404 }),
  })
  const queued = await call.call({ method: 'GET', path: '/v1/status' }, { tag: 't' })
  if (queued.state !== 'queued') throw new Error('expected queued')
  await expect(queued.collect()).rejects.toThrow('RELAY_COMMAND_EXPIRED')
  expect(store.records.size).toBe(0)
})

test('an answer the network cut off before it opened is collected the next time', async () => {
  const store = memoryQueue()
  const session = keepingSession()
  let online = false
  let answered: unknown
  const call = createRelayQueuedDeviceCall({
    ...options(async () =>
      Response.json({ queued: true, expiresAt: '2026-10-31T12:15:00.000Z' }, { status: 202 })
    ),
    // Opening an answer reads the newest keyring first.
    session: {
      ...session,
      openKept: async (...input: Parameters<typeof session.openKept>) => {
        if (!online) throw new RelaySessionError('RELAY_KEYRING_UNAVAILABLE')
        return session.openKept(...input)
      },
    } as never,
    store,
    respond: async () =>
      Response.json({ state: 'answered', deviceId: desk, status: 200, result: answered }),
  })
  const queued = await call.call({ method: 'GET', path: '/v1/status' }, { tag: 't' })
  if (queued.state !== 'queued') throw new Error('expected queued')
  answered = {
    inReplyTo: queued.commandId,
    issuedAt: '2026-10-31T12:09:00.000Z',
    plaintext: JSON.stringify({ status: 200, body: { done: 1 } }),
  }
  await expect(queued.collect()).rejects.toThrow('RELAY_UNAVAILABLE')
  online = true
  expect((await (await call.resume('t'))?.collect())?.body).toEqual({ done: 1 })
  expect(store.records.size).toBe(0)
})
