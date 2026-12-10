// The verdict of the multi-conversation chat soak (#536): bounded memory, disk and descriptors.
//
// The driver (scripts/performance/chat-multi-conversation-soak.ts) samples the process while conversations
// stream. This module judges the samples, so the rule is pinned by unit tests and cannot drift.
//
// The rule: once the event log holds its full retention bound (samples marked `atBound`), and
// past a further warm-up quarter of those samples, every resource must stay flat. The last quarter's median may exceed the second quarter's median by at most the slack
// allowed for that resource (for disk, the quarters' peaks: the event journal is a sawtooth between
// compactions), and no single sample may pass its hard ceiling. A run with too few
// samples to have a steady state is `inconclusive`, never a pass.

/** One sample of the soaked process, and whether the event log already held its full bound. */
export interface ChatSoakSample {
  heapBytes: number
  rssBytes: number
  diskBytes: number
  /** Null where the platform could not report an open-descriptor count. */
  descriptors: number | null
  /** False while the log is still filling: such a sample is not part of the steady state. */
  atBound?: boolean
}

/** A sample whose descriptor count was read, so a descriptor rule can be applied to it. */
interface CountedChatSoakSample extends ChatSoakSample {
  descriptors: number
}

/** The slack one soak run allows before a resource counts as growing. */
export interface ChatSoakLimits {
  readonly heapGrowthBytes: number
  readonly rssGrowthBytes: number
  readonly diskGrowthRatio: number
  readonly descriptorGrowth: number
  readonly heapCeilingBytes: number
  readonly diskCeilingBytes: number
  readonly descriptorCeiling: number
}

/** What the judge answers. The measurement report is absent while a run had no steady state. */
export interface ChatSoakVerdict {
  status: 'inconclusive' | 'passed' | 'failed'
  problems: string[]
  /** How many samples the run took, and how many of them were at the log's bound. */
  samples?: number
  steadySamples?: number
  /** The measured growth across the steady state, in bytes. */
  heapGrowthBytes?: number
  rssGrowthBytes?: number
  diskGrowthBytes?: number
  descriptorGrowth?: number | null
  descriptorsCounted?: boolean
  /** The largest single sample of each resource. */
  heapMaxBytes?: number
  diskMaxBytes?: number
  descriptorMax?: number | null
  limits?: ChatSoakLimits
}

export const SOAK_LIMITS: ChatSoakLimits = Object.freeze({
  /** Heap after a forced collection: 16 MiB of growth across the steady state. */
  heapGrowthBytes: 16 * 1024 * 1024,
  /** Resident set: 48 MiB of growth (allocator and JIT noise rides on top of the heap). */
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

function median(values: readonly number[]): number {
  if (values.length === 0) return 0
  // The array is a copy, so sorting it in place is the same result as
  // `toSorted`; the ES2022 library target has no `toSorted`.
  // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

const isCounted = (sample: ChatSoakSample): sample is CountedChatSoakSample =>
  sample.descriptors !== null

export function judgeChatSoak(
  allSamples: readonly ChatSoakSample[],
  limits: Partial<ChatSoakLimits> = {}
): ChatSoakVerdict {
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
  const growth = (key: 'heapBytes' | 'rssBytes') =>
    median(late.map((sample) => sample[key])) - median(early.map((sample) => sample[key]))
  const problems: string[] = []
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
  const counted = samples.every(isCounted)
  const descriptorGrowth = counted
    ? median(late.filter(isCounted).map((sample) => sample.descriptors)) -
      median(early.filter(isCounted).map((sample) => sample.descriptors))
    : null
  if (descriptorGrowth !== null && descriptorGrowth > bound.descriptorGrowth)
    problems.push(`${descriptorGrowth} more open descriptors at the end than in the steady state`)
  const heapMax = Math.max(...samples.map((sample) => sample.heapBytes))
  const diskMax = Math.max(...samples.map((sample) => sample.diskBytes))
  const descriptorMax = counted
    ? Math.max(...samples.filter(isCounted).map((sample) => sample.descriptors))
    : null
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
