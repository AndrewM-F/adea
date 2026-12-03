import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  importContentKey,
  openContent,
  sealContent,
  unwrapContentKey,
  wrapContentKey,
  type ContentKeyWrap,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  certifyKeyringManagers,
  generateRelayEncryptionKeyPair,
  keyringDigest,
  generateRelaySigningKeyPair,
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyPairFromSeed,
  signAuthorizedSenderKeyring,
  type AuthorizedSenderKey,
  type AuthorizedSenderKeyring,
  type KeyringManagerCertificate,
  type RelaySigningKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import { derivePiDeviceIdentity, type PiDeviceIdentity } from '../shell/src/pi-device/identity'
import {
  CONTENT_KEY_ROTATION_MS,
  derivedContentKey,
  derivedContentKeyVersions,
  publishContentKeyWraps,
} from '../shell/src/pi-device/relay-content-keys'

const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const NODE_REF = 'rnr_01JABCDEF0123456789ABCDEFH'
const LAPTOP_REF = 'rnr_01JABCDEF0123456789ABCDEFJ'
const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
const laptopIdentity = derivePiDeviceIdentity(Buffer.alloc(32, 8))
const start = Date.parse('2026-10-31T00:00:00.000Z')
const minutes = (count: number) => start + count * 60_000

async function world() {
  const primary = await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
  const laptop = await relaySigningKeyPairFromSeed(
    'device',
    laptopIdentity.relaySecrets.signingSeed
  )
  const browser = await generateRelaySigningKeyPair('session')
  const browserKey = await generateRelayEncryptionKeyPair()
  const phone = await generateRelaySigningKeyPair('session')
  const phoneKey = await generateRelayEncryptionKeyPair()
  const session = (
    signing: typeof browser,
    encryption: typeof browserKey,
    extra: Partial<AuthorizedSenderKey> = {}
  ): AuthorizedSenderKey => ({
    senderKeyId: signing.keyId,
    kind: 'session',
    principalId: 'user:user-1',
    signingPublicKey: signing.publicKey,
    encryptionKeyId: encryption.keyId,
    encryptionPublicKey: encryption.publicKey,
    approvedAt: '2026-10-31T00:00:00.000Z',
    ...extra,
  })
  const device = async (
    signing: RelaySigningKeyPair,
    owner: PiDeviceIdentity,
    deviceId: string
  ): Promise<AuthorizedSenderKey> => {
    const encryption = await relayEncryptionKeyPairFromPrivateKey(
      owner.relaySecrets.encryptionPrivateKey
    )
    return {
      senderKeyId: signing.keyId,
      kind: 'device',
      principalId: 'user:user-1',
      deviceId,
      signingPublicKey: signing.publicKey,
      encryptionKeyId: encryption.keyId,
      encryptionPublicKey: encryption.publicKey,
      approvedAt: '2026-10-31T00:00:00.000Z',
    }
  }
  const primaryEntry = await device(primary, identity, NODE_REF)
  const laptopEntry = await device(laptop, laptopIdentity, LAPTOP_REF)
  /** A version 1 keyring the primary signs alone; it is always one of its own recipients. */
  const keyring = (revision: number, entries: AuthorizedSenderKey[]) =>
    signAuthorizedSenderKeyring(
      {
        keyringVersion: 1,
        workspaceId: CP_WORKSPACE,
        revision,
        issuedAt: '2026-10-31T00:00:00.000Z',
        primaryDeviceId: NODE_REF,
        primarySigningKeyId: primary.keyId,
        entries: [primaryEntry, ...entries],
      },
      primary
    )
  const pinned = { primaryDeviceId: NODE_REF, keyId: primary.keyId, publicKey: primary.publicKey }
  return {
    primary,
    laptop,
    browser,
    browserKey,
    phone,
    phoneKey,
    session,
    primaryEntry,
    laptopEntry,
    keyring,
    pinned,
  }
}

/**
 * A fake Adea for content key wraps: it keeps every wrap it accepted, answers each device with the
 * wraps addressed to it, and refuses a second creation of one version (`?creates=`), as the relay
 * does. `status` fails every write with that status instead.
 */
