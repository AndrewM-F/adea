/*
 * How a session runs, drawn the same everywhere (adea#325): a folder for Local (the project's own
 * folder), a fork for Worktree (its own branch checkout) and a box for Sandbox (an isolated guest).
 * The three are distinct from the host marks (monitor, laptop, server, cloud), the source-control
 * branch and the harness tiles, so a tab reads [mode][harness][title] without two icons meaning the
 * same thing. The mark names the mode, the machine and the environment for hover, focus and screen
 * readers; renaming a session never changes it.
 */
import { LazyTooltip } from '@adea-ai/ui/components/ui/tooltip'
import { EXECUTION_MODE_LABELS, type ExecutionMode } from '@adea-ai/types/execution-mode'
import { Box, Folder, GitFork, type LucideIcon } from '@lucide/solid'
import { Show } from 'solid-js'
import { Dynamic, type JSX } from '@solidjs/web'

export const EXECUTION_MODE_ICONS: Readonly<Record<ExecutionMode, LucideIcon>> = {
  local: Folder,
  worktree: GitFork,
  sandbox: Box,
}

/** A mode's icon, decorative: the words around it name the mode. */
export function ExecutionModeIcon(props: { mode: ExecutionMode; class?: string }): JSX.Element {
  return (
    <Dynamic
      component={EXECUTION_MODE_ICONS[props.mode]}
      class={props.class}
      aria-hidden="true"
      data-execution-mode-icon={props.mode}
    />
  )
}

export type ExecutionModeDescription = Readonly<{
  mode: ExecutionMode
  /** The machine's title ("This computer", a nickname). */
  machine?: string | undefined
  /** The environment's own name: a branch, a worktree folder or a sandbox. */
  environment?: string | undefined
}>

/** "Worktree on This computer · feature-x": the mark's tooltip and accessible name. */
export function executionModeText(description: ExecutionModeDescription): string {
  return [
    `${EXECUTION_MODE_LABELS[description.mode]}${description.machine ? ` on ${description.machine}` : ''}`,
    description.environment,
  ]
    .filter(Boolean)
    .join(' · ')
}

/** The mode mark at the start of a session's tab or row. */
export function ExecutionModeMark(
  props: ExecutionModeDescription & {
    /** False inside a modal sheet, where a tooltip would portal outside its focus trap. */
    tooltip?: boolean
  }
): JSX.Element {
  const text = () => executionModeText(props)
  const mark = (trigger?: {
    ref: (element: HTMLElement) => void
    onPointerEnter: (event: PointerEvent) => void
  }) => (
    <span
      ref={trigger?.ref}
      onPointerEnter={trigger?.onPointerEnter}
      class="flex shrink-0 items-center text-muted-foreground"
      data-execution-mode={props.mode}
    >
      <ExecutionModeIcon mode={props.mode} class="size-3.5" />
      <span class="visually-hidden">{text()}</span>
    </span>
  )
  return (
    <Show when={props.tooltip !== false} fallback={mark()}>
      <LazyTooltip content={text()}>{(trigger) => mark(trigger)}</LazyTooltip>
    </Show>
  )
}
