// The chevron beside New session (adea#325), in both tab orientations: the + starts a session the
// inherited way (session > project > machine default), and this menu starts one in a chosen mode
// for that session only. Each mode shows its icon; the default is marked; a mode that cannot start
// now is disabled with its one-line reason, and one that needs setup is followed by its Set up
// action (Settings › Machines › Execution, #330). In a project with more than
// one folder it also lists "Start in". Execution settings opens Settings › Machines › Execution on
// the project's machine.
import { MenuSearch } from '@adea-ai/ui/components/ui/menu-search'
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
import {
  EXECUTION_MODE_LABELS,
  type ExecutionMode,
  type ExecutionModeCapability,
} from '@adea-ai/types/execution-mode'
import { LOCKED_REVIEW_LABEL, type LockedReviewCapability } from '@adea-ai/types/locked-review'
import type { NavMenuChoice } from '@adea-ai/workspace-nav/adapters'
import { HostKindIcon } from '@adea-ai/workspace-nav/host-mark'
import { Check, ChevronDown, Lock, Settings2 } from '@lucide/solid'
import { For, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { ExecutionModeIcon } from '../execution-mode'

export type NewSessionModeMenu = Readonly<{
  /** Each mode on the project's machine, in Local, Worktree, Sandbox order. */
  modes: readonly ExecutionModeCapability[]
  /** The mode the + uses: the project's override, else the machine's default. */
  defaultMode: ExecutionMode
  /** Starts a session in this mode, for this session only. */
  onStart: (mode: ExecutionMode) => void
  /** Whether a locked review (adea#452) can start here; absent where none is offered. */
  locked?: LockedReviewCapability | undefined
  /** Starts a locked review: a new Sandbox session that cannot change the project. */
  onStartLocked?: () => void
  /** Opens the setup a mode needs (its prerequisites on Settings › Machines › Execution). */
  onSetup?: (mode: ExecutionMode) => void
  /** Opens Settings › Machines › Execution on the project's machine. */
  onOpenSettings?: () => void
  /** Ranks equivalent checkouts on Direct machines before a session starts. */
  onPlacement?: () => void
}>

/** The row's trailing words: why a mode cannot start now, in one line. */
export function modeChoiceDetail(capability: ExecutionModeCapability): string | undefined {
  return capability.state === 'ready' ? undefined : capability.hint
}

/** Why a locked review cannot start now, in one line. */
export function lockedChoiceDetail(capability: LockedReviewCapability): string | undefined {
  return capability.state === 'ready' ? undefined : capability.hint
}

/** What a person should know before starting this mode, such as Local's shared folder (#327). */
export function modeChoiceNote(capability: ExecutionModeCapability): string | undefined {
  return capability.state === 'ready' ? capability.note : undefined
}

/** The modes that need setup before they can start: each gets its Set up action. */
export function setupModes(
  modes: readonly ExecutionModeCapability[]
): readonly ExecutionModeCapability[] {
  return modes.filter((capability) => capability.state === 'needs_setup')
}

export function NewSessionMenu(props: {
  modes?: NewSessionModeMenu | undefined
  /** The project's folders, the one New session starts in checked; two or more are listed. */
  folders?: readonly NavMenuChoice[] | undefined
  onPickFolder?: ((folderId: string) => void) | undefined
  /** A narrow chevron, for the horizontal tab strip. */
  narrow?: boolean
  /** The + beside it: icon-sm on the tab strip, icon-xs on a project row. */
  size?: 'icon-sm' | 'icon-xs'
}): JSX.Element {
  const folders = () => ((props.folders?.length ?? 0) > 1 ? props.folders! : [])
  return (
    <DropdownMenu placement="bottom-end" gutter={4}>
      <DropdownMenuTrigger
        as={ActionButton}
        type="button"
        variant="ghost"
        size={props.size ?? 'icon-sm'}
        class={props.narrow ? 'w-4' : undefined}
        tooltip="New session options"
        aria-label="New session options"
        data-dev-session-tab-start-in=""
        data-dev-new-session-menu=""
      >
        <ChevronDown aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent hideArrow>
        <MenuSearch items={folders()} text={(folder) => `${folder.label} ${folder.detail ?? ''}`}>
          {(shown, searching) => (
            <>
              <Show when={searching() ? undefined : props.modes}>
                {(menu) => (
                  <DropdownMenuGroup>
                    <DropdownMenuLabel>Start as</DropdownMenuLabel>
                    <For each={menu().modes} keyed={(capability) => capability.mode}>
                      {(capability) => (
                        <DropdownMenuItem
                          data-dev-new-session-mode={capability().mode}
                          data-state={capability().state}
                          title={modeChoiceNote(capability())}
                          disabled={capability().state !== 'ready'}
                          onSelect={() => {
                            if (capability().state === 'ready') menu().onStart(capability().mode)
                          }}
                        >
                          <ExecutionModeIcon mode={capability().mode} />
                          <span class="shrink-0">{EXECUTION_MODE_LABELS[capability().mode]}</span>
                          <Show when={modeChoiceDetail(capability())}>
                            {(detail) => (
                              <span class="max-w-56 truncate ps-2 text-xs text-muted-foreground">
                                {detail()}
                              </span>
                            )}
                          </Show>
                          <Show when={capability().mode === menu().defaultMode}>
                            <Check class="ms-auto size-4 shrink-0" aria-hidden="true" />
                            <span class="sr-only">(default)</span>
                          </Show>
                        </DropdownMenuItem>
                      )}
                    </For>
                    <Show when={menu().onStartLocked ? menu().locked : undefined}>
                      {(locked) => (
                        <DropdownMenuItem
                          data-dev-new-session-locked=""
                          data-state={locked().state}
                          disabled={locked().state !== 'ready'}
                          onSelect={() => {
                            if (locked().state === 'ready') menu().onStartLocked?.()
                          }}
                        >
                          <Lock aria-hidden="true" />
                          <span class="shrink-0">{LOCKED_REVIEW_LABEL}</span>
                          <Show when={lockedChoiceDetail(locked())}>
                            {(detail) => (
                              <span class="max-w-56 truncate ps-2 text-xs text-muted-foreground">
                                {detail()}
                              </span>
                            )}
                          </Show>
                        </DropdownMenuItem>
                      )}
                    </Show>
                    <For
                      each={menu().onSetup ? setupModes(menu().modes) : []}
                      keyed={(capability) => capability.mode}
                    >
                      {(capability) => (
                        <DropdownMenuItem
                          data-dev-new-session-setup={capability().mode}
                          onSelect={() => menu().onSetup?.(capability().mode)}
                        >
                          <Settings2 aria-hidden="true" />
                          <span class="truncate">{`Set up ${EXECUTION_MODE_LABELS[capability().mode]}`}</span>
                        </DropdownMenuItem>
                      )}
                    </For>
                    {/* Above the folders: the menu's height is capped, and they pushed it out of sight. */}
                    <Show when={menu().onPlacement}>
                      {(open) => (
                        <DropdownMenuItem onSelect={() => open()()}>
                          Choose a machine…
                        </DropdownMenuItem>
                      )}
                    </Show>
                  </DropdownMenuGroup>
                )}
              </Show>
              <Show when={shown().length > 0}>
                <Show when={!searching() && props.modes}>
                  <DropdownMenuSeparator />
                </Show>
                <DropdownMenuGroup>
                  <DropdownMenuLabel>Start in</DropdownMenuLabel>
                  <For each={shown()} keyed={(folder) => folder.value}>
                    {(folder) => (
                      <DropdownMenuItem
                        data-dev-session-start-folder={folder().value}
                        data-checked={folder().checked ? '' : undefined}
                        title={[folder().label, folder().detail].filter(Boolean).join(' · ')}
                        onSelect={() => props.onPickFolder?.(folder().value)}
                      >
                        <Show when={folder().host}>
                          {(host) => (
                            <span
                              class={
                                host().off
                                  ? 'flex shrink-0 text-destructive'
                                  : 'flex shrink-0 text-muted-foreground'
                              }
                              title={host().label}
                            >
                              <HostKindIcon kind={host().kind} off={host().off} />
                            </span>
                          )}
                        </Show>
                        <span class="max-w-72 truncate">{folder().label}</span>
                        <Show when={folder().detail}>
                          <span class="max-w-48 truncate ps-2 text-muted-foreground">
                            {folder().detail}
                          </span>
                        </Show>
                        <Show when={folder().checked}>
                          <Check class="ms-auto size-4 shrink-0" aria-hidden="true" />
                          <span class="sr-only">(last used)</span>
                        </Show>
                      </DropdownMenuItem>
                    )}
                  </For>
                </DropdownMenuGroup>
              </Show>
            </>
          )}
        </MenuSearch>
        <Show when={props.modes?.onOpenSettings}>
          {(open) => (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem data-dev-new-session-settings="" onSelect={() => open()()}>
                <Settings2 aria-hidden="true" />
                Execution settings
              </DropdownMenuItem>
            </>
          )}
        </Show>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
