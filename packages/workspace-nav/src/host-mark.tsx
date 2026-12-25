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

export type HostRowProps = {
  /** The row's mark: a host kind's icon, or any 16px icon (a session's window). */
  icon: JSX.Element
  /** The machine's name, as the person knows it. */
  title: string
  /** Badges right after the name: its status, its role. */
  badges?: JSX.Element
  /** The muted second line, under the name (OS, version, how it is reached), truncated. */
  detail?: string | undefined
  /** The row's controls, at the end of its first line. */
  actions?: JSX.Element
  /** What opens under the row (an edit form, a confirmation). */
  children?: JSX.Element
  /** Marks a muted row: a machine that is off, revoked or only seen nearby. */
  muted?: boolean
  'data-machine-id'?: string
}

/**
 * One machine in a Settings table (Your machines, Who can control this machine), on two lines:
 * its mark, name and badges on the first, with its controls at the end, and its muted detail on
 * the second, under the name. The mark sits in a 16px box centred on the name's line, so it lines
 * up with the name however the row's controls wrap. The name comes first, as in SettingsRow:
 * controls that do not fit beside the name and its badges move under them, and the name truncates
 * only when the whole row is narrower than it. The detail never widens the name's side.
 */
export function HostRow(props: HostRowProps): JSX.Element {
  return (
    <div
      data-slot="host-row"
      data-machine-id={props['data-machine-id']}
      class="flex flex-col gap-3 p-4"
    >
      <div class="flex flex-wrap items-start gap-x-3 gap-y-2">
        <span class="flex min-w-0 flex-auto items-start gap-3">
          <span
            data-slot="host-row-mark"
            class={
              props.muted
                ? 'flex h-8 w-4 shrink-0 items-center justify-center text-muted-foreground/60 [&_svg]:size-4'
                : 'flex h-8 w-4 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-4'
            }
          >
            {props.icon}
          </span>
          <span class="flex min-w-0 flex-auto flex-col">
            <span class="flex min-h-8 min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span
                data-slot="host-row-title"
                class="truncate text-sm font-medium"
                title={props.title}
              >
                {props.title}
              </span>
              {props.badges}
            </span>
            <Show when={props.detail}>
              {(detail) => (
                <span
                  data-slot="host-row-detail"
                  class="min-w-0 truncate text-xs text-muted-foreground contain-inline-size"
                  title={detail()}
                >
                  {detail()}
                </span>
              )}
            </Show>
          </span>
        </span>
        <Show when={props.actions}>
          <span
            data-slot="host-row-actions"
            class="ms-auto flex min-h-8 max-w-full min-w-0 flex-wrap items-center justify-end gap-1"
          >
            {props.actions}
          </span>
        </Show>
      </div>
      {props.children}
    </div>
  )
}
