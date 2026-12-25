// Pi Roam from a phone or a browser (adea#472), end to end but for the network: the client's calls
// and watches, sealed on the device, opened by the machine, checked against its grant for that
// device and answered by the same session its own window uses.
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  generateRelayEncryptionKeyPair,
  generateRelaySigningKeyPair,
  openAuthenticatedRelayResult,
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyPairFromSeed,
  sealAuthenticatedRelayCommand,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import type { RoamCallOp, RoamConnection, RoamError, RoamWatchOp } from '@adea-ai/types/roam'

import { createRelayDeviceCall } from '../../../packages/api-client/src/relay-device-fetch'
import { createPeerRoamConnection } from '../../../packages/api-client/src/roam-peer'
import {
  PEER_DEV_COMMAND_LIFETIME_MS,
  PEER_DEV_RELAY_SCHEMA_VERSION,
  PEER_DEV_REQUEST_PATH,
  parsePeerHello,
  type PeerAccess,
  type PeerDevRequest,
} from '../../../packages/types/src/peer-dev'
import {
  peerRefusalFromRelay,
  type PeerDevAnswer,
} from '../../../packages/types/src/peer-dev-answer'
import type { RoamSession } from '../shell/src/local-agent/roam-routes'
import { accountControlPeerId } from '../shell/src/pi-device/account-control-gate'
import { controlGrantsPath, createControlGrantStore } from '../shell/src/pi-device/control-grants'
import { createDirectDevHandler } from '../shell/src/pi-device/direct-dev'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { createPeerDevRuntimeHost } from '../shell/src/dev-runtime/peer/peer-host'

interface Ops {
  echo: RoamCallOp & { input: unknown; output: unknown }
  'files.attach': RoamCallOp & { input: unknown; output: { upload: string; chunk: number } }
  big: RoamCallOp & { input: unknown; output: string }
  run: RoamCallOp & { input: unknown; output: null }
  count: RoamWatchOp & { input: unknown; event: string }
}
const WORKSPACE = 'wsp_1'
const DEVICE = 'rnr_1'
const SCOPE = {
  accountId: '11111111-1111-4111-8111-111111111111',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  runtimeNodeId: '33333333-3333-4333-8333-333333333333',
}
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup()
})
const until = async (ready: () => boolean) => {
  for (let tries = 0; tries < 600 && !ready(); tries += 1) await Bun.sleep(5)
  expect(ready()).toBe(true)
}
const codeOf = async (work: Promise<unknown>) => {
  try {
    await work
    return 'none'
  } catch (error) {
    const { code, reason } = error as RoamError
    return reason ? `${code}:${reason}` : code
  }
}

