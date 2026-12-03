// The coordinator's checkpoint writer (sync-compaction design 2.7, rollout step 4): the keyring's
// first manager writes them (index.ts). A checkpoint is a manager-signed log entry naming a sealed snapshot of every live head in every namespace
// through `throughSeq`; once Adea registers it, a device whose cursor the Control Plane prunes past
// adopts it instead of reading the whole log (device-sync.ts `pull`). Pruning itself stays a
// Control Plane concern: this only writes and registers checkpoints.
//
// It is off unless turned on (`ADEA_SYNC_CHECKPOINTS=on`), and even then it writes only while the
// rollout gate holds: every unrevoked device in the keyring reports an app version that reads
// checkpoints (at or beyond the configured first compatible release). A Control Plane without
// the checkpoint routes (from before CP !84) answers the first read as unavailable and the writer backs off.
//
// The view it writes from is kept beside the folder state (components/pi-sync/<ws>.checkpoint.json,
// owner-only): per item the opened entries that still fold, each with the log seq it was read at,
// the cursor they reach, and the checkpoint in flight. It holds paths and sealed data keys, never
// a key or a byte of content, like the folder state. Every step is idempotent: a crash before the
// pending record is saved leaves only unreferenced objects (the Control Plane's sweep frees them),
// and a crash after it resumes at the append or the registration.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { AuthorizedSenderKeyring } from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  encodeSyncSnapshot,
  newSyncEntryId,
  type SignedSyncEntry,
} from '@adea-ai/runtime-gateway-protocol/device-sync'
import { sha256 } from '@adea-ai/runtime-gateway-protocol/device-relay'
import { isReleaseVersion, versionLessThan } from '@adea-ai/app-framework/release-version'

import type { createDeviceSync } from '@adea-ai/api-client/device-sync'
import {
  compactSyncedEntries,
  syncSnapshotItems,
  type SeqSyncEntry,
} from '@adea-ai/api-client/synced-library'
import { codeOf, type PulledLog } from './engine'
import { createPiSyncStateWriter } from './state'

/** Versions through 0.139.0 predate this reader. The actual first compatible release is configured after it ships. */
export const PI_SYNC_CHECKPOINT_READER_FLOOR = '0.140.0'
/** Entries past the latest checkpoint that call for a new one. */
export const PI_SYNC_CHECKPOINT_ENTRIES = 5_000
/** A checkpoint older than this is replaced once the head has moved. */
export const PI_SYNC_CHECKPOINT_MAX_AGE_MS = 7 * 24 * 60 * 60_000
/** At most one checkpoint this often, except after a content key rotation. */
export const PI_SYNC_CHECKPOINT_MIN_INTERVAL_MS = 60 * 60_000
/** How long a replaced snapshot stays, for readers that fetched it just before. */
export const PI_SYNC_SNAPSHOT_RELEASE_MS = 24 * 60 * 60_000
/** Delete heads newer than this are kept in a snapshot (the Control Plane's retention window). */
export const PI_SYNC_TOMBSTONE_MS = 90 * 24 * 60 * 60_000
/** How long the writer waits after the Control Plane could not serve checkpoints, or the gate shut. */
export const PI_SYNC_CHECKPOINT_BACKOFF_MS = 60 * 60_000

/** Whether checkpoints are turned on for this process: off unless `ADEA_SYNC_CHECKPOINTS=on`. */
export function piSyncCheckpointsEnabled(
  environment: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return environment.ADEA_SYNC_CHECKPOINTS?.trim() === 'on'
}

/** The first released reader version must be named explicitly after it is known. */
export function piSyncCheckpointReaderVersion(
  environment: Readonly<Record<string, string | undefined>> = process.env
): string | undefined {
  const version = environment.ADEA_SYNC_CHECKPOINT_READER_VERSION?.trim()
  return isReleaseVersion(version) && !versionLessThan(version, PI_SYNC_CHECKPOINT_READER_FLOOR)
    ? version
    : undefined
}

/** The fixed item id of a workspace's checkpoint chain, the same on every manager. */
export async function piSyncCheckpointItemId(controlPlaneWorkspaceId: string): Promise<string> {
  const digest = await sha256(
    new TextEncoder().encode(`adea-sync-checkpoints:${controlPlaneWorkspaceId}`)
  )
  return `sit_${digest.replace(/^sha256:/, '').slice(0, 32)}`
}

