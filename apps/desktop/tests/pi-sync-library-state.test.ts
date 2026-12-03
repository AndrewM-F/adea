// The desktop's Synced library keeps what it opened from the sync log (components/pi-sync/
// <ws>.library.json), so a launch opens only the entries appended since. The kept state is a
// cache of a full read, never trusted: a damaged file, another device's or workspace's, a
// revocation, a content key no longer held, or a refused entry under a newer keyring all set it
// aside and the log is read from the start, as before.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { AuthorizedSenderKeyring } from '@adea-ai/runtime-gateway-protocol/device-relay'
import { foldSyncItems, type SyncHlc } from '@adea-ai/runtime-gateway-protocol/device-sync'

import type { DeviceSyncPull, OpenedSyncEntry } from '@adea-ai/api-client/device-sync'
import { createSyncedLibrary } from '@adea-ai/api-client/synced-library'
import {
  createPiSyncLibrarySource,
  piSyncLibraryStatePath,
  type PiSyncLibraryClient,
} from '../shell/src/pi-device/sync/library-state'

const WS = 'wsp_01JABCDEF0123456789ABCDEFG'
const SELF = `dpk_${'a'.repeat(32)}`
const OTHER = `dpk_${'b'.repeat(32)}`
const PRIMARY = `dpk_${'c'.repeat(32)}`
const seal = { ckv: 1, nonce: 'bm9uY2Vub25jZQ12', ciphertext: 'c2VhbHNlYWxzZWFsc2VhbA' }
const hlc = (wallMs: number, node: string): SyncHlc => ({ wallMs, counter: 0, node })
const hex = (n: number, width = 32) => n.toString(16).padStart(width, '0')

type Logged = { seq: number; ckv: number; entry?: OpenedSyncEntry; refused?: string }

let made = 0
function put(itemId: string, author: string, parents: string[] = []): OpenedSyncEntry {
  made += 1
  return {
    entryVersion: 1,
    entryId: `sen_${hex(made)}`,
    kind: 'put',
    namespace: 'files',
    itemId,
    hlc: hlc(1_800_000_000_000 + made * 1000, author),
    path: `${itemId}.md`,
    objectId: `sob_${hex(made)}`,
    dataKey: seal,
    plaintextSha256: `sha256:${hex(made, 64)}`,
    size: made,
    parents,
    authorKeyId: author,
  } as OpenedSyncEntry
}

function keyringOf(
  revision: number,
  revoked: Record<string, string> = {},
  members = [SELF, OTHER, PRIMARY]
): AuthorizedSenderKeyring {
  return {
    keyringVersion: 1,
    workspaceId: WS,
    revision,
    primarySigningKeyId: PRIMARY,
    entries: members.map((senderKeyId) => ({
      senderKeyId,
      kind: 'device',
      ...(revoked[senderKeyId] ? { revokedAt: revoked[senderKeyId] } : {}),
    })),
  } as unknown as AuthorizedSenderKeyring
}

