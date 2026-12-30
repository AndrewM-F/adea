/*
 * Incremental metrics transport for the resources sheet.
 *
 * The host keeps bounded metric history (720 points per owner, 24 hours) and
 * answers a full snapshot for `{}`. After the first snapshot the sheet asks
 * only for points at or after its newest `observedAt`, carrying the host's
 * opaque `metricsEpoch`. A restart or an out-of-order history append changes
 * the epoch and makes the host reply with the full listing; a host that does
 * not understand the delta fields also replies full, which shows up as a point
 * older than the requested cursor. Either way the merge replaces history,
 * while an ordinary delta replaces just the suffix at/after the cursor and
 * mirrors the host's per-owner window and 720-point eviction.
 */
import type { ResourceMetric, ResourceSnapshot } from '@adea-ai/types/dev-runtime'

/** Must match the host history bounds in `resources/metrics.ts`. */
export const MAX_METRIC_POINTS_PER_OWNER = 720
export const METRIC_HISTORY_WINDOW_MS = 24 * 60 * 60_000

// Host epochs are opaque UUID:revision values. A deliberately unmatched bootstrap
// epoch asks the host to bind the full next listing to its real epoch.
const BOOTSTRAP_METRICS_EPOCH = 'bootstrap'

export type ResourceSnapshotRequest = Readonly<{
  body: Record<string, unknown>
  /** Present when the request is a delta from the previous snapshot. */
  since?: string
}>

/** The next snapshot request: a full read until there is a newest point to
 * resume from, then an inclusive delta with the host's history epoch. A legacy-shaped
 * initial reply omits the epoch, so bootstrap with an unmatched epoch to obtain a full listing. */
export function resourceSnapshotRequest(
  previous: ResourceSnapshot | undefined
): ResourceSnapshotRequest {
  if (!previous) return { body: {} }
  const newest = previous.metrics.at(-1)?.observedAt
  if (newest === undefined) return { body: {} }
  return {
    body: {
      metricsSince: newest,
      metricsEpoch: previous.metricsEpoch ?? BOOTSTRAP_METRICS_EPOCH,
    },
    since: newest,
  }
}

function compareObservedAt(left: ResourceMetric, right: ResourceMetric): number {
  return left.observedAt < right.observedAt ? -1 : left.observedAt > right.observedAt ? 1 : 0
}

function ordered(points: readonly ResourceMetric[]): readonly ResourceMetric[] {
  for (let index = 1; index < points.length; index += 1) {
    if (points[index]!.observedAt < points[index - 1]!.observedAt) {
      return points.toSorted(compareObservedAt)
    }
  }
  return points
}

/** Whether a delta reply is actually a full listing (a host that ignored the
 * delta fields, or a host reset without an epoch change). */
function containsPointBefore(points: readonly ResourceMetric[], boundary: string): boolean {
  for (const point of points) {
    if (point.observedAt < boundary) return true
  }
  return false
}

