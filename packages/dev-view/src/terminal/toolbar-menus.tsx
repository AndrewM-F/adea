// The bottom toolbar's launch menu, behind the terminal icon (or the running agent's mark, drawn
// the same outlined way): start one of this machine's CLI agents, or open a new terminal (the
// default shell is chosen in Settings). It only lists what the host reported. At an idle prompt
// picking an agent types its command there; while an agent (or any command) runs here, it starts
// in a new terminal instead, so the running one is never typed into. Claude Code, Codex,
// Antigravity and Pi, when not installed here, follow with Install, and More harnesses opens the
// install picker with the rest. Installs run on the host with each harness's own installer, never
// in a terminal.
//
// The menu stays mounted whichever icon the trigger shows, so an open install picker (and an
// install it follows) survives the agent starting, reporting or ending.
import { RotateCcw, Terminal, X } from '@lucide/solid'
import { createEffect, createSignal, For, Show } from 'solid-js'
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
import { ToolbarActionButton } from '../toolbar-action-button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { MenuSearch } from '@adea-ai/ui/components/ui/menu-search'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { statusDotVariants, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { Text } from '@adea-ai/ui/components/ui/typography'

import { commandProgramName, harnessCommandName, type CliAgent } from './agents'

/** The agent whose run ended in this pane, and how to start it again. */
export type EndedPaneAgent = Readonly<{
  agent: CliAgent
  /** `here`: at this pane's idle prompt, in its place; otherwise in a new terminal. */
  start: (here: boolean) => void
}>

export type TerminalLaunchOptions = Readonly<{
  /** The ended agent to offer again; read each time the menu opens with no agent running. */
  readEndedAgent?: () => Promise<EndedPaneAgent | undefined>
  /** This machine's CLI agents; read each time the menu opens. */
  listHarnesses?: () => Promise<readonly LaunchableHarness[]>
  /** Runs the agent in this terminal. Absent while nothing can type at a prompt. */
  onLaunchHarness?: (harness: LaunchableHarness) => void
  /**
   * Runs the agent in a new terminal: what a pick does while this terminal is busy (an agent or a
   * command runs in it). Absent where this surface cannot create terminals.
   */
  onLaunchHarnessInNewTerminal?: (harness: LaunchableHarness) => void
  /** Opens a terminal with the default shell. Absent when this surface cannot create terminals. */
  onNewTerminal?: () => void
  /** Installs a harness with its own installer. Absent where this surface cannot install. */
  installHarness?: HarnessInstallPort
}>

/** The running agent the trigger shows in place of the terminal icon. */
export type LaunchMenuAgent = Readonly<{
  agent: CliAgent
  /** What the agent reported about itself (OSC 7501), when it reports. */
  status?: Readonly<{ state: string; kind?: string }>
  /** Quits the agent and goes back to the shell; absent when that would end the terminal. */
  onEnd?: (agent: CliAgent) => void
}>

function agentTone(status: LaunchMenuAgent['status']): StatusTone {
  switch (status?.state) {
    case 'working':
      return 'pending'
    case 'blocked':
      return 'warning'
    case 'error':
      return 'danger'
    case 'done':
      return 'success'
    case 'idle':
      return 'neutral'
    default:
      return 'info'
  }
}

/** A harness's launch command as one word, the program typed: `claude`, not its flags. */
export function launchWord(command: string): string {
  return commandProgramName(command) ?? command.trim().split(/\s+/)[0] ?? command
}

/**
 * Where a pick from the menu runs: here at an idle prompt, else in a new terminal (an agent or a
 * command already runs here), else nowhere (the row is disabled).
 */
export function harnessLaunchTarget(
  options: Pick<TerminalLaunchOptions, 'onLaunchHarness' | 'onLaunchHarnessInNewTerminal'>
): ((harness: LaunchableHarness) => void) | undefined {
  return options.onLaunchHarness ?? options.onLaunchHarnessInNewTerminal
}

