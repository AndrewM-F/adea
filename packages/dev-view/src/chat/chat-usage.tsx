import { createMemo, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { Context, hasContextFigures } from '@adea-ai/ui/components/composites/context'

import type { ChatUsageFigures } from './model/usage'
import { formatUsageCost } from '../usage-app/model'

type UsageContextFigures = Parameters<typeof hasContextFigures>[0]
type UsageCost = NonNullable<ChatUsageFigures['cost']>
type UsageCostView = Readonly<{
  amount: string
  currency: string
  title: string
  text: string
}>

/**
 * The context figures and cost a producer reported for one model. A figure it did not
 * report is not drawn: no context meter without one, no cost line without a cost.
 */
export function ChatUsage(props: { usage: ChatUsageFigures }): JSX.Element {
  const usage = createMemo(() => props.usage)
  let lastUsage: ChatUsageFigures | undefined
  let lastFigures: UsageContextFigures | undefined
  const figures = createMemo<UsageContextFigures>(() => {
    const current = usage()
    if (current === lastUsage && lastFigures !== undefined) return lastFigures
    lastUsage = current
    const used = current.used
    const total = current.total
    const breakdown = current.breakdown
    if (
      lastFigures !== undefined &&
      lastFigures.used === used &&
      lastFigures.total === total &&
      lastFigures.breakdown === breakdown
    )
      return lastFigures
    lastFigures = {
      ...(used !== undefined ? { used } : {}),
      ...(total !== undefined ? { total } : {}),
      ...(breakdown !== undefined ? { breakdown } : {}),
    }
    return lastFigures
  })
  const hasFigures = createMemo(() => hasContextFigures(figures()))
  const costView = createMemo<UsageCostView | undefined>((previous) => {
    const cost: UsageCost | undefined = usage().cost
    if (cost === undefined) return undefined
    const amount = cost.amount
    const currency = cost.currency
    if (previous !== undefined && previous.amount === amount && previous.currency === currency)
      return previous
    return {
      amount,
      currency,
      title: `${amount} ${currency}`,
      text: formatUsageCost(amount, currency),
    }
  })
  return (
    <span class="inline-flex items-center gap-1.5" data-usage-model={usage().model.modelId}>
      <Show when={hasFigures()}>
        <Context {...figures()} />
      </Show>
      <Show when={costView()}>
        {(cost) => (
          <span class="text-xs text-muted-foreground" data-usage-cost="" title={cost().title}>
            Cost {cost().text}
          </span>
        )}
      </Show>
    </span>
  )
}
