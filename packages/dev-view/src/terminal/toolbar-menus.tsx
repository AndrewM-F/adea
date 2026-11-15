// The bottom toolbar's launch menu, behind the terminal icon while no agent
// runs: start one of this machine's CLI agents in this terminal, or open a new
// terminal (the default shell is chosen in Settings). It only lists what the
// host reported; picking an agent types its command at the prompt.
import { SquareTerminal } from 'lucide-solid'
import { createResource, createSignal, For, Show, type JSX } from 'solid-js'

import { HarnessMark } from '../harness-mark'
import { effectiveShortcuts, shortcutRows } from '../shortcuts'
import type { LaunchableHarness } from './harness-launch'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { Text } from '@adea-ai/ui/components/ui/typography'

export type TerminalLaunchOptions = Readonly<{
  /** This machine's CLI agents; read each time the menu opens. */
  listHarnesses?: () => Promise<readonly LaunchableHarness[]>
  /** Runs the agent in this terminal. Absent while nothing can type at a prompt. */
  onLaunchHarness?: (harness: LaunchableHarness) => void
  /** Opens a terminal with the default shell. Absent when this surface cannot create terminals. */
  onNewTerminal?: () => void
}>

export function LaunchMenu(props: TerminalLaunchOptions & { shell?: string }): JSX.Element {
  const [open, setOpen] = createSignal(false)
  const [harnesses] = createResource(
    () => (open() && props.listHarnesses ? props.listHarnesses : undefined),
    (load) => load().catch(() => [] as readonly LaunchableHarness[])
  )
  // The chord as the person has it bound, in the platform's own symbols.
  const newTerminalKeys = () => {
    open()
    const mac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform)
    const entry = effectiveShortcuts().find((candidate) => candidate.id === 'dev.new-terminal')
    const row = entry ? shortcutRows([entry], mac ? '⌘' : 'Ctrl')[0] : undefined
    if (!row) return ''
    return mac ? row.keys.map((key) => (key === 'Alt' ? '⌥' : key)).join('') : row.keys.join('+')
  }
  const label = () => (props.shell ? `${props.shell}. Launch an agent` : 'Launch an agent')
  return (
    <DropdownMenu open={open()} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        as={ActionButton}
        type="button"
        variant="ghost"
        size="icon-xs"
        tooltip={label()}
        aria-label={label()}
        data-chip="agent"
        data-terminal-launch-menu=""
      >
        <SquareTerminal aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent hideArrow placement="top-start">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Launch an agent</DropdownMenuLabel>
          <Show
            when={(harnesses() ?? []).length > 0}
            fallback={
              <DropdownMenuItem disabled>
                {harnesses.loading ? 'Finding agents…' : 'No agents found on this machine'}
              </DropdownMenuItem>
            }
          >
            <For each={harnesses()}>
              {(harness) => (
                <DropdownMenuItem
                  disabled={props.onLaunchHarness === undefined}
                  onSelect={() => props.onLaunchHarness?.(harness)}
                  aria-label={`Launch ${harness.name}`}
                  title={harness.command}
                >
                  <HarnessMark harnessId={harness.id} name={harness.name} class="size-4" />
                  <span class="min-w-0 flex-1 truncate">{harness.name}</span>
                  <Text variant="code" tone="muted">
                    {harness.command}
                  </Text>
                </DropdownMenuItem>
              )}
            </For>
          </Show>
        </DropdownMenuGroup>
        <Show when={props.onNewTerminal}>
          {(onNewTerminal) => (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuGroup>
                <DropdownMenuLabel>New terminal</DropdownMenuLabel>
                <DropdownMenuItem
                  onSelect={() => onNewTerminal()()}
                  aria-label="New terminal"
                  shortcut={newTerminalKeys()}
                >
                  <SquareTerminal aria-hidden="true" />
                  Terminal
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </>
          )}
        </Show>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
