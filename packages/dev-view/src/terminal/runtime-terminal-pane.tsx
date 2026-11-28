import {
  type DevErrorCode,
  type Scope,
  type ShellProfile,
  type TerminalRecord,
} from '@adea-ai/types/dev-runtime'
import {
  Loading,
  Show,
  createEffect,
  createMemo,
  createSignal,
  lazy,
  onCleanup,
  untrack,
} from 'solid-js'
import { Button } from '@adea-ai/ui/components/ui/button'

import type { DevRuntimeService } from '../platform'
import type { ClipboardOutcome } from './clipboard'
import { createTerminalRuntimeConnection } from './runtime-connection'
import { completeTerminalPath } from './path-completion'
import { listLaunchableHarnesses } from './harness-launch'
import { runtimeHarnessInstallPort } from '../harness-install'
import type { TerminalAgentTools } from './adea-view'
import { cachedShellProfiles } from './shell-profiles'
import { reportTerminalAgent, reportTerminalCommand } from './running-agents'
import { resolveSelectedTerminal } from './selected-terminal'

// The new-terminal flow ships with the pane chunk so the Dev View shell stays
// free of shell-profile and toolbar-preference code.
export { openTerminal, terminateSessionTerminal } from './open-terminal'

const TerminalPane = lazy(() =>
  import('./terminal-pane').then((module) => ({ default: module.TerminalPane }))
)

type RuntimeTerminalState =
  | Readonly<{ status: 'loading' }>
  | Readonly<{
      status: 'unavailable'
      reason: DevErrorCode
      message: string
      retryable: boolean
      /** The terminal's process has exited; the pane offers a new terminal in its place. */
      ended?: true
    }>
  | Readonly<{
      status: 'ready'
      terminal: TerminalRecord
      connect: ReturnType<typeof createTerminalRuntimeConnection>['connect']
    }>

export type RuntimeTerminalPaneProps = Readonly<{
  runtime: DevRuntimeService
  scope: Scope
  runtimeSessionId: string
  worktreeId: string
  /** Missing for an unbound split leaf; the primary is resolved by the caller. */
  terminalId?: string
  worktreeLabel?: string
  /** The branch checked out in this worktree; the branch chip shows it until the shell reports one. */
  branch?: string | undefined
  capabilityStatus: 'loading' | 'ready' | 'unavailable'
  canAttach?: boolean
  canInput?: boolean
  canManage?: boolean
  /** Opens a new terminal started with the chosen shell profile. */
  onNewTerminal?: () => void
  /** Told when this pane's terminal turns out to have exited, so a new one can take the pane. */
  onEnded?: (terminalId: string) => void
  /** Starts a new terminal in this pane, in place of one that has exited. */
  onReplace?: () => void
  /** See `TerminalPaneProps.onWorktreeCwd`. */
  onWorktreeCwd?: (relativePath: string | undefined) => void
  /** See `TerminalPaneProps.initialCommand`. */
  initialCommand?: string
  onInitialCommandSent?: () => void
  /** Voice input and a file picker for the agent toolbar, when the host has them. */
  agentTools?: TerminalAgentTools
  /** The consented external-open seam for terminal links; see `TerminalPaneProps.openExternal`. */
  openExternal?: (url: string) => Promise<ClipboardOutcome>
}>

function messageFor(reason: DevErrorCode): string {
  switch (reason) {
    case 'not_found':
      return 'No terminal is selected for this pane.'
    case 'unavailable':
    case 'capability_unavailable':
    case 'capability_denied':
    case 'permission_denied':
      return 'The selected terminal is unavailable for this runtime.'
    default:
      return 'Couldn’t verify this terminal.'
  }
}

/** How long after a closed stream the terminal's record is read again, while it is not yet ended. */
const ENDED_RECHECK_MS = [400, 1500, 5000]

