// Content-key recovery for a device that was offline across rotations (adea-ai/adea#1866).
// Prototype tests for the design in project files adea/content-key-recovery/DESIGN.md. They
// touch no #1932 source: Part 1 pins today's gaps, Part 2 is a reference model of the protocol.
import { describe, expect, test } from 'bun:test'
import {
  generateContentKey,
  importContentKey,
  type ContentKey,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  generateRelaySigningKeyPair,
  signAuthorizedSenderKeyring,
  type AuthorizedSenderKeyring,
  type RelaySigningKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  DeviceSyncError,
  generateSyncDataKey,
  newSyncItemId,
  sealSyncDataKey,
  SYNC_REQUEST_HEADER,
  verifySyncRequest,
} from '@adea-ai/runtime-gateway-protocol/device-sync'
import { createDeviceSync, DeviceSyncRequestError } from '../../src/device-sync'

const adeaWorkspaceId = '6f1c2a3e-1b2c-4d5e-8f90-0a1b2c3d4e5f'
const workspaceId = 'wsp_sync-client-1'
const issuedAt = '2026-10-31T00:00:00.000Z'
const canaryPath = 'Synced/device-sync-canary-7c21.txt'
const canaryBody = new TextEncoder().encode('device-sync-canary-body-7c21')
const route = `/api/v1/workspaces/${adeaWorkspaceId}/sync/`

const json = (body: unknown, status = 200) => Response.json(body, { status })

type Stored = Record<string, unknown> & {
  seq: number
  entryId: string
  ciphertext: string
}
type SyncBody = {
  objectId: string
  objectIds: string[]
  size: number
  ciphertextSha256: string
  entries: Stored[]
  afterSeq: number
  limit?: number
}

/** An in-memory Adea sync route and object store that check what a real one checks. */
function fakeServer(keyring: AuthorizedSenderKeyring, now: () => Date) {
  const objects = new Map<
    string,
    { size: number; checksum: string; bytes?: Uint8Array<ArrayBuffer> }
  >()
  const log: Stored[] = []
  const requests: { url: string; headers: Headers }[] = []
  let failNext: { status: number; code: string } | undefined
  const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input), 'https://octy.ink')
    const headers = new Headers(init.headers)
    requests.push({ url: url.toString(), headers })
    if (url.hostname === 'r2.example') {
      const objectId = url.pathname.split('/').at(-1) ?? ''
      const object = objects.get(objectId)
      if (!object) return new Response(null, { status: 404 })
      if (init.method === 'PUT') {
        const bytes = new Uint8Array(init.body as Uint8Array)
        if (
          headers.get('content-length') !== String(object.size) ||
          headers.get('x-amz-checksum-sha256') !== object.checksum ||
          bytes.byteLength !== object.size
        )
          return new Response(null, { status: 403 })
        object.bytes = bytes
        return new Response(null, { status: 200 })
      }
      return object.bytes ? new Response(object.bytes) : new Response(null, { status: 404 })
    }
    if (!url.pathname.startsWith(route)) return json({ code: 'NOT_FOUND' }, 404)
    const body = new Uint8Array(init.body as Uint8Array)
    let author
    try {
      author = await verifySyncRequest({
        header: headers.get(SYNC_REQUEST_HEADER),
        method: init.method ?? 'GET',
        path: url.pathname,
        body,
        keyring,
        workspaceId,
        now: now(),
      })
    } catch (error) {
      return json(
        {
          code: error instanceof DeviceSyncError ? error.code : 'SYNC_UNAVAILABLE',
        },
        401
      )
    }
    if (failNext) {
      const failure = failNext
      failNext = undefined
      return json({ code: failure.code }, failure.status)
    }
    const request = JSON.parse(new TextDecoder().decode(body)) as SyncBody
    switch (url.pathname.slice(route.length)) {
      case 'uploads': {
        const { objectId, size, ciphertextSha256 } = request
        const checksum = Buffer.from(ciphertextSha256.slice(7), 'hex').toString('base64')
        objects.set(objectId, { size, checksum })
        return json({
          objectId,
          url: `https://r2.example/sync/v1/${workspaceId}/${objectId}`,
          headers: {
            'content-length': String(size),
            'x-amz-checksum-sha256': checksum,
          },
          expiresAt: new Date(now().getTime() + 600_000).toISOString(),
        })
      }
      case 'commits': {
        const { objectId } = request
        const object = objects.get(objectId)
        if (!object?.bytes) return json({ code: 'SYNC_OBJECT_NOT_COMMITTED' }, 409)
        return json({ objectId, size: object.size })
      }
      case 'downloads': {
        const { objectIds } = request
        const found = objectIds.filter((id) => objects.get(id)?.bytes)
        return json({
          downloads: found.map((objectId) => ({
            objectId,
            url: `https://r2.example/sync/v1/${workspaceId}/${objectId}`,
            size: objects.get(objectId)!.size,
          })),
          missing: objectIds.filter((id) => !found.includes(id)),
          expiresAt: new Date(now().getTime() + 600_000).toISOString(),
        })
      }
      case 'releases':
        return json({ released: request.objectIds.length })
      case 'append': {
        const { entries } = request
        if (entries.some((entry) => entry.authorKeyId !== author.senderKeyId))
          return json({ code: 'SYNC_AUTHOR_MISMATCH' }, 403)
        const answered = entries.map((entry) => {
          const seq = log.length + 1
          log.push({ ...entry, seq, createdAt: now().toISOString() })
          return { entryId: entry.entryId, seq }
        })
        return json({ entries: answered })
      }
      case 'log': {
        const { afterSeq, limit = 500 } = request
        return json({
          entries: log.filter((entry) => entry.seq > afterSeq).slice(0, limit),
          headSeq: log.length,
        })
      }
      case 'usage':
        return json({
          usedBytes: [...objects.values()].reduce((sum, object) => sum + object.size, 0),
          quotaBytes: 1_000_000,
        })
      default:
        return json({ code: 'NOT_FOUND' }, 404)
    }
  }
  return {
    fetch: fetch as typeof globalThis.fetch,
    objects,
    log,
    requests,
    fail(status: number, code: string) {
      failNext = { status, code }
    },
  }
}