/** The sync log and this device's view of it: its keyring and the content key versions it holds. */
function world() {
  const dir = mkdtempSync(join(tmpdir(), 'pi-sync-library-'))
  const log: Logged[] = []
  const w = {
    dir,
    statePath: piSyncLibraryStatePath(dir, WS),
    log,
    keyring: keyringOf(1),
    held: new Set([1, 2]),
    /** Each pull's `afterSeq`, across launches. */
    asked: [] as number[],
    codes: [] as string[],
    append(entry: OpenedSyncEntry, ckv = 1) {
      log.push({ seq: log.length + 1, ckv, entry })
      return entry
    },
    refuse(code: string) {
      log.push({ seq: log.length + 1, ckv: 1, refused: code })
    },
    /** One launch: a fresh source and library over the same data dir. */
    launch(binding: { selfKeyId?: string; controlPlaneWorkspaceId?: string } = {}) {
      const source = createPiSyncLibrarySource({
        statePath: w.statePath,
        binding: {
          controlPlaneWorkspaceId: binding.controlPlaneWorkspaceId ?? WS,
          selfKeyId: binding.selfKeyId ?? SELF,
        },
        keyring: async () => w.keyring,
        client: (keyring): PiSyncLibraryClient => ({
          async pull(afterSeq): Promise<DeviceSyncPull> {
            await keyring()
            w.asked.push(afterSeq)
            const read: Logged[] = []
            for (const logged of log.filter((candidate) => candidate.seq > afterSeq)) {
              if (!w.held.has(logged.ckv)) break
              read.push(logged)
            }
            return {
              entries: read.flatMap((logged) => (logged.entry ? [logged.entry] : [])),
              rejected: read.flatMap((logged) =>
                logged.refused
                  ? [{ seq: logged.seq, entryId: `sen_r${logged.seq}`, code: logged.refused }]
                  : []
              ),
              cursor: read.at(-1)?.seq ?? afterSeq,
              waitingForKey: read.length < log.filter((c) => c.seq > afterSeq).length,
              sealed: read.map((logged) => ({
                seq: logged.seq,
                entryId: logged.entry?.entryId ?? `sen_r${logged.seq}`,
                ckv: logged.ckv,
              })) as never,
            }
          },
          fold: (entries) => foldSyncItems(entries),
          getObject: async () => new Uint8Array(),
          holdsContentKey: async (ckv) => w.held.has(ckv),
        }),
        log: (code) => w.codes.push(code),
        saveDelayMs: 60_000,
      })
      const library = createSyncedLibrary(source)
      return {
        source,
        library,
        /** Refreshes, then saves what it read, as a stop does. */
        async refresh() {
          const snapshot = await library.refresh()
          await source.flush()
          return snapshot
        },
      }
    },
    /** What a library reading the whole log lists, to compare a restored one with. */
    async full() {
      const fresh = createSyncedLibrary({
        pull: async () => ({
          entries: log.flatMap((logged) => (logged.entry ? [logged.entry] : [])),
          rejected: log.flatMap((logged) =>
            logged.refused ? [{ seq: logged.seq, entryId: 'x', code: logged.refused }] : []
          ),
          cursor: log.length,
          waitingForKey: false,
          sealed: [],
        }),
        fold: (entries) => foldSyncItems(entries),
        getObject: async () => new Uint8Array(),
      })
      return fresh.refresh()
    },
  }
  return w
}

/** A log of edits on 20 items by two authors: 200 entries, 20 of them heads. */
function seed(w: ReturnType<typeof world>) {
  const heads = new Map<string, string>()
  for (let round = 0; round < 10; round += 1)
    for (let item = 0; item < 20; item += 1) {
      const itemId = `sit_${hex(item)}`
      const parent = heads.get(itemId)
      const entry = w.append(put(itemId, item % 2 ? OTHER : SELF, parent ? [parent] : []))
      heads.set(itemId, entry.entryId)
    }
}

const comparable = (snapshot: {
  items: readonly unknown[]
  lastWrite: unknown
  rejected: number
  waitingForKey: boolean
}) => ({
  items: snapshot.items,
  lastWrite: snapshot.lastWrite,
  rejected: snapshot.rejected,
  waitingForKey: snapshot.waitingForKey,
})

