/*
 * Agents & usage tab: one row per provider, newest observation first. Every
 * row names its source; estimates say they are not billing truth, a failed
 * observation shows its typed code, and an unknown quantity stays unknown. A
 * provider the host has no source for at all reads "Not tracked" in muted
 * text with the reason in its tooltip: an expected state, not an error.
 */
import { For, Show } from 'solid-js'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { cn } from '@adea-ai/ui/lib/utils'

import type { UsageCard } from './resources-model'

export function UsageTab(props: { cards: readonly UsageCard[] }) {
  return (
    <div class="dev-resources__tab">
      <section class="dev-resources__group" aria-label="Provider usage">
        <div class="dev-resources__group-header">
          <Text as="h3" variant="overline">
            Provider usage
          </Text>
        </div>
        <Show
          when={props.cards.length > 0}
          fallback={<p class="dev-resources__note">No usage observations yet.</p>}
        >
          <ul class="dev-resources__list">
            <For each={props.cards}>
              {(card, index) => (
                <li
                  class={cn('dev-resources__row', {
                    'dev-resources__row--alert': card.failure !== undefined && !card.notTracked,
                  })}
                  data-usage-provider={card.provider}
                >
                  <span
                    class="dev-resources__usage-mark"
                    data-tone={card.notTracked ? 'muted' : String((index() % 5) + 1)}
                    aria-hidden="true"
                  />
                  <span class="dev-resources__row-main dev-resources__row-main--inline">
                    <span class="dev-resources__row-title">
                      <span class="dev-resources__truncate" title={card.providerLabel}>
                        {card.providerLabel}
                      </span>
                    </span>
                    <span class="dev-resources__row-detail" title={card.accountLabel}>
                      {card.sourceLabel}
                      <Show when={card.accountLabel}> · {card.accountLabel}</Show>
                    </span>
                    <Show when={!card.notTracked && card.failure}>
                      {(failure) => (
                        <span
                          class="dev-resources__row-detail dev-resources__row-detail--warning"
                          title={failure().message}
                        >
                          <span class="dev-resources__code">{failure().code}</span>
                        </span>
                      )}
                    </Show>
                  </span>
                  <span class="dev-resources__usage-value">
                    <Show
                      when={!card.notTracked}
                      fallback={
                        <StatusChip
                          tone="unknown"
                          label="Not tracked"
                          detail={card.failure?.message ?? 'ADEA has no source for this usage yet'}
                        />
                      }
                    >
                      {card.quantityIsUnknown ? 'unknown' : `${card.quantity} ${card.unit}`}
                    </Show>
                    <Show when={card.stale && !card.notTracked}>
                      <StatusChip
                        tone="warning"
                        label="Stale"
                        detail="The last observation is older than its retention window"
                      />
                    </Show>
                  </span>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </section>
    </div>
  )
}