const code = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    if (error instanceof DeviceSyncError || error instanceof DeviceSyncRequestError)
      return error.code
    throw error
  }
  return 'accepted'
}

// ---------------------------------------------------------------------------------------------
// Part 1. What #1932 does today when a device missed content-key rotations. These tests pass on
// the #1932 head (04179d80) and pin the gaps the recovery design closes; each `GAP` test flips
// once the matching design step lands (design: /mnt/project-files/adea/content-key-recovery/).
// ---------------------------------------------------------------------------------------------

async function rotatedWorld() {
  const primary = await generateRelaySigningKeyPair('device')
  const laptop = await generateRelaySigningKeyPair('device')
  const entry = (key: RelaySigningKeyPair, deviceId: string) => ({
    senderKeyId: key.keyId,
    kind: 'device' as const,
    principalId: 'user-1',
    deviceId,
    signingPublicKey: key.publicKey,
    approvedAt: issuedAt,
  })
  const keyring = await signAuthorizedSenderKeyring(
    {
      keyringVersion: 1,
      workspaceId,
      revision: 1,
      issuedAt,
      primaryDeviceId: 'primary-device',
      primarySigningKeyId: primary.keyId,
      entries: [entry(primary, 'primary-device'), entry(laptop, 'laptop')],
    },
    primary
  )
  const ck = new Map<number, ContentKey>()
  for (let ckv = 1; ckv <= 10; ckv += 1)
    ck.set(ckv, await importContentKey(ckv, (await generateContentKey(ckv)).raw))
  let clock = Date.parse('2026-10-31T00:10:00.000Z')
  const now = () => new Date((clock += 1000))
  const server = fakeServer(keyring, now)
  /** Versions 1..n, newest first: what the primary derives after n rotations. */
  const upTo = (n: number) => [...ck.values()].filter((key) => key.ckv <= n).toReversed()
  const client = (key: RelaySigningKeyPair, held: () => readonly ContentKey[]) =>
    createDeviceSync({
      fetch: server.fetch,
      authHeaders: () => ({ authorization: 'Bearer session-token' }),
      workspaceId: adeaWorkspaceId,
      controlPlaneWorkspaceId: workspaceId,
      signingKey: () => key,
      keyring: () => keyring,
      contentKeys: async () => held(),
      now,
    })
  return { server, primary, laptop, ck, upTo, client }
}