describe('the desktop library across launches', () => {
  test('a launch opens only what was appended since the last one, and lists what a full read lists', async () => {
    const w = world()
    seed(w)
    await w.launch().refresh()
    expect(w.asked).toEqual([0])
    // Owner-only, and holding only what still folds: the 20 heads, not all 200 entries.
    expect(statSync(w.statePath).mode & 0o777).toBe(0o600)
    expect(readFileSync(w.statePath, 'utf8').match(/"entryId"/g)).toHaveLength(20)

    w.append(put(`sit_${hex(1000)}`, OTHER))
    w.refuse('SYNC_SIGNATURE_INVALID')
    const second = w.launch()
    const snapshot = await second.refresh()
    expect(w.asked).toEqual([0, 200])
    expect(comparable(snapshot)).toEqual(comparable(await w.full()))
    expect(snapshot.rejected).toBe(1)

    // And the next launch starts where that one stopped.
    const third = await w.launch().refresh()
    expect(w.codes).toEqual([])
    expect(w.asked).toEqual([0, 200, 202])
    expect(comparable(third)).toEqual(comparable(await w.full()))
    expect(w.codes).toEqual([])
  })

  test('a state that is damaged, cut short or of another format is set aside for a full read', async () => {
    for (const damage of [
      (text: string) => text.replace('"sit_', '"sIt_'),
      (text: string) => text.slice(0, text.length / 2),
      () => '',
      // A state kept before reads refused other keys' rewraps (version 1) may hold one, and one
      // kept before checkpoints (version 2) cannot say which entries a snapshot vouched for.
      (text: string) => text.replace('"version":3', '"version":1'),
      (text: string) => text.replace('"version":3', '"version":2'),
    ]) {
      const w = world()
      seed(w)
      await w.launch().refresh()
      writeFileSync(w.statePath, damage(readFileSync(w.statePath, 'utf8')))
      const snapshot = await w.launch().refresh()
      expect(w.asked).toEqual([0, 0])
      expect(comparable(snapshot)).toEqual(comparable(await w.full()))
      expect(w.codes).toHaveLength(1)
      expect(w.codes[0]).toMatch(/^SYNC_LIBRARY_STATE_(CORRUPT|TRUNCATED|VERSION)$/)
      // The full read is kept again, so the launch after it is incremental.
      await w.launch().refresh()
      expect(w.asked).toEqual([0, 0, 200])
    }
  })

  test('a whole state whose entries do not parse is set aside, checksum or not', async () => {
    const { createHash } = await import('node:crypto')
    const w = world()
    seed(w)
    await w.launch().refresh()
    const text = readFileSync(w.statePath, 'utf8')
    const json = text
      .slice(0, text.lastIndexOf('\n', text.length - 2))
      .replace('"kind":"put"', '"kind":"poke"')
    writeFileSync(w.statePath, `${json}\n${createHash('sha256').update(json).digest('hex')}\n`)
    await w.launch().refresh()
    expect(w.asked).toEqual([0, 0])
    expect(w.codes).toEqual(['SYNC_LIBRARY_STATE_INVALID'])
  })

  test("another device's, workspace's or primary's state is never used", async () => {
    const w = world()
    seed(w)
    await w.launch().refresh()
    await w.launch({ selfKeyId: OTHER }).refresh()
    expect(w.codes).toEqual(['SYNC_LIBRARY_STATE_OTHER_DEVICE'])
    // That launch kept its own state; this device's is read again in full.
    await w.launch().refresh()
    await w.launch({ controlPlaneWorkspaceId: 'wsp_01JZZZZZZZZZZZZZZZZZZZZZZZ' }).refresh()
    w.keyring = { ...w.keyring, primarySigningKeyId: OTHER }
    await w.launch().refresh()
    expect(w.codes).toEqual([
      'SYNC_LIBRARY_STATE_OTHER_DEVICE',
      'SYNC_LIBRARY_STATE_OTHER_DEVICE',
      'SYNC_LIBRARY_STATE_OTHER_DEVICE',
      'SYNC_LIBRARY_STATE_OTHER_DEVICE',
    ])
    expect(w.asked).toEqual([0, 0, 0, 0, 0])
  })

  test('a revocation of an author it holds sets it aside; a new member does not', async () => {
    const w = world()
    seed(w)
    await w.launch().refresh()
    // A device added to the keyring changes nothing the state holds.
    w.keyring = keyringOf(2, {}, [SELF, OTHER, PRIMARY, `dpk_${'d'.repeat(32)}`])
    await w.launch().refresh()
    expect(w.asked).toEqual([0, 200])
    // A revocation may refuse entries a full read now refuses: read again.
    w.keyring = keyringOf(3, { [OTHER]: '2027-01-15T08:00:00.000Z' })
    await w.launch().refresh()
    expect(w.asked).toEqual([0, 200, 0])
    expect(w.codes).toEqual(['SYNC_LIBRARY_STATE_STALE'])
    // An author no longer in the keyring at all, likewise.
    w.keyring = keyringOf(4, {}, [SELF, PRIMARY])
    await w.launch().refresh()
    expect(w.codes).toEqual(['SYNC_LIBRARY_STATE_STALE', 'SYNC_LIBRARY_STATE_STALE'])
  })

  test('a revocation during a run keeps nothing more, so the next launch reads in full', async () => {
    const w = world()
    seed(w)
    const run = w.launch()
    await run.refresh()
    w.keyring = keyringOf(2, { [OTHER]: '2027-01-15T08:00:00.000Z' })
    w.append(put(`sit_${hex(1003)}`, SELF))
    await run.refresh()
    w.keyring = keyringOf(2)
    await w.launch().refresh()
    // The state still says 200 under the old revocation, which matches again: incremental from 200.
    expect(w.asked).toEqual([0, 200, 200])
  })

  test('a refused entry is kept only under the keyring it was refused under', async () => {
    const w = world()
    seed(w)
    w.refuse('SYNC_AUTHOR_UNKNOWN')
    await w.launch().refresh()
    // A newer keyring may name that author now: a full read decides again.
    w.keyring = keyringOf(2)
    await w.launch().refresh()
    expect(w.asked).toEqual([0, 0])
    expect(w.codes).toEqual(['SYNC_LIBRARY_STATE_STALE'])
  })

  test('after a key rotation it is kept; once a version it read is no longer held it is not', async () => {
    const w = world()
    seed(w)
    w.append(put(`sit_${hex(1001)}`, SELF), 2)
    await w.launch().refresh()
    // A newer version arrives: the state still holds.
    w.held.add(3)
    w.append(put(`sit_${hex(1002)}`, SELF), 3)
    await w.launch().refresh()
    expect(w.codes).toEqual([])
    expect(w.asked).toEqual([0, 201])
    // Version 1 is no longer held: a full read would stop at the first entry, so this one must too.
    w.held.delete(1)
    const snapshot = await w.launch().refresh()
    expect(w.asked).toEqual([0, 201, 0])
    expect(w.codes).toEqual(['SYNC_LIBRARY_STATE_KEY_UNAVAILABLE'])
    expect(snapshot.items).toEqual([])
    expect(snapshot.waitingForKey).toBe(true)
  })

  test('a log read stopped at a key it lacks keeps the cursor before that entry', async () => {
    const w = world()
    seed(w)
    w.append(put(`sit_${hex(1004)}`, SELF), 3)
    const first = await w.launch().refresh()
    expect(first.waitingForKey).toBe(true)
    w.held.add(3)
    const second = await w.launch().refresh()
    expect(w.asked).toEqual([0, 200])
    expect(comparable(second)).toEqual(comparable(await w.full()))
  })

  test('no state yet is a full read, and nothing is logged', async () => {
    const w = world()
    seed(w)
    const snapshot = await w.launch().refresh()
    expect(w.asked).toEqual([0])
    expect(w.codes).toEqual([])
    expect(comparable(snapshot)).toEqual(comparable(await w.full()))
  })
})

