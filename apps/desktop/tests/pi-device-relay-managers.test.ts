// Several manager devices sign the sender keyring (relay-keyring.ts). These are the attacks a
// relay that lies, or a manager removed since, could try on a device, and what the device does:
// it never rolls back after a made-up conflict, never lets a revoked key back in, refuses two
// keyrings at one revision and a fork by a removed genesis device (also once its keyring file is
// lost, from the head it kept, and on a new machine from the head it paired with), refuses a
// revision jump, and follows a manager chain past the certificate cap. Managers are made only by
// an explicit choice, and the switch to several waits for every machine to be able to read it.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  appendManagerCertificate,
  certifyKeyringManagers,
  keyringDigest,
  keyringHead,
  keyringManagers,
  MAX_KEYRING_MANAGER_CERTIFICATES,
  MAX_KEYRING_REVISION_STEP,
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyPairFromSeed,
  signAuthorizedSenderKeyring,
  type AuthorizedSenderKey,
  type AuthorizedSenderKeyring,
  type ManagedSenderKeyring,
  type RelaySigningKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import { derivePiDeviceIdentity, type PiDeviceIdentity } from '../shell/src/pi-device/identity'
import type { PiDevicePairing } from '../shell/src/pi-device/pairing'
import {
  chooseRelayManagers,
  keyringHeadPath,
  managedKeyring,
  publishManagedRelayKeyring,
  relayManagerChoice,
  revokeRelaySessionKey,
  setRelayDeviceManager,
  sharedContentKeyWraps,
  verifiedRelayKeyring,
  type KeyringInput,
} from '../shell/src/pi-device/relay-keyring'

const WORKSPACE = '3f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const GENESIS_REF = 'rnr_01JABCDEF0123456789ABCDEFH'
const LAPTOP_REF = 'rnr_01JABCDEF0123456789ABCDEFJ'
const NEW_REF = 'rnr_01JABCDEF0123456789ABCDEFK'
const genesisIdentity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
const laptopIdentity = derivePiDeviceIdentity(Buffer.alloc(32, 8))
const newIdentity = derivePiDeviceIdentity(Buffer.alloc(32, 9))
const phoneIdentity = derivePiDeviceIdentity(Buffer.alloc(32, 10))
const ISSUED = '2026-12-02T10:00:00.000Z'

/** A fake Adea: keeps the newest keyring it was handed, unless a test makes it lie. */
function adea(versions: Record<string, string> = {}) {
  let stored: unknown
  const state = {
    /** What a keyring read answers instead of the stored one. */
    serve: undefined as (() => unknown) | undefined,
    /** Answers the next keyring write with a made-up 409 conflict. */
    conflict: false,
    /** Every keyring read and write fails. */
    offline: false,
    versions,
    wraps: [] as Array<{ recipientKeyId: string }>,
    stored: () => stored as AuthorizedSenderKeyring | undefined,
    store: (keyring: unknown) => {
      stored = keyring
    },
  }
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    if (state.offline) throw new Error('offline')
    const path = new URL(url).pathname
    if (path.endsWith('/relay/keyring')) {
      if (init.method === 'PUT') {
        const keyring = JSON.parse(String(init.body)) as AuthorizedSenderKeyring
        const current = stored as AuthorizedSenderKeyring | undefined
        if (state.conflict || (current && keyring.revision <= current.revision)) {
          state.conflict = false
          return Response.json({ code: 'RELAY_KEYRING_CONFLICT' }, { status: 409 })
        }
        stored = keyring
        return Response.json({}, { status: 200 })
      }
      return Response.json({ keyring: state.serve ? state.serve() : (stored ?? null) })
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
      if (init.method === 'PUT') {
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

function pairingOf(deviceId: string, head?: PiDevicePairing['relay']['keyringHead']) {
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
      ...(head ? { keyringHead: head } : {}),
    },
  } satisfies PiDevicePairing
}

async function entryOf(
  identity: PiDeviceIdentity,
  deviceId: string,
  kind: 'device' | 'session' = 'device'
): Promise<AuthorizedSenderKey> {
  const signing = await relaySigningKeyPairFromSeed(kind, identity.relaySecrets.signingSeed)
  const encryption = await relayEncryptionKeyPairFromPrivateKey(
    identity.relaySecrets.encryptionPrivateKey
  )
  return {
    senderKeyId: signing.keyId,
    kind,
    principalId: 'user:user-1',
    ...(kind === 'device' ? { deviceId } : {}),
    signingPublicKey: signing.publicKey,
    encryptionKeyId: encryption.keyId,
    encryptionPublicKey: encryption.publicKey,
    approvedAt: ISSUED,
  }
}

/**
 * The genesis device, the laptop (another of the owner's full-access machines) and a phone
 * session, each with its own state directory, all at a version 1 keyring the genesis signed.
 */
async function world(versions: Record<string, string> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'relay-managers-'))
  const cloud = adea({ [GENESIS_REF]: '0.146.0', [LAPTOP_REF]: '0.146.0', ...versions })
  const genesisKey = await relaySigningKeyPairFromSeed(
    'device',
    genesisIdentity.relaySecrets.signingSeed
  )
  const laptopKey = await relaySigningKeyPairFromSeed(
    'device',
    laptopIdentity.relaySecrets.signingSeed
  )
  const phone = await entryOf(phoneIdentity, '', 'session')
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
        phone,
      ],
    },
    genesisKey
  )
  cloud.store(r3)
  const input = (
    name: string,
    identity: PiDeviceIdentity,
    pairing: PiDevicePairing
  ): KeyringInput => ({
    cloudOrigin: 'https://octy.ink',
    shellOrigin: 'http://127.0.0.1:4789',
    session: { sessionId: 'session-1', credential: 'desktop-credential' } as never,
    workspaceId: WORKSPACE,
    pairing,
    identity,
    statePath: join(directory, name, 'keyring.json'),
    now: () => new Date(ISSUED),
    fetchImpl: cloud.fetchImpl,
  })
  const genesis = input('genesis', genesisIdentity, pairingOf(GENESIS_REF))
  // The genesis device keeps the version 1 keyring it signed.
  const { mkdirSync } = await import('node:fs')
  mkdirSync(join(directory, 'genesis'), { recursive: true })
  writeFileSync(genesis.statePath, `${JSON.stringify(r3)}\n`)
  return {
    directory,
    cloud,
    genesisKey,
    laptopKey,
    phone,
    r3,
    genesis,
    laptop: input('laptop', laptopIdentity, pairingOf(LAPTOP_REF)),
    newMachine: (head?: PiDevicePairing['relay']['keyringHead']) =>
      input(`new-${Math.random()}`, newIdentity, pairingOf(NEW_REF, head)),
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  }
}

