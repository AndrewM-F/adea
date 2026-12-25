import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { ComposerMenuPill } from '@adea-ai/dev-view/chat/composer-controls'
import { PathPicker } from '@adea-ai/dev-view/path-picker'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamFilesOps } from '@adea-ai/types/roam/files'
import type { RoamMachine, RoamMachineOps } from '@adea-ai/types/roam/machines'
import type { RoamSessionOps } from '@adea-ai/types/roam/sessions'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@adea-ai/ui/components/ui/dialog'
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Monitor } from '@lucide/solid'
import { createMemo, createSignal, For, Show } from 'solid-js'

import { createRoamValue } from './live-value'
import {
  locationNotice,
  locationText,
  machineBlockedCopy,
  machineErrorCopy,
} from './machines-model'
import { browseRoamFolders } from './session-controls'

/**
 * Where this chat works, in the composer bar: the machine's name, and a menu of the workspace's
 * machines. Work moves only when the person picks a machine and folder, and a move that fails
 * leaves the chat where it was.
 */
export function RoamLocationPill(props: {
  roam: RoamConnection<RoamMachineOps & RoamFilesOps & RoamSessionOps>
  session: string
  conversation?: string
  disabled?: boolean
}) {
  const at = () => ({
    session: props.session,
    ...(props.conversation ? { conversation: props.conversation } : {}),
  })
  const location = createRoamValue<RoamMachineOps, 'machines.watchLocation'>(
    () => props.roam,
    'machines.watchLocation',
    at
  )
  const machines = createRoamValue<RoamMachineOps, 'machines.watch'>(
    () => props.roam,
    'machines.watch',
    () => ({ workspace: props.session })
  )
  const [picked, setPicked] = createSignal<RoamMachine>()
  const [folder, setFolder] = createSignal('')
  const browse = createMemo(() => {
    const machine = picked()
    return machine && browseRoamFolders(props.roam, machine.machine, props.session)
  })
  const [busy, setBusy] = createSignal(false)
  const [problem, setProblem] = createSignal<string>()

  const pick = (machine: RoamMachine) => {
    const now = location.value()
    setFolder(now?.kind === 'machine' && now.machine === machine.machine ? now.folder : '')
    setProblem(undefined)
    setPicked(machine)
  }
  const move = async () => {
    const machine = picked()
    if (!machine || busy()) return
    setBusy(true)
    setProblem(undefined)
    try {
      await props.roam.call('machines.select', {
        ...at(),
        location: { machine: machine.machine, folder: folder().trim() },
        // Picking a machine that was not reached is the person asking to try it again.
        retry: true,
      })
      setPicked(undefined)
    } catch (error) {
      setProblem(machineErrorCopy(error))
    } finally {
      setBusy(false)
    }
  }
  const clear = async () => {
    try {
      await props.roam.call('machines.select', { ...at(), location: null })
    } catch (error) {
      notifyError(machineErrorCopy(error))
    }
  }

  const worksIn = () => {
    const now = location.value()
    return now?.kind === 'machine' ? `${locationText(now)}: ${now.folder}` : 'Machine'
  }

  return (
    <>
      <ComposerMenuPill
        label="Machine this chat works on"
        title={worksIn()}
        text={locationText(location.value())}
        icon={<Monitor aria-hidden="true" />}
        disabled={props.disabled === true || !machines.value()}
      >
        <Show when={locationNotice(location.value())}>
          {(text) => (
            <EmptyDescription role="status" class="mx-2 my-1.5 text-start">
              {text()}
            </EmptyDescription>
          )}
        </Show>
        <DropdownMenuGroup>
          <DropdownMenuLabel>Work on</DropdownMenuLabel>
          <For each={machines.value() ?? []} keyed={(machine) => machine.machine}>
            {(machine) => (
              <DropdownMenuItem
                disabled={machineBlockedCopy(machine()) !== undefined}
                onSelect={() => pick(machine())}
              >
                <span class="truncate" title={machine().name}>
                  {machine().name}
                </span>
                <span class="ms-auto shrink-0 text-muted-foreground">
                  {machineBlockedCopy(machine()) ??
                    (machine().status === 'unavailable' ? 'Not reached' : '')}
                </span>
              </DropdownMenuItem>
            )}
          </For>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={location.value()?.kind === 'none'}
          onSelect={() => void clear()}
        >
          No machine
        </DropdownMenuItem>
      </ComposerMenuPill>
      <Dialog
        open={picked() !== undefined}
        onOpenChange={(open) => !open && !busy() && setPicked(undefined)}
      >
        <Show when={picked()}>
          {(machine) => (
            <DialogContent size="md" data-roam-pick-folder="">
              <DialogHeader>
                <DialogTitle>{`Work on ${machine().name}`}</DialogTitle>
                <DialogDescription>
                  Commands and files in this chat use this folder from the next step on.
                </DialogDescription>
              </DialogHeader>
              <form
                id="roam-pick-folder"
                onSubmit={(event) => {
                  event.preventDefault()
                  void move()
                }}
              >
                {/* The dialog cuts off what leaves it, so the list has its room inside, under the
                    field and its error. */}
                <div class="min-h-80">
                  <FormField label="Folder" error={problem() ?? ''}>
                    <PathPicker
                      aria-label="Folder"
                      placeholder="Type / or ~/ to look through the folders"
                      value={folder()}
                      onValueChange={setFolder}
                      browse={browse()}
                    />
                  </FormField>
                </div>
              </form>
              <DialogFooter>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={busy()}
                  onClick={() => setPicked(undefined)}
                >
                  Cancel
                </Button>
                <Button type="submit" form="roam-pick-folder" disabled={busy() || !folder().trim()}>
                  {busy() ? 'Checking' : 'Work here'}
                </Button>
              </DialogFooter>
            </DialogContent>
          )}
        </Show>
      </Dialog>
    </>
  )
}