describe('GAP: a device that missed rotations (today, #1932 head)', () => {
  test('dead-ends on an old put once its version left the relay window, even after the live rewrap', async () => {
    const w = await rotatedWorld()
    let primaryCkv = 1
    const primary = w.client(w.primary, () => w.upTo(primaryCkv))
    const itemId = newSyncItemId()
    const put = await primary.putObject('files', itemId, canaryBody, { path: canaryPath })
    // Nine rotations while the laptop is closed; the relay keeps 8 versions per recipient
    // (PI_RELAY_CONTENT_KEY_VERSIONS), so the laptop can fetch only ckv 3..10.
    primaryCkv = 10
    const live = primary.fold((await primary.pull(0)).entries).get(itemId)!.current!
    const rewrapped = await primary.rewrap('files', itemId, live)
    expect(rewrapped.dataKey.ckv).toBe(10)

    const laptop = w.client(w.laptop, () => w.upTo(10).filter((key) => key.ckv >= 3))
    const first = await laptop.pull(0)
    // The pull stops before seq 1 (the put under ckv 1) and never reaches the rewrap at seq 2.
    expect(first.waitingForKey).toBe(true)
    expect(first.cursor).toBe(0)
    expect(first.entries).toEqual([])
    // Nothing that will ever arrive changes that: the next pull is the same dead end.
    const again = await laptop.pull(first.cursor)
    expect(again).toEqual(first)
    expect(put.seq).toBe(1)
  })

  test('a rewrap re-seals the data key only; the path and digest stay under the old version', async () => {
    const w = await rotatedWorld()
    let primaryCkv = 1
    const primary = w.client(w.primary, () => w.upTo(primaryCkv))
    const itemId = newSyncItemId()
    await primary.putObject('files', itemId, canaryBody, { path: canaryPath })
    primaryCkv = 2
    const live = primary.fold((await primary.pull(0)).entries).get(itemId)!.current!
    await primary.rewrap('files', itemId, live)
    // Open only the rewrap (seq 2) with the newest key: it names an object and a data key, but
    // a reader without ckv 1 never learns the item's path, size or digest from it.
    const newestOnly = w.client(w.laptop, () => [w.ck.get(2)!])
    const opened = await newestOnly.pull(1)
    expect(opened.entries).toHaveLength(1)
    const rewrap = opened.entries[0]!
    expect(rewrap.kind).toBe('rewrap')
    expect(Object.keys(rewrap).toSorted()).toEqual(
      [
        'authorKeyId',
        'dataKey',
        'entryId',
        'entryVersion',
        'hlc',
        'itemId',
        'kind',
        'namespace',
        'objectId',
      ].toSorted()
    )
    expect(JSON.stringify(rewrap)).not.toContain(canaryPath)
  })

  test("any unrevoked author can rewrap another device's object and make it unreadable", async () => {
    const w = await rotatedWorld()
    const primary = w.client(w.primary, () => w.upTo(2))
    const laptop = w.client(w.laptop, () => w.upTo(2))
    const itemId = newSyncItemId()
    const put = await primary.putObject('files', itemId, canaryBody, { path: canaryPath })
    // The laptop (not the primary) seals a different data key for the primary's object.
    const bogus = generateSyncDataKey()
    const sealed = await sealSyncDataKey(
      w.ck.get(2)!,
      { workspaceId, objectId: put.objectId },
      bogus
    )
    await laptop.rewrap('files', itemId, { objectId: put.objectId, dataKey: sealed })
    const state = primary.fold((await primary.pull(0)).entries).get(itemId)!.current!
    expect(state.dataKey).not.toEqual(
      primary.fold([(await primary.pull(0)).entries[0]!]).get(itemId)!.current!.dataKey
    )
    expect(await code(primary.getObject(state))).toBe('SYNC_DECRYPTION_FAILED')
  })
})

// ---------------------------------------------------------------------------------------------
// Part 2. A reference model of the recovery protocol in the design (section "Protocol"). It is
// deliberately small and pure so Codex can attack the rules independently of the engine.
// ---------------------------------------------------------------------------------------------

type Grant = Readonly<{ fromCkv: number; throughCkv: number; revoked: boolean }>
type ModelEntry = Readonly<{
  seq: number
  ckv: number
  author: string
  kind: 'put' | 'delete' | 'rewrap' | 'checkpoint'
  /** checkpoint: the highest seq its snapshot folds. */
  throughSeq?: number
}>
type KeyClass = 'open' | 'await_rotation' | 'withheld' | 'below_grant'
type RecoveryState = {
  /** Every entry at or below this seq is applied or covered by an adopted checkpoint. */
  applied: number
  /** Entries this device cannot open, kept (never dropped) until a checkpoint or key covers them. */
  deferred: ModelEntry[]
  /** Below-grant history this device may never open: listed, with the checkpoint that covers it. */
  outsideGrant: { seq: number; coveredBy: number }[]
  status: 'current' | 'waiting_for_keys' | 'needs_checkpoint' | 'keys_withheld' | 'revoked'
}

/**
 * The grant bounds come first: a key this device holds (fetched now, or kept in its local cache,
 * G12) opens an entry only when its version is inside the signed grant. A cached key from before
 * a re-approval, or one past a stale manifest, never widens what this device reads.
 */
function classify(ckv: number, grant: Grant, held: ReadonlySet<number>): KeyClass {
  if (ckv < grant.fromCkv) return 'below_grant'
  if (ckv > grant.throughCkv) return 'await_rotation'
  return held.has(ckv) ? 'open' : 'withheld'
}

/**
 * One recovery pull over the log after `state.applied`. The rules under test:
 * R1 an entry this device cannot open is deferred, never skipped or dropped;
 * R2 nothing after the first deferred entry is applied until it is covered;
 * R3 only a checkpoint by the pinned primary, sealed under a version this device holds, with
 *    throughSeq at or past a deferred entry, covers it;
 * R4 a revoked grant stops the pull before anything is read or written;
 * R5 a version inside the grant that the relay does not serve is `keys_withheld`, not "wait";
 * R9 a deferred entry leaves the ledger once this pull opens it (its key arrived) or a checkpoint
 *    covers it, and only then; one the log no longer serves stays deferred.
 */
