import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { notifyError, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamMachine, RoamMachineOps } from '@adea-ai/types/roam/machines'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { Button } from '@adea-ai/ui/components/ui/button'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { createSignal, For, Show } from 'solid-js'

import { keepFocus } from './keep-place'
import { createRoamValue } from './live-value'
import { machineBlockedCopy, machineErrorCopy } from './machines-model'
import { SshMachineDialog, type SshMachine } from './ssh-machine-dialog'

function about({ kind, inherited }: RoamMachine) {
  if (kind === 'device') return 'The computer Pi Roam runs on.'
  const name = kind === 'ssh' ? 'SSH' : 'Machine'
  return inherited ? `${name}, set outside this workspace.` : name
}

function state(machine: RoamMachine) {
  const blocked = machineBlockedCopy(machine)
  if (blocked) return { tone: 'neutral' as const, label: blocked }
  if (machine.status === 'unavailable') return { tone: 'warning' as const, label: 'Not reached' }
  return { tone: 'success' as const, label: 'Ready' }
}

/** The machines agents work on in this workspace: the list, and adding, changing and removing SSH ones. */
export function RoamMachinesSettings(props: { roam: RoamConnection<RoamMachineOps> }) {
  const machines = createRoamValue<RoamMachineOps, 'machines.watch'>(
    () => props.roam,
    'machines.watch',
    () => ({})
  )
  const [adding, setAdding] = createSignal(false)
  const [changing, setChanging] = createSignal<SshMachine>()
  const [removing, setRemoving] = createSignal<RoamMachine>()

  const change = async ({ machine, name }: RoamMachine) => {
    try {
      const { address } = await props.roam.call('machines.sshDetail', { machine })
      setChanging({ machine, name, address })
    } catch (error) {
      notifyError(machineErrorCopy(error))
    }
  }
  const remove = async ({ machine, name }: RoamMachine) => {
    setRemoving(undefined)
    try {
      await props.roam.call('machines.sshRemove', { machine })
      notifySuccess(`${name} was removed.`)
    } catch (error) {
      notifyError(machineErrorCopy(error))
    }
  }

  return (
    <>
      <SettingsSection
        ref={keepFocus}
        title="Machines agents work on"
        help="Tools, files and terminals run on the machine you pick. The agent and its keys stay on this computer."
        action={
          <Button type="button" variant="outline" size="sm" onClick={() => setAdding(true)}>
            Add SSH machine
          </Button>
        }
      >
        <Show when={machines.error()}>
          {(error) => (
            <SettingsRow label="Couldn’t read machines" description={machineErrorCopy(error())}>
              <Button type="button" variant="outline" size="sm" onClick={machines.retry}>
                Try again
              </Button>
            </SettingsRow>
          )}
        </Show>
        <Show
          when={machines.value()}
          fallback={
            <Show when={!machines.error()}>
              <div class="p-4">
                <LoadingSkeleton label="Reading machines" count={2} />
              </div>
            </Show>
          }
        >
          {(rows) => (
            <For each={rows()} keyed={(machine) => machine.machine}>
              {(machine) => (
                <SettingsRow
                  label={machine().name}
                  description={about(machine())}
                  data-roam-machine={machine().machine}
                >
                  <span class="flex flex-wrap items-center justify-end gap-2">
                    <StatusChip tone={state(machine()).tone} label={state(machine()).label} />
                    <Show
                      when={machine().kind === 'ssh' && machine().canEdit && !machine().inherited}
                    >
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={`Edit ${machine().name}`}
                        onClick={() => void change(machine())}
                      >
                        Edit
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={`Remove ${machine().name}`}
                        onClick={() => setRemoving(machine())}
                      >
                        Remove
                      </Button>
                    </Show>
                  </span>
                </SettingsRow>
              )}
            </For>
          )}
        </Show>
      </SettingsSection>
      <Show when={adding()}>
        <SshMachineDialog roam={props.roam} onClose={() => setAdding(false)} />
      </Show>
      <Show when={changing()}>
        {(machine) => (
          <SshMachineDialog
            roam={props.roam}
            machine={machine()}
            onClose={() => setChanging(undefined)}
          />
        )}
      </Show>
      <AlertDialog
        open={removing() !== undefined}
        onOpenChange={(open) => !open && setRemoving(undefined)}
      >
        <Show when={removing()}>
          {(machine) => (
            <AlertDialogContent data-roam-remove-machine="">
              <AlertDialogHeader>
                <AlertDialogTitle>{`Remove ${machine().name}?`}</AlertDialogTitle>
                <AlertDialogDescription>
                  Chats that work there stop until you pick another machine. Nothing on the machine
                  is deleted.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel as={Button} type="button" variant="outline">
                  Cancel
                </AlertDialogCancel>
                <Button type="button" variant="destructive" onClick={() => void remove(machine())}>
                  Remove
                </Button>
              </AlertDialogFooter>
            </AlertDialogContent>
          )}
        </Show>
      </AlertDialog>
    </>
  )
}