type World = Awaited<ReturnType<typeof world>>

/** The genesis device's person picks the laptop as a manager: a version 2 keyring. */
async function twoManagers(w: World) {
  expect(await chooseRelayManagers({ ...w.genesis, deviceIds: [LAPTOP_REF] })).toEqual({
    changed: true,
  })
  const keyring = w.cloud.stored()!
  expect(keyring.keyringVersion).toBe(2)
  return keyring as ManagedSenderKeyring
}

/** A version 2 revision on top of `previous`, signed by `signer`, with `change` applied. */
async function nextRevision(
  previous: ManagedSenderKeyring,
  signer: RelaySigningKeyPair,
  change: Partial<ManagedSenderKeyring> = {}
): Promise<ManagedSenderKeyring> {
  const { signature: _signature, ...body } = previous
  return (await signAuthorizedSenderKeyring(
    {
      ...body,
      revision: previous.revision + 1,
      signerKeyId: signer.keyId,
      previousKeyringDigest: await keyringDigest(previous),
      ...change,
    } as never,
    signer
  )) as ManagedSenderKeyring
}

const storedRevision = (input: KeyringInput) =>
  (JSON.parse(readFileSync(input.statePath, 'utf8')) as AuthorizedSenderKeyring).revision
const headRevision = (input: KeyringInput) =>
  (JSON.parse(readFileSync(keyringHeadPath(input.statePath), 'utf8')) as { revision: number })
    .revision