/** A runtime node as Adea lists the workspace's machines. */
export type PiSyncRuntimeNode = Readonly<{
  controlPlaneRuntimeNodeRefId: string | null
  softwareVersion: string
}>

/**
 * The rollout gate (design 2.12, step 4): true only when every unrevoked device key in the keyring
 * belongs to a machine Adea lists with an app version at or past `minVersion`. A device Adea does
 * not list counts as old. Browser and phone sessions run the web app Adea serves, which is current.
 */
export function checkpointReadersCurrent(
  keyring: Pick<AuthorizedSenderKeyring, 'entries'>,
  nodes: readonly PiSyncRuntimeNode[],
  minVersion: string
): boolean {
  if (!isReleaseVersion(minVersion) || versionLessThan(minVersion, PI_SYNC_CHECKPOINT_READER_FLOOR))
    return false
  return keyring.entries
    .filter((entry) => entry.kind === 'device' && entry.revokedAt === undefined)
    .every((entry) =>
      nodes.some(
        (node) =>
          node.controlPlaneRuntimeNodeRefId === entry.deviceId &&
          isReleaseVersion(node.softwareVersion) &&
          !versionLessThan(node.softwareVersion, minVersion)
      )
    )
}

export function piSyncCheckpointViewPath(dataDir: string, controlPlaneWorkspaceId: string): string {
  return join(dataDir, 'components', 'pi-sync', `${controlPlaneWorkspaceId}.checkpoint.json`)
}

/** The client calls the writer makes; the engine's client has them all. */
export type PiSyncCheckpointClient = Pick<
  ReturnType<typeof createDeviceSync>,
  | 'pull'
  | 'checkpoint'
  | 'resealDataKey'
  | 'syncAuthorities'
  | 'uploadSnapshot'
  | 'sealCheckpoint'
  | 'appendSealed'
  | 'registerCheckpoint'
  | 'release'
  | 'contentKeyVersion'
>

type Pending = {
  entryId: string
  throughSeq: number
  prev: { entryId: string; throughSeq: number } | null
  /** The sealed, signed entry, resent exactly as it is. */
  signed: SignedSyncEntry
  /** Every snapshot object, the first named by the entry, the rest by the registration. */
  objectIds: string[]
  ckv: number
  appended: boolean
}

type View = {
  version: 1
  /** The highest log seq the entries reach. */
  cursor: number
  entries: SeqSyncEntry[]
  /** The latest checkpoint this writer saw registered. */
  latest?: { entryId: string; throughSeq: number; ckv: number; objectIds: string[] }
  pending?: Pending
  /** When this device last wrote a checkpoint (ms). */
  writtenAt?: number
  /** Snapshot objects of replaced checkpoints, released once old enough. */
  retired: { objectIds: string[]; at: number }[]
}

const emptyView = (): View => ({ version: 1, cursor: 0, entries: [], retired: [] })

function readView(path: string): View {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyView()
    throw error
  }
  const value = JSON.parse(text) as View
  if (
    value?.version !== 1 ||
    !Number.isSafeInteger(value.cursor) ||
    !Array.isArray(value.entries) ||
    !Array.isArray(value.retired)
  )
    throw new Error('SYNC_STATE_INVALID')
  return value
}

/** The pulled entries, each with the log seq it was read at. */
function seqd(pulled: PulledLog): SeqSyncEntry[] {
  const seqs = new Map(pulled.sealed.map((entry) => [entry.entryId, entry.seq]))
  return pulled.entries.flatMap((entry) => {
    const seq = seqs.get(entry.entryId)
    return seq === undefined ? [] : [{ ...entry, seq }]
  })
}