/** The agent toolbar's launch menu. Its trigger is a toolbar item: render it inside a Toolbar. */
export function LaunchMenu(
  props: TerminalLaunchOptions & { shell?: string; running?: LaunchMenuAgent }
): JSX.Element {
  const [open, setOpen] = createSignal(false)
  const [refresh, setRefresh] = createSignal(0)
  const { harnesses, loading, unavailable } = createHarnessList(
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
  // The chord as the person has it bound, in the platform's own symbols. A terminal from this menu
  // opens beside the focused pane, which is what Split right does.
  const newTerminalKeys = () => {
    open()
    const mac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform)
    const entry = effectiveShortcuts().find((candidate) => candidate.id === 'dev.split-right')
    const row = entry ? shortcutRows([entry], mac ? '⌘' : 'Ctrl')[0] : undefined
    if (!row) return ''
    return row.keys.join(mac ? '' : '+')
  }
  const label = () => {
    const running = props.running
    if (running)
      return running.status
        ? `${running.agent.name}, ${running.status.state}. Launch an agent`
        : `${running.agent.name}. Launch an agent`
    return props.shell ? `${props.shell}. Launch an agent` : 'Launch an agent'
  }
  const launch = () => harnessLaunchTarget(props)
  const [ended, setEnded] = createSignal<EndedPaneAgent>()
  createEffect(
    () => (open() && !props.running ? props.readEndedAgent : undefined),
    (read) => {
      setEnded(undefined)
      if (!read) return undefined
      let current = true
      void read().then(
        (agent) => {
          if (current) setEnded(() => agent)
        },
        () => undefined
      )
      return () => {
        current = false
      }
    }
  )
  return (
    <>
      <DropdownMenu open={open()} onOpenChange={setOpen} placement="top-start">
        <DropdownMenuTrigger
          as={ToolbarActionButton}
          type="button"
          // Outlined so it reads as a button, with the terminal icon or the running agent's mark.
          variant="outline"
          size="icon-sm"
          tooltip={label()}
          aria-label={label()}
          data-chip="agent"
          data-terminal-launch-menu=""
          data-agent={props.running?.agent.id}
          data-state={props.running?.status?.state}
        >
          <Show when={props.running} fallback={<Terminal aria-hidden="true" />}>
            {(running) => (
              <span class="dev-terminal-agent-mark__logo" aria-hidden="true">
                <HarnessMark
                  harnessId={running().agent.id}
                  name={running().agent.name}
                  class="size-4"
                />
                <Show when={running().status}>
                  <span class={statusDotVariants({ tone: agentTone(running().status) })} />
                </Show>
              </span>
            )}
          </Show>
        </DropdownMenuTrigger>
        <DropdownMenuContent hideArrow>
          <MenuSearch items={harnesses() ?? []} text={(harness) => harness.name}>
            {(shown, searching) => (
              <>
                <Show when={!searching() && props.running?.onEnd ? props.running : undefined}>
                  {(running) => (
                    <>
                      <DropdownMenuGroup>
                        <DropdownMenuItem
                          onSelect={() => running().onEnd?.(running().agent)}
                          aria-label={`End ${running().agent.name}`}
                        >
                          <X aria-hidden="true" />
                          <span class="min-w-0 flex-1 truncate">End {running().agent.name}</span>
                        </DropdownMenuItem>
                      </DropdownMenuGroup>
                      <DropdownMenuSeparator />
                    </>
                  )}
                </Show>
                <Show when={props.running || searching() ? undefined : ended()}>
                  {(last) => (
                    <>
                      <DropdownMenuGroup>
                        <DropdownMenuItem
                          onSelect={() => last().start(props.onLaunchHarness !== undefined)}
                          aria-label={`Start ${last().agent.name} again`}
                        >
                          <RotateCcw aria-hidden="true" />
                          <span class="min-w-0 flex-1 truncate">
                            Start {last().agent.name} again
                          </span>
                        </DropdownMenuItem>
                      </DropdownMenuGroup>
                      <DropdownMenuSeparator />
                    </>
                  )}
                </Show>
                {/* Above the agents: the menu's height is capped, and a long list pushed it out of sight. */}
                <Show when={searching() ? undefined : props.onNewTerminal}>
                  {(onNewTerminal) => (
                    <>
                      <DropdownMenuGroup>
                        <DropdownMenuLabel>New terminal</DropdownMenuLabel>
                        <DropdownMenuItem
                          onSelect={() => onNewTerminal()()}
                          aria-label="New terminal"
                          shortcut={newTerminalKeys()}
                        >
                          <Terminal aria-hidden="true" />
                          Terminal
                        </DropdownMenuItem>
                      </DropdownMenuGroup>
                      <DropdownMenuSeparator />
                    </>
                  )}
                </Show>
                <DropdownMenuGroup>
                  <DropdownMenuLabel>Launch an agent</DropdownMenuLabel>
                  <Show
                    when={(harnesses() ?? []).length > 0}
                    fallback={
                      <DropdownMenuItem disabled>
                        <Show
                          when={loading()}
                          fallback={unavailable() ?? 'No agents found on this machine'}
                        >
                          <Spinner size="inline" label="Finding agents" />
                        </Show>
                      </DropdownMenuItem>
                    }
                  >
                    <For each={shown()} keyed={(harness) => harness.id}>
                      {(harness) => (
                        <DropdownMenuItem
                          disabled={launch() === undefined}
                          onSelect={() => launch()?.(harness())}
                          aria-label={`Launch ${harness().name}`}
                          title={harness().command}
                        >
                          <HarnessMark
                            harnessId={harness().id}
                            name={harness().name}
                            class="size-4"
                          />
                          <span class="min-w-0 flex-1 truncate">{harness().name}</span>
                          {/* The one word typed to start it; the full command line is the tooltip. */}
                          <span class="max-w-1/2 shrink-0 truncate">
                            <Text variant="code" tone="muted">
                              {harnessCommandName(harness().id) ?? launchWord(harness().command)}
                            </Text>
                          </span>
                        </DropdownMenuItem>
                      )}
                    </For>
                  </Show>
                </DropdownMenuGroup>
              </>
            )}
          </MenuSearch>
          {/* A terminal that runs no harnesses offers none to install either. */}
          <Show when={props.installHarness && !unavailable()}>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>Install</DropdownMenuLabel>
              <For each={missing()} keyed={(entry) => entry.id}>
                {(entry) => (
                  <DropdownMenuItem
                    closeOnSelect={false}
                    disabled={installer.view(entry().id)?.state === 'installing'}
                    onSelect={() => void installer.install(entry().id)}
                    aria-label={`${installer.view(entry().id)?.state === 'failed' ? 'Try again: install' : 'Install'} ${entry().displayName}`}
                  >
                    <HarnessMark harnessId={entry().id} name={entry().displayName} class="size-4" />
                    <span class="min-w-0 flex-1 truncate">{entry().displayName}</span>
                    <Show
                      when={installer.view(entry().id)?.state === 'installing'}
                      fallback={
                        <Text variant="caption" tone="muted">
                          {installer.view(entry().id)?.state === 'failed' ? 'Try again' : 'Install'}
                        </Text>
                      }
                    >
                      <Spinner size="inline" label={`Installing ${entry().displayName}`} />
                    </Show>
                  </DropdownMenuItem>
                )}
              </For>
              <DropdownMenuItem onSelectAfterClose={() => setPicking(true)}>
                More harnesses…
              </DropdownMenuItem>
            </DropdownMenuGroup>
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
