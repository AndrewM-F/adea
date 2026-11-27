import { Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { Context, hasContextFigures } from '@adea-ai/ui/components/composites/context'

import type { ChatUsageFigures } from './model/usage'
import { formatUsageCost } from '../usage-app/model'

/**
 * The context figures and cost a producer reported for one model. A figure it did not
 * report is not drawn: no context meter without one, no cost line without a cost.
 */
export function ChatUsage(props: { usage: ChatUsageFigures }): JSX.Element {
  const figures = () => ({
    ...(props.usage.used !== undefined ? { used: props.usage.used } : {}),
    ...(props.usage.total !== undefined ? { total: props.usage.total } : {}),
    ...(props.usage.breakdown !== undefined ? { breakdown: props.usage.breakdown } : {}),
  })
  return (
    <span class="inline-flex items-center gap-1.5" data-usage-model={props.usage.model.modelId}>
      <Show when={hasContextFigures(figures())}>
        <Context {...figures()} />
      </Show>
      <Show when={props.usage.cost}>
        {(cost) => (
          <span
            class="text-xs text-muted-foreground"
            data-usage-cost=""
            title={`${cost().amount} ${cost().currency}`}
          >
            Cost {formatUsageCost(cost().amount, cost().currency)}
          </span>
        )}
      </Show>
    </span>
  )
}
