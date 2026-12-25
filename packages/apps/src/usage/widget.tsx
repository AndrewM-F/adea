import { useService } from '@adea-ai/app-sdk/host'
import { useWidgetFrame } from '@adea-ai/app-sdk/shell'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { homeUsageSections } from '@adea-ai/workspace-ui/home-settings'
import {
  Empty,
  GAUGE_GRID,
  hiddenItems,
  RowList,
  UsageBarRow,
  UsageGauge,
  useHomeSettings,
  type HomeUsage,
} from '@adea-ai/workspace-ui/home-widget-kit'
import { ChartBar, Gauge } from '@lucide/solid'
import { createMemo, For, Show } from 'solid-js'

import '../services'

/** One line of the card: a row of gauges, or one bar. */
type UsageRow = Readonly<{
  items: readonly (HomeUsage | undefined)[]
  /** The first API credits row, under the subscriptions. */
  divided: boolean
}>

/** Home's Usage left card: how much of each subscription and API credit is left. */
export function UsageWidget() {
  const home = useService('home')
  const store = useHomeSettings()
  const frame = useWidgetFrame()
  const usage = () => home?.data?.usage
  const gauges = () => (store?.settings().usageView ?? 'gauges') === 'gauges'
  const openProviders = () => home?.open('providers')
  const sections = createMemo(() => homeUsageSections(usage() ?? []))
  const bars = (credits: boolean) =>
    (usage() ?? []).flatMap((item) => ((item.kind === 'api_credits') === credits ? [[item]] : []))
  /**
   * Subscriptions, then API credits: gauges pack a row each, bars take one row per account. One
   * list, since Home measures and fits the rows of a card's first list only.
   */
  const rows = createMemo((): readonly UsageRow[] => {
    const subscriptions = gauges() ? sections().subscriptions : bars(false)
    const credits = gauges() ? sections().apiCredits : bars(true)
    return [...subscriptions, ...credits].map((items, index) => ({
      items,
      divided: index > 0 && index === subscriptions.length,
    }))
  })
  const shown = () =>
    rows()
      .slice(0, frame.rows())
      .reduce((count, row) => count + row.items.filter(Boolean).length, 0)
  // Made once: the header is read again on every count, and a new button would drop its focus.
  const action = (
    <Show when={usage()?.length && store}>
      {/* One toggle, like a theme switch: the icon is the view a click turns to. */}
      <span class="flex items-center opacity-0 transition-opacity group-hover/widget:opacity-100 focus-within:opacity-100">
        <ActionButton
          variant="ghost"
          size="icon-xs"
          aria-label={gauges() ? 'Show as bars' : 'Show as rings'}
          tooltip={gauges() ? 'Show as bars' : 'Show as rings'}
          onClick={() =>
            store?.update({ ...store.settings(), usageView: gauges() ? 'bars' : 'gauges' })
          }
        >
          <Show when={gauges()} fallback={<Gauge aria-hidden="true" />}>
            <ChartBar aria-hidden="true" />
          </Show>
        </ActionButton>
      </span>
    </Show>
  )
  frame.header(() => ({
    hidden: hiddenItems(usage()?.length ?? 0, shown()),
    opens: 'Providers',
    onOpen: openProviders,
    pending: home?.pending.includes('usage'),
    action,
  }))
  return (
    <Show
      when={usage()}
      fallback={
        <Show
          when={home?.data?.usageUnavailable}
          fallback={
            <div class="flex min-w-0 items-center gap-2">
              <Empty>No accounts connected</Empty>
              <Button class="ms-auto" size="xs" variant="outline" onClick={openProviders}>
                Connect
              </Button>
            </div>
          }
        >
          <Empty>Couldn’t load usage</Empty>
        </Show>
      }
    >
      <RowList
        items={rows()}
        visible={frame.rows()}
        gap={gauges() ? 'tight' : 'loose'}
        rowKey={(row, slot) => (gauges() ? `row-${slot}` : (row.items[0]?.id ?? ''))}
      >
        {(row) => (
          <>
            <Show when={row().divided}>
              {/* The bars' own gap is the wider one, so only gauges add to it. */}
              <hr class={cn('mb-2 border-border/60', { 'mt-1': gauges() })} />
            </Show>
            <Show
              when={gauges()}
              fallback={<Show when={row().items[0]}>{(item) => <UsageBarRow {...item()} />}</Show>}
            >
              <div class="@container text-xs">
                <div class={cn('grid gap-2', GAUGE_GRID[sections().columns])}>
                  <For each={row().items} keyed={false}>
                    {(gauge) => (
                      <Show when={gauge()} fallback={<span aria-hidden="true" />}>
                        {(item) => <UsageGauge usage={item()} onOpen={openProviders} />}
                      </Show>
                    )}
                  </For>
                </div>
              </div>
            </Show>
          </>
        )}
      </RowList>
    </Show>
  )
}
