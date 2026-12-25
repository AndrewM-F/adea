/*
 * The center pane for a session on a machine this computer controls directly (adea#315). The work
 * runs on that machine; this pane shows its terminals and types into them. The header says where
 * the session runs, so a terminal here is never mistaken for one on this computer.
 */
import { focusWhenDrawn } from '@adea-ai/app-ui/lib/focus-when-drawn'
import '@adea-ai/app-ui/dev-view.css'
import type { TerminalRecord } from '@adea-ai/types/dev-runtime'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Toolbar, ToolbarButton } from '@adea-ai/ui/components/ui/toolbar'
import { For, Show, Loading, createSignal } from 'solid-js'

import { keepingFocus } from '../terminal/keeping-focus'
import { DevEmptyView } from '../dev-empty-view'
import { RuntimeTerminalPane } from '../terminal/lazy-terminal-pane'
import { terminalStatusLabel } from '../locations/location-controller'
import type { DevRuntimeService } from '../platform'
import type { DevNavPeerTarget } from '../sidebar/dev-nav-model'
import { createPeerSessionController } from './peer-session-controller'
import { PeerPreviewPorts } from './peer-preview-ports'
import { LoadingIndicator } from '@adea-ai/app-ui/components/loading-indicator'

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
  createNoticeToast(() => controller.error(), { key: 'peer-session' })
  const operate = () => props.target.access === 'full'
  const selected = () =>
    controller.terminals().find((terminal) => terminal.id === controller.selectedId())
  const [closeTarget, setCloseTarget] = createSignal<TerminalRecord>()

  let newButton: HTMLButtonElement | undefined
  let closeButton: HTMLButtonElement | undefined
  return (
    <section
      class="dev-location flex h-full min-h-0 flex-col"
      aria-label={peerSessionTitle(props.target)}
    >
      <header class="flex flex-wrap items-center gap-2 px-3 py-2">
        <strong class="max-w-full truncate" title={props.target.session.title}>
          {props.target.session.title}
        </strong>
        <span class="text-xs text-muted-foreground">on</span>
        <Badge variant="outline" class="max-w-full" title="The machine this session runs on">
          <span class="min-w-0 truncate" title={props.target.machineTitle}>
            {props.target.machineTitle}
          </span>
        </Badge>
        <span
          class="max-w-full truncate text-xs text-muted-foreground"
          title={props.target.projectName}
        >
          {props.target.projectName}
        </span>
        <Show when={!operate()}>
          <Badge variant="outline" title="That machine lets this computer look, not type">
            View only
          </Badge>
        </Show>
      </header>

      <Show when={operate() && !props.target.machineId.startsWith('account:')}>
        <PeerPreviewPorts
          runtime={props.runtime}
          session={{
            machineId: props.target.machineId,
            scope: props.target.scope,
            sessionId: props.target.session.id,
            worktreeId: props.target.session.worktreeId,
          }}
        />
      </Show>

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
          disabled={controller.busy() || !operate()}
          ref={(element: HTMLButtonElement) => {
            newButton = element
          }}
          onClick={() => void keepingFocus(controller.newTerminal)}
        >
          New terminal
        </ToolbarButton>
        <Show when={operate()}>
          <ToolbarButton
            type="button"
            size="sm"
            variant="outline"
            disabled={!selected() || controller.busy()}
            ref={(element: HTMLButtonElement) => {
              closeButton = element
            }}
            onClick={() => setCloseTarget(selected())}
          >
            Close terminal
          </ToolbarButton>
        </Show>
      </Toolbar>

      <AlertDialog
        open={closeTarget() !== undefined}
        onOpenChange={(open) => {
          if (!open) setCloseTarget(undefined)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Close terminal?</AlertDialogTitle>
            <AlertDialogDescription>
              This ends the programs running in the selected terminal on {props.target.machineTitle}
              .
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel as={Button} type="button" variant="outline">
              Keep terminal open
            </AlertDialogCancel>
            <AlertDialogAction
              as={Button}
              type="button"
              variant="destructive"
              onClick={() => {
                const terminal = closeTarget()
                setCloseTarget(undefined)
                if (!terminal) return
                // Close terminal is off once no terminal is left.
                void controller
                  .closeTerminal(terminal, operate)
                  .finally(() =>
                    focusWhenDrawn(() => (closeButton?.disabled ? newButton : closeButton))
                  )
              }}
            >
              Close terminal
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Takes what the header and the toolbar leave, so the last lines stay inside the pane. */}
      <div class="min-h-0 flex-1">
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
      </div>
    </section>
  )
}
