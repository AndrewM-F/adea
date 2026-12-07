// The verdict of the multi-conversation chat soak (#536): bounded memory, disk and descriptors.
//
// The driver (scripts/performance/chat-multi-conversation-soak.mjs) samples the process while conversations
// stream. This module judges the samples, so the rule is pinned by unit tests and cannot drift.
//
// The rule: once the event log holds its full retention bound (samples marked `atBound`), and
// past a further warm-up quarter of those samples, every resource must stay flat. The last quarter's median may exceed the second quarter's median by at most the slack
// allowed for that resource (for disk, the quarters' peaks: the event journal is a sawtooth between
// compactions), and no single sample may pass its hard ceiling. A run with too few
// samples to have a steady state is `inconclusive`, never a pass.

export const SOAK_LIMITS = Object.freeze({
  /** Heap after a forced collection: 16 MiB of growth across the steady state. */
  heapGrowthBytes: 16 * 1024 * 1024,
  /** Resident set: 48 MiB of growth (allocator and JIT noise ride on top of the heap). */
  rssGrowthBytes: 48 * 1024 * 1024,
  /**
   * The event log on disk: 10% over the steady state. The journal grows to about twice its live
   * records between compactions, so disk is judged by each quarter's peak, not its median.
   */
  diskGrowthRatio: 0.1,
  /** Open descriptors: none may leak; 4 allows a transient worker or timer. */
  descriptorGrowth: 4,
  /** Hard ceilings for any single sample. */
  heapCeilingBytes: 512 * 1024 * 1024,
  diskCeilingBytes: 64 * 1024 * 1024,
  descriptorCeiling: 512,
})

export const MIN_STEADY_SAMPLES = 8

function median(values) {
  if (values.length === 0) return 0
  const sorted = values.toSorted((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

/**
 * @param {ReadonlyArray<{ heapBytes: number, rssBytes: number, diskBytes: number, descriptors: number | null, atBound?: boolean }>} allSamples
 * @param {Partial<typeof SOAK_LIMITS>} [limits]
 */
export function judgeChatSoak(allSamples, limits = {}) {
  const bound = { ...SOAK_LIMITS, ...limits }
  // Only samples taken once the event log held its full bound are a steady state: before that
  // the log is still filling, and its growth is the bound being reached, not a leak.
  const samples = allSamples.filter((sample) => sample.atBound !== false)
  const quarter = Math.floor(samples.length / 4)
  if (quarter < MIN_STEADY_SAMPLES / 2)
    return {
      status: 'inconclusive',
      problems: [
        `only ${samples.length} of ${allSamples.length} samples were taken at the event log's bound; a steady state needs at least ${MIN_STEADY_SAMPLES * 2}`,
      ],
    }
  const early = samples.slice(quarter, quarter * 2)
  const late = samples.slice(-quarter)
  const growth = (key) =>
    median(late.map((sample) => sample[key])) - median(early.map((sample) => sample[key]))
  const problems = []
  const heapGrowth = growth('heapBytes')
  const rssGrowth = growth('rssBytes')
  const diskEarly = Math.max(...early.map((sample) => sample.diskBytes))
  const diskGrowth = Math.max(...late.map((sample) => sample.diskBytes)) - diskEarly
  if (heapGrowth > bound.heapGrowthBytes)
    problems.push(`heap grew ${(heapGrowth / 1048576).toFixed(1)} MiB across the steady state`)
  if (rssGrowth > bound.rssGrowthBytes)
    problems.push(
      `resident set grew ${(rssGrowth / 1048576).toFixed(1)} MiB across the steady state`
    )
  if (diskGrowth > Math.max(4096, diskEarly * bound.diskGrowthRatio))
    problems.push(`the event log grew ${diskGrowth} bytes across the steady state`)
  const counted = samples.every((sample) => sample.descriptors !== null)
  const descriptorGrowth = counted ? growth('descriptors') : null
  if (descriptorGrowth !== null && descriptorGrowth > bound.descriptorGrowth)
    problems.push(`${descriptorGrowth} more open descriptors at the end than in the steady state`)
  const heapMax = Math.max(...samples.map((sample) => sample.heapBytes))
  const diskMax = Math.max(...samples.map((sample) => sample.diskBytes))
  const descriptorMax = counted ? Math.max(...samples.map((sample) => sample.descriptors)) : null
  if (heapMax > bound.heapCeilingBytes) problems.push(`heap reached ${heapMax} bytes`)
  if (diskMax > bound.diskCeilingBytes) problems.push(`the event log reached ${diskMax} bytes`)
  if (descriptorMax !== null && descriptorMax > bound.descriptorCeiling)
    problems.push(`${descriptorMax} descriptors were open at once`)
  return {
    status: problems.length ? 'failed' : 'passed',
    problems,
    samples: allSamples.length,
    steadySamples: samples.length,
    heapGrowthBytes: Math.round(heapGrowth),
    rssGrowthBytes: Math.round(rssGrowth),
    diskGrowthBytes: Math.round(diskGrowth),
    descriptorGrowth,
    descriptorsCounted: counted,
    heapMaxBytes: heapMax,
    diskMaxBytes: diskMax,
    descriptorMax,
    limits: bound,
  }
}
