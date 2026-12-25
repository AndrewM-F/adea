import type { RelayMachine, RelayMachineChoice } from '@adea-ai/api-client/relay-machines'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { MenuSearch } from '@adea-ai/app-ui/components/menu-search'
import { createNoticeToast, notifyError, notifyInfo } from '@adea-ai/app-ui/lib/notify'
import { ComposerMenuPill, ComposerStaticPill } from '@adea-ai/dev-view/chat/composer-controls'
import { Monitor } from '@lucide/solid'
import { For, Show } from 'solid-js'
import {
  chooseOctyHost,
  lastSeenCopy,
  LOCAL_MACHINE_ID,
  machineChoiceCopy,
  machineSelection,
  NO_OWN_MACHINE_COPY,
  thisMachineDevice,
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
 * The pill's one word when no machine runs Octy: "Off" when someone turned it off, "Unavailable"
 * when the chosen machine can no longer run it, else "None". Never a sentence: it does not wrap.
 */
export function machinePillText(choice: RelayMachineChoice | null): string {
  if (choice?.reason === 'off') return 'Off'
  if (choice?.reason === 'chosen_unavailable') return 'Unavailable'
  return 'None'
}

/**
 * Why no machine runs Octy, in plain words, for the top of the pill's menu; null when one does.
 * It names this computer when it is listed but not approved, the usual case on a fresh install.
 */
export function machinePillReason(
  choice: RelayMachineChoice | null,
  machines: readonly RelayMachine[],
  thisDeviceId?: string
): string | null {
  if (choice?.machine) return null
  const here = thisDeviceId
    ? machines.find((machine) => machine.deviceId === thisDeviceId)
    : undefined
  if (choice?.reason === 'off') return 'Octy is off for this workspace.'
  if (choice?.reason === 'no_own_machine') return NO_OWN_MACHINE_COPY
  if (here?.state === 'not_approved')
    return 'This computer isn’t approved yet. Approve it on a machine that manages this workspace.'
  if (choice?.reason === 'chosen_unavailable')
    return 'The machine chosen for Octy can’t run it now. Pick another.'
  return 'No approved machine can run Octy yet.'
}

/**
 * This computer, when no machine runs Octy and it could: the pill offers "Use this computer".
 * Never offered while another machine runs Octy, so picking it is always the person's own step.
 */
export function thisComputerOffer(
  choice: RelayMachineChoice | null,
  machines: readonly RelayMachine[],
  thisDeviceId?: string
): RelayMachine | undefined {
  if (choice?.machine || !thisDeviceId || choice?.reason === 'no_own_machine') return undefined
  const here = machines.find((machine) => machine.deviceId === thisDeviceId)
  return here && (here.state === 'online' || here.state === 'offline') ? here : undefined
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
  /** This computer's relay device id, for "Use this computer" when no machine runs Octy. */
  thisDeviceId?: string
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
          text={chosen() ? machineNickname(chosen()!) : machinePillText(props.choice)}
          icon={<Monitor aria-hidden="true" />}
          disabled={props.disabled || props.machines.length === 0}
        >
          <MenuSearch items={options()} text={(option) => option.label}>
            {(shown, searching) => (
              <>
                <Show when={machinePillReason(props.choice, props.machines, props.thisDeviceId)}>
                  {(reason) => (
                    <EmptyDescription role="status" class="mx-2 my-1.5 text-start">
                      {reason()}
                    </EmptyDescription>
                  )}
                </Show>
                <Show
                  when={
                    searching()
                      ? undefined
                      : thisComputerOffer(props.choice, props.machines, props.thisDeviceId)
                  }
                >
                  {(here) => (
                    <>
                      <DropdownMenuItem
                        data-use-this-computer=""
                        onSelect={() => props.onChoose(here().deviceId)}
                      >
                        Use this computer
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                    </>
                  )}
                </Show>
                <DropdownMenuGroup>
                  <DropdownMenuLabel>Machine that runs Octy</DropdownMenuLabel>
                  <DropdownMenuRadioGroup
                    value={selected()?.value ?? ''}
                    onChange={(value: unknown) => typeof value === 'string' && choose(value)}
                  >
                    {/* Keyed by machine: the presence read republishes the machines every 30 seconds,
    and rows keyed by object were rebuilt under the pointer in an open menu. */}
                    <For each={shown()} keyed={(option) => option.value}>
                      {(option) => (
                        <DropdownMenuRadioItem
                          value={option().value}
                          disabled={option().disabled}
                          closeOnSelect
                        >
                          <span class="truncate" title={option().label}>
                            {option().label}
                          </span>
                        </DropdownMenuRadioItem>
                      )}
                    </For>
                  </DropdownMenuRadioGroup>
                </DropdownMenuGroup>
              </>
            )}
          </MenuSearch>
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
          {...(thisMachineDevice(props.workspaceId)
            ? { thisDeviceId: thisMachineDevice(props.workspaceId)! }
            : {})}
          onChoose={(deviceId) => {
            const name = current().machines.find((machine) => machine.deviceId === deviceId)?.name
            void chooseOctyHost(props.workspaceId, deviceId).then((moved) =>
              moved
                ? name && notifyInfo(`Octy now runs on ${name}.`)
                : notifyError('Couldn’t change the machine that runs Octy.')
            )
          }}
        />
      )}
    </Show>
  )
}

/**
 * The offline or unavailable state of the chosen machine, in plain words; nothing when it is fine.
 * A toast: it comes and goes with the machine, and the pill's menu keeps saying it.
 */
export function MachineStatusNotice(props: { choice: RelayMachineChoice | null }) {
  createNoticeToast(() => machineChoiceCopy(props.choice), {
    key: 'octy-machine-status',
    tone: 'warning',
  })
  return null
}