function mergeDeltaMetrics(
  previous: readonly ResourceMetric[],
  incomingInput: readonly ResourceMetric[],
  since: string
): readonly ResourceMetric[] {
  if (incomingInput.length === 0) return previous
  const incoming = ordered(incomingInput)
  const previousLastByOwner = new Map<string, string>()
  let prefixEnd = previous.length
  for (let index = 0; index < previous.length; index += 1) {
    const point = previous[index]!
    previousLastByOwner.set(point.ownerId, point.observedAt)
    if (prefixEnd === previous.length && point.observedAt >= since) prefixEnd = index
  }

  // Replay the host's append/drop order. Creating an owner drops every owner
  // whose last point is already outside the 24-hour window; a later sample can
  // recreate one of them. Applying a single final horizon would retain old
  // points for an owner that was dropped and then sampled again in the batch.
  const ownerLastAt = new Map<string, number>()
  for (const [ownerId, lastObservedAt] of previousLastByOwner) {
    ownerLastAt.set(ownerId, Date.parse(lastObservedAt))
  }
  const droppedOwners = new Set<string>()
  const incomingLastAtMs = new Map<string, number>()
  const incomingCount = new Map<string, number>()
  for (const point of incoming) {
    const atMs = Date.parse(point.observedAt)
    const last = ownerLastAt.get(point.ownerId)
    if (last === undefined) {
      const dropHorizon = atMs - METRIC_HISTORY_WINDOW_MS
      for (const [ownerId, ownerLast] of ownerLastAt) {
        if (ownerLast < dropHorizon) {
          ownerLastAt.delete(ownerId)
          droppedOwners.add(ownerId)
        }
      }
      ownerLastAt.set(point.ownerId, atMs)
    } else if (atMs > last) {
      ownerLastAt.set(point.ownerId, atMs)
    }
    const incomingLast = incomingLastAtMs.get(point.ownerId)
    if (incomingLast === undefined || atMs > incomingLast) {
      incomingLastAtMs.set(point.ownerId, atMs)
    }
    incomingCount.set(point.ownerId, (incomingCount.get(point.ownerId) ?? 0) + 1)
  }

  // Window-cache the prefix: every point strictly older than the inclusive
  // cursor stays from the previous snapshot unless evicted below.
  const touchedHorizon = new Map<string, number>()
  for (const [ownerId, lastAtMs] of incomingLastAtMs) {
    touchedHorizon.set(ownerId, lastAtMs - METRIC_HISTORY_WINDOW_MS)
  }
  const prefixCandidates: ResourceMetric[] = []
  const keptPrefixCount = new Map<string, number>()
  for (let index = 0; index < prefixEnd; index += 1) {
    const point = previous[index]!
    const ownerId = point.ownerId
    if (droppedOwners.has(ownerId)) continue
    const horizon = touchedHorizon.get(ownerId)
    if (horizon !== undefined) {
      if (Date.parse(point.observedAt) < horizon) continue
      keptPrefixCount.set(ownerId, (keptPrefixCount.get(ownerId) ?? 0) + 1)
    }
    prefixCandidates.push(point)
  }

  // Incoming points are the newest for their owner; evict the oldest prefix
  // points first when the per-owner cap binds.
  const dropOldest = new Map<string, number>()
  for (const [ownerId, count] of incomingCount) {
    const kept = keptPrefixCount.get(ownerId) ?? 0
    const allowedPrefix = Math.max(0, MAX_METRIC_POINTS_PER_OWNER - count)
    const drop = Math.max(0, kept - allowedPrefix)
    if (drop > 0) dropOldest.set(ownerId, drop)
  }
  let prefix: ResourceMetric[]
  if (dropOldest.size === 0) {
    prefix = prefixCandidates
  } else {
    prefix = []
    for (const point of prefixCandidates) {
      const remaining = dropOldest.get(point.ownerId)
      if (remaining !== undefined && remaining > 0) {
        dropOldest.set(point.ownerId, remaining - 1)
        continue
      }
      prefix.push(point)
    }
  }
  return prefix.length === 0 ? incoming : prefix.concat(incoming)
}

/** Folds the next snapshot reply into the retained one. A full reply (first
 * load, restart, ordering reset, or an older host) replaces the metrics;
 * an ordinary delta replaces the suffix at/after the cursor and prunes to the
 * host's exact 720-point / 24-hour bounds. */
export function applyResourceSnapshot(
  previous: ResourceSnapshot,
  incoming: ResourceSnapshot,
  request: ResourceSnapshotRequest
): ResourceSnapshot {
  if (request.since === undefined) return incoming
  const epochChanged =
    incoming.metricsEpoch !== undefined && incoming.metricsEpoch !== previous.metricsEpoch
  if (epochChanged || containsPointBefore(incoming.metrics, request.since)) {
    return incoming
  }
  const merged = mergeDeltaMetrics(previous.metrics, incoming.metrics, request.since)
  const metricsEpoch = incoming.metricsEpoch ?? previous.metricsEpoch
  return {
    ...incoming,
    metrics: merged,
    ...(metricsEpoch !== undefined ? { metricsEpoch } : {}),
  }
}
