import { describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  contentKeyWrapSigners,
  unwrapContentKeyBytes,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyPairFromSeed,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import { derivePiDeviceIdentity } from '../../desktop/shell/src/pi-device/identity'
import { publishContentKeyWraps } from '../../desktop/shell/src/pi-device/relay-content-keys'
import {
  CONTENT_WORKSPACE,
  contentKeyRelay,
  keyHolder,
  managedKeyring,
  primaryKeyring,
  signedWrap,
  type KeyHolder,
} from './helpers/content-key-relay'

const DESKTOP = 'rnr_01JABCDEF0123456789ABCDEFH'
const LAPTOP = 'rnr_01JABCDEF0123456789ABCDEFJ'
const WRAPS = 'content-key-wraps'
const revoked = (holder: KeyHolder) => ({ ...holder.entry, revokedAt: '2026-11-01T00:00:00.000Z' })

/** Well formed, and naming the manager, but signed by nobody: all an owner's sign-in can make. */
const forge = <W extends { signature: string }>(wrap: W, changes: Partial<W> = {}) => ({
  ...wrap,
  ...changes,
  signature: 'A'.repeat(86),
})

type Relay = ReturnType<typeof contentKeyRelay>

/** The desktop's own publisher, talking to the relay object as it does through Adea's route. */
async function desktopPublisher(relay: Relay) {
  const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
  const desktop = await keyHolder(DESKTOP, {
    signing: await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed),
    encryption: await relayEncryptionKeyPairFromPrivateKey(
      identity.relaySecrets.encryptionPrivateKey
    ),
  })
  const directory = mkdtempSync(join(tmpdir(), 'wrap-check-'))
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const { pathname, searchParams } = new URL(url)
    if (init.method === 'GET')
      return Response.json({ wraps: await relay.read(pathname.split('/').at(-1)!) })
    const { wraps } = JSON.parse(String(init.body)) as { wraps: unknown[] }
    const creates = searchParams.get('creates')
    const status = await relay.publish(wraps, creates === null ? undefined : Number(creates))
    return status === 412
      ? Response.json({ code: 'RELAY_CONTENT_KEY_VERSION_TAKEN' }, { status: 409 })
      : new Response(null, { status })
  }) as unknown as typeof fetch
  return {
    desktop,
    publish: (keyring: AuthorizedSenderKeyring) =>
      publishContentKeyWraps({
        cloudOrigin: 'https://octy.ink',
        workspaceId: 'workspace',
        headers: {},
        identity,
        keyring,
        signer: desktop.signing,
        pinned: {
          primaryDeviceId: DESKTOP,
          keyId: desktop.signing.keyId,
          publicKey: desktop.signing.publicKey,
        },
        statePath: join(directory, 'state.json'),
        now: () => new Date('2026-11-01T00:00:00.000Z'),
        fetchImpl,
      }),
    [Symbol.dispose]: () => rmSync(directory, { force: true, recursive: true }),
  }
}

/** The versions a member can open from what the relay hands it. */
async function opened(relay: Relay, keyring: AuthorizedSenderKeyring, holder: KeyHolder) {
  const versions: number[] = []
  for (const wrap of await relay.read(holder.signing.keyId))
    try {
      const { ckv } = await unwrapContentKeyBytes({
        wrap,
        signers: contentKeyWrapSigners(keyring),
        workspaceId: CONTENT_WORKSPACE,
        recipientKeyId: holder.signing.keyId,
        encryptionPrivateKey: holder.encryption.privateKey,
      })
      versions.push(ckv)
    } catch {
      // Not a manager's wrap: the member skips it.
    }
  return versions
}