function recoveryPull(
  state: RecoveryState,
  log: readonly ModelEntry[],
  grant: Grant,
  held: ReadonlySet<number>,
  primary: string
): RecoveryState {
  if (grant.revoked) return { ...state, status: 'revoked' }
  const next: RecoveryState = {
    ...state,
    deferred: [...state.deferred],
    outsideGrant: [...state.outsideGrant],
  }
  let withheld = false
  let awaiting = false
  for (const entry of log.filter((candidate) => candidate.seq > state.applied)) {
    const kind = classify(entry.ckv, grant, held)
    if (kind !== 'open') {
      if (!next.deferred.some((known) => known.seq === entry.seq)) next.deferred.push(entry)
      if (kind === 'withheld') withheld = true
      if (kind === 'await_rotation') awaiting = true
      continue
    }
    // Its key arrived since the last pull: it is opened here, in log order, so it leaves the ledger.
    next.deferred = next.deferred.filter((known) => known.seq !== entry.seq)
    if (entry.kind === 'checkpoint' && entry.author === primary && entry.throughSeq !== undefined) {
      const through = entry.throughSeq
      for (const covered of next.deferred.filter((known) => known.seq <= through))
        if (classify(covered.ckv, grant, held) === 'below_grant')
          next.outsideGrant.push({ seq: covered.seq, coveredBy: entry.seq })
      next.deferred = next.deferred.filter((known) => known.seq > through)
    }
    // A later gap must not hold back the contiguous prefix recovered in this pull.
    // An earlier gap still blocks progress, including one this pull no longer serves.
    if (!next.deferred.some((known) => known.seq <= entry.seq)) next.applied = entry.seq
  }
  next.status =
    next.deferred.length === 0
      ? 'current'
      : withheld
        ? 'keys_withheld'
        : awaiting
          ? 'waiting_for_keys'
          : 'needs_checkpoint'
  return next
}

/** The primary's wrap plan: every version in each live recipient's grant, nothing for revoked. */
function planWraps(
  currentCkv: number,
  recipients: readonly { keyId: string; grant: Grant }[],
  published: ReadonlyMap<string, ReadonlySet<number>>
) {
  const add: { keyId: string; ckv: number }[] = []
  const purge: string[] = []
  for (const { keyId, grant } of recipients) {
    if (grant.revoked) {
      if (published.has(keyId)) purge.push(keyId)
      continue
    }
    for (let ckv = grant.fromCkv; ckv <= Math.min(grant.throughCkv, currentCkv); ckv += 1)
      if (!published.get(keyId)?.has(ckv)) add.push({ keyId, ckv })
  }
  return { add, purge }
}

const fresh = (): RecoveryState => ({
  applied: 0,
  deferred: [],
  outsideGrant: [],
  status: 'current',
})
const range = (from: number, through: number) =>
  new Set(Array.from({ length: through - from + 1 }, (_, index) => from + index))

