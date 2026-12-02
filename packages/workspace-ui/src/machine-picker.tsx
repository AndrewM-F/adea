import type { RelayMachine, RelayMachineChoice } from '@adea-ai/api-client/relay-machines'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@adea-ai/ui/components/ui/select'
import { Show } from 'solid-js'
import {
  chooseMachine,
  lastSeenCopy,
  LOCAL_MACHINE_ID,
  machineChoiceCopy,
  machineSelection,
} from './machine-selection'

type MachineOption = Readonly<{
  value: string
  label: string
  disabled: boolean
}>

/** "Desk (main) · online", "Laptop · last seen 5 min ago", "Old PC · removed". */
export function machineOptionLabel(machine: RelayMachine, now?: Date): string {
  const name = machine.primary ? `${machine.name} (main)` : machine.name
  switch (machine.state) {
    case 'online':
      return `${name} · online`
    case 'offline':
      return `${name} · offline, ${lastSeenCopy(machine.lastSeenAt, now)}`
    case 'revoked':
      return `${name} · removed`
    case 'not_approved':
      return `${name} · not approved yet`
  }
}

/**
 * Chooses which of the person's machines runs Octy. The primary device is preselected. Every
 * enrolled machine is listed with whether it is online; one that was removed or is not approved yet
 * is shown but cannot be chosen. When the chosen machine is offline it says so, and work never
 * moves to another machine unless the person picks it here.
 */
export function MachinePicker(props: {
  machines: readonly RelayMachine[]
  choice: RelayMachineChoice | null
  /** The person picked a machine; the primary device is passed as null, the default. */
  onChoose: (deviceId: string | null) => void
  disabled?: boolean
  /** Whether the chosen machine's state shows under the picker; off where the composer shows it. */
  notice?: boolean
  now?: Date
}) {
  const options = (): MachineOption[] =>
    props.machines.map((machine) => ({
      value: machine.deviceId,
      label: machineOptionLabel(machine, props.now),
      disabled: machine.state === 'revoked' || machine.state === 'not_approved',
    }))
  const selected = () => {
    const deviceId = props.choice?.machine?.deviceId
    return options().find((option) => option.value === deviceId)
  }
  return (
    <div class="flex flex-col gap-1" data-machine-picker="">
      <Select<MachineOption>
        options={options()}
        value={selected()}
        onChange={(option) => {
          if (!option || option.disabled || option.value === selected()?.value) return
          const machine = props.machines.find((candidate) => candidate.deviceId === option.value)
          props.onChoose(machine?.primary ? null : option.value)
        }}
        optionValue="value"
        optionTextValue="label"
        optionDisabled="disabled"
        placeholder="Choose a machine"
        disabled={props.disabled || props.machines.length === 0}
        itemComponent={(item) => (
          <SelectItem item={item.item}>{item.item.rawValue.label}</SelectItem>
        )}
      >
        <SelectTrigger class="w-64 max-w-full" aria-label="Machine that runs Octy">
          <SelectValue />
        </SelectTrigger>
        <SelectContent />
      </Select>
      <Show when={props.notice !== false}>
        <MachineStatusNotice choice={props.choice} />
      </Show>
    </div>
  )
}

export type MachineApprovalReview = Readonly<{ count: number; open(): void }>

/** The current workspace's machine, available beside the Agent conversation. */
export function WorkspaceMachinePicker(props: {
  workspaceId: string
  approvalReview?: MachineApprovalReview
}) {
  const selection = () => machineSelection(props.workspaceId)
  return (
    <section aria-label="Machine that runs Octy" class="flex flex-col gap-1">
      <Show when={props.approvalReview}>
        {(review) => (
          <Button
            type="button"
            size="sm"
            variant="outline"
            class="self-start"
            onClick={() => review().open()}
          >
            {review().count === 1
              ? '1 pending machine approval'
              : `${review().count} pending machine approvals`}
          </Button>
        )}
      </Show>
      <Show
        when={selection()}
        fallback={
          <EmptyDescription role="status">
            Machine selection is unavailable. Check this workspace’s machine connection.
          </EmptyDescription>
        }
      >
        {(current) => (
          <Show
            when={current().machines.length > 0}
            fallback={
              <EmptyDescription role="status">
                No machines are available for this workspace.
              </EmptyDescription>
            }
          >
            <span class="text-muted-foreground text-xs">Machine that runs Octy</span>
            <MachinePicker
              machines={current().machines}
              choice={current().choice}
              onChoose={(deviceId) => chooseMachine(props.workspaceId, deviceId)}
            />
            <Show
              when={
                current().machines.length === 1 &&
                current().machines[0]?.deviceId === LOCAL_MACHINE_ID
              }
            >
              <EmptyDescription>This workspace runs on this computer.</EmptyDescription>
            </Show>
          </Show>
        )}
      </Show>
    </section>
  )
}

/** The offline or unavailable state of the chosen machine, in plain words; nothing when it is fine. */
export function MachineStatusNotice(props: { choice: RelayMachineChoice | null }) {
  return (
    <Show when={machineChoiceCopy(props.choice)}>
      {(text) => <EmptyDescription role="status">{text()}</EmptyDescription>}
    </Show>
  )
}
