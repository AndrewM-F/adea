// fs.watch is a latency hint, not a complete journal. This bounded, metadata-only
// observer detects missed local edits without polling the cloud or reading file bodies.
import { lstat, opendir, realpath } from 'node:fs/promises'
import { join } from 'node:path'

import { syncFileMetadata } from './folder'
import { isIgnoredName, syncPathSegments } from './paths'

export const PI_RECONCILE_LIMITS = {
  intervalMs: 1_000,
  errorRetryMs: 60_000,
  entriesPerSlice: 128,
  maxEntries: 10_000,
} as const

type Identity = { dev: bigint; ino: bigint }
export type MetadataSnapshot = Map<string, string>
export type ReconcileCode =
  | 'SYNC_RECONCILE_LIMIT'
  | 'SYNC_RECONCILE_UNAVAILABLE'
  | 'SYNC_RECONCILE_ROOT_CHANGED'

class ReconcileFailure extends Error {
  constructor(readonly code: ReconcileCode) {
    super(code)
  }
}

/** A partial/error snapshot is never interpreted as an empty folder. */
export async function scanSyncMetadata(
  root: string,
  identity: Identity,
  stopped: () => boolean,
  limits: { entriesPerSlice: number; maxEntries: number } = PI_RECONCILE_LIMITS
): Promise<MetadataSnapshot | undefined> {
  const snapshot: MetadataSnapshot = new Map()
  const pending = ['']
  let count = 0
  const checkRoot = async () => {
    const stat = await lstat(root, { bigint: true })
    if (!stat.isDirectory() || stat.dev !== identity.dev || stat.ino !== identity.ino)
      throw new ReconcileFailure('SYNC_RECONCILE_ROOT_CHANGED')
  }
  await checkRoot()
  while (pending.length && !stopped()) {
    const relative = pending.pop()!
    const directory = relative ? join(root, relative) : root
    // Reject links in any ancestor and replacement while opening/reading a directory.
    if ((await realpath(directory)) !== directory)
      throw new ReconcileFailure('SYNC_RECONCILE_UNAVAILABLE')
    const before = await lstat(directory, { bigint: true })
    if (!before.isDirectory()) throw new ReconcileFailure('SYNC_RECONCILE_UNAVAILABLE')
    if (stopped()) return undefined
    const handle = await opendir(directory, { bufferSize: 32 })
    try {
      while (!stopped()) {
        const entry = await handle.read()
        if (!entry) break
        if (++count > limits.maxEntries) throw new ReconcileFailure('SYNC_RECONCILE_LIMIT')
        // Count ignored entries too: a directory full of noise must remain bounded.
        if (count % limits.entriesPerSlice === 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0))
          if (stopped()) return undefined
        }
        if (isIgnoredName(entry.name) || entry.isSymbolicLink()) continue
        const path = relative ? `${relative}/${entry.name}` : entry.name
        if (!syncPathSegments(path)) continue
        const stat = await lstat(join(directory, entry.name), { bigint: true })
        if (stopped()) return undefined
        if (stat.isDirectory()) pending.push(path)
        else if (stat.isFile()) {
          snapshot.set(path, syncFileMetadata(stat))
        }
      }
    } finally {
      await handle.close()
    }
    const after = await lstat(directory, { bigint: true })
    if (!after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino)
      throw new ReconcileFailure('SYNC_RECONCILE_UNAVAILABLE')
  }
  if (stopped()) return undefined
  await checkRoot()
  return stopped() ? undefined : snapshot
}

function equalSnapshots(a: MetadataSnapshot, b: MetadataSnapshot): boolean {
  return a.size === b.size && [...a].every(([path, signature]) => b.get(path) === signature)
}

export function createSyncReconciler(input: {
  root: string
  identity: Identity
  /** Request a coalesced sync for changed metadata or an unverifiable native hint. */
  onChange(): void
  onError(code: ReconcileCode): void
  /** Internal testing seams; production uses the bounded metadata scanner above. */
  scan?: typeof scanSyncMetadata
  intervalMs?: number
  errorRetryMs?: number
}) {
  let stopped = false
  let started = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let previous: MetadataSnapshot | undefined
  let lastFailure: ReconcileCode | undefined
  let nativeHint = false
  const scan = input.scan ?? scanSyncMetadata
  async function run() {
    const hintedBeforeScan = nativeHint
    nativeHint = false
    try {
      const snapshot = await scan(input.root, input.identity, () => stopped)
      if (stopped) return
      if (!snapshot) throw new ReconcileFailure('SYNC_RECONCILE_UNAVAILABLE')
      lastFailure = undefined
      const changed = previous === undefined || !equalSnapshots(previous, snapshot)
      previous = snapshot
      // One initial reconciliation closes the race with the startup sync's scan.
      if (changed) input.onChange()
    } catch (error) {
      if (stopped) return
      const code = error instanceof ReconcileFailure ? error.code : 'SYNC_RECONCILE_UNAVAILABLE'
      if (lastFailure !== code) input.onError(code)
      lastFailure = code
      // An incomplete snapshot cannot disprove a native event. Preserve the
      // original coalesced native path for oversized/unavailable trees.
      if (hintedBeforeScan || nativeHint) input.onChange()
      nativeHint = false
    } finally {
      // Delay from completion, never from start: slow I/O cannot overlap scans.
      if (!stopped)
        timer = setTimeout(
          () => void run(),
          lastFailure
            ? (input.errorRetryMs ?? PI_RECONCILE_LIMITS.errorRetryMs)
            : (input.intervalMs ?? PI_RECONCILE_LIMITS.intervalMs)
        )
    }
  }
  return {
    start() {
      if (started || stopped) return
      started = true
      void run()
    },
    notifyNativeEvent() {
      if (!started || stopped) return
      if (lastFailure) {
        // Keep the scanner's error backoff; the engine bounds this native fallback
        // with its existing coalescer and single-flight sync round.
        input.onChange()
      } else {
        // The next already-scheduled bounded scan checks the hint. Retain hints
        // arriving during a scan for its successor, without starting extra scans.
        nativeHint = true
      }
    },
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      previous = undefined
      nativeHint = false
    },
  }
}

/** A leading-edge window, not a resettable quiet-period debounce. */
export function createSyncTrigger(run: () => void, delayMs: number) {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  return {
    notify() {
      if (stopped || timer) return
      timer = setTimeout(() => {
        timer = undefined
        if (!stopped) run()
      }, delayMs)
    },
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = undefined
    },
  }
}