describe('recovery model', () => {
  const P = 'dpk_primary'
  const log: ModelEntry[] = [
    { seq: 1, ckv: 1, author: P, kind: 'put' },
    { seq: 2, ckv: 1, author: 'dpk_laptop', kind: 'put' },
    { seq: 3, ckv: 4, author: P, kind: 'put' },
    { seq: 4, ckv: 10, author: P, kind: 'rewrap' },
  ]

  test('with the full grant range a device back after nine rotations opens everything', () => {
    const grant = { fromCkv: 1, throughCkv: 10, revoked: false }
    const after = recoveryPull(fresh(), log, grant, range(1, 10), P)
    expect(after).toEqual({ applied: 4, deferred: [], outsideGrant: [], status: 'current' })
  })

  test('below-grant entries wait for a primary checkpoint and are listed, never dropped', () => {
    const grant = { fromCkv: 3, throughCkv: 10, revoked: false }
    const held = range(3, 10)
    let state = recoveryPull(fresh(), log, grant, held, P)
    expect(state.status).toBe('needs_checkpoint')
    expect(state.applied).toBe(0)
    expect(state.deferred.map((entry) => entry.seq)).toEqual([1, 2])

    // A checkpoint by a non-primary author covers nothing.
    const forged = [
      ...log,
      { seq: 5, ckv: 10, author: 'dpk_laptop', kind: 'checkpoint' as const, throughSeq: 4 },
    ]
    state = recoveryPull(state, forged, grant, held, P)
    expect(state.status).toBe('needs_checkpoint')
    expect(state.applied).toBe(0)

    const covered = [
      ...forged,
      { seq: 6, ckv: 10, author: P, kind: 'checkpoint' as const, throughSeq: 5 },
    ]
    state = recoveryPull(state, covered, grant, held, P)
    expect(state.status).toBe('current')
    expect(state.applied).toBe(6)
    expect(state.outsideGrant).toEqual([
      { seq: 1, coveredBy: 6 },
      { seq: 2, coveredBy: 6 },
    ])
  })

  test('a checkpoint that stops short of a deferred entry does not cover it', () => {
    const grant = { fromCkv: 3, throughCkv: 10, revoked: false }
    const partial = [
      ...log,
      { seq: 5, ckv: 10, author: P, kind: 'checkpoint' as const, throughSeq: 1 },
    ]
    const state = recoveryPull(fresh(), partial, grant, range(3, 10), P)
    expect(state.deferred.map((entry) => entry.seq)).toEqual([2])
    expect(state.applied).toBe(0)
    expect(state.status).toBe('needs_checkpoint')
  })

  test('a version inside the grant the relay does not serve is withheld, not a silent wait', () => {
    const grant = { fromCkv: 1, throughCkv: 10, revoked: false }
    const held = new Set([...range(1, 10)].filter((ckv) => ckv !== 4))
    const state = recoveryPull(fresh(), log, grant, held, P)
    expect(state.status).toBe('keys_withheld')
    expect(state.applied).toBe(2)
    expect(state.deferred.map((entry) => entry.seq)).toEqual([3])
  })

  test('a version newer than the grant waits for the next wrap read', () => {
    const grant = { fromCkv: 1, throughCkv: 9, revoked: false }
    const state = recoveryPull(fresh(), log, grant, range(1, 9), P)
    expect(state.status).toBe('waiting_for_keys')
    expect(state.applied).toBe(3)
  })

  test('a revoked device stops before reading, and keeps what it had', () => {
    const before: RecoveryState = { applied: 2, deferred: [], outsideGrant: [], status: 'current' }
    const after = recoveryPull(
      before,
      log,
      { fromCkv: 1, throughCkv: 10, revoked: true },
      range(1, 10),
      P
    )
    expect(after).toEqual({ ...before, status: 'revoked' })
  })

  test('the wrap plan covers every missed version and purges a revoked recipient', () => {
    const published = new Map<string, ReadonlySet<number>>([
      ['dpk_laptop', range(1, 2)],
      ['dpk_stolen', range(1, 2)],
    ])
    const plan = planWraps(
      10,
      [
        { keyId: 'dpk_laptop', grant: { fromCkv: 1, throughCkv: 10, revoked: false } },
        { keyId: 'dpk_stolen', grant: { fromCkv: 1, throughCkv: 2, revoked: true } },
        { keyId: 'ses_phone', grant: { fromCkv: 9, throughCkv: 10, revoked: false } },
      ],
      published
    )
    expect(plan.add.filter((wrap) => wrap.keyId === 'dpk_laptop').map((wrap) => wrap.ckv)).toEqual([
      3, 4, 5, 6, 7, 8, 9, 10,
    ])
    expect(plan.add.some((wrap) => wrap.keyId === 'dpk_stolen')).toBe(false)
    expect(plan.add.filter((wrap) => wrap.keyId === 'ses_phone').map((wrap) => wrap.ckv)).toEqual([
      9, 10,
    ])
    expect(plan.purge).toEqual(['dpk_stolen'])
  })
})

// ---------------------------------------------------------------------------------------------
// Part 3. The durable write queue from #1950 (main 05ed6c5e) under the recovery design, section
// 4.5. R6 a queued write is sealed and sent only under a key state the signed grant manifest says
// is current; R7 a refused write is kept until the person has seen it or its change landed again;
// R8 after re-approval a refused write is replayed as a new write under the new key, never resent
// under the revoked one.
// ---------------------------------------------------------------------------------------------

type Manifest = Readonly<{ fromCkv: number; throughCkv: number; keyringRevision: number }>
type QueueGate = 'flush' | 'hold_for_keys' | 'revoked'

function flushGate(
  input: Readonly<{
    revoked: boolean
    /** Every version this device can open, the local cache included. */
    held: ReadonlySet<number>
    manifest: Manifest | undefined
    keyringRevision: number
  }>
): QueueGate {
  if (input.revoked) return 'revoked'
  const { manifest, held } = input
  if (!manifest || manifest.keyringRevision < input.keyringRevision) return 'hold_for_keys'
  // A held version past the manifest means the manifest is stale: hold until it catches up.
  if ([...held].some((ckv) => ckv > manifest.throughCkv)) return 'hold_for_keys'
  // Writes seal under exactly the grant's newest version; a cached older one never stands in.
  return held.has(manifest.throughCkv) ? 'flush' : 'hold_for_keys'
}

type QueuedWrite = Readonly<{
  entryId: string
  author: string
  ckv: number
  refused?: string
  seenByPerson?: boolean
  /** The entry id of the new write that carried this change again, once Adea acknowledged it. */
  landedAs?: string
  /** The seq Adea gave that write, recorded in the same durable step as `landedAs`. */
  landedSeq?: number
  /** A replay: the refused write whose change this one carries. */
  replaces?: string
}>

function mayDiscard(write: QueuedWrite): boolean {
  return (
    write.refused !== undefined && (write.seenByPerson === true || write.landedAs !== undefined)
  )
}

