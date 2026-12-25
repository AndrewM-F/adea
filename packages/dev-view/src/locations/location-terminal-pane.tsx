/*
 * The center pane for a location: an approved folder on an SSH machine. A header names the machine
 * and its connection, a row lists the folder's terminals with what each program reported, and the
 * selected terminal is the same terminal pane a local worktree uses. Starting a harness names a
 * family; the program is the one Adea finds on the machine.
 */
import '@adea-ai/app-ui/dev-view.css'
import type { Scope } from '@adea-ai/types/dev-runtime'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Toolbar, ToolbarButton } from '@adea-ai/ui/components/ui/toolbar'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { For, Show, Loading } from 'solid-js'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'

import { DevEmptyView } from '../dev-empty-view'
import { RuntimeTerminalPane } from '../terminal/lazy-terminal-pane'
import type { DevRuntimeService } from '../platform'
import type { DevNavLocationTarget, DevNavMachineConnection } from '../sidebar/dev-nav-model'
import {
  createLocationController,
  MACHINE_HARNESS_LABEL,
  terminalStatusLabel,
} from './location-controller'
import { locationFolderLabel, locationMachineName } from './location-label'
import { keepingFocus } from '../terminal/keeping-focus'
import { LoadingIndicator } from '@adea-ai/app-ui/components/loading-indicator'

const CONNECTION_LABEL: Record<DevNavMachineConnection, string> = {
  connected: 'Connected',
  connecting: 'Connecting',
  needs_login: 'Needs login',
  unreachable: 'Unreachable',
}
const CONNECTION_TONE: Record<DevNavMachineConnection, StatusTone> = {
  connected: 'success',
  connecting: 'info',
  needs_login: 'warning',
  unreachable: 'danger',
}
const FAMILY_LABEL = MACHINE_HARNESS_LABEL

/** Why a folder's machine shows no terminal: offline in the words Settings › Your machines uses. */
export function offlineDetail(machine: string, connection: DevNavMachineConnection): string {
  if (connection === 'unreachable')
    return `${machine} can't be reached. Reconnect it in Your machines.`
  if (connection === 'needs_login') return `${machine} needs login. Reconnect it in Your machines.`
  return `${machine} is ${CONNECTION_LABEL[connection].toLowerCase()}.`
}

export type LocationTerminalPaneProps = Readonly<{
  runtime: DevRuntimeService
  scope: Scope
  location: DevNavLocationTarget
  capabilityStatus: 'loading' | 'ready' | 'unavailable'
  canAttach?: boolean
  canInput?: boolean
  canManage?: boolean
}>

