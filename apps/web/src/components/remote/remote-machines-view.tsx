import { ApiClientError } from '@adea-ai/api-client'

import { createAsyncResource } from '../../lib/async-resource'
import { createSignal, For, Match, Show, Switch } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { Ellipsis, Laptop, RefreshCw } from '@lucide/solid'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { Input } from '@adea-ai/ui/components/ui/input'
import { ItemDescription, ItemGroupEntry, ItemTitle } from '@adea-ai/ui/components/ui/item'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'

import {
  loadRemoteMachines,
  RemoteSignedOutError,
  renameRemoteMachine,
  revokeRemoteMachine,
  seenAgo,
  type RemoteMachine,
  type RemoteMachineState,
} from '../../lib/remote-machines'

const STATE: Record<RemoteMachineState, { tone: StatusTone; label: string }> = {
  online: { tone: 'success', label: 'Online' },
  offline: { tone: 'neutral', label: 'Offline' },
  unpaired: { tone: 'unknown', label: 'Unpaired' },
  revoked: { tone: 'neutral', label: 'Revoked' },
}

/** The longest machine name Adea keeps (the rename route refuses more). */
const MACHINE_NAME_MAX = 120

/** The account's machines, read once per page visit. Both Today and Machines use it. */
export function useRemoteMachines() {
  const [machines, { refetch }] = createAsyncResource(loadRemoteMachines)
  return { machines, refetch }
}

/**
 * One machine row in an `ItemGroup`: name, where it runs, and whether it is reachable now. With
 * `onChanged`, a machine that is not revoked also offers Rename and Revoke.
 */
export function MachineRow(props: {
  machine: RemoteMachine
  detail?: boolean
  onChanged?: () => void
}) {
  const [open, setOpen] = createSignal(false)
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
      trailing={
        <div class="flex items-center gap-1">
          <StatusChip tone={state().tone} label={state().label} />
          <Show when={props.onChanged && props.machine.state !== 'revoked'}>
            <ActionButton
              variant="ghost"
              size="icon-md"
              aria-label={`Actions for ${props.machine.name}`}
              tooltip="Rename or revoke"
              onClick={() => setOpen(true)}
            >
              <Ellipsis aria-hidden="true" />
            </ActionButton>
          </Show>
        </div>
      }
    >
      <ItemTitle>{props.machine.name}</ItemTitle>
      <ItemDescription>{description()}</ItemDescription>
      <Show when={open()}>
        <MachineActions
          machine={props.machine}
          onClose={() => setOpen(false)}
          onChanged={() => props.onChanged?.()}
        />
      </Show>
    </ItemGroupEntry>
  )
}

type MachineStep = 'choose' | 'rename' | 'revoke'

/**
 * Rename or revoke one machine. Rename changes only its label. Revoke takes it out of the
 * workspace at once: Adea refuses commands to it and closes its relay socket. Its files and its own
 * Pi agent stay on that machine.
 */
function MachineActions(props: {
  machine: RemoteMachine
  onClose: () => void
  onChanged: () => void
}) {
  const [step, setStep] = createSignal<MachineStep>('choose')
  const [name, setName] = createSignal(props.machine.name)
  const [busy, setBusy] = createSignal(false)
  const [failed, setFailed] = createSignal<string>()
  const trimmed = () => name().trim()
  async function run(work: () => Promise<void>) {
    if (busy()) return
    setBusy(true)
    setFailed(undefined)
    try {
      await work()
      props.onChanged()
      props.onClose()
    } catch (error) {
      setFailed(machineChangeFailure(error))
    } finally {
      setBusy(false)
    }
  }
  const title = () =>
    step() === 'rename'
      ? `Rename ${props.machine.name}`
      : step() === 'revoke'
        ? `Revoke ${props.machine.name}?`
        : props.machine.name
  return (
    <ModalDialog open onClose={() => props.onClose()} title={title()}>
      <div class="flex flex-col gap-3 text-sm">
        <Switch>
          <Match when={step() === 'choose'}>
            <p class="text-muted-foreground">
              {[props.machine.platform, props.machine.workspaceName].filter(Boolean).join(' · ')}
            </p>
            <div class="flex flex-col gap-2">
              <Button variant="outline" onClick={() => setStep('rename')}>
                Rename
              </Button>
              <Button variant="outline" onClick={() => setStep('revoke')}>
                Revoke
              </Button>
            </div>
          </Match>
          <Match when={step() === 'rename'}>
            <form
              class="flex flex-col gap-3"
              onSubmit={(event) => {
                event.preventDefault()
                const next = trimmed()
                if (!next || next === props.machine.name) return props.onClose()
                void run(() => renameRemoteMachine(props.machine, next))
              }}
            >
              <Input
                aria-label="Name"
                maxlength={MACHINE_NAME_MAX}
                value={name()}
                autofocus
                onInput={(event) => setName(event.currentTarget.value)}
              />
              <p class="text-muted-foreground">
                Only the label changes. The machine keeps its keys and pairing.
              </p>
              <div class="flex justify-end gap-2">
                <Button type="button" variant="ghost" onClick={() => props.onClose()}>
                  Cancel
                </Button>
                <Button type="submit" disabled={busy() || !trimmed()}>
                  Save
                </Button>
              </div>
            </form>
          </Match>
          <Match when={step() === 'revoke'}>
            <p>
              Nothing reaches it through Octy any more, starting now. Its files and its own Pi agent
              stay on that machine.
            </p>
            <p class="text-muted-foreground">To use it again, pair it again from that machine.</p>
            <div class="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => props.onClose()}>
                Cancel
              </Button>
              <Button
                variant="destructive"
                disabled={busy()}
                onClick={() => void run(() => revokeRemoteMachine(props.machine))}
              >
                Revoke
              </Button>
            </div>
          </Match>
        </Switch>
        <Show when={failed()}>
          {(text) => (
            <p role="alert" class="text-destructive">
              {text()}
            </p>
          )}
        </Show>
      </div>
    </ModalDialog>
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

/** What a refused rename or revoke says. */
function machineChangeFailure(error: unknown): string {
  if (error instanceof RemoteSignedOutError) return 'Sign in again, then try again.'
  if (!(error instanceof ApiClientError)) return 'That did not work. Try again.'
  if (error.status === 401) return 'Sign in again, then try again.'
  if (error.status === 403) return "You can't change machines in this workspace."
  if (error.code === 'revoked') return 'This machine was already revoked.'
  if (error.code === 'invalid') return 'Use a shorter name without special characters.'
  return 'That did not work. Try again.'
}