function replayAfterReapproval(
  queue: readonly QueuedWrite[],
  revokedKey: string,
  newKey: string,
  newestCkv: number,
  newEntryId: (index: number) => string
): QueuedWrite[] {
  return queue.flatMap((write, index) => {
    if (write.author !== revokedKey || write.refused !== 'SYNC_AUTHOR_REVOKED') return [write]
    // Already replayed (a restart re-ran this): never queue the change twice.
    if (write.landedAs || queue.some((other) => other.replaces === write.entryId)) return [write]
    // Queuing is not landing: the refused row stays undiscardable until the ack (R8).
    return [
      write,
      { entryId: newEntryId(index), author: newKey, ckv: newestCkv, replaces: write.entryId },
    ]
  })
}

/**
 * The only transition that marks a replay landed: Adea's append answer for exactly that queued
 * entry, with its seq, applied as one durable step (the replay row leaves the queue and the
 * refused row records `landedAs` and `landedSeq` together). An answer for an unknown entry, or
 * one without a seq, changes nothing.
 */
function acknowledge(
  queue: readonly QueuedWrite[],
  ack: Readonly<{ entryId: string; seq: number }>
): QueuedWrite[] {
  const replay = queue.find((write) => write.entryId === ack.entryId && write.refused === undefined)
  if (!replay || !Number.isSafeInteger(ack.seq) || ack.seq < 1) return [...queue]
  return queue.flatMap((write) => {
    if (write.entryId === replay.entryId) return []
    if (replay.replaces && write.entryId === replay.replaces)
      return [{ ...write, landedAs: replay.entryId, landedSeq: ack.seq }]
    return [write]
  })
}

/** Adea refused the replay itself: it is kept and marked, and the original stays undiscardable. */
function refuse(queue: readonly QueuedWrite[], entryId: string, reason: string): QueuedWrite[] {
  return queue.map((write) => (write.entryId === entryId ? { ...write, refused: reason } : write))
}

const manifest = (throughCkv: number, keyringRevision = 7): Manifest => ({
  fromCkv: 1,
  throughCkv,
  keyringRevision,
})

