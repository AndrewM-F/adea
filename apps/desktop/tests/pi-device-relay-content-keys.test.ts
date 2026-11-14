import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  importContentKey,
  openContent,
  sealContent,
  unwrapContentKey,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  generateRelayEncryptionKeyPair,
  generateRelaySigningKeyPair,
  relaySigningKeyPairFromSeed,
  signAuthorizedSenderKeyring,
  type AuthorizedSenderKey,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import {
  CONTENT_KEY_ROTATION_MS,
  primaryContentKey,
  publishContentKeyWraps,
} from '../shell/src/pi-device/relay-content-keys'

const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const NODE_REF = 'rnr_01JABCDEF0123456789ABCDEFH'
const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
const start = Date.parse('2026-10-31T00:00:00.000Z')

async function world() {
  const primary = await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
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
  const keyring = (revision: number, entries: AuthorizedSenderKey[]) =>
    signAuthorizedSenderKeyring(
      {
        keyringVersion: 1,
        workspaceId: CP_WORKSPACE,
        revision,
        issuedAt: '2026-10-31T00:00:00.000Z',
        primaryDeviceId: NODE_REF,
        primarySigningKeyId: primary.keyId,
        entries,
      },
      primary
    )
  const pinned = { primaryDeviceId: NODE_REF, keyId: primary.keyId, publicKey: primary.publicKey }
  return { primary, browser, browserKey, phone, phoneKey, session, keyring, pinned }
}

function cloud(status = 204) {
  const published: Array<{ wraps: Record<string, unknown>[] }> = []
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    published.push(JSON.parse(String(init.body)))
    return new Response(null, { status })
  }) as unknown as typeof fetch
  return { published, fetchImpl }
}

describe('primary device content keys', () => {
  test('wraps each version once per recipient, rotates on revocation, and never to a revoked key', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'content-keys-'))
    try {
      const { primary, browser, browserKey, phone, phoneKey, session, keyring, pinned } =
        await world()
      const target = cloud()
      let at = start
      const rotations: unknown[] = []
      const run = async (
        current: Awaited<ReturnType<typeof keyring>>,
        fetchImpl = target.fetchImpl
      ) =>
        publishContentKeyWraps({
          cloudOrigin: 'https://octy.ink',
          workspaceId: 'workspace',
          headers: {},
          identity,
          keyring: current,
          primary,
          statePath: join(directory, 'state.json'),
          now: () => new Date(at),
          fetchImpl,
          onRotated: (rotation) => {
            rotations.push(rotation)
          },
        })

      expect(await run(await keyring(1, [session(browser, browserKey)]))).toBe('published')
      const [first] = target.published
      expect(first!.wraps.map((wrap) => [wrap.recipientKeyId, wrap.ckv])).toEqual([
        [browser.keyId, 1],
      ])
      // The browser opens what the primary device seals, and nothing in the wrap is the key.
      const opened = await unwrapContentKey({
        wrap: first!.wraps[0],
        pinned,
        workspaceId: CP_WORKSPACE,
        recipientKeyId: browser.keyId,
        encryptionPrivateKey: browserKey.privateKey,
      })
      const own = await importContentKey(1, primaryContentKey(identity, CP_WORKSPACE, 1).raw)
      const binding = { workspaceId: CP_WORKSPACE, messageId: 'message-1', field: 'answer' }
      expect(await openContent(opened, binding, await sealContent(own, binding, 'hello'))).toBe(
        'hello'
      )

      // Nothing new: nothing is published.
      expect(await run(await keyring(1, [session(browser, browserKey)]))).toBe('unchanged')
      // A newly approved phone receives the current version.
      expect(
        await run(await keyring(2, [session(browser, browserKey), session(phone, phoneKey)]))
      ).toBe('published')
      expect(target.published[1]!.wraps.map((wrap) => [wrap.recipientKeyId, wrap.ckv])).toEqual([
        [phone.keyId, 1],
      ])
      // Revoking the phone starts version 2, which only the browser receives.
      expect(
        await run(
          await keyring(3, [
            session(browser, browserKey),
            session(phone, phoneKey, { revokedAt: '2026-10-31T00:05:00.000Z' }),
          ])
        )
      ).toBe('published')
      expect(target.published[2]!.wraps.map((wrap) => [wrap.recipientKeyId, wrap.ckv])).toEqual([
        [browser.keyId, 2],
      ])
      // A refused publication is retried in full, and 30 days later the next version starts.
      const refused = cloud(503)
      at = start + CONTENT_KEY_ROTATION_MS
      const latest = await keyring(3, [
        session(browser, browserKey),
        session(phone, phoneKey, { revokedAt: '2026-10-31T00:05:00.000Z' }),
      ])
      expect(await run(latest, refused.fetchImpl)).toBe('refused')
      // A refused publication announces nothing; each kept version is announced once.
      expect(rotations).toEqual([
        { ckv: 1, previousCkv: null, revokedKeyIds: [] },
        { ckv: 2, previousCkv: 1, revokedKeyIds: [phone.keyId] },
      ])
      expect(await run(latest)).toBe('published')
      expect(rotations.at(-1)).toEqual({ ckv: 3, previousCkv: 2, revokedKeyIds: [phone.keyId] })
      expect(target.published[3]!.wraps.map((wrap) => [wrap.recipientKeyId, wrap.ckv])).toEqual([
        [browser.keyId, 3],
      ])
      // Versions are distinct keys, derived per workspace.
      expect(primaryContentKey(identity, CP_WORKSPACE, 2).raw).not.toEqual(
        primaryContentKey(identity, CP_WORKSPACE, 3).raw
      )
      expect(primaryContentKey(identity, 'wsp_other', 1).raw).not.toEqual(
        primaryContentKey(identity, CP_WORKSPACE, 1).raw
      )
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
    const run = (current: Awaited<ReturnType<typeof parts.keyring>>) =>
      publishContentKeyWraps({
        cloudOrigin: 'https://octy.ink',
        workspaceId: 'workspace',
        headers: {},
        identity,
        keyring: current,
        primary: parts.primary,
        statePath,
        now: () => new Date(start),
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
          ])
        )
      ).toBe('published')
    return { directory, statePath, target, run, revokedKeyring, begin, ...parts }
  }

  test('a lost state file never restarts the versions once a key was revoked', async () => {
    const { directory, statePath, target, run, revokedKeyring, begin } = await setup()
    try {
      await begin()
      expect(await run(await revokedKeyring())).toBe('published')
      expect(JSON.parse(readFileSync(statePath, 'utf8')).ckv).toBe(2)
      rmSync(statePath)
      // Version 1 again would be a key the revoked phone may hold: refuse instead.
      expect(await run(await revokedKeyring())).toBe('refused')
      expect(target.published).toHaveLength(2)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('a damaged or torn state file is refused, not trusted or restarted', async () => {
    const { directory, statePath, target, run, revokedKeyring, begin } = await setup()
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
        expect(await run(await revokedKeyring())).toBe('refused')
        expect(readFileSync(statePath, 'utf8')).toBe(damaged)
      }
      expect(target.published).toHaveLength(2)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('with nothing revoked a missing or damaged state starts over safely', async () => {
    const { directory, statePath, run, keyring, session, browser, browserKey } = await setup()
    try {
      const current = await keyring(2, [session(browser, browserKey)])
      writeFileSync(statePath, '{"ckv":')
      expect(await run(current)).toBe('published')
      expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject({
        ckv: 1,
        revokedKeyIds: [],
        wrapped: { [browser.keyId]: [1] },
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
