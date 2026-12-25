/*
 * The Adea menu on an SSH machine's row in Your machines: Set up Adea when Adea is not connected
 * there, and once it is, Start, Restart, Stop, Update and Logs, each run over the machine's SSH
 * connection (dev.machine.adeaService). The outcome is a toast; logs open in a dialog.
 */
import type { MachineAdeaAction, MachineAdeaService } from '@adea-ai/types/dev-runtime'
import { notify } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@adea-ai/ui/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { ChevronDown } from '@lucide/solid'
import { For, Show, createSignal } from 'solid-js'

import { adeaSetupFailure } from './adea-setup'

const ACTIONS: readonly { action: MachineAdeaAction; label: string; done: string }[] = [
  { action: 'start', label: 'Start', done: 'ADEA started on' },
  { action: 'restart', label: 'Restart', done: 'ADEA restarted on' },
  { action: 'stop', label: 'Stop', done: 'ADEA stopped on' },
  { action: 'update', label: 'Update', done: 'ADEA updated on' },
]

export function SshAdeaMenu(props: {
  machine: string
  title: string
  /** Adea there is connected: the same machine is paired or on the account. */
  connected: boolean
  disabled?: boolean
  onSetUp: () => void
  service: (machine: string, action: MachineAdeaAction) => Promise<MachineAdeaService>
}) {
  const [working, setWorking] = createSignal(false)
  const [logs, setLogs] = createSignal<readonly string[]>()
  const run = async (action: MachineAdeaAction, done?: string) => {
    if (working()) return
    setWorking(true)
    try {
      const result = await props.service(props.machine, action)
      if (action === 'logs') setLogs(result.lines ?? [])
      else if (done) notify('success', `${done} ${props.title}.`, { key: 'ssh-adea' })
    } catch (failure) {
      notify('error', adeaSetupFailure(failure), { key: 'ssh-adea' })
    } finally {
      setWorking(false)
    }
  }
  return (
    <>
      <DropdownMenu placement="bottom-end">
        <DropdownMenuTrigger
          as={Button}
          type="button"
          variant="outline"
          size="sm"
          // While an action runs only the menu's items wait: a disabled trigger would drop the
          // keyboard focus the closing menu gives back to it.
          disabled={props.disabled}
          aria-label={`ADEA on ${props.title}`}
          data-ssh-adea-menu={props.machine}
        >
          ADEA
          <ChevronDown aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent hideArrow>
          <Show
            when={props.connected}
            fallback={
              <DropdownMenuItem onSelectAfterClose={props.onSetUp}>Set up ADEA</DropdownMenuItem>
            }
          >
            <For each={ACTIONS}>
              {(entry) => (
                <DropdownMenuItem
                  disabled={working()}
                  onSelect={() => void run(entry.action, entry.done)}
                >
                  {entry.label}
                </DropdownMenuItem>
              )}
            </For>
            <DropdownMenuItem disabled={working()} onSelectAfterClose={() => void run('logs')}>
              Logs
            </DropdownMenuItem>
          </Show>
        </DropdownMenuContent>
      </DropdownMenu>
      <Show when={logs()}>
        {(lines) => (
          <Dialog open onOpenChange={(open) => !open && setLogs(undefined)}>
            <DialogContent size="lg" class="grid-cols-1">
              <DialogHeader>
                <DialogTitle>
                  <span class="block truncate leading-tight" title={`ADEA logs on ${props.title}`}>
                    {`ADEA logs on ${props.title}`}
                  </span>
                </DialogTitle>
              </DialogHeader>
              <pre
                role="region"
                tabindex={0}
                aria-label="Log lines"
                class="max-h-96 overflow-auto font-mono text-xs text-muted-foreground"
              >
                {lines().length > 0 ? lines().join('\n') : 'No logs yet.'}
              </pre>
            </DialogContent>
          </Dialog>
        )}
      </Show>
    </>
  )
}