describe('recovery model: the #1950 write queue', () => {
  test('a device that missed a rotation holds its queue until its keys are current', () => {
    const base = { revoked: false, keyringRevision: 7 }
    // The relay withheld or lost ckv 9 (G5/G6): today resealIfStale would seal under ckv 8, a
    // version a device revoked at the rotation to 9 still holds.
    expect(flushGate({ ...base, held: range(1, 8), manifest: manifest(9) })).toBe('hold_for_keys')
    // A manifest older than the keyring this device verified is a replay: hold.
    expect(flushGate({ ...base, held: range(1, 8), manifest: manifest(8, 6) })).toBe(
      'hold_for_keys'
    )
    expect(flushGate({ ...base, held: range(1, 8), manifest: undefined })).toBe('hold_for_keys')
    expect(flushGate({ ...base, held: range(1, 9), manifest: manifest(9) })).toBe('flush')
    expect(flushGate({ ...base, revoked: true, held: range(1, 9), manifest: manifest(9) })).toBe(
      'revoked'
    )
  })

  test('a refused write is never discarded before the person saw it or its change landed again', () => {
    expect(mayDiscard({ entryId: 'a', author: 'k', ckv: 1, refused: 'SYNC_AUTHOR_REVOKED' })).toBe(
      false
    )
    expect(
      mayDiscard({
        entryId: 'a',
        author: 'k',
        ckv: 1,
        refused: 'SYNC_AUTHOR_REVOKED',
        seenByPerson: true,
      })
    ).toBe(true)
    expect(
      mayDiscard({
        entryId: 'a',
        author: 'k',
        ckv: 1,
        refused: 'SYNC_ENTRY_TOO_LARGE',
        landedAs: 'b',
      })
    ).toBe(true)
    expect(mayDiscard({ entryId: 'a', author: 'k', ckv: 1 })).toBe(false)
  })

  test('after re-approval refused writes replay under the new key; none goes out under the old one', () => {
    const queue: QueuedWrite[] = [
      { entryId: 'sen_1', author: 'dpk_old', ckv: 8, refused: 'SYNC_AUTHOR_REVOKED' },
      { entryId: 'sen_2', author: 'dpk_old', ckv: 8, refused: 'SYNC_ENTRY_TOO_LARGE' },
    ]
    const next = replayAfterReapproval(
      queue,
      'dpk_old',
      'dpk_new',
      11,
      (index) => `sen_new_${index}`
    )
    const sendable = next.filter((write) => write.refused === undefined)
    expect(sendable).toEqual([
      { entryId: 'sen_new_0', author: 'dpk_new', ckv: 11, replaces: 'sen_1' },
    ])
    expect(sendable.some((write) => write.author === 'dpk_old')).toBe(false)
    // Queued, not landed: the revoked write is still listed and still not discardable.
    expect(next.find((write) => write.entryId === 'sen_1')?.landedAs).toBeUndefined()
    expect(mayDiscard(next.find((write) => write.entryId === 'sen_1')!)).toBe(false)
    // A write refused for another reason is not replayed by re-approval and stays.
    expect(mayDiscard(next.find((write) => write.entryId === 'sen_2')!)).toBe(false)
  })

  test("transition: a replay is landed only by Adea's acknowledgement of that exact entry", () => {
    const refused: QueuedWrite = {
      entryId: 'sen_1',
      author: 'dpk_old',
      ckv: 8,
      refused: 'SYNC_AUTHOR_REVOKED',
    }
    const queued = replayAfterReapproval([refused], 'dpk_old', 'dpk_new', 11, () => 'sen_new_0')
    const original = (queue: readonly QueuedWrite[]) =>
      queue.find((write) => write.entryId === 'sen_1')!

    // Crash after queuing, before any answer: a restart re-runs the replay and queues nothing new.
    const restarted = replayAfterReapproval(queued, 'dpk_old', 'dpk_new', 11, () => 'sen_new_1')
    expect(restarted).toEqual(queued)
    expect(mayDiscard(original(restarted))).toBe(false)

    // An answer for another entry, or without a usable seq, lands nothing.
    expect(acknowledge(queued, { entryId: 'sen_other', seq: 9 })).toEqual(queued)
    expect(acknowledge(queued, { entryId: 'sen_new_0', seq: 0 })).toEqual(queued)
    expect(mayDiscard(original(acknowledge(queued, { entryId: 'sen_new_0', seq: 0 })))).toBe(false)

    // The append answer for the replay lands it: one step removes the replay row and records
    // landedAs and landedSeq on the original, which only then becomes discardable.
    const landed = acknowledge(queued, { entryId: 'sen_new_0', seq: 42 })
    expect(landed).toEqual([{ ...refused, landedAs: 'sen_new_0', landedSeq: 42 }])
    expect(mayDiscard(original(landed))).toBe(true)
    // A duplicate answer after that (a resend that landed once) changes nothing.
    expect(acknowledge(landed, { entryId: 'sen_new_0', seq: 42 })).toEqual(landed)
  })

  test('transition: a refused replay leaves the original kept and undiscardable', () => {
    const queued = replayAfterReapproval(
      [{ entryId: 'sen_1', author: 'dpk_old', ckv: 8, refused: 'SYNC_AUTHOR_REVOKED' }],
      'dpk_old',
      'dpk_new',
      11,
      () => 'sen_new_0'
    )
    const after = refuse(queued, 'sen_new_0', 'SYNC_ENTRY_TOO_LARGE')
    expect(after.find((write) => write.entryId === 'sen_new_0')?.refused).toBe(
      'SYNC_ENTRY_TOO_LARGE'
    )
    expect(mayDiscard(after.find((write) => write.entryId === 'sen_1')!)).toBe(false)
    // A refused replay is never acknowledged into landing.
    expect(acknowledge(after, { entryId: 'sen_new_0', seq: 7 })).toEqual(after)
  })

  test('cached keys never widen the flush gate past the signed grant', () => {
    const base = { revoked: false, keyringRevision: 7 }
    const narrowed = { fromCkv: 5, throughCkv: 9, keyringRevision: 7 }
    // The cache still holds ckv 10 from before a re-approval narrowed the grant: hold, so the
    // device never seals under a version its current grant does not name.
    expect(flushGate({ ...base, held: range(1, 10), manifest: narrowed })).toBe('hold_for_keys')
    // Holding only older cached versions is not enough either: 9 must be held.
    expect(flushGate({ ...base, held: range(1, 8), manifest: narrowed })).toBe('hold_for_keys')
    expect(flushGate({ ...base, held: range(5, 9), manifest: narrowed })).toBe('flush')
  })
})

