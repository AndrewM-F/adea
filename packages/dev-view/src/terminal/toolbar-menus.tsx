// The bottom toolbar's launch menu, behind the terminal icon while no agent
// runs: start one of this machine's CLI agents in this terminal, or open a new
// terminal (the default shell is chosen in Settings). It only lists what the
// host reported; picking an agent types its command at the prompt. Claude Code,
// Codex and Pi, when not installed here, follow with Install, and More harnesses
// opens the install picker with the rest.
import { SquareTerminal } from '@lucide/solid'
import { createSignal, For, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { HarnessMark } from '../harness-mark'
import {
  createHarnessInstallController,
  preferredHarnesses,
  type HarnessInstallPort,
} from '../harness-install'
import { HarnessInstallDialog } from '../harness-install-picker'
import { effectiveShortcuts, shortcutRows } from '../shortcuts'
import { createHarnessList, type LaunchableHarness } from './harness-launch'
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
  /** Installs a harness with its own installer. Absent where this surface cannot install. */
  installHarness?: HarnessInstallPort
}>

export function LaunchMenu(props: TerminalLaunchOptions & { shell?: string }): JSX.Element {
  const [open, setOpen] = createSignal(false)
  const [refresh, setRefresh] = createSignal(0)
  const { harnesses, loading } = createHarnessList(
    () => open() && refresh() >= 0,
    () => props.listHarnesses
  )
  const [picking, setPicking] = createSignal(false)
  const [installedNow, setInstalledNow] = createSignal<ReadonlySet<string>>(new Set())
  const installer = createHarnessInstallController(
    {
      install: (id) => props.installHarness!.install(id),
      status: (id) => props.installHarness!.status(id),
    },
    {
      onReady: (status) => {
        setInstalledNow((current) => new Set([...current, status.harnessId]))
        setRefresh((value) => value + 1)
      },
    }
  )
  const installed = () =>
    new Set([...(harnesses() ?? []).map((harness) => harness.id), ...installedNow()])
  // Only once the list is read, so an install is never offered for a harness that is here.
  const missing = () =>
    harnesses() === undefined
      ? []
      : preferredHarnesses().filter((entry) => !installed().has(entry.id))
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
    <>
      <DropdownMenu open={open()} onOpenChange={setOpen} placement="top-start">
        <DropdownMenuTrigger
          as={ActionButton}
          type="button"
          // Outlined so it reads as a button; the running agent's mark in its place stays plain.
          variant="outline"
          size="icon-xs"
          tooltip={label()}
          aria-label={label()}
          data-chip="agent"
          data-terminal-launch-menu=""
        >
          <SquareTerminal aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent hideArrow>
          <DropdownMenuGroup>
            <DropdownMenuLabel>Launch an agent</DropdownMenuLabel>
            <Show
              when={(harnesses() ?? []).length > 0}
              fallback={
                <DropdownMenuItem disabled>
                  {loading() ? 'Finding agents…' : 'No agents found on this machine'}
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
          <Show when={props.installHarness}>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>Install</DropdownMenuLabel>
              <For each={missing()}>
                {(entry) => (
                  <DropdownMenuItem
                    closeOnSelect={false}
                    disabled={installer.view(entry.id)?.state === 'installing'}
                    onSelect={() => void installer.install(entry.id)}
                    aria-label={`Install ${entry.displayName}`}
                  >
                    <HarnessMark harnessId={entry.id} name={entry.displayName} class="size-4" />
                    <span class="min-w-0 flex-1 truncate">{entry.displayName}</span>
                    <Text variant="caption" tone="muted">
                      {installer.view(entry.id)?.state === 'installing'
                        ? 'Installing…'
                        : installer.view(entry.id)?.state === 'failed'
                          ? 'Try again'
                          : 'Install'}
                    </Text>
                  </DropdownMenuItem>
                )}
              </For>
              <DropdownMenuItem onSelectAfterClose={() => setPicking(true)}>
                More harnesses…
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </Show>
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
      <Show when={props.installHarness}>
        <HarnessInstallDialog
          open={picking()}
          onOpenChange={setPicking}
          controller={installer}
          installed={installed()}
        />
      </Show>
    </>
  )
}