export function createPiSyncCheckpointer(
  options: Readonly<{
    statePath: string
    controlPlaneWorkspaceId: string
    /** This device's key, a manager's: the engine runs the writer on the coordinator only. */
    keyId: string
    /** Whether writing is turned on (`piSyncCheckpointsEnabled`); off by default. */
    enabled: () => boolean
    /** The rollout gate (`checkpointReadersCurrent` over Adea's machine list). */
    readersCurrent: () => Promise<boolean>
    now?: () => Date
    log?: (code: string) => void
  }>
) {
  const now = options.now ?? (() => new Date())
  const log = options.log ?? ((code: string) => console.warn(`[pi-sync] ${code}`))
  const writer = createPiSyncStateWriter(options.statePath)
  let view: View | undefined
  // The furthest seq the folder engine read, so the view reads the log itself only when behind.
  let seen = 0
  let waiting = false
  let dirty = false
  let notBefore = Number.NEGATIVE_INFINITY
  const current = () => (view ??= readView(options.statePath))
  const touched = new Set<string>()

  function add(state: View, entries: readonly SeqSyncEntry[]) {
    for (const entry of entries) touched.add(entry.itemId)
    state.entries.push(...entries)
  }

  /** Keeps per touched item only what still folds (`compactSyncedEntries` keeps the objects). */
  function compact(state: View) {
    if (touched.size === 0) return
    const kept = new Set(
      compactSyncedEntries(state.entries.filter((entry) => touched.has(entry.itemId)))
    )
    state.entries = state.entries.filter((entry) => !touched.has(entry.itemId) || kept.has(entry))
    touched.clear()
  }

  function take(state: View, pulled: PulledLog, from: number) {
    seen = Math.max(seen, pulled.cursor)
    waiting = pulled.waitingForKey
    if (pulled.base) {
      const base = pulled.base
      state.entries = []
      add(
        state,
        base.heads.flatMap((head) => {
          const seq = base.headSeqs[head.entryId]
          return seq === undefined ? [] : [{ ...head, seq }]
        })
      )
    } else if (state.cursor !== from || pulled.cursor <= from) return
    add(state, seqd(pulled))
    state.cursor = pulled.cursor
    dirty = true
  }

  async function save() {
    if (!view || !dirty) return
    compact(view)
    dirty = false
    writer.write(`${JSON.stringify(view)}\n`)
    try {
      await writer.idle()
    } catch (error) {
      dirty = true
      throw error
    }
  }

  async function readersReady() {
    if (await options.readersCurrent().catch(() => false)) return true
    log('SYNC_CHECKPOINT_GATE_CLOSED')
    notBefore = now().getTime() + PI_SYNC_CHECKPOINT_BACKOFF_MS
    return false
  }

  /** Registers the pending checkpoint, settling a lost race (compare-and-set) cleanly. */
  async function register(state: View, sync: PiSyncCheckpointClient, pending: Pending) {
    if (!(await readersReady())) return false
    if (!pending.appended) {
      await sync.appendSealed(pending.signed)
      pending.appended = true
      dirty = true
      await save()
    }
    // The rollout gate can close while an append is in flight or while pending work waits on disk.
    if (!(await readersReady())) return false
    try {
      await sync.registerCheckpoint({
        entryId: pending.entryId,
        throughSeq: pending.throughSeq,
        prevEntryId: pending.prev?.entryId ?? null,
        ...(pending.objectIds.length > 1 ? { partObjectIds: pending.objectIds.slice(1) } : {}),
      })
    } catch (error) {
      if (codeOf(error) !== 'SYNC_CHECKPOINT_CONFLICT') throw error
      const answer = await sync.checkpoint()
      if (answer.checkpoint?.entryId !== pending.entryId) {
        // Another registration won this `prev`: this one is dropped, and its objects released.
        log('SYNC_CHECKPOINT_CONFLICT')
        await sync.release(pending.objectIds).catch((failure: unknown) => log(codeOf(failure)))
        delete state.pending
        dirty = true
        await save()
        return false
      }
    }
    if (state.latest) state.retired.push({ objectIds: state.latest.objectIds, at: now().getTime() })
    state.latest = {
      entryId: pending.entryId,
      throughSeq: pending.throughSeq,
      ckv: pending.ckv,
      objectIds: pending.objectIds,
    }
    state.writtenAt = now().getTime()
    delete state.pending
    dirty = true
    await save()
    return true
  }

  /** Releases replaced snapshots once they have been replaced for long enough. */
  async function releaseRetired(state: View, sync: PiSyncCheckpointClient) {
    const at = now().getTime()
    const due = state.retired.filter((entry) => at - entry.at >= PI_SYNC_SNAPSHOT_RELEASE_MS)
    if (due.length === 0) return
    await sync.release(due.flatMap((entry) => entry.objectIds))
    state.retired = state.retired.filter((entry) => !due.includes(entry))
    dirty = true
  }

  async function write(sync: PiSyncCheckpointClient): Promise<boolean> {
    const state = current()
    if (now().getTime() < notBefore) return false
    if (state.pending) {
      return register(state, sync, state.pending)
    }
    await releaseRetired(state, sync)
    // Adea's view of the chain: what `prev` must name, and whether one is due.
    let answer: Awaited<ReturnType<PiSyncCheckpointClient['checkpoint']>>
    try {
      answer = await sync.checkpoint()
    } catch (error) {
      // A Control Plane from before compaction has no such route: stay off for a while.
      log(`SYNC_CHECKPOINT_UNAVAILABLE`)
      log(codeOf(error))
      notBefore = now().getTime() + PI_SYNC_CHECKPOINT_BACKOFF_MS
      return false
    }
    const registered = answer.checkpoint
    if (registered && registered.entryId !== state.latest?.entryId)
      state.latest = {
        entryId: registered.entryId,
        throughSeq: registered.throughSeq,
        ckv: registered.ckv,
        objectIds: [...registered.objectIds, ...registered.partObjectIds],
      }
    const latest = registered ? state.latest : undefined
    // Catch the view up with the log (its first run included).
    if (state.cursor < Math.max(seen, answer.headSeq)) {
      const pulled = await sync.pull(state.cursor)
      take(state, pulled, state.cursor)
      await save()
    }
    if (waiting) return false
    const head = state.cursor
    const newest = (await sync.contentKeyVersion()) ?? 0
    const rotated = latest !== undefined && newest > latest.ckv
    const at = now().getTime()
    const due =
      !latest ||
      rotated ||
      head - latest.throughSeq >= PI_SYNC_CHECKPOINT_ENTRIES ||
      (head > latest.throughSeq &&
        at - Date.parse(registered!.registeredAt) >= PI_SYNC_CHECKPOINT_MAX_AGE_MS)
    if (!due || head === 0 || head <= (latest?.throughSeq ?? 0)) return false
    if (
      !rotated &&
      at - (state.writtenAt ?? Number.NEGATIVE_INFINITY) < PI_SYNC_CHECKPOINT_MIN_INTERVAL_MS
    )
      return false
    if (!(await readersReady())) return false
    const entryId = newSyncEntryId()
    const prev = latest ? { entryId: latest.entryId, throughSeq: latest.throughSeq } : null
    const items = await syncSnapshotItems(state.entries, {
      // Whose rewraps count: the current keyring's managers, a former one's only under a version
      // placed before it stopped managing (`syncManagerActCounts`).
      ...(await sync.syncAuthorities()),
      tombstonesSinceMs: at - PI_SYNC_TOMBSTONE_MS,
      reseal: (objectId, dataKey) => sync.resealDataKey(objectId, dataKey),
    })
    const bytes = encodeSyncSnapshot({
      format: 'adea.sync-snapshot',
      version: 1,
      workspaceId: options.controlPlaneWorkspaceId,
      checkpointEntryId: entryId,
      throughSeq: head,
      prev,
      items,
    })
    const parts = await sync.uploadSnapshot(bytes)
    const signed = await sync.sealCheckpoint({
      entryId,
      itemId: await piSyncCheckpointItemId(options.controlPlaneWorkspaceId),
      throughSeq: head,
      prev,
      snapshot: { plaintextSha256: await sha256(bytes), size: bytes.byteLength, parts },
      itemCount: items.length,
      headCount: items.reduce((sum, item) => sum + item.heads.length, 0),
      tombstonesSince: new Date(at - PI_SYNC_TOMBSTONE_MS).toISOString(),
    })
    // The intent is on disk before the entry goes out, so a crash resumes rather than forks.
    state.pending = {
      entryId,
      throughSeq: head,
      prev,
      signed,
      objectIds: parts.map((part) => part.objectId),
      ckv: signed.ckv,
      appended: false,
    }
    dirty = true
    await save()
    return register(state, sync, state.pending)
  }

  return {
    /** What the folder engine pulled after `from`; kept when it continues the view. */
    observe(pulled: PulledLog, from: number) {
      if (!options.enabled()) return
      take(current(), pulled, from)
    },

    /** Writes a checkpoint when one is due and every gate allows; true when it wrote one. */
    async write(sync: PiSyncCheckpointClient): Promise<boolean> {
      if (!options.enabled()) return false
      try {
        return await write(sync)
      } finally {
        await save()
      }
    },
  }
}

export type PiSyncCheckpointer = ReturnType<typeof createPiSyncCheckpointer>
