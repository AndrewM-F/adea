// The bottom toolbar's launch menu, behind the terminal icon while no agent
// runs: start one of this machine's CLI agents in this terminal, or open a new
// terminal with another shell (and star the default). It only lists what the
// host reported; picking an agent types its command at the prompt.
import type { ShellProfile } from '@adea-ai/types/dev-runtime'
import { SquareTerminal, Star } from 'lucide-solid'
import { createResource, createSignal, For, Show, type JSX } from 'solid-js'

import { HarnessMark } from '../harness-mark'
import type { LaunchableHarness } from './harness-launch'
import {
  resolveDefaultShellProfileId,
  setDefaultShellProfile,
  toolbarPreferences,
  updateToolbarPreferences,
} from './toolbar-preferences'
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
  shellProfiles?: readonly ShellProfile[]
  /** The profile this terminal was started with, when the host reports it. */
  currentShellProfileId?: string
  /** Absent when this surface cannot create terminals; the shell rows then only inform. */
  onNewTerminalWithShell?: (profileId: string) => void
}>

export function LaunchMenu(props: TerminalLaunchOptions & { shell?: string }): JSX.Element {
  const [open, setOpen] = createSignal(false)
  const [harnesses] = createResource(
    () => (open() && props.listHarnesses ? props.listHarnesses : undefined),
    (load) => load().catch(() => [] as readonly LaunchableHarness[])
  )
  const profiles = () => props.shellProfiles ?? []
  const defaultId = () =>
    resolveDefaultShellProfileId(profiles(), toolbarPreferences().defaultShellProfileId) ??
    profiles()[0]?.id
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
        <Show when={profiles().length > 0}>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuLabel>New terminal with</DropdownMenuLabel>
            <For each={profiles()}>
              {(profile) => (
                <DropdownMenuItem
                  disabled={props.onNewTerminalWithShell === undefined}
                  onSelect={() => props.onNewTerminalWithShell?.(profile.id)}
                  aria-label={`New terminal with ${profile.label}`}
                  title={profile.argv[0]}
                >
                  <span class="min-w-0 flex-1 truncate">{profile.label}</span>
                  <Show when={profile.id === props.currentShellProfileId}>
                    <Text variant="caption" tone="muted">
                      This terminal
                    </Text>
                  </Show>
                  <ActionButton
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    tooltip={
                      profile.id === defaultId() ? 'Default for new terminals' : 'Make default'
                    }
                    aria-label={`Default shell: ${profile.label}`}
                    aria-pressed={profile.id === defaultId()}
                    onPointerDown={(event: PointerEvent) => event.stopPropagation()}
                    onClick={(event: MouseEvent) => {
                      event.stopPropagation()
                      updateToolbarPreferences((saved) => setDefaultShellProfile(saved, profile.id))
                    }}
                  >
                    <Star
                      aria-hidden="true"
                      fill={profile.id === defaultId() ? 'currentColor' : 'none'}
                    />
                  </ActionButton>
                </DropdownMenuItem>
              )}
            </For>
          </DropdownMenuGroup>
        </Show>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