describe('manager devices: no silent promotion, and the switch waits for every machine', () => {
  test("publishing never makes the owner's other machines managers; the genesis asks once", async () => {
    const w = await world()
    try {
      expect(await publishManagedRelayKeyring(w.genesis)).toBe('published')
      expect(w.cloud.stored()!.keyringVersion).toBe(1)
      expect(keyringManagers(w.cloud.stored()!).map((manager) => manager.deviceId)).toEqual([
        GENESIS_REF,
      ])
      // Only the genesis device asks, and only its person's choice makes a manager.
      expect(await relayManagerChoice(w.laptop)).toBeNull()
      expect(await relayManagerChoice(w.genesis)).toEqual({
        candidates: [{ deviceId: LAPTOP_REF, approvedAt: ISSUED }],
        outdated: [],
      })
      // Keeping one manager is an answer too: it is not asked again.
      expect(await chooseRelayManagers({ ...w.genesis, deviceIds: [] })).toEqual({
        changed: false,
      })
      expect(await relayManagerChoice(w.genesis)).toBeNull()
      expect(w.cloud.stored()!.keyringVersion).toBe(1)
    } finally {
      w.cleanup()
    }
  })

  test('a machine too old for a version 2 keyring holds the switch, and is listed', async () => {
    const w = await world({ [LAPTOP_REF]: '0.144.1' })
    try {
      expect(await relayManagerChoice(w.genesis)).toMatchObject({
        outdated: [{ deviceId: LAPTOP_REF, softwareVersion: '0.144.1' }],
      })
      expect(await chooseRelayManagers({ ...w.genesis, deviceIds: [LAPTOP_REF] })).toBe('outdated')
      expect(
        await setRelayDeviceManager({ ...w.genesis, deviceId: LAPTOP_REF, manage: true })
      ).toBe('outdated')
      expect(w.cloud.stored()!.keyringVersion).toBe(1)
      // Once it updates, the same choice is made.
      w.cloud.versions[LAPTOP_REF] = '0.146.0'
      await twoManagers(w)
    } finally {
      w.cleanup()
    }
  })
})

