import { For, Show } from 'solid-js'
import { Link } from '@tanstack/solid-router'
import { Callout, CalloutTitle } from '@adea-ai/ui/components/ui/callout'
import { ItemGroup } from '@adea-ai/ui/components/ui/item'

import { ApprovalRow, useRemoteApprovals } from './remote-approvals-view'
import { MachineRow, MachinesState, RefreshButton, useRemoteMachines } from './remote-machines-view'
import { RemotePageHeader, RemoteSection } from './remote-shell'

/**
 * Today (Octy Mobile S4–S7): what needs you first, then whether your machines can be reached. The
 * morning mission joins once agent chat reaches the browser. Approvals that cannot be read here
 * stay quiet; the Approvals page explains why.
 */
export function TodayPage() {
  const { machines, refetch } = useRemoteMachines()
  const { approvals, refetch: refetchApprovals } = useRemoteApprovals()
  const waiting = () => (approvals.error ? [] : (approvals.latest?.approvals ?? []))
  return (
    <>
      <RemotePageHeader
        title="Today"
        action={
          <RefreshButton
            busy={machines.loading || approvals.loading}
            onRefresh={() => {
              void refetch()
              void refetchApprovals()
            }}
          />
        }
      />
      <Show when={waiting().length > 0}>
        <RemoteSection title="Needs you" count={waiting().length}>
          <ItemGroup listLabel="Needs you">
            <For each={waiting().slice(0, 3)}>
              {(approval) => (
                <ApprovalRow approval={approval} onDecided={() => void refetchApprovals()} />
              )}
            </For>
          </ItemGroup>
          <Show when={waiting().length > 3}>
            <Link to="/approvals" class="text-primary self-start text-sm font-medium">
              All approvals
            </Link>
          </Show>
        </RemoteSection>
      </Show>
      <MachinesState machines={machines} refetch={() => void refetch()}>
        {(list) => {
          const online = () => list().filter((machine) => machine.state === 'online')
          return (
            <>
              <Show when={online().length === 0}>
                <Callout variant="warning" size="sm" class="mb-6">
                  <CalloutTitle>No machine is online</CalloutTitle>
                  Agents pick up when one wakes.
                </Callout>
              </Show>
              <RemoteSection title="Machines" count={list().length}>
                <ItemGroup listLabel="Machines">
                  <For each={list().slice(0, 3)}>
                    {(machine) => <MachineRow machine={machine} />}
                  </For>
                </ItemGroup>
                <Show when={list().length > 3}>
                  <Link to="/machines" class="text-primary self-start text-sm font-medium">
                    All machines
                  </Link>
                </Show>
              </RemoteSection>
            </>
          )
        }}
      </MachinesState>
    </>
  )
}
