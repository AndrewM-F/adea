// The recovery key (relay-recovery-key.ts, adea#322): a manager of the keyring kept only as a code,
// which approves a new machine of the owner's when none of their approving machines is online.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  contentKeyWrapSigners,
  unwrapContentKeyBytes,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  isKeyringManager,
  keyringManagers,
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyPairFromSeed,
  signAuthorizedSenderKeyring,
  verifyAuthorizedSenderKeyring,
  type AuthorizedSenderKey,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import {
  formatPiRelayRecoveryKey,
  isPiRelayRecoveryDeviceId,
  parsePiRelayRecoveryKey,
  piRelayApproversLine,
  piRelayApproversOffline,
} from '../../../packages/types/src/pi-device-relay'
import { derivePiDeviceIdentity, type PiDeviceIdentity } from '../shell/src/pi-device/identity'
import type { PiDevicePairing } from '../shell/src/pi-device/pairing'
import {
  publishManagedRelayKeyring,
  relayKeyringOutdatedDevices,
  verifiedRelayKeyring,
  type KeyringInput,
} from '../shell/src/pi-device/relay-keyring'
import {
  createRelayRecoveryKey,
  relayRecoveryEntry,
  relayRecoveryKeyStatus,
  useRelayRecoveryKey,
} from '../shell/src/pi-device/relay-recovery-key'

const WORKSPACE = '3f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const GENESIS_REF = 'rnr_01JABCDEF0123456789ABCDEFH'
const LAPTOP_REF = 'rnr_01JABCDEF0123456789ABCDEFJ'
const NEW_REF = 'rnr_01JABCDEF0123456789ABCDEFK'
const genesisIdentity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
const laptopIdentity = derivePiDeviceIdentity(Buffer.alloc(32, 8))
const newIdentity = derivePiDeviceIdentity(Buffer.alloc(32, 9))
const ISSUED = '2026-12-04T06:00:00.000Z'

/** A fake Adea that keeps the newest keyring and every content key wrap it was handed. */
function adea(versions: Record<string, string>) {
  let stored: unknown
  const state = {
    versions,
    wraps: [] as Array<{ recipientKeyId: string }>,
    stored: () => stored as AuthorizedSenderKeyring | undefined,
    store: (keyring: unknown) => {
      stored = keyring
    },
  }
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname
    if (path.endsWith('/relay/keyring')) {
      if (init.method === 'PUT') {
        const keyring = JSON.parse(String(init.body)) as AuthorizedSenderKeyring
        const current = stored as AuthorizedSenderKeyring | undefined
        if (current && keyring.revision <= current.revision)
          return Response.json({ code: 'RELAY_KEYRING_CONFLICT' }, { status: 409 })
        stored = keyring
        return Response.json({}, { status: 200 })
      }
      return Response.json({ keyring: stored ?? null })
    }
    if (path.endsWith('/runtime-nodes'))
      return Response.json({
        nodes: Object.entries(state.versions).map(([deviceId, softwareVersion]) => ({
          controlPlaneRuntimeNodeRefId: deviceId,
          displayName: `Machine ${deviceId.slice(-1)}`,
          pairingState: 'paired',
          softwareVersion,
        })),
      })
    const [, rest] = path.split('/relay/content-keys')
    if (rest !== undefined) {
      if (init.method === 'PUT' || init.method === 'POST') {
        state.wraps.push(...JSON.parse(String(init.body)).wraps)
        return new Response(null, { status: 204 })
      }
      const keyId = decodeURIComponent(rest.slice(1))
      return Response.json({ wraps: state.wraps.filter((wrap) => wrap.recipientKeyId === keyId) })
    }
    return Response.json({})
  }) as unknown as typeof fetch
  return Object.assign(state, { fetchImpl })
}

function pairingOf(deviceId: string): PiDevicePairing {
  return {
    runtimeNodeId: `node-${deviceId}`,
    runtimeNodeRefId: deviceId,
    assertionIssuer: `https://runtime-nodes.adea.invalid/${deviceId}`,
    keyId: '33333333-3333-4333-8333-333333333333',
    controlPlaneWorkspaceId: CP_WORKSPACE,
    relay: {
      principalId: 'user:user-1',
      primaryDeviceId: GENESIS_REF,
      primarySigningPublicKey: genesisIdentity.signingPublicKey,
    },
  }
}

