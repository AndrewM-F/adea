/*
 * Settings › Machines › Your machines (adea#331): the directory, this computer first. Each row
 * (HostRow) is one machine however many ways it is reached: its name, status, a chip for each way
 * it is connected and one for the install of Adea it runs, and its controls on the first line
 * (Reconnect while it is not online, links to its Execution and Agents pages, and Remove or Revoke
 * for the way it was added), and its OS on the second, muted. Pure rendering over
 * machine-directory.ts; every action is the caller's.
 */
import { focusWhenDrawn } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import type { DirectConnection } from '@adea-ai/types/dev-runtime'
import { HostRow } from '@adea-ai/workspace-nav/host-mark'
import { For, Show, createEffect, type Accessor } from 'solid-js'
import { type JSX } from '@solidjs/web'

import {
  connectionLabels,
  hasMachinePages,
  installLabel,
  reconnectRoute,
  type DirectoryEntry,
  type DirectoryRoute,
  type DirectoryStatus,
  type MachinePage,
} from './machine-directory'
import { KindIcon } from './machine-kind'

const STATUS_LABEL: Readonly<Record<DirectoryStatus, string>> = {
  here: 'Ready',
  online: 'Online',
  connecting: 'Connecting',
  unknown: 'Paired',
  needs_login: 'Needs login',
  pending: 'Waiting for approval',
  offline: 'Offline',
  revoked: 'Revoked',
  nearby: 'Nearby',
}

const STATUS_TONE: Readonly<Record<DirectoryStatus, StatusTone>> = {
  here: 'success',
  online: 'success',
  connecting: 'info',
  unknown: 'info',
  needs_login: 'warning',
  pending: 'warning',
  offline: 'danger',
  revoked: 'danger',
  nearby: 'info',
}

const DIRECTION_LABEL = {
  'this-controls-it': undefined,
  'it-controls-this': 'It controls this computer',
  both: 'Both ways',
} as const

const PAGE_LABEL: Readonly<Record<MachinePage, string>> = {
  execution: 'Execution',
  agents: 'Agents',
}

const DIRECT_ERROR: Readonly<Record<NonNullable<DirectConnection['lastError']>, string>> = {
  unreachable: 'Direct connection unavailable',
  identity: 'Host identity could not be verified',
  revoked: 'Direct access revoked',
  outcome_unknown: 'Last command outcome unknown',
}

function machineDetail(entry: DirectoryEntry): string | undefined {
  const direct = entry.routes.find((route) => route.via === 'direct')
  const connection = direct?.machine.connection
  const route = connection?.route
  return (
    [
      entry.os,
      route
        ? `${route.current ? 'Verified route' : 'Last verified route'} ${route.address} (${route.roundTripMs} ms)`
        : undefined,
      connection?.lastError ? DIRECT_ERROR[connection.lastError] : undefined,
    ]
      .filter(Boolean)
      .join(' · ') || undefined
  )
}

export type MachineDirectoryListProps = {
  entries: readonly DirectoryEntry[]
  busy: boolean
  /** Opens a machine's page in Settings; without it the page links are left out. */
  onOpenMachinePage?: ((machineId: string, page: MachinePage) => void) | undefined
  onReconnect: (route: DirectoryRoute) => void
  /** Removes an SSH machine, revokes a direct pairing, or shows where an account machine is managed. */
  onRemove: (route: DirectoryRoute) => void
  /** Opens Add machine at Nearby, to pair a machine only seen on the network. */
  onPairNearby?: () => void
  /** Badges after a row's status (a role the workspace gives the machine). */
  badges?: (entry: Accessor<DirectoryEntry>) => JSX.Element
  /** Extra controls after a row's own (Edit, Run agents here). */
  actions?: (entry: Accessor<DirectoryEntry>) => JSX.Element
  /** What goes under a row: folders, the Edit form. */
  details?: (entry: Accessor<DirectoryEntry>) => JSX.Element
}

