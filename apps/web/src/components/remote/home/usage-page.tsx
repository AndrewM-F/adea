import { For, Match, Show, Switch } from 'solid-js'
import { Gauge } from '@lucide/solid'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { UsageBarRow } from '@adea-ai/workspace-ui/home-widget-kit'

import { createAsyncResource } from '@adea-ai/state/async-resource'
import { loadRemoteUsage, type RemoteMachineUsage } from '../../../lib/remote-home'
import { RemoteSignedOutError, seenAgo } from '../../../lib/remote-machines'
import { RefreshButton } from '../remote-machines-view'
import { RemotePage, RemoteSection } from '../shell/remote-page'

/** Where a machine's figures stand, in words. */
function standing(machine: RemoteMachineUsage): string {
  const seen = machine.observedAt ? seenAgo(machine.observedAt) : undefined
  switch (machine.status) {
    case 'current':
      return seen ? `Read ${seen}` : 'Up to date'
    case 'stale':
      return seen ? `Last known, from ${seen}` : 'Last known'
    case 'unsupported':
      return 'Update ADEA there to see its usage'
    default:
      return 'Did not answer'
  }
}

/** Usage: every limit and credit balance the person's machines read, by the machine that read it. */
export function UsagePage() {
  const [usage, { refetch }] = createAsyncResource(loadRemoteUsage)
  return (
    <RemotePage
      title="Usage"
      back="/home"
      actions={<RefreshButton busy={usage.loading} onRefresh={refetch} />}
    >
      <Switch>
        <Match when={usage.error instanceof RemoteSignedOutError}>
          <EmptyState
            announceAs="alert"
            title="Signed out"
            detail="Sign in again to see your usage."
            actionLabel="Sign in"
            action={() => window.location.assign('/auth/sign-in?returnTo=%2Fhome%2Fusage')}
          />
        </Match>
        <Match when={usage.error && !usage.latest}>
          <EmptyState
            announceAs="alert"
            title="Can’t load usage"
            detail="Check your connection and try again."
            actionLabel="Try again"
            action={refetch}
          />
        </Match>
        <Match when={!usage.latest}>
          <LoadingSkeleton label="Loading usage" count={3} />
        </Match>
        <Match when={usage.latest?.machines.length === 0 ? usage.latest : undefined}>
          {(read) => (
            <EmptyState
              icon={<Gauge aria-hidden="true" />}
              title={read().locked ? 'Approve this browser first' : 'No usage to show'}
              detail={
                read().locked
                  ? 'Your machines share usage only with a browser they approved.'
                  : 'Your machines share the limits of the accounts signed in there.'
              }
            />
          )}
        </Match>
        <Match when={usage.latest}>
          {(read) => (
            <For each={read().machines} keyed={(machine) => machine.machineId}>
              {(machine) => (
                <RemoteSection title={machine().name}>
                  <div class="border-border bg-card flex flex-col gap-3 rounded-xl border p-4">
                    <For each={machine().usage} keyed={(row) => row.id}>
                      {(row) => (
                        <div class="-mx-2 flex flex-col">
                          <UsageBarRow {...row()} />
                          <Show when={row().resets}>
                            <span class="text-muted-foreground px-2 text-xs">{row().resets}</span>
                          </Show>
                        </div>
                      )}
                    </For>
                    <p class="text-muted-foreground text-xs">
                      {machine().usage.length || machine().status !== 'current'
                        ? standing(machine())
                        : 'Its accounts are listed under another machine, or none is signed in'}
                    </p>
                  </div>
                </RemoteSection>
              )}
            </For>
          )}
        </Match>
      </Switch>
    </RemotePage>
  )
}