function cloud() {
  const kept: ContentKeyWrap[] = []
  const published: Array<{ wraps: ContentKeyWrap[]; creates: number | null }> = []
  let staleReads = 0
  let staleView: ContentKeyWrap[] = []
  const fetchFor =
    (status?: number) =>
    async (url: string, init: RequestInit): Promise<Response> => {
      const parsed = new URL(url)
      if (init.method === 'GET') {
        const keyId = decodeURIComponent(parsed.pathname.split('/').at(-1)!)
        const view = staleReads > 0 ? (staleReads--, staleView) : kept
        return Response.json({ wraps: view.filter((wrap) => wrap.recipientKeyId === keyId) })
      }
      if (status !== undefined) return new Response(null, { status })
      const body = JSON.parse(String(init.body)) as { wraps: ContentKeyWrap[] }
      const creates = parsed.searchParams.get('creates')
      if (creates !== null && kept.some((wrap) => wrap.ckv === Number(creates)))
        return Response.json({ code: 'RELAY_CONTENT_KEY_VERSION_TAKEN' }, { status: 409 })
      published.push({ wraps: body.wraps, creates: creates === null ? null : Number(creates) })
      kept.push(...body.wraps)
      return new Response(null, { status: 204 })
    }
  return {
    kept,
    published,
    fetchImpl: fetchFor() as unknown as typeof fetch,
    failing: (status: number) => fetchFor(status) as unknown as typeof fetch,
    /** The next `reads` reads see the wraps as they are now, as when another manager races. */
    stale(reads: number) {
      staleView = [...kept]
      staleReads = reads
    },
  }
}

const recipients = (publication: { wraps: ContentKeyWrap[] } | undefined, except: string) =>
  publication!.wraps
    .filter((wrap) => wrap.recipientKeyId !== except)
    .map((wrap) => [wrap.recipientKeyId, wrap.ckv])