export function LocationTerminalPane(props: LocationTerminalPaneProps) {
  const controller = createLocationController({
    runtime: props.runtime,
    scope: () => props.scope,
    location: () => ({
      rootId: props.location.root.id,
      machine: props.location.machine,
      runtimeSessionId: props.location.root.runtimeSessionId,
    }),
  })
  const connected = () => props.location.connection === 'connected'
  // The machine as the person named it (its nickname, else its name), never Core's id for it.
  const machineName = () => locationMachineName(props.location)
  // A harness that would exit at once (a partial install) is shown, not offered (adea#349).
  const installed = () => controller.harnesses().filter((harness) => harness.path !== null)

  createNoticeToast(() => controller.error(), { key: 'location-terminal-error' })
  return (
    <section
      class="dev-location flex h-full min-h-0 flex-col"
      aria-label={locationFolderLabel(props.location)}
    >
      <header class="flex flex-wrap items-center gap-2 px-3 py-2">
        <Badge variant="outline" class="max-w-full" title="The machine this folder is on">
          <span class="min-w-0 truncate" title={machineName()}>
            {machineName()}
          </span>
        </Badge>
        <strong class="max-w-full truncate" title={props.location.root.label}>
          {props.location.root.label}
        </strong>
        <span
          class="max-w-full truncate text-xs text-muted-foreground"
          title={props.location.root.path}
        >
          {props.location.root.path}
        </span>
        <StatusChip
          label={CONNECTION_LABEL[props.location.connection]}
          tone={CONNECTION_TONE[props.location.connection]}
        />
      </header>

      <Toolbar class="mx-3 mb-2 flex-wrap" aria-label="Terminals">
        {/* By id, so a status that changes never redraws the button the keyboard is on. */}
        <For each={controller.terminals()} keyed={(terminal) => terminal.id}>
          {(terminal, index) => (
            <ToolbarButton
              type="button"
              size="sm"
              variant={controller.selectedId() === terminal().id ? 'secondary' : 'outline'}
              aria-pressed={controller.selectedId() === terminal().id ? 'true' : 'false'}
              onClick={() => controller.select(terminal().id)}
            >
              Terminal {index() + 1}
              <Show when={terminalStatusLabel(terminal().agentStatus)}>
                {(label) => <span class="ms-1 text-xs text-muted-foreground">{label()}</span>}
              </Show>
            </ToolbarButton>
          )}
        </For>
        <ToolbarButton
          type="button"
          size="sm"
          variant="outline"
          disabled={controller.busy() || !connected() || props.canManage !== true}
          onClick={() => void keepingFocus(controller.newTerminal)}
        >
          New terminal
        </ToolbarButton>
        <For each={installed()}>
          {(harness) => (
            <ToolbarButton
              type="button"
              size="sm"
              variant="outline"
              title={
                harness.problem
                  ? `${FAMILY_LABEL[harness.family]} needs to be reinstalled on ${machineName()}: ${harness.problem}`
                  : `Start ${FAMILY_LABEL[harness.family]} here; it uses the machine's own login`
              }
              disabled={
                controller.busy() ||
                !connected() ||
                props.canManage !== true ||
                harness.problem !== undefined
              }
              onClick={() => void keepingFocus(() => controller.launchHarness(harness.family))}
            >
              {FAMILY_LABEL[harness.family]}
            </ToolbarButton>
          )}
        </For>
      </Toolbar>

      {/* A start stays visible until it ends: one asked for while the machine is offline waits for
          it to come back (adea#341). It lies over the terminal's top edge, so the terminal stays
          put. */}
      <div class="relative">
        <p
          role="status"
          class={
            controller.busy()
              ? 'pointer-events-none absolute inset-x-0 top-0 z-10 truncate bg-background px-3 text-xs text-muted-foreground'
              : 'sr-only'
          }
        >
          <Show when={controller.busy()}>
            {connected()
              ? `Starting on ${machineName()}…`
              : `Waiting for ${machineName()} to reconnect…`}
          </Show>
        </p>
      </div>

      {/* Takes what the header and the toolbar leave, so the last lines stay inside the pane. */}
      <div class="min-h-0 flex-1">
        <Show
          when={controller.selectedId()}
          fallback={
            <DevEmptyView
              circumstance={connected() ? 'no-terminal' : 'machine-offline'}
              detail={
                connected()
                  ? 'No terminal is open in this folder. Start one to begin.'
                  : offlineDetail(machineName(), props.location.connection)
              }
              onNewTerminal={
                connected() && props.canManage === true && !controller.busy()
                  ? () => void controller.newTerminal()
                  : undefined
              }
            />
          }
        >
          {(terminalId) => (
            <Loading fallback={<LoadingIndicator label="Loading terminal" />}>
              <RuntimeTerminalPane
                runtime={props.runtime}
                scope={props.scope}
                runtimeSessionId={props.location.root.runtimeSessionId}
                worktreeId={props.location.root.id}
                terminalId={terminalId()}
                worktreeLabel={locationFolderLabel(props.location)}
                machineTitle={machineName()}
                capabilityStatus={props.capabilityStatus}
                canAttach={props.canAttach}
                canInput={props.canInput}
                canManage={props.canManage}
                onNewTerminal={() => void controller.newTerminal()}
              />
            </Loading>
          )}
        </Show>
      </div>
    </section>
  )
}
