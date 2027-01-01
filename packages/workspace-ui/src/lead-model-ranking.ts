import type { ApiModelCostLatency } from '@adea-ai/api-client/model-connections'

import type { SelectableModel } from './lead-model-state'

type Ranked = SelectableModel & { costLatency: ApiModelCostLatency }

/** Scales a value to [1, 2] within the set; a set with one distinct value scales to 1. */
function normalizer(values: readonly number[]): (value: number) => number {
  const min = Math.min(...values)
  const span = Math.max(...values) - min
  return (value) => (span === 0 ? 1 : 1 + (value - min) / span)
}

const idOf = (model: SelectableModel) =>
  `${model.choice.providerModel}\u0000${model.choice.connectionRef}`

/**
 * How the model pickers are ordered: best mix of price and speed first. The order is the
 * `balanced` one of the Control Plane's `rankModelCandidates`: scaled price times scaled latency,
 * then quality tier, then the model. Both are scaled within the listed set, so one outlier cannot
 * dominate and the result does not depend on units. It only orders models the machine already
 * reported as ready; it never admits one or changes a pick. A model with no price on record is
 * never guessed at: it follows every ranked model, in the order the machine listed it.
 */
export function rankSelectableModels(models: readonly SelectableModel[]): SelectableModel[] {
  const ranked = models.filter((model): model is Ranked => model.costLatency !== undefined)
  const unranked = models.filter((model) => model.costLatency === undefined)
  const price = normalizer(ranked.map((model) => model.costLatency.priceMicrosPerMillionTokens))
  const latency = normalizer(ranked.map((model) => model.costLatency.latencyMs))
  const keyed = ranked.map((model) => ({
    model,
    key:
      price(model.costLatency.priceMicrosPerMillionTokens) * latency(model.costLatency.latencyMs),
  }))
  keyed.sort((left, right) => {
    if (left.key !== right.key) return left.key - right.key
    const quality = right.model.costLatency.qualityTier - left.model.costLatency.qualityTier
    if (quality !== 0) return quality
    const [a, b] = [idOf(left.model), idOf(right.model)]
    return a < b ? -1 : a > b ? 1 : 0
  })
  return [...keyed.map(({ model }) => model), ...unranked]
}

/** "$3.50 per 1M tokens · about 1.2 s (measured here)": what a picker says beside a model. */
export function modelCostLatencyHint(costLatency: ApiModelCostLatency | undefined): string {
  if (!costLatency) return ''
  const dollars = costLatency.priceMicrosPerMillionTokens / 1_000_000
  const price = `$${dollars.toFixed(dollars >= 0.1 ? 2 : 3)} per 1M tokens`
  const ms = costLatency.latencyMs
  const speed = ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`
  return `${price} · about ${speed} (${costLatency.latencySource === 'measured' ? 'measured here' : 'estimated'})`
}
