import { notifyError, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamHostKey, RoamMachineOps, RoamSshAddress } from '@adea-ai/types/roam/machines'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@adea-ai/ui/components/ui/dialog'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { createSignal, For, Show } from 'solid-js'

import { machineErrorCopy, parseSshAddress, sshAddressText } from './machines-model'

export type SshMachine = Readonly<{ machine: string; name: string; address: RoamSshAddress }>

/**
 * Adds an SSH machine, or changes where one is. The host key is always the person's own decision:
 * the dialog shows what the host presents, and nothing is saved until they trust it.
 */
export function SshMachineDialog(props: {
  roam: RoamConnection<RoamMachineOps>
  /** The machine to change; a new one without it. */
  machine?: SshMachine
  onClose: () => void
}) {
  // The dialog opens once per machine, so its fields start from the values it opened with.
  const start = props.machine
  const [address, setAddress] = createSignal(start ? sshAddressText(start.address) : '')
  const [name, setName] = createSignal('')
  const [identityFile, setIdentityFile] = createSignal('')
  const [keys, setKeys] = createSignal<readonly RoamHostKey[]>()
  const [busy, setBusy] = createSignal(false)
  const [problem, setProblem] = createSignal<string>()
  const parsed = () => parseSshAddress(address())

  const attempt = async (work: () => Promise<void>) => {
    if (busy()) return
    setBusy(true)
    setProblem(undefined)
    try {
      await work()
    } catch (error) {
      // Beside the address while it is on screen; the key step has no field to say it in.
      if (keys()) notifyError(machineErrorCopy(error))
      else setProblem(machineErrorCopy(error))
    } finally {
      setBusy(false)
    }
  }
  const check = () => {
    const at = parsed()
    if (!at) return setProblem('Type an address such as me@desk.local or me@10.0.0.4:2222.')
    return attempt(async () => {
      setKeys(await props.roam.call('machines.sshHostKeys', { address: at }))
    })
  }
  const trust = () => {
    const at = parsed()
    const shown = keys()
    if (!at || !shown) return undefined
    return attempt(async () => {
      const hostKeys = shown.map(({ key }) => key)
      const file = identityFile().trim()
      const called = start?.name ?? (name().trim() || at.host)
      await (start
        ? props.roam.call('machines.sshMove', { machine: start.machine, address: at, hostKeys })
        : props.roam.call('machines.sshAdd', {
            name: called,
            address: at,
            hostKeys,
            ...(file ? { identityFile: file } : {}),
          }))
      notifySuccess(start ? `${called} was updated.` : `${called} was added.`)
      props.onClose()
    })
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy() && props.onClose()}>
      <DialogContent size="md" data-roam-ssh-machine="">
        <DialogHeader>
          <DialogTitle>{start ? 'Change address or host key' : 'Add SSH machine'}</DialogTitle>
          <DialogDescription>
            {keys()
              ? 'Compare this with the key on the machine itself. Trust it only if they match.'
              : 'Uses the SSH setup on this computer. No password or key is copied.'}
          </DialogDescription>
        </DialogHeader>
        <Show
          when={keys()}
          fallback={
            <form
              id="roam-ssh-machine"
              class="flex flex-col gap-4"
              onSubmit={(event) => {
                event.preventDefault()
                void check()
              }}
            >
              <FormField label="Address" error={problem() ?? ''}>
                <Input
                  value={address()}
                  placeholder="me@desk.local"
                  autocomplete="off"
                  spellcheck={false}
                  onInput={(event) => setAddress(event.currentTarget.value)}
                />
              </FormField>
              <Show when={!start}>
                <FormField label="Name">
                  <Input
                    value={name()}
                    maxlength={200}
                    placeholder={parsed()?.host ?? ''}
                    autocomplete="off"
                    onInput={(event) => setName(event.currentTarget.value)}
                  />
                </FormField>
                <FormField label="Key file" hint="Leave empty to use your SSH config.">
                  <Input
                    value={identityFile()}
                    placeholder="~/.ssh/id_ed25519"
                    autocomplete="off"
                    spellcheck={false}
                    onInput={(event) => setIdentityFile(event.currentTarget.value)}
                  />
                </FormField>
              </Show>
            </form>
          }
        >
          {(shown) => (
            <div class="flex flex-col gap-3" data-roam-host-keys="">
              <p class="truncate text-sm font-medium">{address()}</p>
              <ul aria-label="Host key fingerprints" class="flex flex-col gap-2">
                <For each={shown()}>
                  {(key) => (
                    <li class="flex flex-col gap-0.5 text-sm">
                      <span class="text-muted-foreground">{key.type}</span>
                      <code class="break-all">{key.fingerprint}</code>
                    </li>
                  )}
                </For>
              </ul>
            </div>
          )}
        </Show>
        <DialogFooter>
          <Show
            when={keys()}
            fallback={
              <>
                <Button type="button" variant="ghost" disabled={busy()} onClick={props.onClose}>
                  Cancel
                </Button>
                <Button
                  type="submit"
                  form="roam-ssh-machine"
                  disabled={busy() || !address().trim()}
                >
                  {busy() ? 'Checking' : 'Check host key'}
                </Button>
              </>
            }
          >
            <Button
              type="button"
              variant="ghost"
              disabled={busy()}
              onClick={() => setKeys(undefined)}
            >
              Back
            </Button>
            <Button type="button" disabled={busy()} onClick={() => void trust()}>
              {start ? 'Trust and save' : 'Trust and add'}
            </Button>
          </Show>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