describe('with the real sync client', () => {
  test('entries sealed, signed and opened for real are kept and restored, and a lost key version sets them aside', async () => {
    const { importContentKey, sealContent } =
      await import('@adea-ai/runtime-gateway-protocol/content-key')
    const { generateRelaySigningKeyPair, signAuthorizedSenderKeyring } =
      await import('@adea-ai/runtime-gateway-protocol/device-relay')
    const { sealSyncEntry } = await import('@adea-ai/runtime-gateway-protocol/device-sync')
    const { createDeviceSync } = await import('@adea-ai/api-client/device-sync')
    const primary = await generateRelaySigningKeyPair('device')
    const self = await generateRelaySigningKeyPair('device')
    const keyring = await signAuthorizedSenderKeyring(
      {
        keyringVersion: 1,
        workspaceId: WS,
        revision: 1,
        issuedAt: '2026-10-31T00:00:00.000Z',
        primaryDeviceId: 'primary-device',
        primarySigningKeyId: primary.keyId,
        entries: [primary, self].map((key, index) => ({
          senderKeyId: key.keyId,
          kind: 'device' as const,
          principalId: 'user-1',
          deviceId: index ? 'self' : 'primary-device',
          signingPublicKey: key.publicKey,
          approvedAt: '2026-10-31T00:00:00.000Z',
        })),
      },
      primary
    )
    const ck1 = await importContentKey(1, new Uint8Array(32).fill(1))
    const ck2 = await importContentKey(2, new Uint8Array(32).fill(2))
    const log: Record<string, unknown>[] = []
    const heads = new Map<string, string>()
    const append = async (index: number, key = ck1) => {
      const itemId = `sit_${hex(index % 5)}`
      const entryId = `sen_${hex(index + 1)}`
      const objectId = `sob_${hex(index + 1)}`
      const parent = heads.get(itemId)
      heads.set(itemId, entryId)
      const sealed = await sealSyncEntry({
        contentKey: key,
        workspaceId: WS,
        author: primary,
        entry: {
          entryVersion: 1,
          entryId,
          kind: 'put',
          namespace: 'files',
          itemId,
          hlc: { wallMs: 1_800_000_000_000 + index, counter: 0, node: primary.keyId },
          path: `notes/${itemId}.md`,
          objectId,
          dataKey: await sealContent(
            key,
            { workspaceId: WS, messageId: objectId, field: 'sync:data-key' },
            'k'.repeat(43)
          ),
          plaintextSha256: `sha256:${hex(index, 64)}`,
          size: index,
          parents: parent ? [parent] : [],
        },
      })
      log.push({ ...sealed, seq: log.length + 1, createdAt: '2026-11-01T00:00:00.000Z' })
    }
    for (let index = 0; index < 30; index += 1) await append(index)
    const asked: number[] = []
    const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      if (!String(input).endsWith('/sync/log')) return Response.json({}, { status: 404 })
      const { afterSeq } = JSON.parse(new TextDecoder().decode(init.body as Uint8Array))
      asked.push(afterSeq)
      return Response.json({ entries: log.slice(afterSeq, afterSeq + 500), headSeq: log.length })
    }) as typeof globalThis.fetch
    let held = [ck1]
    const statePath = piSyncLibraryStatePath(mkdtempSync(join(tmpdir(), 'pi-sync-real-')), WS)
    const codes: string[] = []
    const launch = async () => {
      const source = createPiSyncLibrarySource({
        statePath,
        binding: { controlPlaneWorkspaceId: WS, selfKeyId: self.keyId },
        keyring: async () => keyring,
        client: (readKeyring) =>
          createDeviceSync({
            fetch,
            baseUrl: 'https://octy.ink/api',
            workspaceId: '6f1c2a3e-1b2c-4d5e-8f90-0a1b2c3d4e5f',
            controlPlaneWorkspaceId: WS,
            signingKey: () => self,
            keyring: readKeyring,
            contentKeys: async () => held,
          }),
        log: (code) => codes.push(code),
      })
      const snapshot = await createSyncedLibrary(source).refresh()
      await source.flush()
      return snapshot
    }
    const first = await launch()
    expect(first.items).toHaveLength(5)
    await append(30, ck2)
    held = [ck2, ck1]
    const second = await launch()
    expect(asked).toEqual([0, 30])
    expect(second.items).toHaveLength(5)
    expect(
      second.items.find((item) => item.name === 'sit_00000000000000000000000000000000.md')
    ).toMatchObject({ size: 30 })
    expect(codes).toEqual([])
    // Version 1 is gone from this device: a full read stops at the first entry, and so does this.
    held = [ck2]
    const third = await launch()
    expect(asked).toEqual([0, 30, 0])
    expect(codes).toEqual(['SYNC_LIBRARY_STATE_KEY_UNAVAILABLE'])
    expect(third.items).toEqual([])
    expect(third.waitingForKey).toBe(true)
  })
})