/** What Remove is called for the way a machine was added. */
export function removeLabel(route: DirectoryRoute): string | undefined {
  switch (route.via) {
    case 'ssh':
      return 'Remove'
    case 'direct':
      return 'Revoke'
    case 'account':
      return 'Manage'
    default:
      return undefined
  }
}

export function MachineDirectoryList(props: MachineDirectoryListProps) {
  let list: HTMLUListElement | undefined
  // A removed machine's row leaves with the button that had focus: the last row left takes it.
  createEffect(
    () => props.entries.length,
    (count, before) => {
      if (before !== undefined && count < before)
        focusWhenDrawn(
          () =>
            list?.querySelector<HTMLElement>(':scope > li:last-child button') ??
            document.querySelector<HTMLElement>('[data-machines-add]')
        )
    }
  )
  return (
    <ul
      ref={(element) => (list = element)}
      aria-label="Your machines"
      class="flex flex-col divide-y divide-border"
    >
      {/* Keyed by machine: the list is rebuilt on every read, and a row rebuilt with it lost what the
          person was typing under it. */}
      <For each={props.entries} keyed={(entry) => entry.id}>
        {(entry) => {
          const removable = () =>
            entry().routes.find(
              (route) => removeLabel(route) !== undefined && entry().status !== 'revoked'
            )
          return (
            <li data-machine-id={entry().id} data-machine-identity={entry().canonicalId}>
              <HostRow
                icon={<KindIcon kind={entry().kind} />}
                title={entry().title}
                muted={entry().status === 'offline' || entry().status === 'revoked'}
                detail={machineDetail(entry())}
                badges={
                  <>
                    <StatusChip
                      label={STATUS_LABEL[entry().status]}
                      tone={STATUS_TONE[entry().status]}
                    />
                    <Show when={DIRECTION_LABEL[entry().direction ?? 'this-controls-it']}>
                      {(label) => <StatusChip label={label()} tone="info" />}
                    </Show>
                    <For each={connectionLabels(entry())}>
                      {(label) => <Badge variant="outline">{label}</Badge>}
                    </For>
                    <Show when={installLabel(entry().install)}>
                      {(label) => (
                        <Badge variant="outline" class="max-w-full">
                          <span class="min-w-0 truncate" title={label()}>
                            {label()}
                          </span>
                        </Badge>
                      )}
                    </Show>
                    {props.badges?.(entry)}
                  </>
                }
                actions={
                  <>
                    <Show when={reconnectRoute(entry())}>
                      {(route) => (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={props.busy}
                          aria-label={`Reconnect ${entry().title}`}
                          onClick={() => props.onReconnect(route())}
                        >
                          Reconnect
                        </Button>
                      )}
                    </Show>
                    <Show when={entry().status === 'nearby' && props.onPairNearby}>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={props.busy}
                        aria-label={`Pair ${entry().title}`}
                        onClick={() => props.onPairNearby?.()}
                      >
                        Pair
                      </Button>
                    </Show>
                    <Show when={props.onOpenMachinePage && hasMachinePages(entry())}>
                      <For each={['execution', 'agents'] as const}>
                        {(page) => (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-label={`${PAGE_LABEL[page]} on ${entry().title}`}
                            onClick={() => props.onOpenMachinePage?.(entry().id, page)}
                          >
                            {PAGE_LABEL[page]}
                          </Button>
                        )}
                      </For>
                    </Show>
                    {props.actions?.(entry)}
                    <Show when={removable()}>
                      {(route) => (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={props.busy}
                          aria-label={`${removeLabel(route())} ${entry().title}`}
                          onClick={() => props.onRemove(route())}
                        >
                          {removeLabel(route())}
                        </Button>
                      )}
                    </Show>
                  </>
                }
              >
                {props.details?.(entry)}
              </HostRow>
            </li>
          )
        }}
      </For>
    </ul>
  )
}
