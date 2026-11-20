import { createAsyncResource } from '../../lib/async-resource'
import { For, Match, Switch } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { Laptop, RefreshCw } from '@lucide/solid'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { ItemDescription, ItemGroupEntry, ItemTitle } from '@adea-ai/ui/components/ui/item'
import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'

import {
  loadRemoteMachines,
  RemoteSignedOutError,
  seenAgo,
  type RemoteMachine,
  type RemoteMachineState,
} from '../../lib/remote-machines'

const STATE: Record<RemoteMachineState, { tone: StatusTone; label: string }> = {
  online: { tone: 'success', label: 'Online' },
  offline: { tone: 'neutral', label: 'Offline' },
  unpaired: { tone: 'unknown', label: 'Unpaired' },
}

/** The account's machines, read once per page visit. Both Today and Machines use it. */
export function useRemoteMachines() {
  const [machines, { refetch }] = createAsyncResource(loadRemoteMachines)
  return { machines, refetch }
}

/** One machine row in an `ItemGroup`: name, where it runs, and whether it is reachable now. */
export function MachineRow(props: { machine: RemoteMachine; detail?: boolean }) {
  const state = () => STATE[props.machine.state]
  const description = () => {
    const { machine } = props
    const parts = [machine.platform, machine.softwareVersion && `v${machine.softwareVersion}`]
    if (props.detail) parts.push(machine.workspaceName)
    if (machine.state !== 'online') {
      const seen = seenAgo(machine.lastSeenAt)
      if (seen) parts.push(`seen ${seen}`)
    }
    return parts.filter(Boolean).join(' · ')
  }
  return (
    <ItemGroupEntry
      variant="outline"
      size="lg"
      media={<Laptop aria-hidden="true" />}
      trailing={<StatusChip tone={state().tone} label={state().label} />}
    >
      <ItemTitle>{props.machine.name}</ItemTitle>
      <ItemDescription>{description()}</ItemDescription>
    </ItemGroupEntry>
  )
}

/**
 * Loading, signed-out, failure and empty states shared by every page that lists machines. Renders
 * `children` with the list once there is at least one machine.
 */
export function MachinesState(props: {
  machines: ReturnType<typeof useRemoteMachines>['machines']
  refetch: () => void
  /** Reads the latest list; an accessor, so a refresh updates what is shown. */
  children: (machines: () => RemoteMachine[]) => JSX.Element
}) {
  return (
    <Switch>
      <Match when={props.machines.error instanceof RemoteSignedOutError}>
        <EmptyState
          announceAs="alert"
          title="Signed out"
          detail="Sign in again to see your machines."
          actionLabel="Sign in"
          action={() =>
            window.location.assign(
              `/auth/sign-in?returnTo=${encodeURIComponent(window.location.pathname)}`
            )
          }
        />
      </Match>
      <Match when={props.machines.error}>
        <EmptyState
          announceAs="alert"
          title="Can't load your machines"
          detail="Check your connection and try again."
          actionLabel="Try again"
          action={() => props.refetch()}
        />
      </Match>
      <Match when={props.machines.loading && !props.machines.latest}>
        <div class="flex flex-col gap-2" aria-busy="true" aria-label="Loading machines">
          <For each={[0, 1]}>{() => <Skeleton class="h-16 w-full" />}</For>
        </div>
      </Match>
      <Match when={props.machines.latest?.length === 0}>
        <EmptyState
          icon={<Laptop aria-hidden="true" />}
          title="No machines yet"
          detail="Sign in to ADEA on your Mac with this account."
        />
      </Match>
      <Match when={props.machines.latest}>{(machines) => props.children(machines)}</Match>
    </Switch>
  )
}

/** A quiet refresh control for a page header. */
export function RefreshButton(props: { onRefresh: () => void; busy: boolean }) {
  return (
    <ActionButton
      variant="ghost"
      size="icon-md"
      aria-label="Refresh"
      tooltip="Check again"
      busy={props.busy}
      onClick={() => props.onRefresh()}
    >
      <RefreshCw aria-hidden="true" />
    </ActionButton>
  )
}