describe('recovery model: transitions', () => {
  const P = 'dpk_primary'

  test('a deferred entry leaves the ledger when its key arrives, and the pull applies past it', () => {
    const log: ModelEntry[] = [
      { seq: 1, ckv: 1, author: P, kind: 'put' },
      { seq: 2, ckv: 2, author: P, kind: 'put' },
      { seq: 3, ckv: 2, author: P, kind: 'put' },
    ]
    const grant = { fromCkv: 1, throughCkv: 2, revoked: false }
    // Withheld: ckv 2 is in the grant, but the relay did not serve it.
    let state = recoveryPull(fresh(), log, grant, range(1, 1), P)
    expect(state.status).toBe('keys_withheld')
    expect(state.applied).toBe(1)
    expect(state.deferred.map((entry) => entry.seq)).toEqual([2, 3])
    // ckv 2 arrives: both entries open, leave the ledger, and are applied in order.
    state = recoveryPull(state, log, grant, range(1, 2), P)
    expect(state).toEqual({ applied: 3, deferred: [], outsideGrant: [], status: 'current' })
  })

  test('waiting_for_keys clears once the next rotation is granted and fetched', () => {
    const log: ModelEntry[] = [
      { seq: 1, ckv: 4, author: P, kind: 'put' },
      { seq: 2, ckv: 5, author: P, kind: 'put' },
    ]
    let state = recoveryPull(
      fresh(),
      log,
      { fromCkv: 1, throughCkv: 4, revoked: false },
      range(1, 4),
      P
    )
    expect(state.status).toBe('waiting_for_keys')
    expect(state.deferred.map((entry) => entry.seq)).toEqual([2])
    state = recoveryPull(state, log, { fromCkv: 1, throughCkv: 5, revoked: false }, range(1, 5), P)
    expect(state).toEqual({ applied: 2, deferred: [], outsideGrant: [], status: 'current' })
  })

  test('a deferred entry the log stops serving stays deferred: nothing leaves the ledger unseen', () => {
    const full: ModelEntry[] = [
      { seq: 1, ckv: 1, author: P, kind: 'put' },
      { seq: 2, ckv: 2, author: P, kind: 'put' },
    ]
    const grant = { fromCkv: 1, throughCkv: 2, revoked: false }
    let state = recoveryPull(fresh(), full, grant, range(1, 1), P)
    expect(state.deferred.map((entry) => entry.seq)).toEqual([2])
    // The server now omits seq 2. The key arriving does not clear an entry this pull never opened.
    state = recoveryPull(state, [full[0]!], grant, range(1, 2), P)
    expect(state.deferred.map((entry) => entry.seq)).toEqual([2])
    expect(state.applied).toBe(1)
    expect(state.status).not.toBe('current')
  })

  test('partial key arrival advances the recovered prefix before a later gap', () => {
    const log: ModelEntry[] = [
      { seq: 1, ckv: 1, author: P, kind: 'put' },
      { seq: 2, ckv: 2, author: P, kind: 'put' },
      { seq: 3, ckv: 3, author: P, kind: 'put' },
    ]
    const grant = { fromCkv: 1, throughCkv: 3, revoked: false }
    const blocked = recoveryPull(fresh(), log, grant, new Set([2]), P)
    expect(blocked.applied).toBe(0)
    expect(blocked.deferred.map((entry) => entry.seq)).toEqual([1, 3])

    const held = new Set([1, 2])
    const recovered = recoveryPull(blocked, log, grant, held, P)
    expect(recovered).toEqual(recoveryPull(fresh(), log, grant, held, P))
    expect(recovered.applied).toBe(2)
    expect(recovered.deferred.map((entry) => entry.seq)).toEqual([3])
    expect(recovered.status).toBe('keys_withheld')
    expect(recoveryPull(recovered, log, grant, held, P)).toEqual(recovered)

    const complete = recoveryPull(recovered, log, grant, range(1, 3), P)
    expect(complete.applied).toBe(3)
    expect(complete.deferred).toEqual([])
    expect(complete.status).toBe('current')
  })

  test('an omitted earlier gap blocks progress even when later deferred entries reopen', () => {
    const log: ModelEntry[] = [
      { seq: 1, ckv: 1, author: P, kind: 'put' },
      { seq: 2, ckv: 2, author: P, kind: 'put' },
      { seq: 3, ckv: 3, author: P, kind: 'put' },
    ]
    const grant = { fromCkv: 1, throughCkv: 3, revoked: false }
    const blocked = recoveryPull(fresh(), log, grant, new Set([2]), P)
    const recovered = recoveryPull(blocked, log.slice(1), grant, range(1, 3), P)
    expect(recovered.applied).toBe(0)
    expect(recovered.deferred.map((entry) => entry.seq)).toEqual([1])
    expect(recovered.status).not.toBe('current')
  })

  test('a cached key below the grant floor never opens an entry; it stays below grant', () => {
    const log: ModelEntry[] = [
      { seq: 1, ckv: 2, author: P, kind: 'put' },
      { seq: 2, ckv: 6, author: P, kind: 'put' },
    ]
    // Re-approved with a new key whose grant starts at 5; the local cache still holds ckv 2.
    const grant = { fromCkv: 5, throughCkv: 6, revoked: false }
    let state = recoveryPull(fresh(), log, grant, new Set([2, 5, 6]), P)
    expect(state.status).toBe('needs_checkpoint')
    expect(state.applied).toBe(0)
    expect(state.deferred.map((entry) => entry.seq)).toEqual([1])
    // Only a primary checkpoint covers it, and it is then listed as outside the grant.
    state = recoveryPull(
      state,
      [...log, { seq: 3, ckv: 6, author: P, kind: 'checkpoint', throughSeq: 2 }],
      grant,
      new Set([2, 5, 6]),
      P
    )
    expect(state.status).toBe('current')
    expect(state.outsideGrant).toEqual([{ seq: 1, coveredBy: 3 }])
  })

  test('a cached key past a stale manifest does not open: it waits for the manifest', () => {
    const log: ModelEntry[] = [{ seq: 1, ckv: 7, author: P, kind: 'put' }]
    const state = recoveryPull(
      fresh(),
      log,
      { fromCkv: 1, throughCkv: 6, revoked: false },
      range(1, 7),
      P
    )
    expect(state.status).toBe('waiting_for_keys')
    expect(state.applied).toBe(0)
  })
})
