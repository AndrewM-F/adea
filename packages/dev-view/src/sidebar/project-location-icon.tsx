/*
 * A project row's icon from where it runs (adea#326). The automatic icon stands in for the generic
 * folder only while the person has not chosen one: a Catppuccin folder icon badged with the
 * platform (cloud, macOS Finder, Windows, Linux Tux, or server rack) in its closed or open state.
 * A chosen icon is always drawn as chosen. Either way, hovering the icon names the machine, its OS,
 * the folder and whether it can be reached, and the same words are in the row for screen readers,
 * since a custom icon says nothing about the machine. A machine out of reach dims the folder and
 * marks it with a destructive dot.
 */
import { cn } from '@adea-ai/app-ui/lib/utils'
import { LazyTooltip } from '@adea-ai/ui/components/ui/tooltip'
import type { ExecutionLocationIcon } from '@adea-ai/types/project-binding'
import { ProjectGlyph } from '@adea-ai/workspace-nav/nav-icons'
import { Show } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { FileTypeIcon } from '../file-icons/file-icon'
import type { DevNavInstanceRow } from './project-instances'

const LOCATION_FOLDERS: Readonly<Record<ExecutionLocationIcon, string>> = {
  cloud: 'cloud',
  macos: 'macos',
  windows: 'windows',
  linux: 'linux',
  machine: 'server',
}

export function ProjectLocationIcon(props: {
  row: Pick<DevNavInstanceRow, 'location'>
  /** The person's own icon; absent draws the automatic one. */
  iconKey?: string | undefined
  accent?: string | null | undefined
  /** An expanded project row draws its folder open. */
  open?: boolean
  /** False on touch, where a tooltip has nothing to hover. */
  tooltip?: boolean
}): JSX.Element {
  const automaticOff = () => props.row.location.off && !props.iconKey
  const mark = (trigger?: {
    ref: (element: HTMLElement) => void
    onPointerEnter: (event: PointerEvent) => void
  }) => (
    <span
      ref={trigger?.ref}
      onPointerEnter={trigger?.onPointerEnter}
      class={cn('relative flex shrink-0 items-center', {
        'text-destructive': automaticOff(),
      })}
      data-slot="project-location-icon"
      data-location={props.iconKey ? 'custom' : props.row.location.icon}
      data-location-off={props.row.location.off ? '' : undefined}
    >
      <Show
        when={props.iconKey}
        fallback={
          <>
            <FileTypeIcon
              path={LOCATION_FOLDERS[props.row.location.icon]}
              folder
              open={props.open}
              class={cn('dev-sidebar-folder-icon', { 'opacity-50': props.row.location.off })}
            />
            <Show when={props.row.location.off}>
              <span
                aria-hidden="true"
                data-slot="project-location-off-dot"
                class="absolute -top-0.5 -end-0.5 size-1.5 rounded-full bg-destructive"
              />
            </Show>
          </>
        }
      >
        {(iconKey) => <ProjectGlyph iconKey={iconKey()} accent={props.accent ?? null} />}
      </Show>
      <span class="visually-hidden">{props.row.location.label}</span>
    </span>
  )
  return (
    <Show when={props.tooltip !== false} fallback={mark()}>
      <LazyTooltip content={props.row.location.label}>{(trigger) => mark(trigger)}</LazyTooltip>
    </Show>
  )
}
