import { expect, test } from 'bun:test'
import {
  createRelayDeviceCall,
  createRelayQueuedDeviceCall,
  RelayDeviceError,
} from '../../src/relay-device-fetch'
import { chooseRelayMachine, relayMachines, readRelayPresence } from '../../src/relay-machines'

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
  },
  { id: 'n-desk', controlPlaneRuntimeNodeRefId: desk, displayName: 'Desk', pairingState: 'paired' },
  { id: 'n-vps', controlPlaneRuntimeNodeRefId: vps, displayName: 'VPS', pairingState: 'paired' },
  { id: 'n-old', controlPlaneRuntimeNodeRefId: old, displayName: 'Old', pairingState: 'revoked' },
  {
    id: 'n-none',
    controlPlaneRuntimeNodeRefId: null,
    displayName: 'Unpaired',
    pairingState: 'paired',
  },
]
const keyring = {
  primaryDeviceId: desk,
  entries: [
    { kind: 'device', deviceId: desk },
    { kind: 'device', deviceId: laptop },
    { kind: 'device', deviceId: vps, revokedAt: '2026-10-31T11:00:00.000Z' },
    { kind: 'device', deviceId: old },
    { kind: 'session' },
  ],
}
const presence = [
  { deviceId: desk, online: false, lastSeenAt: '2026-10-31T09:00:00.000Z' },
  { deviceId: laptop, online: true, lastSeenAt: '2026-10-31T11:59:00.000Z' },
]
const machines = relayMachines({ nodes, keyring, presence, now })

test('machines list the primary first, with presence, and mark revoked machines', () => {
  expect(
    machines.map(({ name, primary, state, lastSeenAt }) => ({ name, primary, state, lastSeenAt }))
  ).toEqual([
    { name: 'Desk', primary: true, state: 'offline', lastSeenAt: '2026-10-31T09:00:00.000Z' },
    { name: 'Laptop', primary: false, state: 'online', lastSeenAt: '2026-10-31T11:59:00.000Z' },
    { name: 'Old', primary: false, state: 'revoked', lastSeenAt: null },
    { name: 'VPS', primary: false, state: 'revoked', lastSeenAt: null },
  ])
  // A paired machine the primary device has not approved yet cannot run turns.
  const unapproved = relayMachines({
    nodes,
    keyring: { primaryDeviceId: desk, entries: [{ kind: 'device', deviceId: desk }] },
    presence,
    now,
  })
  expect(unapproved.find((machine) => machine.deviceId === laptop)?.state).toBe('not_approved')
})

test('the primary device runs turns by default, even while it is offline', () => {
  const choice = chooseRelayMachine(machines, null)
  expect(choice.reason).toBe('primary')
  expect(choice.machine?.deviceId).toBe(desk)
  expect(choice.machine?.state).toBe('offline')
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
  // The laptop is offline and the desk is the primary: the choice stays the laptop.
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

test('a queued call waits for its machine, then opens only its own answer', async () => {
  const posted: { path: string; envelope: { commandId: string; lifetimeMs?: number } }[] = []
  let answered: unknown = null
  const responses: string[] = []
  const call = createRelayQueuedDeviceCall({
    ...options(async (path, envelope) => {
      posted.push({ path, envelope: envelope as never })
      return Response.json(
        { code: 'RELAY_DEVICE_OFFLINE', queued: true, expiresAt: '2026-10-31T12:15:00.000Z' },
        { status: 202 }
      )
    }),
    respond: async (path, init) => {
      responses.push(`${init.method} ${path}`)
      if (init.method === 'DELETE') return Response.json({ withdrawn: true })
      return answered
        ? Response.json({ state: 'answered', deviceId: desk, status: 200, result: answered })
        : Response.json({ state: 'queued', deviceId: desk, expiresAt: '2026-10-31T12:15:00.000Z' })
    },
  })
  const queued = await call({ method: 'POST', path: '/v1/answers', body: { ok: true } })
  if (queued.state !== 'queued') throw new Error('expected queued')
  expect(posted[0]?.path).toBe('/v1/workspaces/ws-1/runtime-nodes/n-desk/relay?queue=1')
  expect(posted[0]?.envelope.lifetimeMs).toBe(15 * 60_000)
  expect(await queued.collect()).toBeNull()
  answered = {
    inReplyTo: queued.commandId,
    plaintext: JSON.stringify({ status: 200, body: { done: 1 } }),
  }
  expect((await queued.collect())?.body).toEqual({ done: 1 })
  expect(await queued.withdraw()).toBe(true)
  expect(responses).toEqual([
    `GET /v1/workspaces/ws-1/relay/queued/${queued.commandId}`,
    `GET /v1/workspaces/ws-1/relay/queued/${queued.commandId}`,
    `DELETE /v1/workspaces/ws-1/relay/queued/${queued.commandId}`,
  ])
  // An answer to another command does not open.
  answered = { inReplyTo: 'cmd_other', plaintext: '{"status":200}' }
  await expect(queued.collect()).rejects.toThrow('RELAY_RESULT_INVALID')
})