describe('a sign-in without a manager key', () => {
  test("cannot replace a member's key or take the next version number", async () => {
    const relay = contentKeyRelay()
    using publisher = await desktopPublisher(relay)
    const { desktop } = publisher
    const browser = await keyHolder()
    const phone = await keyHolder()
    const first = await primaryKeyring(desktop, 1, [browser.entry, phone.entry])
    await relay.keep(first)
    expect(await publisher.publish(first)).toBe('published')
    const real = await relay.read(browser.signing.keyId)

    const [wrap] = real as unknown as Awaited<ReturnType<typeof signedWrap>>[]
    expect(await relay.publish([forge(wrap!)])).toBe(403)
    expect(await relay.publish([forge(wrap!, { ckv: 2 })], 2)).toBe(403)
    expect(await relay.publish([forge(wrap!, { ckv: 2 })])).toBe(403)
    expect(await relay.read(browser.signing.keyId)).toEqual(real)

    // The rotation after a revocation still works, and the revoked phone gets no new key.
    const second = await primaryKeyring(desktop, 2, [browser.entry, revoked(phone)])
    await relay.keep(second)
    expect(await publisher.publish(second)).toBe('published')
    expect(await opened(relay, second, browser)).toEqual([2, 1])
    expect(await opened(relay, second, phone)).toEqual([1])
  })

  test('no longer blocks a rotation with wraps the relay stored before it checked them', async () => {
    const relay = contentKeyRelay()
    using publisher = await desktopPublisher(relay)
    const { desktop } = publisher
    const browser = await keyHolder()
    const phone = await keyHolder()
    const first = await primaryKeyring(desktop, 1, [browser.entry, phone.entry])
    await relay.keep(first)
    await publisher.publish(first)
    const kept = relay.stored.get(WRAPS) as Record<string, Awaited<ReturnType<typeof signedWrap>>[]>
    // Eight newer versions fill the browser's places, one takes the desktop's next number.
    const [own] = kept[browser.signing.keyId]!
    kept[browser.signing.keyId] = [
      ...Array.from({ length: 7 }, (_, index) => forge(own!, { ckv: 1_007 - index })),
      own!,
    ]
    kept[desktop.signing.keyId]!.unshift(forge(kept[desktop.signing.keyId]![0]!, { ckv: 2 }))

    const second = await primaryKeyring(desktop, 2, [browser.entry, revoked(phone)])
    await relay.keep(second)
    // Until then everything stored is still handed out, and the real version still opens.
    expect(await opened(relay, second, browser)).toEqual([1])
    expect(await publisher.publish(second)).toBe('published')
    expect((await relay.read(browser.signing.keyId)).map(({ ckv }) => ckv)).toEqual([2, 1])
    expect(await opened(relay, second, browser)).toEqual([2, 1])
  })
})

/** A desktop and a laptop that manage the keyring, a machine that does not, and a browser. */
async function managed() {
  const relay = contentKeyRelay()
  const desktop = await keyHolder(DESKTOP)
  const laptop = await keyHolder(LAPTOP)
  const machine = await keyHolder('rnr_01JABCDEF0123456789ABCDEFK')
  const browser = await keyHolder()
  const entries = [desktop.entry, laptop.entry, machine.entry, browser.entry]
  const first = await primaryKeyring(desktop, 1, entries.slice(1))
  const keyring = await managedKeyring(first, desktop, [desktop, laptop], entries)
  await relay.keep(keyring)
  return { relay, desktop, laptop, machine, browser, entries, first, keyring }
}

