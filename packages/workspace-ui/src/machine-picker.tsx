import type { RelayMachine, RelayMachineChoice } from '@adea-ai/api-client/relay-machines'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { ComposerMenuPill, ComposerStaticPill } from '@adea-ai/dev-view/chat/composer-controls'
import { Monitor } from '@lucide/solid'
import { For, Show } from 'solid-js'
import {
  chooseOctyHost,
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

/** "Desk · online", "Laptop · last seen 5 min ago", "Old PC · removed". */
export function machineOptionLabel(machine: RelayMachine, now?: Date): string {
  const name = machine.name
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
 * The machine's one-word name on the composer pill: "Local" for this computer, else the first word
 * of the name the machine was paired with ("Andrew's MacBook Pro" reads "Andrew's").
 */
export function machineNickname(machine: RelayMachine): string {
  if (machine.deviceId === LOCAL_MACHINE_ID) return 'Local'
  return machine.name.trim().split(/\s+/)[0] || 'Machine'
}

/**
 * Which of the workspace's machines runs Octy, as the composer's machine pill: a machine icon and
 * the machine's one-word name, left of the model pill. It is the workspace's one choice (Settings ›
 * Octy, "Runs on"), so picking another machine here moves Octy for everyone; with none, the
 * workspace's first machine is shown. Every enrolled machine is listed with whether it is online;
 * one that was removed or is not approved yet is shown but cannot be chosen. When the machine is
 * offline it says so, and work never moves to another machine unless someone picks it.
 */
export function MachinePicker(props: {
  machines: readonly RelayMachine[]
  choice: RelayMachineChoice | null
  /** The person picked a machine; null goes back to the default. */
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
  const chosen = () =>
    props.machines.find((machine) => machine.deviceId === props.choice?.machine?.deviceId)
  const choose = (value: string) => {
    const option = options().find((candidate) => candidate.value === value)
    if (!option || option.disabled || option.value === selected()?.value) return
    props.onChoose(option.value)
  }
  return (
    <>
      <span class="contents" data-machine-picker="">
        <ComposerMenuPill
          label="Machine that runs Octy"
          title="Machine"
          text={chosen() ? machineNickname(chosen()!) : 'None'}
          icon={<Monitor aria-hidden="true" />}
          disabled={props.disabled || props.machines.length === 0}
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel>Machine that runs Octy for this workspace</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={selected()?.value ?? ''}
              onChange={(value: unknown) => typeof value === 'string' && choose(value)}
            >
              {/* Keyed by machine: the presence read republishes the machines every 30 seconds,
                  and rows keyed by object were rebuilt under the pointer in an open menu. */}
              <For each={options()} keyed={(option) => option.value}>
                {(option) => (
                  <DropdownMenuRadioItem
                    value={option().value}
                    disabled={option().disabled}
                    closeOnSelect
                  >
                    {option().label}
                  </DropdownMenuRadioItem>
                )}
              </For>
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
        </ComposerMenuPill>
      </span>
      <Show when={props.notice !== false}>
        <MachineStatusNotice choice={props.choice} />
      </Show>
    </>
  )
}

export type MachineApprovalReview = Readonly<{ count: number; open(): void }>

/** Machines waiting for approval, as one button that opens their review. */
export function MachineApprovalReviewButton(props: { review: MachineApprovalReview }) {
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      class="self-start"
      onClick={() => props.review.open()}
    >
      {props.review.count === 1
        ? '1 pending machine approval'
        : `${props.review.count} pending machine approvals`}
    </Button>
  )
}

/**
 * The current workspace's machine pill, in the Agent conversation's composer bar. Without a machine
 * list it states that nothing can be chosen, its tooltip saying why.
 */
export function WorkspaceMachinePicker(props: { workspaceId: string }) {
  const selection = () => machineSelection(props.workspaceId)
  return (
    <Show
      when={selection()?.machines.length ? selection() : undefined}
      fallback={
        <ComposerStaticPill
          label="Machine that runs Octy"
          text="None"
          icon={<Monitor aria-hidden="true" />}
          title={
            selection()
              ? 'No machines are available for this workspace.'
              : 'Machine selection is unavailable. Check this workspace’s machine connection.'
          }
        />
      }
    >
      {(current) => (
        <MachinePicker
          machines={current().machines}
          choice={current().choice}
          notice={false}
          onChoose={(deviceId) => void chooseOctyHost(props.workspaceId, deviceId)}
        />
      )}
    </Show>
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