async function entryOf(identity: PiDeviceIdentity, deviceId: string): Promise<AuthorizedSenderKey> {
  const signing = await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
  const encryption = await relayEncryptionKeyPairFromPrivateKey(
    identity.relaySecrets.encryptionPrivateKey
  )
  return {
    senderKeyId: signing.keyId,
    kind: 'device',
    principalId: 'user:user-1',
    deviceId,
    signingPublicKey: signing.publicKey,
    encryptionKeyId: encryption.keyId,
    encryptionPublicKey: encryption.publicKey,
    approvedAt: ISSUED,
  }
}

/** The genesis (the only approving machine) and the laptop, at a version 1 keyring. */
async function world(versions: Record<string, string> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'relay-recovery-'))
  const cloud = adea({ [GENESIS_REF]: '0.170.0', [LAPTOP_REF]: '0.170.0', ...versions })
  const genesisKey = await relaySigningKeyPairFromSeed(
    'device',
    genesisIdentity.relaySecrets.signingSeed
  )
  const r3 = await signAuthorizedSenderKeyring(
    {
      keyringVersion: 1,
      workspaceId: CP_WORKSPACE,
      revision: 3,
      issuedAt: ISSUED,
      primaryDeviceId: GENESIS_REF,
      primarySigningKeyId: genesisKey.keyId,
      entries: [
        await entryOf(genesisIdentity, GENESIS_REF),
        await entryOf(laptopIdentity, LAPTOP_REF),
      ],
    },
    genesisKey
  )
  cloud.store(r3)
  const input = (name: string, identity: PiDeviceIdentity, deviceId: string): KeyringInput => ({
    cloudOrigin: 'https://octy.ink',
    shellOrigin: 'http://127.0.0.1:4789',
    session: { sessionId: 'session-1', credential: 'desktop-credential' } as never,
    workspaceId: WORKSPACE,
    pairing: pairingOf(deviceId),
    identity,
    statePath: join(directory, name, 'keyring.json'),
    now: () => new Date(ISSUED),
    fetchImpl: cloud.fetchImpl,
  })
  const genesis = input('genesis', genesisIdentity, GENESIS_REF)
  mkdirSync(join(directory, 'genesis'), { recursive: true })
  mkdirSync(join(directory, 'new'), { recursive: true })
  writeFileSync(genesis.statePath, `${JSON.stringify(r3)}\n`)
  // The genesis wraps the content key to every key it lists, as it does on every round.
  expect(await publishManagedRelayKeyring(genesis)).toBe('published')
  return {
    cloud,
    genesis,
    laptop: input('laptop', laptopIdentity, LAPTOP_REF),
    newMachine: input('new', newIdentity, NEW_REF),
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  }
}

async function openOwnWraps(
  keyring: AuthorizedSenderKeyring,
  wraps: readonly unknown[],
  recipientKeyId: string,
  identity: PiDeviceIdentity
) {
  const versions: number[] = []
  for (const wrap of wraps) {
    const opened = await unwrapContentKeyBytes({
      wrap,
      signers: contentKeyWrapSigners(keyring),
      workspaceId: keyring.workspaceId,
      recipientKeyId,
      encryptionPrivateKey: identity.relaySecrets.encryptionPrivateKey,
    })
    versions.push(opened.ckv)
    opened.raw.fill(0)
  }
  return versions
}

describe('recovery key codes', () => {
  test('a code reads back the same, however it is typed', () => {
    const bytes = Uint8Array.from({ length: 20 }, (_, index) => index * 13)
    const code = formatPiRelayRecoveryKey(bytes)
    expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/)
    expect(parsePiRelayRecoveryKey(code)).toEqual(bytes)
    expect(parsePiRelayRecoveryKey(` ${code.toLowerCase().replaceAll('-', ' ')} `)).toEqual(bytes)
    expect(parsePiRelayRecoveryKey(code.replaceAll('0', 'O').replaceAll('1', 'l'))).toEqual(bytes)
    expect(parsePiRelayRecoveryKey(code.slice(0, -1))).toBeNull()
    expect(parsePiRelayRecoveryKey(`${code.slice(0, -1)}U`)).toBeNull()
  })

  test('the waiting line says when every approver is offline', () => {
    const now = Date.parse(ISSUED)
    const mac = {
      deviceId: GENESIS_REF,
      name: 'AMF-MB-PRO',
      online: false,
      lastSeenAt: '2026-12-03T23:00:00.000Z',
    }
    expect(piRelayApproversLine([mac], { now })).toBe(
      'AMF-MB-PRO is offline (seen 7 h ago). Open ADEA there to approve it. Or use your recovery key.'
    )
    expect(piRelayApproversLine([mac], { now, recovery: false })).toBe(
      'AMF-MB-PRO is offline (seen 7 h ago). Open ADEA there to approve it.'
    )
    expect(piRelayApproversOffline([mac])).toBe(true)
    const laptop = { deviceId: LAPTOP_REF, name: 'omarchy', online: true }
    expect(piRelayApproversLine([mac, laptop], { now })).toBe('Approve it on omarchy.')
    expect(piRelayApproversOffline([mac, laptop])).toBe(false)
    // An older Adea says nothing about presence: every approver is named, as before.
    expect(piRelayApproversLine([{ deviceId: GENESIS_REF, name: 'Desk' }])).toBe(
      'Approve it on Desk.'
    )
    expect(piRelayApproversOffline([{ deviceId: GENESIS_REF, name: 'Desk' }])).toBe(false)
  })
})

