/*
 * The center pane for a session on a machine this computer controls directly (adea#315). The work
 * runs on that machine; this pane shows its terminals and types into them. The header says where
 * the session runs, so a terminal here is never mistaken for one on this computer.
 */
import '@adea-ai/app-ui/dev-view.css'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { For, Show, Loading, lazy } from 'solid-js'

import { DevEmptyView } from '../dev-empty-view'
import { terminalStatusLabel } from '../locations/location-controller'
import type { DevRuntimeService } from '../platform'
import type { DevNavPeerTarget } from '../sidebar/dev-nav-model'
import { createPeerSessionController } from './peer-session-controller'
import { LoadingIndicator } from '@adea-ai/app-ui/components/loading-indicator'

const RuntimeTerminalPane = lazy(() =>
  import('../terminal/runtime-terminal-pane').then((module) => ({
    default: module.RuntimeTerminalPane,
  }))
)

export type PeerSessionPaneProps = Readonly<{
  runtime: DevRuntimeService
  target: DevNavPeerTarget
  capabilityStatus: 'loading' | 'ready' | 'unavailable'
}>

/** The pane's title: the session, then the machine it runs on. */
export function peerSessionTitle(target: Pick<DevNavPeerTarget, 'session' | 'machineTitle'>) {
  return `${target.session.title} on ${target.machineTitle}`
}

export function PeerSessionPane(props: PeerSessionPaneProps) {
  const controller = createPeerSessionController({
    runtime: props.runtime,
    session: () => ({
      machineId: props.target.machineId,
      scope: props.target.scope,
      sessionId: props.target.session.id,
      worktreeId: props.target.session.worktreeId,
    }),
  })
  const operate = () => props.target.access === 'full'

  return (
    <section class="dev-location" aria-label={peerSessionTitle(props.target)}>
      <header class="flex flex-wrap items-center gap-2 px-3 py-2">
        <strong>{props.target.session.title}</strong>
        <span class="text-xs text-muted-foreground">on</span>
        <Badge variant="outline" title="The machine this session runs on">
          {props.target.machineTitle}
        </Badge>
        <span class="text-xs text-muted-foreground" title="The project on that machine">
          {props.target.projectName}
        </span>
        <Show when={!operate()}>
          <Badge variant="outline" title="That machine lets this computer look, not type">
            View only
          </Badge>
        </Show>
      </header>

      <div
        class="flex flex-wrap items-center gap-2 px-3 pb-2"
        role="toolbar"
        aria-label="Terminals"
      >
        <For each={controller.terminals()}>
          {(terminal, index) => (
            <Button
              type="button"
              size="sm"
              variant={controller.selectedId() === terminal.id ? 'secondary' : 'outline'}
              aria-pressed={controller.selectedId() === terminal.id ? 'true' : 'false'}
              onClick={() => controller.select(terminal.id)}
            >
              Terminal {index() + 1}
              <Show when={terminalStatusLabel(terminal.agentStatus)}>
                {(label) => <span class="ms-1 text-xs text-muted-foreground">{label()}</span>}
              </Show>
            </Button>
          )}
        </For>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={controller.busy() || !operate()}
          onClick={() => void controller.newTerminal()}
        >
          New terminal
        </Button>
      </div>

      <Show when={controller.error()}>
        <p role="alert" class="px-3 text-xs">
          {controller.error()}
        </p>
      </Show>

      <Show
        when={controller.selectedId()}
        fallback={
          <DevEmptyView
            circumstance="no-terminal"
            detail={`No terminal is open in this session on ${props.target.machineTitle}.`}
            onNewTerminal={
              operate() && !controller.busy() ? () => void controller.newTerminal() : undefined
            }
          />
        }
      >
        {(terminalId) => (
          <Loading fallback={<LoadingIndicator label="Loading terminal" />}>
            <RuntimeTerminalPane
              runtime={props.runtime}
              scope={props.target.scope}
              runtimeSessionId={props.target.session.id}
              worktreeId={props.target.session.worktreeId}
              terminalId={terminalId()}
              worktreeLabel={peerSessionTitle(props.target)}
              capabilityStatus={props.capabilityStatus}
              canAttach
              canInput={operate()}
              canManage={operate()}
              onNewTerminal={() => void controller.newTerminal()}
            />
          </Loading>
        )}
      </Show>
    </section>
  )
}
