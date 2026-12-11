import { useService } from '@adea-ai/app-sdk/host'
import { useWidgetFrame } from '@adea-ai/app-sdk/shell'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { homeUsageSections, homeUsageShown } from '@adea-ai/workspace-ui/home-settings'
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

/** Home's Usage left card: how much of each subscription and API credit is left. */
export function UsageWidget() {
  const home = useService('home')
  const store = useHomeSettings()
  const frame = useWidgetFrame()
  const usage = () => home?.data?.usage
  const gauges = () => (store?.settings().usageView ?? 'gauges') === 'gauges'
  const openProviders = () => home?.open('providers')
  /** Gauges pack a row each; bars take one row per account. */
  const shown = () =>
    homeUsageShown(store?.settings().usageView ?? 'gauges', usage()?.length ?? 0, frame.rows())
  frame.header(() => ({
    hidden: hiddenItems(usage()?.length ?? 0, shown()),
    opens: 'Providers',
    onOpen: openProviders,
    pending: home?.pending.includes('usage'),
    action: (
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
    ),
  }))
  return (
    <Show
      when={usage()}
      fallback={
        <div class="flex min-w-0 items-center gap-2">
          <Empty>No accounts connected</Empty>
          <Button class="ms-auto" size="xs" variant="outline" onClick={openProviders}>
            Connect
          </Button>
        </div>
      }
    >
      {(accounts) => {
        const sections = createMemo(() => homeUsageSections(accounts()))
        const hasBoth = () =>
          sections().subscriptions.length > 0 && sections().apiCredits.length > 0
        const renderGaugeGrid = (rows: readonly (readonly (HomeUsage | undefined)[])[]) => (
          <RowList items={rows} visible={frame.rows()} gap="tight">
            {(row) => (
              <div class={cn('grid gap-2', GAUGE_GRID[sections().columns])}>
                <For each={row}>
                  {(gauge) => (
                    <Show when={gauge} fallback={<span aria-hidden="true" />}>
                      {(item) => <UsageGauge usage={item()} onOpen={openProviders} />}
                    </Show>
                  )}
                </For>
              </div>
            )}
          </RowList>
        )
        return (
          <Show
            when={gauges()}
            fallback={
              <div class="flex flex-col gap-1">
                <Show when={sections().subscriptions.length > 0}>
                  <RowList
                    items={accounts().filter((item) => item.kind !== 'api_credits')}
                    visible={frame.rows()}
                    gap="loose"
                  >
                    {UsageBarRow}
                  </RowList>
                </Show>
                <Show when={hasBoth()}>
                  <hr class="my-1 border-border/60" />
                </Show>
                <Show when={sections().apiCredits.length > 0}>
                  <RowList
                    items={accounts().filter((item) => item.kind === 'api_credits')}
                    visible={frame.rows()}
                    gap="loose"
                  >
                    {UsageBarRow}
                  </RowList>
                </Show>
              </div>
            }
          >
            <div class="flex flex-col gap-1">
              <Show when={sections().subscriptions.length > 0}>
                {renderGaugeGrid(sections().subscriptions)}
              </Show>
              <Show when={hasBoth()}>
                <hr class="my-1 border-border/60" />
              </Show>
              <Show when={sections().apiCredits.length > 0}>
                {renderGaugeGrid(sections().apiCredits)}
              </Show>
            </div>
          </Show>
        )
      }}
    </Show>
  )
}