/** A machine whose Roam is a stand-in, and the devices of its keyring. */
async function machine() {
  const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
  const encryption = await relayEncryptionKeyPairFromPrivateKey(
    identity.relaySecrets.encryptionPrivateKey
  )
  const signing = await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
  const approvedAt = '2026-12-01T00:00:00.000Z'
  const entries: Record<string, unknown>[] = [
    {
      senderKeyId: signing.keyId,
      kind: 'device',
      deviceId: DEVICE,
      principalId: 'user:owner',
      signingPublicKey: signing.publicKey,
      encryptionKeyId: encryption.keyId,
      encryptionPublicKey: encryption.publicKey,
      approvedAt,
    },
  ]
  const keyring = {
    keyringVersion: 1,
    workspaceId: WORKSPACE,
    revision: 1,
    issuedAt: approvedAt,
    primaryDeviceId: DEVICE,
    primarySigningKeyId: signing.keyId,
    entries,
    signature: 'x',
  } as unknown as AuthorizedSenderKeyring
  const dir = mkdtempSync(join(tmpdir(), 'adea-roam-peer-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const grants = createControlGrantStore({ path: controlGrantsPath(dir) })

  const asked: string[] = []
  const emitters = new Set<(value: unknown) => void>()
  let on = true
  const session: RoamSession = {
    async call(op, input) {
      asked.push(op)
      if (op === 'run') return { error: { code: 'refused', reason: 'authority' } }
      if (op === 'big') return { ok: 'x'.repeat(2_000_000) }
      if (op === 'files.attach') return { ok: { upload: 'u', chunk: 262_144 } }
      return { ok: input }
    },
    watch(_op, _input, { event }) {
      emitters.add(event)
      event('first')
      return () => emitters.delete(event)
    },
  }
  const host = createPeerDevRuntimeHost({
    scope: SCOPE,
    label: () => 'Desk',
    dispatch: () => Promise.reject(new Error('Roam never reaches the Dev Runtime')),
    roam: () => (on ? session : undefined),
    granted: (peerId) =>
      grants.list().some((grant) => grant.peerId === peerId && grant.revokedAt === undefined),
  })
  cleanups.push(() => host.detach())
  const handler = createDirectDevHandler({
    keyring: async () => keyring,
    workspaceId: WORKSPACE,
    deviceId: DEVICE,
    principalId: 'user:owner',
    relaySecrets: identity.relaySecrets,
    grants,
    peerId: accountControlPeerId,
    payloadSchemaVersion: PEER_DEV_RELAY_SCHEMA_VERSION,
    startedAt: new Date(Date.now() - 1_000),
    host,
  })

  /** A phone or a browser, and what the server between them saw. */
  async function device(principalId = 'user:owner', access: PeerAccess = 'full') {
    const key = await generateRelaySigningKeyPair('session')
    const entry: Record<string, unknown> = {
      senderKeyId: key.keyId,
      kind: 'session',
      principalId,
      signingPublicKey: key.publicKey,
      approvedAt,
    }
    entries.push(entry)
    const grant = grants.grant({
      peerId: `key:${key.keyId}`,
      peerLabel: 'Phone',
      workspaceId: WORKSPACE,
      access,
      direction: 'it-controls-this',
      via: 'account',
    })
    const carried: string[] = []
    let online = true
    const call = createRelayDeviceCall({
      session: {
        async sealCommand(input) {
          const returnKey = await generateRelayEncryptionKeyPair()
          const at = Date.now()
          const envelope = await sealAuthenticatedRelayCommand({
            workspaceId: WORKSPACE,
            targetDeviceId: input.targetDeviceId,
            commandId: input.commandId,
            payloadType: input.payloadType,
            payloadSchemaVersion: input.payloadSchemaVersion,
            issuedAt: new Date(at).toISOString(),
            expiresAt: new Date(at + input.lifetimeMs!).toISOString(),
            plaintext: input.plaintext,
            recipient: { keyId: encryption.keyId, publicKey: encryption.publicKey },
            sender: { keyId: key.keyId, principalId, privateKey: key.privateKey },
            returnKey,
          })
          return {
            envelope,
            keep: () => Promise.reject(new Error('not kept')),
            open: async (result: unknown) =>
              (
                await openAuthenticatedRelayResult({
                  envelope: result,
                  command: envelope,
                  keyring,
                  returnPrivateKey: returnKey.privateKey,
                })
              ).plaintext,
          }
        },
      },
      keyring: () => keyring,
      async post(_path, envelope) {
        if (!online) return Response.json({ code: 'RELAY_DEVICE_OFFLINE' }, { status: 503 })
        const text = JSON.stringify(envelope)
        const answer = await handler(text)
        const body = JSON.stringify(answer.body)
        carried.push(text, body)
        return new Response(body, { status: answer.status })
      },
      workspaceId: 'workspace',
      runtimeNodeId: 'node',
      deviceId: DEVICE,
      lifetimeMs: PEER_DEV_COMMAND_LIFETIME_MS,
      payloadSchemaVersion: PEER_DEV_RELAY_SCHEMA_VERSION,
      singleAttempt: true,
    })
    const send = async (request: PeerDevRequest): Promise<PeerDevAnswer> => {
      try {
        const { status, body } = await call({
          method: 'POST',
          path: PEER_DEV_REQUEST_PATH,
          body: request,
        })
        return { kind: 'answered', status, body }
      } catch (error) {
        const { code, status } = error as { code: string; status: number }
        return peerRefusalFromRelay(code, status)
      }
    }
    return {
      roam: createPeerRoamConnection({ send, busyMs: 1 }) as unknown as RoamConnection<Ops>,
      hello: async () => {
        const answer = await send({ v: 1, operation: 'peer.hello', body: {} })
        return answer.kind === 'answered' ? parsePeerHello(answer.body) : undefined
      },
      /** Ends this machine's permission for the device. */
      revoke: () => void grants.revoke(grant.id),
      /** Removes the device's key from the workspace, as any manager device can. */
      removeKey: () => void (entry.revokedAt = new Date().toISOString()),
      carried,
      setOnline: (value: boolean) => (online = value),
    }
  }
  return {
    device,
    asked,
    watching: () => emitters.size,
    emit: (value: unknown) => emitters.forEach((event) => event(value)),
    turn: (value: boolean) => (on = value),
  }
}

test('the owner’s phone calls the machine’s Roam, and the server between sees neither side', async () => {
  const desk = await machine()
  const phone = await desk.device()
  expect(await phone.hello()).toMatchObject({ roam: true })
  expect(await phone.roam.call('echo', { text: 'a private sentence' })).toEqual({
    text: 'a private sentence',
  })
  const seen = phone.carried.join('')
  expect(seen).not.toContain('private sentence')
  expect(seen).not.toContain('peer.roam')
  // The machine decides what may run, as it does for its own window.
  expect(await codeOf(phone.roam.call('run', {}))).toBe('refused:authority')
})

test('two devices follow the same conversation, and each stops only its own', async () => {
  const desk = await machine()
  const [phone, laptop] = [await desk.device(), await desk.device()]
  const [onPhone, onLaptop]: [string[], string[]] = [[], []]
  const stop = phone.roam.watch('count', {}, { onEvent: (event) => onPhone.push(event) })
  const stopLaptop = laptop.roam.watch('count', {}, { onEvent: (event) => onLaptop.push(event) })
  await until(() => onPhone.length === 1 && onLaptop.length === 1)
  desk.emit('second')
  await until(() => onPhone.length === 2 && onLaptop.length === 2)
  expect([onPhone, onLaptop]).toEqual([
    ['first', 'second'],
    ['first', 'second'],
  ])
  stop()
  await until(() => desk.watching() === 1)
  desk.emit('third')
  await until(() => onLaptop.length === 3)
  expect(onPhone).toHaveLength(2)
  stopLaptop()
})

test('a phone that lost its connection starts again with the whole value', async () => {
  const desk = await machine()
  const phone = await desk.device()
  const seen: string[] = []
  const stop = phone.roam.watch('count', {}, { onEvent: (event) => seen.push(event) })
  await until(() => seen.length === 1)
  phone.setOnline(false)
  expect(await codeOf(phone.roam.call('echo', 1))).toBe('unavailable:host_offline')
  desk.emit('missed, or read again')
  await Bun.sleep(900)
  phone.setOnline(true)
  await until(() => seen.lastIndexOf('first') > 0)
  stop()
}, 15_000)

test.each(['revoke', 'removeKey'] as const)(
  'a device after %s is refused at its next request, and its watch ends',
  async (end) => {
    const desk = await machine()
    const phone = await desk.device()
    const ended: string[] = []
    const seen: string[] = []
    phone.roam.watch(
      'count',
      {},
      {
        onEvent: (event) => seen.push(event),
        onEnd: (error) => ended.push(`${error?.code}:${error?.reason}`),
      }
    )
    await until(() => seen.length === 1)
    // The machine is already waiting on the watch's behalf; what happens next is not handed over.
    await Bun.sleep(50)
    phone[end]()
    expect(await codeOf(phone.roam.call('echo', 1))).toBe('forbidden:revoked')
    desk.emit('after')
    await until(() => ended.length === 1)
    expect(ended).toEqual(['forbidden:revoked'])
    expect(seen).toEqual(['first'])
    expect(desk.asked).toEqual([])
  },
  15_000
)

test('another member, a view-only device and a machine with Roam off get nothing', async () => {
  const desk = await machine()
  const member = await desk.device('user:member')
  expect((await member.hello())?.roam).toBeUndefined()
  expect(await codeOf(member.roam.call('echo', 1))).toBe('forbidden')
  const viewer = await desk.device('user:owner', 'view')
  expect((await viewer.hello())?.roam).toBeUndefined()
  expect(await codeOf(viewer.roam.call('echo', 1))).toBe('forbidden:view')
  desk.turn(false)
  const phone = await desk.device()
  expect((await phone.hello())?.roam).toBeUndefined()
  expect(await codeOf(phone.roam.call('echo', 1))).toBe('off')
  expect(desk.asked).toEqual([])
})

test('provider keys and sign-ins stay at the computer, even for its owner’s phone', async () => {
  const desk = await machine()
  const phone = await desk.device()
  const roam = phone.roam as unknown as RoamConnection<{
    'providers.setKey': RoamCallOp & { input: unknown; output: unknown }
    'providers.watch': RoamWatchOp & { input: unknown; event: unknown }
  }>
  const refused = 'forbidden:this_computer_only'
  expect(await codeOf(roam.call('providers.setKey', { key: 'x' }))).toBe(refused)
  const ended: string[] = []
  roam.watch(
    'providers.watch',
    {},
    {
      onEvent: () => ended.push('event'),
      onEnd: (error) => ended.push(`${error?.code}:${error?.reason}`),
    }
  )
  await until(() => ended.length === 1)
  expect(ended).toEqual([refused])
  expect(desk.asked).toEqual([])
})

test('large answers arrive in parts, and one that never fits says so', async () => {
  const desk = await machine()
  const phone = await desk.device()
  expect(await codeOf(phone.roam.call('big', {}))).toBe('too_large')
  expect((await phone.roam.call('files.attach', {})).chunk).toBe(96 * 1024)
  // The largest piece goes through with its envelope.
  const piece = Buffer.alloc(96 * 1024, 1).toString('base64')
  expect(await phone.roam.call('echo', piece)).toBe(piece)
  const seen: string[] = []
  const ended: (string | undefined)[] = []
  phone.roam.watch(
    'count',
    {},
    { onEvent: (event) => seen.push(event), onEnd: (error) => ended.push(error?.code) }
  )
  await until(() => seen.length === 1)
  for (const letter of ['a', 'b', 'c']) desk.emit(letter.repeat(500_000))
  await until(() => seen.length === 4)
  expect(seen.map((event) => event[0])).toEqual(['f', 'a', 'b', 'c'])
  desk.emit('z'.repeat(1_000_000))
  await until(() => ended.length === 1)
  expect(ended).toEqual(['too_large'])
  expect(desk.watching()).toBe(0)
}, 15_000)