export function RuntimeTerminalPane(props: RuntimeTerminalPaneProps) {
  const [state, setState] = createSignal<RuntimeTerminalState>({ status: 'loading' })
  const [retrySequence, setRetrySequence] = createSignal(0)
  const [shellProfiles, setShellProfiles] = createSignal<readonly ShellProfile[]>([])
  const request = createMemo(
    () => ({
      runtime: props.runtime,
      scope: props.scope,
      runtimeSessionId: props.runtimeSessionId,
      worktreeId: props.worktreeId,
      terminalId: props.terminalId,
      capabilityStatus: props.capabilityStatus,
      canAttach: props.canAttach,
      canInput: props.canInput,
    }),
    {
      equals: (previous, next) =>
        previous.runtime === next.runtime &&
        previous.scope.accountId === next.scope.accountId &&
        previous.scope.workspaceId === next.scope.workspaceId &&
        previous.scope.runtimeNodeId === next.scope.runtimeNodeId &&
        previous.runtimeSessionId === next.runtimeSessionId &&
        previous.worktreeId === next.worktreeId &&
        previous.terminalId === next.terminalId &&
        previous.capabilityStatus === next.capabilityStatus &&
        previous.canAttach === next.canAttach &&
        previous.canInput === next.canInput,
    }
  )
  // What the ready state was resolved for, so a re-run for the same terminal keeps it.
  let readyIdentity: string | undefined
  let readyRuntime: DevRuntimeService | undefined
  const readyState = createMemo(() => {
    const current = state()
    return current.status === 'ready' ? current : undefined
  })
  const fallbackMessage = () => {
    const current = state()
    return current.status === 'loading'
      ? 'Connecting to the selected terminal…'
      : current.status === 'unavailable'
        ? current.message
        : ''
  }
  const retryable = () => {
    const current = state()
    return current.status === 'unavailable' && current.retryable
  }
  const ended = () => {
    const current = state()
    return current.status === 'unavailable' && current.ended === true
  }

  let mounted = true
  onCleanup(() => {
    mounted = false
  })
  /**
   * A command asked for while the stream was closed (the launch menu's agent): it is typed once
   * the pane has attached again.
   */
  const [heldCommand, setHeldCommand] = createSignal<string>()
  /** The terminal on show whose process the host confirmed exited after its stream closed. */
  const [endedTerminal, setEndedTerminal] = createSignal<TerminalRecord>()
  /**
   * Attaches the pane to its terminal again with a fresh stream. The stream can close while the
   * terminal still runs (a dropped host stream); without this the pane read "closed" for good.
   */
  const reattach = (command?: string) => {
    if (command !== undefined) setHeldCommand(command)
    readyIdentity = undefined
    setRetrySequence((sequence) => sequence + 1)
  }
  /**
   * The stream of the terminal on show closed. When that is because its process exited, the pane
   * keeps the last output on screen and is reported as ended, so a new terminal takes it. The
   * check waits a tick: the stream also closes as this pane is taken down.
   */
  const checkEnded = (terminal: TerminalRecord, attempt = 0) => {
    const { runtime, scope } = props
    const expired = () => !mounted || readyState()?.terminal !== terminal
    queueMicrotask(() => {
      if (expired()) return
      void resolveSelectedTerminal({
        execute: (command) => runtime.execute(command),
        scope,
        selection: {
          runtimeSessionId: terminal.runtimeSessionId,
          worktreeId: terminal.worktreeId,
          terminalId: terminal.id,
        },
      })
        .then((result) => {
          if (expired()) return
          if (result.status !== 'ready' && result.ended) {
            // Said at once, not after a reload: the stream closed because the process exited.
            setEndedTerminal(terminal)
            props.onEnded?.(terminal.id)
          }
          // The record can still read as running or stopping right after the stream closes.
          else if (attempt < ENDED_RECHECK_MS.length)
            setTimeout(() => checkEnded(terminal, attempt + 1), ENDED_RECHECK_MS[attempt])
          // Still running after every re-read: the stream closed, not the terminal.
          else if (result.status === 'ready') reattach()
        })
        .catch(() => undefined)
    })
  }

  createEffect(
    () => {
      retrySequence()
      return request()
    },
    ({
      runtime,
      scope,
      runtimeSessionId,
      worktreeId,
      terminalId,
      capabilityStatus,
      canAttach,
      canInput,
    }) => {
      // A capability re-read (ready, loading, ready again) for the terminal this
      // pane already shows keeps it: dropping to "Connecting…" unmounted the
      // terminal and replayed its whole scrollback.
      const identity = `${scope.accountId}/${scope.workspaceId}/${scope.runtimeNodeId}|${runtimeSessionId}|${worktreeId}|${terminalId ?? ''}`
      const shown = untrack(state)
      const showing =
        shown.status === 'ready' && readyIdentity === identity && readyRuntime === runtime
      if (capabilityStatus === 'loading') {
        if (!showing) setState({ status: 'loading' })
        return
      }
      if (capabilityStatus !== 'ready') {
        setState({
          status: 'unavailable',
          reason: 'capability_unavailable',
          message: 'Terminal permissions could not be verified.',
          retryable: false,
        })
        return
      }
      if (canAttach !== true) {
        setState({
          status: 'unavailable',
          reason: 'capability_denied',
          message: 'Terminal attachment is unavailable for this runtime.',
          retryable: false,
        })
        return
      }
      if (canInput !== true) {
        setState({
          status: 'unavailable',
          reason: 'capability_denied',
          message: 'Terminal input is unavailable for this runtime.',
          retryable: false,
        })
        return
      }
      if (!terminalId) {
        setState({
          status: 'unavailable',
          reason: 'not_found',
          message: messageFor('not_found'),
          retryable: false,
        })
        return
      }

      if (showing) return

      const controller = new AbortController()
      setState({ status: 'loading' })
      // The shell menu is offered only with host-confirmed profiles, and a failed
      // read leaves it out rather than blocking the terminal. The list is shared
      // by every pane on this runtime and scope.
      void cachedShellProfiles({
        runtime,
        execute: (command) => runtime.execute(command),
        scope,
      }).then((profiles) => {
        if (!controller.signal.aborted) setShellProfiles(profiles)
      })
      void resolveSelectedTerminal({
        execute: (command) => runtime.execute(command),
        scope,
        selection: { runtimeSessionId, worktreeId, terminalId },
        signal: controller.signal,
      })
        .then((result) => {
          if (controller.signal.aborted) return
          if (result.status !== 'ready') {
            if (result.ended) {
              // An exited terminal stays exited: no Retry, a new terminal takes the pane instead.
              setState({ ...result, message: 'This terminal has ended.', retryable: false })
              props.onEnded?.(terminalId)
              return
            }
            setState({
              ...result,
              message: messageFor(result.reason),
              retryable: true,
            })
            return
          }
          readyIdentity = identity
          readyRuntime = runtime
          setState({
            status: 'ready',
            terminal: result.terminal,
            connect: createTerminalRuntimeConnection({
              runtime,
              terminal: result.terminal,
            }).connect,
          })
        })
        .catch(() => {
          if (controller.signal.aborted) return
          setState({
            status: 'unavailable',
            reason: 'unavailable',
            message: 'The selected terminal could not be checked. Try again.',
            retryable: true,
          })
        })
      return () => controller.abort()
    }
  )

  return (
    <Show
      when={readyState()}
      fallback={
        <div class="dev-pane-state__line" data-state={state().status}>
          <span role="status">{fallbackMessage()}</span>
          <Show when={retryable()}>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setRetrySequence((sequence) => sequence + 1)}
            >
              Retry terminal
            </Button>
          </Show>
          <Show when={ended() && props.canManage === true && props.onReplace}>
            {(replace) => (
              <Button type="button" size="sm" variant="outline" onClick={() => replace()()}>
                New terminal
              </Button>
            )}
          </Show>
        </div>
      }
    >
      {(ready) => (
        <Loading
          fallback={
            <p class="dev-pane-state__line" role="status" data-state="loading">
              Loading terminal…
            </p>
          }
        >
          <TerminalPane
            connect={ready().connect}
            fromSequence="0"
            heartbeatMode="server_only"
            resizeEnabled={props.canManage === true}
            worktreeId={ready().terminal.worktreeId}
            worktreeLabel={props.worktreeLabel}
            // The pane calls these from its effects; the terminal is read as it is now.
            onAgent={(agent) => reportTerminalAgent(untrack(ready).terminal.id, agent)}
            onRunningCommand={(running) =>
              reportTerminalCommand(untrack(ready).terminal.id, running)
            }
            branch={props.branch}
            shellProfiles={shellProfiles()}
            currentShellProfileId={ready().terminal.shellProfileId}
            started
            {...(props.agentTools ? { agentTools: props.agentTools } : {})}
            completePath={(prefix) =>
              completeTerminalPath({
                execute: (command) => props.runtime.execute(command),
                scope: props.scope,
                terminal: ready().terminal,
                prefix,
              })
            }
            listHarnesses={() =>
              listLaunchableHarnesses({
                execute: (command) => props.runtime.execute(command),
                scope: props.scope,
              })
            }
            installHarness={runtimeHarnessInstallPort({
              execute: (command) => props.runtime.execute(command),
              scope: props.scope,
            })}
            onNewTerminal={props.canManage === true ? props.onNewTerminal : undefined}
            onConnectionClosed={() => checkEnded(ready().terminal)}
            ended={endedTerminal() === ready().terminal}
            onReattach={reattach}
            {...(props.onWorktreeCwd ? { onWorktreeCwd: props.onWorktreeCwd } : {})}
            openExternal={props.openExternal}
            {...(heldCommand() !== undefined
              ? {
                  initialCommand: heldCommand(),
                  onInitialCommandSent: () => setHeldCommand(undefined),
                }
              : props.initialCommand !== undefined
                ? {
                    initialCommand: props.initialCommand,
                    onInitialCommandSent: props.onInitialCommandSent,
                  }
                : {})}
          />
        </Loading>
      )}
    </Show>
  )
}
