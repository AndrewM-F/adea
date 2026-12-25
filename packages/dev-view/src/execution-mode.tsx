/*
 * How a session runs, drawn the same everywhere (adea#325): a client-badged folder for Local (the
 * project's own folder), a git-badged folder for Worktree (its own branch checkout) and a
 * devcontainer-badged folder for Sandbox (an isolated guest), each opening when its session tab or
 * row is selected. The three are distinct from the host marks (monitor, laptop, server, cloud),
 * the source-control git diamond and the illustrated harness tiles, so a tab reads
 * [mode][harness][title] without two icons meaning the same thing. The mark names the mode, the
 * machine and the environment for hover, focus and screen readers; renaming a session never
 * changes it.
 */
import { LazyTooltip } from '@adea-ai/ui/components/ui/tooltip'
import { EXECUTION_MODE_LABELS, type ExecutionMode } from '@adea-ai/types/execution-mode'
import { LOCKED_REVIEW_LABEL } from '@adea-ai/types/locked-review'
import { Lock } from '@lucide/solid'
import { Show } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { FileTypeIcon } from './file-icons/file-icon'

export const EXECUTION_MODE_ICONS: Readonly<Record<ExecutionMode, string>> = {
  local: 'folder-client',
  worktree: 'folder-git',
  sandbox: 'folder-devcontainer',
}

/** A mode's icon, decorative: the words around it name the mode. */
export function ExecutionModeIcon(props: {
  mode: ExecutionMode
  /** Selected session tabs and rows draw the folder open. */
  open?: boolean
  class?: string
}): JSX.Element {
  const icon = () =>
    props.open ? `${EXECUTION_MODE_ICONS[props.mode]}-open` : EXECUTION_MODE_ICONS[props.mode]
  return (
    <span class="inline-flex shrink-0 items-center" data-execution-mode-icon={props.mode}>
      <FileTypeIcon icon={icon()} class={props.class ?? 'size-4'} />
    </span>
  )
}

export type ExecutionModeDescription = Readonly<{
  mode: ExecutionMode
  /** The machine's title ("This computer", a nickname). */
  machine?: string | undefined
  /** The environment's own name: a branch, a worktree folder or a sandbox. */
  environment?: string | undefined
  /** A locked review (adea#452): the mark is a lock, and its words say so. */
  locked?: boolean | undefined
}>

/** "Worktree on This computer · feature-x": the mark's tooltip and accessible name. */
export function executionModeText(description: ExecutionModeDescription): string {
  return [
    `${description.locked ? LOCKED_REVIEW_LABEL : EXECUTION_MODE_LABELS[description.mode]}${description.machine ? ` on ${description.machine}` : ''}`,
    description.environment,
  ]
    .filter(Boolean)
    .join(' · ')
}

/** The mode mark at the start of a session's tab or row. */
export function ExecutionModeMark(
  props: ExecutionModeDescription & {
    /** Selected session tabs and rows draw the folder open. */
    open?: boolean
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
      <Show
        when={props.locked}
        fallback={<ExecutionModeIcon mode={props.mode} open={props.open} class="size-4" />}
      >
        <Lock class="size-4" data-locked-review="" aria-hidden="true" />
      </Show>
      <span class="visually-hidden">{text()}</span>
    </span>
  )
  return (
    <Show when={props.tooltip !== false} fallback={mark()}>
      <LazyTooltip content={text()}>{(trigger) => mark(trigger)}</LazyTooltip>
    </Show>
  )
}
