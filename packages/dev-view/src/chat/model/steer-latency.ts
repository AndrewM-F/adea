// Submit-to-ack for steering (adea#451), for the shared latency benchmark (#449). Samples have the
// benchmark's `PhaseSample` shape (`{ phase, startMs, endMs }` on a monotonic clock), so
// `summarizePhaseSamples` (first-reply-latency.ts) reports their p50/p95 with the other phases.
// It measures only how long the host took to answer a steer (accepted, delivered or refused),
// never a provider's reply time. Samples stay in memory on this device: no text, no identifiers.
export const STEER_ACK_PHASE = 'steer.submit_to_ack'
const SAMPLES_MAX = 200

export type PhaseSample = Readonly<{ phase: string; startMs: number; endMs: number }>

const samples: PhaseSample[] = []

export function recordSteerAck(input: Readonly<{ startMs: number; endMs: number }>): void {
  if (!Number.isFinite(input.startMs) || !Number.isFinite(input.endMs)) return
  if (input.endMs < input.startMs) return
  samples.push({ phase: STEER_ACK_PHASE, startMs: input.startMs, endMs: input.endMs })
  if (samples.length > SAMPLES_MAX) samples.splice(0, samples.length - SAMPLES_MAX)
}

export function steerAckSamples(): readonly PhaseSample[] {
  return samples.slice()
}

export function clearSteerAckSamples(): void {
  samples.length = 0
}