describe('manager devices: attacks on the keyring', () => {
  test('a made-up 409 never rolls a manager back, and a pending revision is never kept', async () => {
    const w = await world()
    try {
      const r4 = await twoManagers(w)
      expect(storedRevision(w.genesis)).toBe(4)
      // Adea answers the revocation with 409 and hands back the older version 1 keyring.
      w.cloud.conflict = true
      w.cloud.serve = () => w.r3
      expect(await revokeRelaySessionKey({ ...w.genesis, senderKeyId: w.phone.senderKeyId })).toBe(
        'refused'
      )
      expect(storedRevision(w.genesis)).toBe(4)
      expect(headRevision(w.genesis)).toBe(4)
      expect((await verifiedRelayKeyring(w.genesis)).revision).toBe(4)
      // Adea then takes it, and the revocation lands at revision 5, never a branch of a lost one.
      w.cloud.serve = undefined
      expect(
        await revokeRelaySessionKey({ ...w.genesis, senderKeyId: w.phone.senderKeyId })
      ).toEqual({ revoked: 1 })
      const r5 = w.cloud.stored() as ManagedSenderKeyring
      expect(r5.revision).toBe(5)
      expect(r5.previousKeyringDigest).toBe(await keyringDigest(r4))
      expect(r5.entries.find((entry) => entry.senderKeyId === w.phone.senderKeyId)).toMatchObject({
        revokedInRevision: 5,
      })
    } finally {
      w.cleanup()
    }
  })

  test('a revoked key is never listed again, and two keyrings at one revision are refused', async () => {
    const w = await world()
    try {
      await twoManagers(w)
      await revokeRelaySessionKey({ ...w.genesis, senderKeyId: w.phone.senderKeyId })
      const r5 = w.cloud.stored() as ManagedSenderKeyring
      // The laptop, a manager, lists the phone again as live at revision 6.
      const relisted = await nextRevision(r5, w.laptopKey, {
        entries: r5.entries.map((entry) =>
          entry.senderKeyId === w.phone.senderKeyId
            ? (({ revokedAt: _at, revokedInRevision: _in, ...live }) => live)(entry)
            : entry
        ),
      })
      w.cloud.serve = () => relisted
      expect((await verifiedRelayKeyring(w.genesis)).revision).toBe(5)
      expect(
        (await managedKeyring(w.genesis)) as { keyring: AuthorizedSenderKeyring }
      ).toMatchObject({ keyring: { revision: 5 } })
      // A different revision 5 (Adea equivocating) is refused too.
      const { signature: _signature, ...body } = r5
      const other = await signAuthorizedSenderKeyring(
        { ...body, issuedAt: '2026-12-02T11:00:00.000Z', signerKeyId: w.laptopKey.keyId } as never,
        w.laptopKey
      )
      w.cloud.serve = () => other
      expect((await verifiedRelayKeyring(w.genesis)).revision).toBe(5)
      expect(JSON.parse(readFileSync(w.genesis.statePath, 'utf8'))).toEqual(r5)
    } finally {
      w.cleanup()
    }
  })

  test('a genesis removed from the managers cannot fork, even after a lost keyring or on a new machine', async () => {
    const w = await world()
    try {
      await twoManagers(w)
      // The laptop stops the genesis device managing (revision 5).
      expect(
        await setRelayDeviceManager({ ...w.laptop, deviceId: GENESIS_REF, manage: false })
      ).toEqual({ changed: true })
      const r5 = w.cloud.stored() as ManagedSenderKeyring
      expect(keyringManagers(r5).map((manager) => manager.deviceId)).toEqual([LAPTOP_REF])
      expect(headRevision(w.laptop)).toBe(5)
      // The genesis key signs a branch from revision 4, where it still managed, and a version 1.
      const r4 = (await import('node:fs')).readFileSync(w.genesis.statePath, 'utf8')
      const base = JSON.parse(r4) as ManagedSenderKeyring
      const branchCertificate = await certifyKeyringManagers({
        keyring: base,
        revision: 6,
        managers: [keyringManagers(base)[0]!],
        signer: w.genesisKey,
      })
      const fork = await nextRevision(base, w.genesisKey, {
        revision: 6,
        managerChain: appendManagerCertificate(base.managerChain, branchCertificate),
      })
      const v1 = await signAuthorizedSenderKeyring(
        { ...(({ signature: _s, ...body }) => body)(w.r3), revision: 7 },
        w.genesisKey
      )
      // The laptop's keyring file and its last-good copy are lost; its head remains.
      rmSync(w.laptop.statePath)
      rmSync(`${w.laptop.statePath}.bak`)
      for (const forged of [fork, v1]) {
        w.cloud.serve = () => forged
        await expect(verifiedRelayKeyring(w.laptop)).rejects.toThrow()
      }
      w.cloud.serve = () => r5
      expect((await verifiedRelayKeyring(w.laptop)).revision).toBe(5)
      // A machine paired now is handed the head of revision 5 and refuses the fork as well.
      const head = await keyringHead(r5)
      for (const forged of [fork, v1]) {
        w.cloud.serve = () => forged
        await expect(verifiedRelayKeyring(w.newMachine(head))).rejects.toThrow()
      }
      // Without a head (TOFU: a brand-new machine trusts the genesis key alone) the fork verifies:
      // this is the limitation the head closes, and why revoking the genesis machine warns.
      w.cloud.serve = () => fork
      expect((await verifiedRelayKeyring(w.newMachine())).revision).toBe(6)
    } finally {
      w.cleanup()
    }
  })

  test('a revision more than the step ahead is refused', async () => {
    const w = await world()
    try {
      const r4 = await twoManagers(w)
      const jump = await nextRevision(r4, w.laptopKey, {
        revision: r4.revision + MAX_KEYRING_REVISION_STEP + 1,
      })
      w.cloud.serve = () => jump
      expect((await verifiedRelayKeyring(w.genesis)).revision).toBe(4)
      const step = await nextRevision(r4, w.laptopKey, {
        revision: r4.revision + MAX_KEYRING_REVISION_STEP,
      })
      w.cloud.serve = () => step
      expect((await verifiedRelayKeyring(w.genesis)).revision).toBe(
        r4.revision + MAX_KEYRING_REVISION_STEP
      )
    } finally {
      w.cleanup()
    }
  })

  // Real work, not waiting: 70 manager changes, each signing a revision and verifying the manager
  // chain back to the genesis key, a chain that grows to the 64-certificate cap (a change costs
  // about 6 ms at the start and 30 ms at the cap). That is about 1.5 s on an idle machine and 3 to
  // 5 s on a loaded one, so the suite's 5 s default timed it out; nothing in it waits on a clock.
  test('the manager chain never locks at the certificate cap: it compacts, and heads follow it', async () => {
    const w = await world({ [NEW_REF]: '0.146.0' })
    try {
      await twoManagers(w)
      for (let change = 0; change < 70; change += 1) {
        expect(
          await setRelayDeviceManager({
            ...w.genesis,
            deviceId: LAPTOP_REF,
            manage: change % 2 === 1,
          })
        ).toEqual({ changed: true })
        // The laptop reads along now and then, and keeps up.
        if (change % 10 === 9) await verifiedRelayKeyring(w.laptop)
      }
      const last = w.cloud.stored() as ManagedSenderKeyring
      expect(last.managerChain).toHaveLength(MAX_KEYRING_MANAGER_CERTIFICATES)
      expect(last.managerChain[0]!.index).toBeGreaterThan(0)
      expect((await verifiedRelayKeyring(w.laptop)).revision).toBe(last.revision)
      expect((await verifiedRelayKeyring(w.genesis)).revision).toBe(last.revision)
      // A machine paired now follows from the head it is handed; the genesis key alone no longer
      // reaches a compacted chain.
      expect((await verifiedRelayKeyring(w.newMachine(await keyringHead(last)))).revision).toBe(
        last.revision
      )
      await expect(verifiedRelayKeyring(w.newMachine())).rejects.toThrow()
    } finally {
      w.cleanup()
    }
  }, 30_000)

  test('a genesis device that accepted a keyring never starts a new one', async () => {
    const w = await world()
    try {
      await twoManagers(w)
      rmSync(w.genesis.statePath)
      rmSync(`${w.genesis.statePath}.bak`)
      w.cloud.offline = true
      expect(await managedKeyring(w.genesis)).toBe('refused')
      expect(existsSync(w.genesis.statePath)).toBe(false)
      w.cloud.offline = false
      expect(await managedKeyring(w.genesis)).toMatchObject({ keyring: { revision: 4 } })
    } finally {
      w.cleanup()
    }
  })
})