describe('recovery key', () => {
  test('approves a new machine with no approving machine online, and hands it history', async () => {
    const w = await world()
    try {
      expect(await relayRecoveryKeyStatus(w.genesis)).toEqual({ present: false, canCreate: true })
      const created = await createRelayRecoveryKey(w.genesis)
      if (typeof created === 'string') throw new Error(created)
      const keyring = w.cloud.stored()!
      expect(keyring.keyringVersion).toBe(2)
      const recovery = relayRecoveryEntry(keyring)!
      expect(isPiRelayRecoveryDeviceId(recovery.deviceId)).toBe(true)
      expect(keyringManagers(keyring).map((manager) => manager.deviceId)).toEqual([
        GENESIS_REF,
        recovery.deviceId!,
      ])
      // The recovery key is never a machine that must update.
      expect(await relayKeyringOutdatedDevices(w.genesis, keyring)).toEqual([])
      expect(w.cloud.wraps.some((wrap) => wrap.recipientKeyId === recovery.senderKeyId)).toBeTrue()
      expect((await relayRecoveryKeyStatus(w.genesis))?.present).toBe(true)
      // The laptop is approved but does not manage, so it cannot make one.
      expect((await relayRecoveryKeyStatus(w.laptop))?.canCreate).toBe(false)

      // The genesis goes offline. The new machine is not on the keyring; its person types the key.
      expect(await useRelayRecoveryKey({ ...w.newMachine, code: 'not a key' })).toBe('invalid')
      const wrong = formatPiRelayRecoveryKey(new Uint8Array(20).fill(1))
      expect(await useRelayRecoveryKey({ ...w.newMachine, code: wrong })).toBe('no_match')
      expect(await useRelayRecoveryKey({ ...w.newMachine, code: created.code.toLowerCase() })).toBe(
        'approved'
      )

      const approved = w.cloud.stored()!
      const own = await relaySigningKeyPairFromSeed('device', newIdentity.relaySecrets.signingSeed)
      expect(isKeyringManager(approved, own.keyId)).toBeTrue()
      expect(approved.entries.some((entry) => entry.deviceId === NEW_REF)).toBeTrue()
      // Every other machine accepts the revision from the head it holds.
      expect((await verifiedRelayKeyring(w.laptop)).revision).toBe(approved.revision)
      expect((await verifiedRelayKeyring(w.genesis)).revision).toBe(approved.revision)
      await verifyAuthorizedSenderKeyring({
        keyring: approved,
        pinned: {
          primaryDeviceId: GENESIS_REF,
          keyId: (
            await relaySigningKeyPairFromSeed('device', genesisIdentity.relaySecrets.signingSeed)
          ).keyId,
          publicKey: genesisIdentity.signingPublicKey,
        },
        workspaceId: CP_WORKSPACE,
      })
      // The new machine opens the content key the recovery key handed it.
      const mine = w.cloud.wraps.filter((wrap) => wrap.recipientKeyId === own.keyId)
      expect(mine.length).toBeGreaterThan(0)
      expect((await openOwnWraps(approved, mine, own.keyId, newIdentity)).length).toBe(mine.length)
      // Using it again changes nothing.
      expect(await useRelayRecoveryKey({ ...w.newMachine, code: created.code })).toBe('manager')
    } finally {
      w.cleanup()
    }
  })

  test('a new key replaces the old one, which stops working', async () => {
    const w = await world()
    try {
      const first = await createRelayRecoveryKey(w.genesis)
      const second = await createRelayRecoveryKey(w.genesis)
      if (typeof first === 'string' || typeof second === 'string') throw new Error('refused')
      expect(first.code).not.toBe(second.code)
      const keyring = w.cloud.stored()!
      const live = keyring.entries.filter(
        (entry) => isPiRelayRecoveryDeviceId(entry.deviceId) && entry.revokedAt === undefined
      )
      expect(live.length).toBe(1)
      expect(keyringManagers(keyring).length).toBe(2)
      expect(await useRelayRecoveryKey({ ...w.newMachine, code: first.code })).toBe('no_match')
      expect(await useRelayRecoveryKey({ ...w.newMachine, code: second.code })).toBe('approved')
    } finally {
      w.cleanup()
    }
  })

  /** `w`'s fetch, with one route's PUTs failing: before Adea keeps them, or only their answer. */
  const failing = (
    fetchImpl: typeof fetch,
    route: string,
    times: number,
    lost: 'request' | 'answer'
  ) =>
    (async (url: string, init: RequestInit = {}) => {
      if (init.method !== 'PUT' || !new URL(url).pathname.endsWith(route) || times === 0)
        return fetchImpl(url, init)
      times -= 1
      if (lost === 'answer') await fetchImpl(url, init)
      throw new TypeError('connection reset')
    }) as unknown as typeof fetch

  test('a new key whose answer is lost is still shown, since the old one stopped working', async () => {
    const w = await world()
    try {
      const first = await createRelayRecoveryKey(w.genesis)
      if (typeof first === 'string') throw new Error(first)
      const fetchImpl = failing(w.cloud.fetchImpl, '/relay/keyring', 1, 'answer')
      const second = await createRelayRecoveryKey({ ...w.genesis, fetchImpl })
      if (typeof second === 'string') throw new Error(second)
      expect(await useRelayRecoveryKey({ ...w.newMachine, code: first.code })).toBe('no_match')
      expect(await useRelayRecoveryKey({ ...w.newMachine, code: second.code })).toBe('approved')
      // One that never reached Adea made no key.
      const before = w.cloud.stored()!.revision
      const offline = failing(w.cloud.fetchImpl, '/relay/keyring', 1, 'request')
      expect(await createRelayRecoveryKey({ ...w.genesis, fetchImpl: offline })).toBe('refused')
      expect(w.cloud.stored()!.revision).toBe(before)
    } finally {
      w.cleanup()
    }
  })

  test('a machine it approves gets the history keys though the connection drops', async () => {
    const own = await relaySigningKeyPairFromSeed('device', newIdentity.relaySecrets.signingSeed)
    const setUp = async () => {
      const w = await world()
      const created = await createRelayRecoveryKey(w.genesis)
      if (typeof created === 'string') throw new Error(created)
      const waits: number[] = []
      const use = (route?: string, times = 0, lost: 'request' | 'answer' = 'request') =>
        useRelayRecoveryKey({
          ...w.newMachine,
          code: created.code,
          wait: async (ms) => waits.push(ms),
          ...(route ? { fetchImpl: failing(w.cloud.fetchImpl, route, times, lost) } : {}),
        })
      const handed = () => w.cloud.wraps.some((wrap) => wrap.recipientKeyId === own.keyId)
      return { w, use, handed, waits }
    }
    // The approval's answer is lost, or the first tries to hand over the key fail.
    for (const [route, times, lost] of [
      ['/relay/keyring', 1, 'answer'],
      ['/relay/content-keys', 2, 'request'],
    ] as const) {
      const { w, use, handed } = await setUp()
      try {
        expect(await use(route, times, lost)).toBe('approved')
        expect(handed()).toBe(true)
      } finally {
        w.cleanup()
      }
    }
    // It stays down: the person is told, and typing the code again finishes the job.
    const { w, use, handed, waits } = await setUp()
    try {
      expect(await use('/relay/content-keys', 9)).toBe('refused')
      expect(waits).toHaveLength(2)
      expect(handed()).toBe(false)
      expect(await use()).toBe('manager')
      expect(handed()).toBe(true)
    } finally {
      w.cleanup()
    }
  })

  test('waits while a machine runs a release that cannot read a version 2 keyring', async () => {
    const w = await world({ [LAPTOP_REF]: '0.140.0' })
    try {
      expect(await createRelayRecoveryKey(w.genesis)).toBe('outdated')
      expect(w.cloud.stored()!.keyringVersion).toBe(1)
    } finally {
      w.cleanup()
    }
  })

  test('only a manager machine makes one', async () => {
    const w = await world()
    try {
      expect(await createRelayRecoveryKey(w.laptop)).toBe('not_manager')
    } finally {
      w.cleanup()
    }
  })
})
