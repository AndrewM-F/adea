/*
 * A project row's icon from where it runs (adea#326). The automatic icon stands in for the generic
 * folder only while the person has not chosen one: a cloud machine is a cloud, otherwise the OS
 * the host itself reported, otherwise a generic machine. A chosen icon is always drawn as chosen.
 * Either way, hovering the icon names the machine, its OS, the folder and whether it can be
 * reached, and the same words are in the row for screen readers, since a custom icon says nothing
 * about the machine. A machine out of reach is drawn in the destructive tone.
 *
 * The glyphs are Lucide's (ISC License), not the operating systems' own logos: Adea's design
 * system ships no OS marks, and the vendors' marks carry their own trademark terms. The tooltip
 * names the OS in words.
 */
import { LazyTooltip } from '@adea-ai/ui/components/ui/tooltip'
import type { ExecutionLocationIcon } from '@adea-ai/types/project-binding'
import { ProjectGlyph } from '@adea-ai/workspace-nav/nav-icons'
import { Apple, Cloud, Grid2x2, Server, SquareTerminal, type LucideIcon } from '@lucide/solid'
import { Show } from 'solid-js'
import { Dynamic, type JSX } from '@solidjs/web'

import type { DevNavInstanceRow } from './project-instances'

const LOCATION_GLYPHS: Readonly<Record<ExecutionLocationIcon, LucideIcon>> = {
  cloud: Cloud,
  macos: Apple,
  windows: Grid2x2,
  linux: SquareTerminal,
  machine: Server,
}

export function ProjectLocationIcon(props: {
  row: Pick<DevNavInstanceRow, 'location'>
  /** The person's own icon; absent draws the automatic one. */
  iconKey?: string | undefined
  accent?: string | null | undefined
  /** False on touch, where a tooltip has nothing to hover. */
  tooltip?: boolean
}): JSX.Element {
  const mark = (trigger?: {
    ref: (element: HTMLElement) => void
    onPointerEnter: (event: PointerEvent) => void
  }) => (
    <span
      ref={trigger?.ref}
      onPointerEnter={trigger?.onPointerEnter}
      class={
        props.row.location.off && !props.iconKey
          ? 'flex shrink-0 items-center text-destructive'
          : 'flex shrink-0 items-center'
      }
      data-slot="project-location-icon"
      data-location={props.iconKey ? 'custom' : props.row.location.icon}
      data-location-off={props.row.location.off ? '' : undefined}
    >
      <Show
        when={props.iconKey}
        fallback={
          <Dynamic component={LOCATION_GLYPHS[props.row.location.icon]} aria-hidden="true" />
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
