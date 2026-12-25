import { For } from 'solid-js'
import { ItemGroup } from '@adea-ai/ui/components/ui/item'

import { MachineRow, MachinesState, RefreshButton, useRemoteMachines } from './remote-machines-view'
import { RemotePage } from './shell/remote-page'

/** Every machine paired to the account (Octy Mobile N4, "Paired Macs"). */
export function MachinesPage() {
  const { machines, refetch } = useRemoteMachines()
  return (
    <RemotePage
      title="Machines"
      actions={<RefreshButton busy={machines.loading} onRefresh={() => void refetch()} />}
    >
      <MachinesState machines={machines} refetch={() => void refetch()}>
        {(list) => (
          <ItemGroup listLabel="Machines">
            <For each={list()}>
              {(machine) => (
                <MachineRow machine={machine} detail onChanged={() => void refetch()} />
              )}
            </For>
          </ItemGroup>
        )}
      </MachinesState>
    </RemotePage>
  )
}
