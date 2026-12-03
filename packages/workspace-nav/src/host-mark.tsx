/*
 * The host mark: which machine a folder is on, as a small icon at the end of its row. A monitor is
 * this computer; another machine shows the kind the person gave it (laptop, desktop, server) and a
 * cloud machine a cloud. A machine that cannot be reached now is drawn in its off variant. Hovering
 * the mark names the machine ("On devbox · Linux · reachable"); the same words are in the row for
 * screen readers, since the mark itself takes no focus.
 *
 * The icon choice follows Orca's HostRowIcon and WorktreeCardRuntimeHostMark
 * (https://github.com/stablyai/orca, src/renderer/src/components/host-picker/host-row-icon.tsx and
 * src/renderer/src/components/sidebar/workspace-card/identity/worktree-card-header-items.tsx at
 * d219a087441e7bf0f339d558561082fb8d5cfa54), MIT License, Copyright (c) 2026 Lovecast Inc.
 * Changes: Solid, the machine kinds of T3 Code's EnvironmentMachineIcon, an off variant for every
 * kind, and a lazily mounted tooltip.
 */
import { LazyTooltip } from '@adea-ai/ui/components/ui/tooltip'
import {
  Cloud,
  CloudOff,
  Computer,
  Laptop,
  Monitor,
  MonitorOff,
  Server,
  ServerOff,
  type LucideIcon,
} from '@lucide/solid'
import { Show } from 'solid-js'
import { Dynamic, type JSX } from '@solidjs/web'

import type { NavHost, NavHostKind } from './model'

/** Each kind's icon, and the one drawn when the machine cannot be reached. */
const KIND_ICONS: Readonly<Record<NavHostKind, { on: LucideIcon; off: LucideIcon }>> = {
  'this-computer': { on: Monitor, off: MonitorOff },
  laptop: { on: Laptop, off: ServerOff },
  desktop: { on: Computer, off: ServerOff },
  server: { on: Server, off: ServerOff },
  cloud: { on: Cloud, off: CloudOff },
}

/** A host kind's icon, decorative: the words around it name the machine. */
export function HostKindIcon(props: {
  kind?: NavHostKind | undefined
  off?: boolean
  class?: string
}): JSX.Element {
  const icons = () => KIND_ICONS[props.kind ?? 'server']
  return (
    <Dynamic
      component={props.off ? icons().off : icons().on}
      class={props.class}
      aria-hidden="true"
    />
  )
}

export type FolderHostMarkProps = {
  host: NavHost
  /** False inside a modal sheet, where a tooltip would portal outside its focus trap. */
  tooltip?: boolean
}

/** The host mark at the end of a folder's row. */
export function FolderHostMark(props: FolderHostMarkProps): JSX.Element {
  const mark = (trigger?: {
    ref: (element: HTMLElement) => void
    onPointerEnter: (event: PointerEvent) => void
  }) => (
    <span
      ref={trigger?.ref}
      onPointerEnter={trigger?.onPointerEnter}
      class={
        props.host.off
          ? 'flex shrink-0 items-center text-destructive'
          : 'flex shrink-0 items-center text-sidebar-muted-foreground'
      }
      data-slot="folder-host-mark"
      data-host-kind={props.host.kind}
      data-host-off={props.host.off ? '' : undefined}
    >
      <HostKindIcon kind={props.host.kind} off={props.host.off} class="size-3.5" />
      <span class="visually-hidden">{props.host.label}</span>
    </span>
  )
  return (
    <Show when={props.tooltip !== false} fallback={mark()}>
      <LazyTooltip content={props.host.label}>{(trigger) => mark(trigger)}</LazyTooltip>
    </Show>
  )
}