describe('manager device content keys', () => {
  test('wraps each version once per recipient, rotates on revocation, and never to a revoked key', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'content-keys-'))
    try {
      const { primary, browser, browserKey, phone, phoneKey, session, keyring, pinned } =
        await world()
      const target = cloud()
      let at = start
      const rotations: unknown[] = []
      const run = async (
        current: AuthorizedSenderKeyring,
        fetchImpl: typeof fetch = target.fetchImpl
      ) =>
        publishContentKeyWraps({
          cloudOrigin: 'https://octy.ink',
          workspaceId: 'workspace',
          headers: {},
          identity,
          keyring: current,
          signer: primary,
          pinned,
          statePath: join(directory, 'state.json'),
          now: () => new Date(at),
          fetchImpl,
          onRotated: (rotation) => {
            rotations.push(rotation)
          },
        })

      expect(await run(await keyring(1, [session(browser, browserKey)]))).toBe('published')
      const [first] = target.published
      // The first version is created once, and the manager wraps it to itself as well.
      expect(first!.creates).toBe(1)
      expect(first!.wraps.map((wrap) => [wrap.recipientKeyId, wrap.ckv])).toEqual([
        [primary.keyId, 1],
        [browser.keyId, 1],
      ])
      // The browser opens what the manager seals, and nothing in the wrap is the key.
      const opened = await unwrapContentKey({
        wrap: first!.wraps[1],
        pinned,
        workspaceId: CP_WORKSPACE,
        recipientKeyId: browser.keyId,
        encryptionPrivateKey: browserKey.privateKey,
      })
      const own = await unwrapContentKey({
        wrap: first!.wraps[0],
        pinned,
        workspaceId: CP_WORKSPACE,
        recipientKeyId: primary.keyId,
        encryptionPrivateKey: identity.relaySecrets.encryptionPrivateKey,
      })
      const binding = { workspaceId: CP_WORKSPACE, messageId: 'message-1', field: 'answer' }
      expect(await openContent(opened, binding, await sealContent(own, binding, 'hello'))).toBe(
        'hello'
      )
      // A new version is random, never one derived from the device's root.
      expect(JSON.stringify(first)).not.toContain(
        Buffer.from(derivedContentKey(identity, CP_WORKSPACE, 1).raw).toString('base64url')
      )

      // Nothing new: nothing is published.
      expect(await run(await keyring(1, [session(browser, browserKey)]))).toBe('unchanged')
      // A newly approved phone receives the current version, opened from the manager's own wrap.
      expect(
        await run(await keyring(2, [session(browser, browserKey), session(phone, phoneKey)]))
      ).toBe('published')
      expect(target.published[1]!.creates).toBeNull()
      expect(recipients(target.published[1], primary.keyId)).toEqual([[phone.keyId, 1]])
      // Revoking the phone starts version 2, which only the browser and the manager receive.
      at = minutes(10)
      expect(
        await run(
          await keyring(3, [
            session(browser, browserKey),
            session(phone, phoneKey, { revokedAt: '2026-10-31T00:05:00.000Z' }),
          ])
        )
      ).toBe('published')
      expect(target.published[2]!.creates).toBe(2)
      expect(recipients(target.published[2], primary.keyId)).toEqual([[browser.keyId, 2]])
      // A refused publication is retried in full, and 30 days later the next version starts.
      at = minutes(10) + CONTENT_KEY_ROTATION_MS
      const latest = await keyring(3, [
        session(browser, browserKey),
        session(phone, phoneKey, { revokedAt: '2026-10-31T00:05:00.000Z' }),
      ])
      expect(await run(latest, target.failing(503))).toBe('refused')
      // A refused publication announces nothing; each kept version is announced once.
      expect(rotations).toEqual([
        { ckv: 1, previousCkv: null, revokedKeyIds: [] },
        { ckv: 2, previousCkv: 1, revokedKeyIds: [phone.keyId] },
      ])
      expect(await run(latest)).toBe('published')
      expect(rotations.at(-1)).toEqual({ ckv: 3, previousCkv: 2, revokedKeyIds: [phone.keyId] })
      expect(recipients(target.published[3], primary.keyId)).toEqual([[browser.keyId, 3]])
      // The phone never received a wrap of a version after its revocation.
      expect(
        target.kept.filter((wrap) => wrap.recipientKeyId === phone.keyId).map((wrap) => wrap.ckv)
      ).toEqual([1])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('the genesis device keeps the versions it derived before managers and wraps them on', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'content-keys-legacy-'))
    try {
      const { primary, browser, browserKey, phone, phoneKey, session, keyring, pinned } =
        await world()
      const statePath = join(directory, 'state.json')
      // The state a release before managers left: two derived versions, wrapped to the browser.
      writeFileSync(
        statePath,
        JSON.stringify({
          ckv: 2,
          rotatedAt: '2026-10-31T00:00:00.000Z',
          revokedKeyIds: [],
          wrapped: { [browser.keyId]: [1, 2] },
        })
      )
      const target = cloud()
      expect(
        await publishContentKeyWraps({
          cloudOrigin: 'https://octy.ink',
          workspaceId: 'workspace',
          headers: {},
          identity,
          keyring: await keyring(2, [session(browser, browserKey), session(phone, phoneKey)]),
          signer: primary,
          pinned,
          statePath,
          now: () => new Date(minutes(1)),
          fetchImpl: target.fetchImpl,
        })
      ).toBe('published')
      // No new version: the derived ones go on to the phone and to the genesis device itself.
      expect(target.published).toHaveLength(1)
      expect(target.published[0]!.creates).toBeNull()
      expect(recipients(target.published[0], primary.keyId)).toEqual([
        [phone.keyId, 1],
        [phone.keyId, 2],
      ])
      const phoneWrap = target.published[0]!.wraps.find(
        (wrap) => wrap.recipientKeyId === phone.keyId && wrap.ckv === 2
      )
      const opened = await unwrapContentKey({
        wrap: phoneWrap,
        pinned,
        workspaceId: CP_WORKSPACE,
        recipientKeyId: phone.keyId,
        encryptionPrivateKey: phoneKey.privateKey,
      })
      const derived = await unwrapContentKey({
        wrap: await wrapContentKey({
          contentKey: { ckv: 2, raw: derivedContentKey(identity, CP_WORKSPACE, 2).raw },
          keyring: await keyring(2, [session(browser, browserKey), session(phone, phoneKey)]),
          recipientKeyId: phone.keyId,
          signer: primary,
          now: new Date(start),
        }),
        pinned,
        workspaceId: CP_WORKSPACE,
        recipientKeyId: phone.keyId,
        encryptionPrivateKey: phoneKey.privateKey,
      })
      const binding = { workspaceId: CP_WORKSPACE, messageId: 'message-1', field: 'answer' }
      expect(await openContent(opened, binding, await sealContent(derived, binding, 'old'))).toBe(
        'old'
      )
      // The state now says how far the derived versions go, so they are never derived past it.
      expect(derivedContentKeyVersions(statePath)).toBe(2)
      expect(JSON.parse(readFileSync(statePath, 'utf8')).derivedThrough).toBe(2)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('content keys with more than one manager', () => {
  async function managed() {
    const parts = await world()
    const v1 = await parts.keyring(3, [parts.laptopEntry])
    const certificate = await certifyKeyringManagers({
      keyring: v1,
      revision: 4,
      managers: [
        {
          deviceId: NODE_REF,
          signingKeyId: parts.primary.keyId,
          signingPublicKey: parts.primary.publicKey,
        },
        {
          deviceId: LAPTOP_REF,
          signingKeyId: parts.laptop.keyId,
          signingPublicKey: parts.laptop.publicKey,
        },
      ],
      signer: parts.primary,
    })
    const managedKeyring = async (
      revision: number,
      signer: RelaySigningKeyPair,
      entries: AuthorizedSenderKey[]
    ) =>
      signAuthorizedSenderKeyring(
        {
          keyringVersion: 2,
          workspaceId: CP_WORKSPACE,
          revision,
          issuedAt: '2026-10-31T00:00:00.000Z',
          genesisDeviceId: NODE_REF,
          genesisSigningKeyId: parts.primary.keyId,
          signerKeyId: signer.keyId,
          // Chain links are the keyring's to check; these tests read only entries and signers.
          previousKeyringDigest: await keyringDigest(v1),
          managerChain: [certificate],
          entries: [parts.primaryEntry, parts.laptopEntry, ...entries],
        },
        signer
      )
    return { ...parts, managedKeyring }
  }

  test('either manager can wrap, a revocation another manager handled is not handled twice, and a lost race adopts the winner', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'content-keys-managers-'))
    try {
      const parts = await managed()
      const { primary, laptop, browser, browserKey, phone, phoneKey, session, pinned } = parts
      const target = cloud()
      let at = start
      const run = (
        who: 'primary' | 'laptop',
        current: AuthorizedSenderKeyring,
        statePath = join(directory, `${who}.json`)
      ) =>
        publishContentKeyWraps({
          cloudOrigin: 'https://octy.ink',
          workspaceId: 'workspace',
          headers: {},
          identity: who === 'primary' ? identity : laptopIdentity,
          keyring: current,
          signer: who === 'primary' ? primary : laptop,
          pinned,
          statePath,
          now: () => new Date(at),
          fetchImpl: target.fetchImpl,
        })
      const openAs = async (wrap: ContentKeyWrap, signers: readonly RelaySigningKeyPair[]) =>
        unwrapContentKey({
          wrap,
          signers: signers.map((signer) => ({ keyId: signer.keyId, publicKey: signer.publicKey })),
          workspaceId: CP_WORKSPACE,
          recipientKeyId: browser.keyId,
          encryptionPrivateKey: browserKey.privateKey,
        })
      const binding = { workspaceId: CP_WORKSPACE, messageId: 'message-1', field: 'answer' }
      const sameKey = async (left: ContentKeyWrap, right: ContentKeyWrap) => {
        const sealed = await sealContent(await openAs(left, [primary, laptop]), binding, 'x')
        return (await openContent(await openAs(right, [primary, laptop]), binding, sealed)) === 'x'
      }

      // The laptop, a manager, starts the first version; the genesis device wraps the same one on.
      const r5 = await parts.managedKeyring(5, laptop, [session(browser, browserKey)])
      expect(await run('laptop', r5)).toBe('published')
      expect(target.published[0]!.creates).toBe(1)
      const r6 = await parts.managedKeyring(6, primary, [
        session(browser, browserKey),
        session(phone, phoneKey),
      ])
      expect(await run('primary', r6)).toBe('published')
      expect(target.published.at(-1)!.creates).toBeNull()
      const phoneWraps = target.kept.filter((wrap) => wrap.recipientKeyId === phone.keyId)
      expect(phoneWraps.map((wrap) => wrap.ckv)).toEqual([1])
      expect(phoneWraps[0]!.primarySigningKeyId).toBe(primary.keyId)

      // The phone is revoked. The genesis device sees it first and starts version 2; the laptop,
      // later, finds version 2 wrapped to it after the revocation and starts nothing.
      at = minutes(10)
      const r7 = await parts.managedKeyring(7, laptop, [
        session(browser, browserKey),
        session(phone, phoneKey, { revokedAt: '2026-10-31T00:05:00.000Z', revokedInRevision: 7 }),
      ])
      expect(await run('primary', r7)).toBe('published')
      expect(target.published.at(-1)!.creates).toBe(2)
      at = minutes(11)
      await run('laptop', r7)
      expect(target.published.filter((entry) => entry.creates === 2)).toHaveLength(1)
      expect(Math.max(...target.kept.map((wrap) => wrap.ckv))).toBe(2)

      // Thirty days on, both rotate at once. The laptop read the wraps before the genesis device's
      // version 3 landed, so its own version 3 is refused and it wraps the winner instead.
      at = start + CONTENT_KEY_ROTATION_MS + minutes(20) - start
      expect(await run('primary', r7)).toBe('published')
      const winner = target.kept.find(
        (wrap) => wrap.ckv === 3 && wrap.recipientKeyId === browser.keyId
      )!
      target.published.length = 0
      target.stale(1)
      at += 60_000
      expect(await run('laptop', r7)).toBe('published')
      expect(target.published.every((entry) => entry.creates === null)).toBe(true)
      const laptopWrap = target.published
        .flatMap((entry) => entry.wraps)
        .find((wrap) => wrap.ckv === 3 && wrap.recipientKeyId === browser.keyId)!
      expect(laptopWrap.primarySigningKeyId).toBe(laptop.keyId)
      expect(await sameKey(winner, laptopWrap)).toBe(true)
      expect(JSON.parse(readFileSync(join(directory, 'laptop.json'), 'utf8')).ckv).toBe(3)
      // The phone never received version 2 or 3 from either manager.
      expect(
        target.kept.filter((wrap) => wrap.recipientKeyId === phone.keyId).map((wrap) => wrap.ckv)
      ).toEqual([1])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('a revocation is judged by keyring revision: a backdated revokedAt still rotates', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'content-keys-backdated-'))
    try {
      const parts = await managed()
      const { primary, laptop, browser, browserKey, phone, phoneKey, session } = parts
      const target = cloud()
      let at = start
      const run = (who: 'primary' | 'laptop', current: AuthorizedSenderKeyring) =>
        publishContentKeyWraps({
          cloudOrigin: 'https://octy.ink',
          workspaceId: 'workspace',
          headers: {},
          identity: who === 'primary' ? identity : laptopIdentity,
          keyring: current,
          signer: who === 'primary' ? primary : laptop,
          pinned: parts.pinned,
          statePath: join(directory, `${who}.json`),
          now: () => new Date(at),
          fetchImpl: target.fetchImpl,
        })
      const r5 = await parts.managedKeyring(5, primary, [
        session(browser, browserKey),
        session(phone, phoneKey),
      ])
      expect(await run('primary', r5)).toBe('published')
      // The laptop revokes the phone at revision 6 and starts version 2, made at revision 6.
      at = minutes(30)
      const r6 = await parts.managedKeyring(6, laptop, [
        session(browser, browserKey),
        session(phone, phoneKey, { revokedAt: '2026-10-31T00:30:00.000Z', revokedInRevision: 6 }),
      ])
      expect(await run('laptop', r6)).toBe('published')
      expect(target.published.at(-1)!.creates).toBe(2)
      const version2 = target.kept.find(
        (wrap) => wrap.ckv === 2 && wrap.recipientKeyId === primary.keyId
      )!
      expect(version2.createdInRevision).toBe(6)
      // Revision 7 revokes the browser with a revocation time backdated before version 2's wraps.
      // By time it would look covered; by revision (7 > 6) it is not, and the genesis device, which
      // never saw version 2 start, starts version 3 rather than hand version 2 on.
      at = minutes(40)
      const r7 = await parts.managedKeyring(7, laptop, [
        session(browser, browserKey, {
          revokedAt: '2026-10-31T00:00:00.000Z',
          revokedInRevision: 7,
        }),
        session(phone, phoneKey, { revokedAt: '2026-10-31T00:30:00.000Z', revokedInRevision: 6 }),
      ])
      expect(await run('primary', r7)).toBe('published')
      expect(target.published.at(-1)!.creates).toBe(3)
      // Version 3 carries its revision on every wrap, the re-wraps of version 2 keep theirs.
      expect(
        target.kept.filter((wrap) => wrap.ckv === 3).every((wrap) => wrap.createdInRevision === 7)
      ).toBe(true)
      expect(
        target.kept.filter((wrap) => wrap.ckv === 2).every((wrap) => wrap.createdInRevision === 6)
      ).toBe(true)
      // Neither revoked key holds version 3.
      expect(
        target.kept.filter(
          (wrap) =>
            wrap.ckv === 3 &&
            (wrap.recipientKeyId === browser.keyId || wrap.recipientKeyId === phone.keyId)
        )
      ).toEqual([])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('a wrap a non-manager signed is never a version a manager wraps on', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'content-keys-forged-'))
    try {
      const parts = await managed()
      const { primary, laptop, browser, browserKey, session, pinned } = parts
      const target = cloud()
      const stranger = await generateRelaySigningKeyPair('device')
      const strangerEntry: AuthorizedSenderKey = {
        ...parts.laptopEntry,
        senderKeyId: stranger.keyId,
        signingPublicKey: stranger.publicKey,
        deviceId: 'rnr_01JABCDEF0123456789ABCDEFK',
      }
      const r5 = await parts.managedKeyring(5, primary, [
        session(browser, browserKey),
        strangerEntry,
      ])
      // A member that does not manage the keyring forges version 9 for the laptop, signed under a
      // keyring of its own making that names it the primary.
      const forgedKeyring = await signAuthorizedSenderKeyring(
        {
          keyringVersion: 1,
          workspaceId: CP_WORKSPACE,
          revision: 5,
          issuedAt: '2026-10-31T00:00:00.000Z',
          primaryDeviceId: strangerEntry.deviceId!,
          primarySigningKeyId: stranger.keyId,
          entries: [strangerEntry, parts.laptopEntry],
        },
        stranger
      )
      target.kept.push(
        await wrapContentKey({
          contentKey: { ckv: 9, raw: new Uint8Array(32).fill(9) },
          keyring: forgedKeyring,
          recipientKeyId: laptop.keyId,
          signer: stranger,
          now: new Date(start),
        })
      )
      const result = await publishContentKeyWraps({
        cloudOrigin: 'https://octy.ink',
        workspaceId: 'workspace',
        headers: {},
        identity: laptopIdentity,
        keyring: r5,
        signer: laptop,
        pinned,
        statePath: join(directory, 'laptop.json'),
        now: () => new Date(start),
        fetchImpl: target.fetchImpl,
      })
      expect(result).toBe('published')
      // It starts version 1 of its own; version 9 never reaches anyone.
      expect(target.published.map((entry) => entry.creates)).toEqual([1])
      expect(
        target.published.flatMap((entry) => entry.wraps).map((wrap) => wrap.ckv)
      ).not.toContain(9)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('content keys from a demoted, unrevoked former manager', () => {
  test("its wrap from after it stopped is never wrapped on, and a current manager's is preferred", async () => {
    const directory = mkdtempSync(join(tmpdir(), 'content-keys-former-'))
    try {
      const parts = await world()
      const { primary, laptop, browser, browserKey, session, pinned } = parts
      const v1 = await parts.keyring(3, [parts.laptopEntry])
      const manager = (key: RelaySigningKeyPair, deviceId: string) => ({
        deviceId,
        signingKeyId: key.keyId,
        signingPublicKey: key.publicKey,
      })
      const c0 = await certifyKeyringManagers({
        keyring: v1,
        revision: 4,
        managers: [manager(primary, NODE_REF), manager(laptop, LAPTOP_REF)],
        signer: primary,
      })
      const entries = [parts.primaryEntry, parts.laptopEntry, session(browser, browserKey)]
      const managedKeyring = async (
        revision: number,
        signer: RelaySigningKeyPair,
        chain: KeyringManagerCertificate[]
      ) =>
        signAuthorizedSenderKeyring(
          {
            keyringVersion: 2,
            workspaceId: CP_WORKSPACE,
            revision,
            issuedAt: '2026-10-31T00:00:00.000Z',
            genesisDeviceId: NODE_REF,
            genesisSigningKeyId: primary.keyId,
            signerKeyId: signer.keyId,
            previousKeyringDigest: await keyringDigest(v1),
            managerChain: chain,
            entries,
          },
          signer
        )
      const r5 = await managedKeyring(5, primary, [c0])
      // Revision 6: the laptop takes the genesis device off the managers, without revoking it.
      const c1 = await certifyKeyringManagers({
        keyring: r5,
        revision: 6,
        managers: [manager(laptop, LAPTOP_REF)],
        signer: laptop,
      })
      const r7 = await managedKeyring(7, laptop, [c0, c1])
      const target = cloud()
      const wrapTo = (
        signer: RelaySigningKeyPair,
        ckv: number,
        fill: number,
        revision: number,
        at: number
      ) =>
        wrapContentKey({
          contentKey: { ckv, raw: new Uint8Array(32).fill(fill) },
          // What the signer can sign at that revision: its own wraps claim any revision it likes.
          keyring: { ...(signer === primary ? r5 : r7), revision } as AuthorizedSenderKeyring,
          recipientKeyId: laptop.keyId,
          signer,
          now: new Date(at),
        })
      target.kept.push(
        // Version 1 from while the genesis device managed, and the laptop's own wrap of it.
        await wrapTo(primary, 1, 1, 5, start),
        await wrapTo(laptop, 1, 2, 7, minutes(1)),
        // Version 9 the genesis device made after it stopped managing.
        await wrapTo(primary, 9, 9, 7, start)
      )
      const result = await publishContentKeyWraps({
        cloudOrigin: 'https://octy.ink',
        workspaceId: 'workspace',
        headers: {},
        identity: laptopIdentity,
        keyring: r7,
        signer: laptop,
        pinned,
        statePath: join(directory, 'laptop.json'),
        now: () => new Date(minutes(2)),
        fetchImpl: target.fetchImpl,
      })
      expect(result).toBe('published')
      const published = target.published.flatMap((entry) => entry.wraps)
      expect(published.map((wrap) => wrap.ckv)).not.toContain(9)
      const toBrowser = published.find(
        (wrap) => wrap.ckv === 1 && wrap.recipientKeyId === browser.keyId
      )!
      const opened = await unwrapContentKey({
        wrap: toBrowser,
        signers: [{ keyId: laptop.keyId, publicKey: laptop.publicKey }],
        workspaceId: CP_WORKSPACE,
        recipientKeyId: browser.keyId,
        encryptionPrivateKey: browserKey.privateKey,
      })
      // The version handed on is the current manager's, though the former one's wrap is older.
      const binding = { workspaceId: CP_WORKSPACE, messageId: 'message-1', field: 'answer' }
      const sealed = await sealContent(opened, binding, 'x')
      const laptopOwn = await importContentKey(1, new Uint8Array(32).fill(2))
      expect(await openContent(laptopOwn, binding, sealed)).toBe('x')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('content key state on disk', () => {
  async function setup() {
    const directory = mkdtempSync(join(tmpdir(), 'content-keys-state-'))
    const statePath = join(directory, 'state.json')
    const parts = await world()
    const target = cloud()
    const run = (current: AuthorizedSenderKeyring, at = minutes(10)) =>
      publishContentKeyWraps({
        cloudOrigin: 'https://octy.ink',
        workspaceId: 'workspace',
        headers: {},
        identity,
        keyring: current,
        signer: parts.primary,
        pinned: parts.pinned,
        statePath,
        now: () => new Date(at),
        fetchImpl: target.fetchImpl,
      })
    const revokedKeyring = () =>
      parts.keyring(3, [
        parts.session(parts.browser, parts.browserKey),
        parts.session(parts.phone, parts.phoneKey, { revokedAt: '2026-10-31T00:05:00.000Z' }),
      ])
    // The normal history: the state exists from the first publication, before any revocation.
    const begin = async () =>
      expect(
        await run(
          await parts.keyring(2, [
            parts.session(parts.browser, parts.browserKey),
            parts.session(parts.phone, parts.phoneKey),
          ]),
          start
        )
      ).toBe('published')
    return { directory, statePath, target, run, revokedKeyring, begin, ...parts }
  }

  test('a lost state file never restarts the versions: they continue from the wraps Adea keeps', async () => {
    const { directory, statePath, target, run, revokedKeyring, begin, phone } = await setup()
    try {
      await begin()
      expect(await run(await revokedKeyring())).toBe('published')
      expect(JSON.parse(readFileSync(statePath, 'utf8')).ckv).toBe(2)
      rmSync(statePath)
      // Version 1 again would be a key the revoked phone holds: the device reads version 2 back
      // from its own wrap, and Adea would refuse a second version 1 anyway.
      await run(await revokedKeyring(), minutes(11))
      expect(JSON.parse(readFileSync(statePath, 'utf8')).ckv).toBe(2)
      expect(target.published.filter((entry) => entry.creates !== null)).toHaveLength(2)
      expect(
        target.kept.filter((wrap) => wrap.recipientKeyId === phone.keyId).map((wrap) => wrap.ckv)
      ).toEqual([1])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('a damaged or torn state file is never trusted', async () => {
    const { directory, statePath, target, run, revokedKeyring, begin, phone } = await setup()
    try {
      await begin()
      expect(await run(await revokedKeyring())).toBe('published')
      const good = readFileSync(statePath, 'utf8')
      for (const damaged of [
        good.slice(0, Math.floor(good.length / 2)),
        '',
        JSON.stringify({ ckv: 4 }),
        JSON.stringify({ ...JSON.parse(good), revokedKeyIds: 'nope' }),
        JSON.stringify({ ...JSON.parse(good), wrapped: { key: [0] } }),
        JSON.stringify({ ...JSON.parse(good), rotatedAt: 'yesterday' }),
      ]) {
        writeFileSync(statePath, damaged)
        await run(await revokedKeyring(), minutes(11))
        expect(JSON.parse(readFileSync(statePath, 'utf8')).ckv).toBe(2)
      }
      expect(target.published.filter((entry) => entry.creates !== null)).toHaveLength(2)
      expect(
        target.kept.filter((wrap) => wrap.recipientKeyId === phone.keyId).map((wrap) => wrap.ckv)
      ).toEqual([1])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('with no wrap yet a missing or damaged state starts at version 1', async () => {
    const { directory, statePath, run, keyring, session, browser, browserKey, primary } =
      await setup()
    try {
      const current = await keyring(2, [session(browser, browserKey)])
      writeFileSync(statePath, '{"ckv":')
      expect(await run(current)).toBe('published')
      expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject({
        ckv: 1,
        revokedKeyIds: [],
        wrapped: { [primary.keyId]: [1], [browser.keyId]: [1] },
      })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('the state is replaced whole: a crash mid-write leaves the previous state readable', async () => {
    const { directory, statePath, run, revokedKeyring, begin } = await setup()
    try {
      await begin()
      expect(await run(await revokedKeyring())).toBe('published')
      const before = readFileSync(statePath, 'utf8')
      // What a crash between the write and the rename leaves: a stray temporary beside the state,
      // which is never read.
      writeFileSync(`${statePath}.0123456789ab.tmp`, before.slice(0, 10))
      expect(await run(await revokedKeyring())).toBe('unchanged')
      expect(readFileSync(statePath, 'utf8')).toBe(before)
      rmSync(`${statePath}.0123456789ab.tmp`)
      // A new state goes in by rename, never by rewriting the file in place, and leaves no
      // temporary of its own.
      rmSync(statePath)
      writeFileSync(statePath, JSON.stringify({ ...JSON.parse(before), revokedKeyIds: [] }))
      const inode = statSync(statePath).ino
      expect(await run(await revokedKeyring())).toBe('published')
      expect(JSON.parse(readFileSync(statePath, 'utf8')).ckv).toBe(3)
      expect(statSync(statePath).ino).not.toBe(inode)
      expect(readdirSync(directory)).toEqual(['state.json'])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