describe('what the relay keeps', () => {
  test('every manager may publish, and only for a live member at its own encryption key', async () => {
    const { relay, desktop, laptop, machine, browser, entries, keyring } = await managed()
    const good = await signedWrap(keyring, laptop, browser, 1)
    const resealed = await keyHolder(undefined, { signing: browser.signing })
    const stranger = await keyHolder()
    const without = async (holder: KeyHolder, entry?: typeof holder.entry) => ({
      ...keyring,
      entries: [
        ...entries.filter(({ senderKeyId }) => senderKeyId !== holder.signing.keyId),
        ...(entry ? [entry] : []),
      ],
    })
    // Signed for real each time, against a keyring the relay does not have.
    const machineManages = await managedKeyring(keyring, desktop, [desktop, machine], entries)
    const refused = {
      'signed by a machine that does not manage': await signedWrap(
        machineManages,
        machine,
        browser,
        1
      ),
      'for a key the keyring does not list': await signedWrap(
        await without(stranger, stranger.entry),
        desktop,
        stranger,
        1
      ),
      'to another encryption key': await signedWrap(
        await without(browser, resealed.entry),
        desktop,
        resealed,
        1
      ),
      'at a changed version': { ...good, ckv: 2 },
      'for another member': { ...good, recipientKeyId: machine.signing.keyId },
    }
    for (const [reason, wrap] of Object.entries(refused)) {
      // One bad wrap refuses the publication whole, so a manager never counts it as delivered.
      expect({ reason, status: await relay.publish([good, wrap], 2) }).toEqual({
        reason,
        status: 403,
      })
    }
    expect(relay.stored.has(WRAPS)).toBe(false)
    expect(await relay.publish([good], 1)).toBe(204)

    // Without a keyring there is nothing to check a wrap against.
    expect(await contentKeyRelay().publish([good], 1)).toBe(403)
    // Once the browser is revoked it is given nothing more.
    const next = await managedKeyring(
      keyring,
      desktop,
      [desktop, laptop],
      [desktop.entry, laptop.entry, machine.entry, revoked(browser)]
    )
    const late = await signedWrap(keyring, desktop, browser, 1)
    await relay.keep(next)
    expect(await relay.publish([late])).toBe(403)
  })

  test("a removed manager's versions stay taken and readable, and it publishes no more", async () => {
    for (const [removed, changes] of [
      ['desktop', 1],
      ['laptop', 1],
      // So many changes that the keyring no longer carries the one that made the laptop a manager.
      ['laptop', 70],
    ] as const) {
      const world = await managed()
      const { relay, browser, entries, keyring } = world
      const [gone, stays] =
        removed === 'desktop' ? [world.desktop, world.laptop] : [world.laptop, world.desktop]
      const wrap = await signedWrap(keyring, gone, browser, 1)
      expect(await relay.publish([wrap], 1)).toBe(204)
      const late = await signedWrap(keyring, gone, browser, 2)
      const left = entries.map((entry) => (entry === gone.entry ? revoked(gone) : entry))
      let next: AuthorizedSenderKeyring = keyring
      for (let change = 0; change < changes; change += 1)
        next = await managedKeyring(next, stays, [stays], left)
      await relay.keep(next)
      expect(await relay.publish([late], 2)).toBe(403)
      // The number names the first key for good: a second key under it would hide old messages.
      expect(await relay.publish([await signedWrap(next, stays, browser, 1)], 1)).toBe(412)
      expect(await relay.read(browser.signing.keyId)).toEqual([wrap])
      expect(await relay.publish([await signedWrap(next, stays, browser, 2)], 2)).toBe(204)
    }
  })

  test("a first machine that hands the keyring over keeps its versions' numbers too", async () => {
    const { desktop, laptop, browser, entries, first } = await managed()
    const relay = contentKeyRelay()
    await relay.keep(first)
    expect(await relay.publish([await signedWrap(first, desktop, browser, 1)])).toBe(204)
    const next = await managedKeyring(first, desktop, [laptop], entries)
    await relay.keep(next)
    expect(await relay.publish([await signedWrap(next, laptop, browser, 1)], 1)).toBe(412)
    expect(await relay.publish([await signedWrap(next, laptop, browser, 2)], 2)).toBe(204)
  })

  test('an older desktop still starts a version without naming it under a version 1 keyring', async () => {
    const { relay: _, desktop, browser } = await managed()
    const relay = contentKeyRelay()
    const keyring = await primaryKeyring(desktop, 1, [browser.entry])
    await relay.keep(keyring)
    for (const ckv of [1, 2])
      expect(await relay.publish([await signedWrap(keyring, desktop, browser, ckv)])).toBe(204)
    expect((await relay.read(browser.signing.keyId)).map(({ ckv }) => ckv)).toEqual([2, 1])
  })

  test('two managers that start one version at once: one is kept, one is told it is taken', async () => {
    const { relay, desktop, laptop, browser, keyring } = await managed()
    const wraps = await Promise.all(
      [desktop, laptop].map((signer) => signedWrap(keyring, signer, browser, 1))
    )
    const answers = await Promise.all(wraps.map((wrap) => relay.publish([wrap], 1)))
    expect(answers).toEqual([204, 412])
    expect(await relay.read(browser.signing.keyId)).toEqual([wraps[0]!])
  })

  test('checks each new wrap once, none that is kept already, and stops at the first bad one', async () => {
    const { relay, desktop, keyring, entries } = await managed()
    // As much as one publication carries: 32 members, 8 versions each.
    const members = await Promise.all(Array.from({ length: 32 }, () => keyHolder()))
    const full = await managedKeyring(
      keyring,
      desktop,
      [desktop],
      [...entries, ...members.map(({ entry }) => entry)]
    )
    await relay.keep(full)
    const wraps = (
      await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          Promise.all(members.map((member) => signedWrap(full, desktop, member, index + 1)))
        )
      )
    ).flat()
    const verify = spyOn(crypto.subtle, 'verify')
    const checks = async (sent: readonly unknown[], creates?: number) => {
      verify.mockClear()
      return [await relay.publish(sent, creates), verify.mock.calls.length]
    }
    try {
      expect(
        await checks(
          wraps.map((wrap) => forge(wrap)),
          8
        )
      ).toEqual([403, 1])
      expect(await checks(wraps, 8)).toEqual([204, 256])
      // One check finds the newest version a manager made; the wraps themselves need none.
      expect(await checks(wraps)).toEqual([204, 1])
      expect(await checks([...wraps, wraps[0]!])).toEqual([400, 0])
    } finally {
      verify.mockRestore()
    }
  })
})
