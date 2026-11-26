/*
 * The browser pane's stream readout: input-to-frame latency and frame rate. A batch that changes
 * the page (a press, a key, text, a wheel) is timed from when the pane sent it to when the first
 * frame that reflects it (`page.inputSequence` at or past its sequence) is on screen. Pointer
 * moves alone are not timed: they often change nothing, and the next frame would be unrelated.
 */

export type StreamStats = Readonly<{
  /** Median of the recent samples, in milliseconds. */
  latencyMs?: number
  /** The most recent sample. */
  lastLatencyMs?: number
  /** Frames drawn in the last second. */
  fps: number
}>

/** Samples the median is taken over. */
const SAMPLES_KEPT = 20
/** A timed batch with no reflecting frame by then changed nothing visible: it is dropped. */
const PENDING_MAX_AGE_MS = 2000
const FPS_WINDOW_MS = 1000

export function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined
  const sorted = values.toSorted((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1]! + sorted[middle]!) / 2
}

export type LatencyTracker = Readonly<{
  /** A batch that should change the page went out at `at`. */
  sent(seq: number, at: number): void
  /** A frame reflecting batches up to `inputSequence` was drawn at `at`; returns new samples. */
  frame(inputSequence: number | undefined, at: number): number[]
  stats(at: number): StreamStats
  reset(): void
}>

export function createLatencyTracker(): LatencyTracker {
  let pending: { seq: number; at: number }[] = []
  let samples: number[] = []
  let frames: number[] = []
  return {
    sent(seq, at) {
      pending.push({ seq, at })
    },
    frame(inputSequence, at) {
      frames.push(at)
      while (frames.length > 0 && at - frames[0]! > FPS_WINDOW_MS) frames.shift()
      pending = pending.filter((entry) => at - entry.at <= PENDING_MAX_AGE_MS)
      if (inputSequence === undefined) return []
      const measured: number[] = []
      pending = pending.filter((entry) => {
        if (entry.seq > inputSequence) return true
        measured.push(Math.max(0, at - entry.at))
        return false
      })
      if (measured.length > 0) {
        samples = [...samples, ...measured].slice(-SAMPLES_KEPT)
      }
      return measured
    },
    stats(at) {
      const recent = frames.filter((time) => at - time <= FPS_WINDOW_MS)
      const latencyMs = median(samples)
      const lastLatencyMs = samples.at(-1)
      return {
        ...(latencyMs === undefined ? {} : { latencyMs: Math.round(latencyMs) }),
        ...(lastLatencyMs === undefined ? {} : { lastLatencyMs: Math.round(lastLatencyMs) }),
        fps: recent.length,
      }
    },
    reset() {
      pending = []
      samples = []
      frames = []
    },
  }
}

/** The page stream's readout: input-to-frame latency (median of recent inputs) and frame rate. */
export function streamStatsLabel(stats: StreamStats | undefined): string {
  if (!stats) return 'No frames yet.'
  const latency =
    stats.latencyMs === undefined
      ? 'Input to frame: no input yet'
      : `Input to frame ${stats.latencyMs} ms`
  return `${latency} · ${stats.fps} fps`
}