describe("the shell's minute loops share one keyring read (adea#292, Workers Free)", () => {
  test('reads that ask to share are one request to Adea until a publication', async () => {
    const w = await world()
    try {
      let reads = 0
      const counted = (async (url: string, init: RequestInit = {}) => {
        if (new URL(url).pathname.endsWith('/relay/keyring') && init.method !== 'PUT') reads += 1
        return w.cloud.fetchImpl(url, init)
      }) as typeof fetch
      const shared: KeyringInput = { ...w.genesis, fetchImpl: counted, shareKeyringReads: true }
      // keepWraps and revokeDepartures run on timers started together.
      const [kept, managed] = await Promise.all([
        verifiedRelayKeyring(shared),
        managedKeyring(shared),
      ])
      expect(kept.revision).toBe(3)
      expect(typeof managed).toBe('object')
      expect(reads).toBe(1)
      await verifiedRelayKeyring(shared)
      expect(reads).toBe(1)
      // This device publishes: the next read asks Adea for the keyring as it is now.
      await twoManagers({ ...w, genesis: shared })
      const before = reads
      expect((await verifiedRelayKeyring(shared)).revision).toBe(4)
      expect(reads).toBe(before + 1)
      // A caller that does not ask to share always reads.
      const plain: KeyringInput = { ...w.genesis, fetchImpl: counted }
      await verifiedRelayKeyring(plain)
      await verifiedRelayKeyring(plain)
      expect(reads).toBe(before + 3)
    } finally {
      w.cleanup()
    }
  })

  test("the shared read brings this machine's content key wraps, until a publication", async () => {
    const w = await world()
    try {
      const contentKeyRecipient = `dpk_${'a'.repeat(32)}`
      const asked: string[] = []
      let serves = true
      const fetchImpl = (async (url: string, init: RequestInit = {}) => {
        const { pathname, searchParams } = new URL(url)
        const response = await w.cloud.fetchImpl(url, init)
        if (!pathname.endsWith('/relay/keyring') || init.method === 'PUT') return response
        asked.push(searchParams.get('recipient') ?? 'plain')
        const body = (await response.json()) as object
        return Response.json(serves ? { ...body, wraps: [{ ckv: 1 }] } : body)
      }) as typeof fetch
      const loop: KeyringInput = {
        ...w.genesis,
        fetchImpl,
        shareKeyringReads: true,
        contentKeyRecipient,
      }
      expect(await sharedContentKeyWraps(loop)).toBeUndefined()
      await verifiedRelayKeyring(loop)
      expect(await sharedContentKeyWraps(loop)).toEqual([{ ckv: 1 }])
      expect(asked).toEqual([contentKeyRecipient])
      // A publication by another part of this machine, which shares nothing, forgets the read too.
      await twoManagers({ ...w, genesis: { ...w.genesis, fetchImpl } })
      expect(await sharedContentKeyWraps(loop)).toBeUndefined()
      // An older server sends none: the caller asks the content key route.
      serves = false
      expect((await verifiedRelayKeyring(loop)).revision).toBe(4)
      expect(await sharedContentKeyWraps(loop)).toBeUndefined()
    } finally {
      w.cleanup()
    }
  })

  test('a failed read is not shared', async () => {
    const w = await world()
    try {
      let reads = 0
      const counted = (async (url: string, init: RequestInit = {}) => {
        if (new URL(url).pathname.endsWith('/relay/keyring')) reads += 1
        return w.cloud.fetchImpl(url, init)
      }) as typeof fetch
      const shared: KeyringInput = { ...w.genesis, fetchImpl: counted, shareKeyringReads: true }
      w.cloud.offline = true
      await verifiedRelayKeyring(shared).catch(() => undefined)
      w.cloud.offline = false
      expect((await verifiedRelayKeyring(shared)).revision).toBe(3)
      expect(reads).toBe(2)
    } finally {
      w.cleanup()
    }
  })
})
