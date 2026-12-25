import {
  type DevErrorCode,
  type Scope,
  type ShellProfile,
  type TerminalRecord,
} from '@adea-ai/types/dev-runtime'
import { sameScope } from '@adea-ai/types/dev-runtime-scope'
import { Loading, Show, createEffect, createMemo, createSignal, onCleanup, untrack } from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import { TerminalSquare } from '@lucide/solid'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { LoadingIndicator } from '@adea-ai/app-ui/components/loading-indicator'

import type { TerminalLaunchOptions } from './toolbar-menus'
import type { DevRuntimeService } from '../platform'
import type { ClipboardOutcome } from './clipboard'
import { createTerminalRuntimeConnection } from './runtime-connection'
import { completeTerminalPath } from './path-completion'
import { listLaunchableHarnesses } from './harness-launch'
import { launchAdditionsTable, NO_LAUNCH_ADDITIONS, readLaunchDefaults } from './launch-defaults'
import type { CliAgent } from './agents'
import { afterTerminalEnded, readTerminalHarnessAgent } from './session-run-terminal'
import { runtimeHarnessInstallPort } from '../harness-install'
import type { TerminalAgentTools } from './adea-view'
import { cachedShellProfiles } from './shell-profiles'
import { SandboxWait } from './terminal-attaching'
import {
  rememberedTerminalAgent,
  reportTerminalAgent,
  reportTerminalCommand,
  reportTerminalForeground,
  reportTerminalTitle,
} from './running-agents'
import {
  forgetTerminal,
  rememberTerminal,
  rememberedTerminal,
  resolveSelectedTerminal,
  terminalIdentity,
} from './selected-terminal'
import { profileShellName, reportTerminalShell } from './terminal-shells'
import { projectCommandHistory, rememberProjectCommand } from './command-history'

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
      /** The terminal's process has exited and no shell could take its place. */
      ended?: true
      /**
       * The host no longer lists the pane's terminal (it was removed, or its host restarted
       * without it). Asking the host again cannot bring it back, so Retry starts a shell here.
       */
      gone?: true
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
  /** The name the person gave the machine the terminal runs on, when it runs on one. */
  machineTitle?: string
  /**
   * Set for a Sandbox session's pane: it runs the guest's shell (`shell`, when the guest named
   * it), never a host shell profile, so the host's default shell never names it (#336 Q11).
   */
  guest?: Readonly<{ shell?: string }>
  /** The branch checked out in this worktree; the branch chip shows it until the shell reports one. */
  branch?: string | undefined
  /**
   * Whose command history the command input suggests from (the project's id): every terminal
   * with the same key shares one history. The worktree when absent.
   */
  historyKey?: string
  capabilityStatus: 'loading' | 'ready' | 'unavailable'
  canAttach?: boolean
  canInput?: boolean
  canManage?: boolean
  /** Opens a new terminal started with the chosen shell profile. */
  onNewTerminal?: () => void
  /** See `TerminalPaneProps.onNewAgentTerminal`. */
  onNewAgentTerminal?: (command: string, harness?: string) => void
  /** See `TerminalPaneProps.onLaunchAgentHere`. */
  onLaunchAgentHere?: (command: string, harness?: string) => boolean
  /** See `TerminalPaneProps.readEndedAgent`. */
  readEndedAgent?: TerminalLaunchOptions['readEndedAgent']
  /** Told when this pane's terminal turns out to have exited, so a new one can take the pane. */
  onEnded?: (terminalId: string) => void
  /**
   * Called when this pane's terminal exited on its own (`exit`, Ctrl+D, a harness the host ran as
   * the program quitting). A session always keeps a terminal, so there is no ended screen: the
   * workspace starts a shell in this pane, or closes the pane when other terminal panes remain.
   * Returns false when it could not (the session is going away, or shells keep exiting at once);
   * the pane then says the terminal ended.
   */
  onReplace?: () => boolean
  /** See `TerminalPaneProps.onWorktreeCwd`. */
  onWorktreeCwd?: (relativePath: string | undefined) => void
  /** See `TerminalPaneProps.initialCommand`. */
  initialCommand?: string
  onInitialCommandSent?: () => void
  /** See `TerminalPaneProps.takesFocus`. */
  takesFocus?: () => boolean
  /** See `TerminalPaneProps.launchingHarness`; `onLaunchingHarnessSeen` once the pane read it. */
  launchingHarness?: boolean
  onLaunchingHarnessSeen?: () => void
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
/** When the pane asks the host again which harness runs in a terminal it has found none for. */
const HARNESS_REREAD_MS = [1000, 3000, 8000]
/**
 * How long a pane waits before reading the listing again when its terminal is missing from it,
 * so a terminal the host is still registering is not taken for one that is gone.
 */
const GONE_RECHECK_MS = 500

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
        sameScope(previous.scope, next.scope) &&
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
  const unavailableMessage = () => {
    const current = state()
    return current.status === 'unavailable' ? current.message : ''
  }
  /** The shell the wrapper reported; until it does, the one the host started. */
  const [wrapperShell, setWrapperShell] = createSignal<string>()
  const shellName = createMemo(() => {
    const ready = readyState()
    if (!ready) return undefined
    const guest = props.guest
    if (guest) return wrapperShell() ?? guest.shell
    return wrapperShell() ?? profileShellName(shellProfiles(), ready.terminal.shellProfileId)
  })
  let reportedShellFor: string | undefined
  createEffect(
    () => ({ terminalId: readyState()?.terminal.id, shell: shellName() }),
    ({ terminalId, shell }) => {
      if (reportedShellFor !== undefined && reportedShellFor !== terminalId) {
        reportTerminalShell(reportedShellFor, undefined)
        setWrapperShell(undefined)
      }
      reportedShellFor = terminalId
      if (terminalId !== undefined) reportTerminalShell(terminalId, shell)
    }
  )
  onCleanup(() => {
    if (reportedShellFor !== undefined) reportTerminalShell(reportedShellFor, undefined)
  })
  const historyKey = () => props.historyKey ?? props.worktreeId
  const retryable = () => {
    const current = state()
    return current.status === 'unavailable' && current.retryable
  }
  /**
   * Retry. A terminal the host no longer lists cannot be verified again (that only read "No
   * terminal is selected" for good): a shell takes the pane instead, when the pane can start one.
   */
  const retry = () => {
    const current = untrack(state)
    if (current.status === 'unavailable' && current.gone && untrack(replaceEnded)) return
    setRetrySequence((sequence) => sequence + 1)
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
  /**
   * A harness launch covers only the first terminal surface this pane shows: the owner is told once
   * the pane mounts (outside the pure render pass), and a later surface (a reattach) shows the
   * terminal as it is.
   */
  let launchCover = untrack(() => props.launchingHarness === true)
  const onLaunchingHarnessSeen = launchCover
    ? untrack(() => props.onLaunchingHarnessSeen)
    : undefined
  if (onLaunchingHarnessSeen)
    createEffect(
      () => undefined,
      () => {
        onLaunchingHarnessSeen()
      }
    )
  /** The terminal a pane last mounted for: another pane for it attaches again on its own. */
  let mountedTerminalId: string | undefined
  const takeLaunchCover = () => {
    const take = launchCover
    launchCover = false
    return take
  }
  /**
   * The harness the host runs as the program of the terminal on show (no shell around it), read
   * from the session's runs; undefined for a shell terminal.
   */
  const [harnessAgent, setHarnessAgent] = createSignal<
    Readonly<{ terminal: TerminalRecord; agent: CliAgent }> | undefined
  >()
  /**
   * The terminal whose host run has been read at least once: until then it may be an agent the
   * host is starting (a new session's harness and its first prompt), not a new terminal session.
   */
  const [harnessChecked, setHarnessChecked] = createSignal<TerminalRecord>()
  /** The pane has shown the host's harness, so a later report of no agent means it quit. */
  let programShown = false
  /** What the pane last reported running, so a harness read that lands mid-run counts as shown. */
  let reportedAgent: CliAgent | undefined
  const programAgent = () => {
    const shown = harnessAgent()
    return shown && shown.terminal === readyState()?.terminal ? shown.agent : undefined
  }
  /** Reads which harness the host's live run runs in `terminal`, for the terminal on show. */
  const readHarnessAgent = (terminal: TerminalRecord) => {
    const { runtime, scope } = untrack(() => ({ runtime: props.runtime, scope: props.scope }))
    void readTerminalHarnessAgent({
      execute: (command) => runtime.execute(command),
      scope,
      runtimeSessionId: terminal.runtimeSessionId,
      terminalId: terminal.id,
    }).then((agent) => {
      if (!mounted || readyState()?.terminal !== terminal) return
      setHarnessChecked(terminal)
      // A read that finds nothing never takes away what an earlier read found.
      if (!agent && untrack(harnessAgent)?.terminal === terminal) return
      setHarnessAgent(agent ? { terminal, agent } : undefined)
      if (agent && reportedAgent) programShown = true
    })
  }
  /** The command line last checked against the host's runs, so each new one asks once. */
  let probedCommand: string | undefined
  createEffect(
    () => readyState()?.terminal,
    (terminal) => {
      if (!terminal) return
      programShown = false
      reportedAgent = undefined
      probedCommand = undefined
      readHarnessAgent(terminal)
      // The host can bind its run to the terminal after this first read, and a shell whose prompt
      // hooks swallow the "command started" mark (systemd's OSC 3008 PS0 on Arch, a restored
      // shell without the integration) never prompts the read again: ask a few more times until
      // something names the program.
      const timers = HARNESS_REREAD_MS.map((delay) =>
        setTimeout(() => {
          if (reportedAgent || untrack(programAgent)) return
          readHarnessAgent(terminal)
        }, delay)
      )
      return () => timers.forEach(clearTimeout)
    }
  )
  /**
   * A command started that names no agent the pane knows (a harness the host typed by its full,
   * versioned path) while no harness is known here: the host may have bound its run to this
   * terminal after the pane's first read, so it is asked again, once per command.
   */
  const probeRunningCommand = (running: string | undefined) => {
    const terminal = untrack(readyState)?.terminal
    if (!terminal || running === undefined || reportedAgent || untrack(programAgent)) return
    if (running === probedCommand) return
    probedCommand = running
    readHarnessAgent(terminal)
  }
  /**
   * Hands an exited terminal's pane to the workspace (a shell in its place, or the pane closed).
   * False when the pane cannot start terminals or the workspace declined; it then says it ended.
   */
  const replaceEnded = (): boolean => {
    const replace = props.canManage === true ? props.onReplace : undefined
    if (afterTerminalEnded({ canStartShell: replace !== undefined }) !== 'shell') return false
    return replace?.() === true
  }
  /** The terminal on show whose process the host confirmed exited after its stream closed. */
  const [endedTerminal, setEndedTerminal] = createSignal<TerminalRecord>()
  /**
   * Attaches the pane to its terminal again with a fresh stream. The stream can close while the
   * terminal still runs (a dropped host stream); without this the pane read "closed" for good.
   */
  const reattach = (command?: string, fresh?: TerminalRecord) => {
    if (command !== undefined) setHeldCommand(command)
    // The remembered record is of the terminal as it was before the stream closed, perhaps a
    // generation ago: only one just read from the host can be attached to at once.
    if (readyIdentity !== undefined && readyRuntime) {
      if (fresh) rememberTerminal(readyRuntime, readyIdentity, fresh)
      else forgetTerminal(readyRuntime, readyIdentity)
    }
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
            reportTerminalAgent(terminal.id, undefined)
            reportTerminalForeground(terminal.id, undefined)
            reportTerminalTitle(terminal.id, undefined)
            // A session always keeps a terminal: a shell takes this one's place (or the pane
            // closes beside other terminals) instead of an ended screen.
            props.onEnded?.(terminal.id)
            if (replaceEnded()) return
            // Said at once, not after a reload: the stream closed because the process exited.
            setEndedTerminal(terminal)
          }
          // It runs as a new generation: this pane's stream was of the one before.
          else if (result.status === 'ready' && result.terminal.generation !== terminal.generation)
            reattach(undefined, result.terminal)
          // The record can still read as running or stopping right after the stream closes.
          else if (attempt < ENDED_RECHECK_MS.length)
            setTimeout(() => checkEnded(terminal, attempt + 1), ENDED_RECHECK_MS[attempt])
          // Still running after every re-read: the stream closed, not the terminal.
          else if (result.status === 'ready') reattach(undefined, result.terminal)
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
      const identity = terminalIdentity(scope, { runtimeSessionId, worktreeId, terminalId })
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
      // A terminal this pane resolved before (the person is switching back to its session) is
      // drawn at once and checked again behind it; anything else waits for the check.
      const remembered = rememberedTerminal(runtime, identity)
      if (remembered) {
        readyIdentity = identity
        readyRuntime = runtime
        setState({
          status: 'ready',
          terminal: remembered,
          connect: createTerminalRuntimeConnection({ runtime, terminal: remembered }).connect,
        })
      } else setState({ status: 'loading' })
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
      const resolve = () =>
        resolveSelectedTerminal({
          execute: (command) => runtime.execute(command),
          scope,
          selection: { runtimeSessionId, worktreeId, terminalId },
          signal: controller.signal,
        })
      void resolve()
        .then(async (first) => {
          // A terminal missing from the listing is read once more before it counts as gone.
          if (first.status !== 'ready' && !first.ended && first.reason === 'not_found') {
            await new Promise((settle) => setTimeout(settle, GONE_RECHECK_MS))
            if (controller.signal.aborted) return first
            return resolve()
          }
          return first
        })
        .then((result) => {
          if (controller.signal.aborted) return
          if (result.status !== 'ready') {
            forgetTerminal(runtime, identity)
            if (result.ended) {
              // An exited terminal stays exited: no Retry. A shell takes the pane instead (the
              // terminal ended while nothing showed it, or before a reload).
              props.onEnded?.(terminalId)
              if (untrack(replaceEnded)) return
              setState({ ...result, message: 'This terminal has ended.', retryable: false })
              return
            }
            if (result.reason === 'not_found') {
              // The host no longer has this terminal (removed, or lost when its host restarted).
              // Like an exited one, a shell takes the pane, or the pane closes beside others.
              props.onEnded?.(terminalId)
              if (untrack(replaceEnded)) return
              setState({
                ...result,
                message: 'This terminal is no longer running.',
                retryable: true,
                gone: true,
              })
              return
            }
            setState({
              ...result,
              message: messageFor(result.reason),
              retryable: true,
            })
            return
          }
          rememberTerminal(runtime, identity, result.terminal)
          // The remembered record still stands: the pane already on show keeps its stream.
          if (
            remembered &&
            remembered.id === result.terminal.id &&
            remembered.generation === result.terminal.generation
          )
            return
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
          forgetTerminal(runtime, identity)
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
        <Show
          when={state().status !== 'loading'}
          fallback={
            // No caption: the terminal on its way is a spinner in the middle of the pane. A
            // Sandbox pane keeps the sandbox's start animation running instead.
            <div class="h-full" data-state="loading">
              <Show
                when={props.guest}
                fallback={<LoadingIndicator class="h-full" label="Connecting to the terminal" />}
              >
                <SandboxWait detail="Starting shell" />
              </Show>
            </div>
          }
        >
          {/* The library's empty state pads and centres itself; a bare line sat against the
              pane's edge with its Retry button jammed beside it. */}
          <EmptyState
            class="h-full"
            data-state={state().status}
            announceAs="status"
            headingLevel={2}
            icon={<TerminalSquare aria-hidden="true" />}
            title="Terminal unavailable"
            detail={unavailableMessage()}
            {...(retryable() ? { action: retry, actionLabel: 'Retry terminal' } : {})}
          />
        </Show>
      }
    >
      {(ready) => (
        // Keyed by the connection on show: the pane below reads it once, so another terminal (a
        // location's terminal tab clicked, whose record this pane remembered and so drew at once,
        // with no Connecting state between) or a fresh stream of the same one must mount a pane of
        // its own. Unkeyed, the pane kept the previous terminal's stream and typed input went
        // there (adea#346); keyed by the terminal alone, attaching again did nothing.
        <Show when={ready()} keyed>
          {(own) => {
            // Once another terminal (or none) is on show the pane is being taken down, and what
            // it still reports is about its own.
            const shown = () => own
            const terminalId = own.terminal.id
            const cover = takeLaunchCover()
            const attachedAgain =
              mountedTerminalId === terminalId && untrack(heldCommand) === undefined
            mountedTerminalId = terminalId
            // A Sandbox pane whose guest shell has drawn nothing yet keeps the sandbox's start
            // animation until that shell is ready, instead of an empty terminal.
            const guestStarting =
              untrack(() => props.guest) !== undefined && (cover || own.terminal.lastSeq === '0')
            // What this terminal last ran: a pane attaching again sees none of the shell's reports.
            const remembered = untrack(() => rememberedTerminalAgent(terminalId))
            return (
              <Loading
                fallback={
                  guestStarting ? (
                    <SandboxWait detail="Starting shell" />
                  ) : (
                    <LoadingIndicator class="h-full" label="Loading terminal" />
                  )
                }
              >
                <TerminalPane
                  launchingHarness={cover}
                  attachedAgain={attachedAgain}
                  guestStarting={guestStarting}
                  connect={shown().connect}
                  fromSequence="0"
                  heartbeatMode="server_only"
                  resizeEnabled={props.canManage === true}
                  worktreeId={shown().terminal.worktreeId}
                  worktreeLabel={props.worktreeLabel}
                  machineTitle={props.machineTitle}
                  tuiBridgeId={shown().terminal.id}
                  // The pane calls these from its effects; the terminal is read as it is now.
                  onAgent={(agent) => {
                    const terminal = untrack(shown).terminal
                    reportTerminalAgent(terminal.id, agent, terminal.runtimeSessionId)
                    reportedAgent = agent
                    // The host's harness quit back into its shell (a newer host runs it inside one):
                    // the terminal is a shell now, and ending it later is not the harness quitting.
                    const program = untrack(harnessAgent)
                    if (agent === undefined && program?.terminal === terminal && programShown)
                      setHarnessAgent(undefined)
                    if (agent !== undefined && program?.terminal === terminal) programShown = true
                  }}
                  {...(programAgent() ? { agentProgram: programAgent()! } : {})}
                  {...(remembered ? { rememberedAgent: remembered } : {})}
                  sessionTipsReady={!remembered && harnessChecked() === shown().terminal}
                  onRunningCommand={(running) => {
                    reportTerminalCommand(untrack(shown).terminal.id, running)
                    probeRunningCommand(running)
                  }}
                  onForeground={(program) =>
                    reportTerminalForeground(untrack(shown).terminal.id, program)
                  }
                  onWindowTitle={(title) => reportTerminalTitle(untrack(shown).terminal.id, title)}
                  branch={props.branch}
                  commandHistory={projectCommandHistory(historyKey())}
                  onCommand={(command) => rememberProjectCommand(untrack(historyKey), command)}
                  onShell={setWrapperShell}
                  shellProfiles={shellProfiles()}
                  currentShellProfileId={shown().terminal.shellProfileId}
                  started
                  {...(props.agentTools ? { agentTools: props.agentTools } : {})}
                  completePath={(prefix) =>
                    completeTerminalPath({
                      execute: (command) => props.runtime.execute(command),
                      scope: props.scope,
                      terminal: shown().terminal,
                      prefix,
                    })
                  }
                  listHarnesses={() =>
                    listLaunchableHarnesses({
                      execute: (command) => props.runtime.execute(command),
                      scope: props.scope,
                      shell: untrack(shellName),
                    })
                  }
                  launchAdditions={() =>
                    readLaunchDefaults({
                      execute: (command) => props.runtime.execute(command),
                      scope: props.scope,
                    }).then((defaults) =>
                      defaults ? launchAdditionsTable(defaults) : NO_LAUNCH_ADDITIONS
                    )
                  }
                  installHarness={runtimeHarnessInstallPort({
                    execute: (command) => props.runtime.execute(command),
                    scope: props.scope,
                  })}
                  onNewTerminal={props.canManage === true ? props.onNewTerminal : undefined}
                  {...(props.canManage === true && props.onNewAgentTerminal
                    ? { onNewAgentTerminal: props.onNewAgentTerminal }
                    : {})}
                  {...(props.canManage === true && props.onLaunchAgentHere
                    ? { onLaunchAgentHere: props.onLaunchAgentHere }
                    : {})}
                  {...(props.canManage === true && props.readEndedAgent
                    ? { readEndedAgent: props.readEndedAgent }
                    : {})}
                  // The connection also closes while this pane is torn down, after the terminal it showed
                  // is gone or another took its place: there is nothing left to check then.
                  onConnectionClosed={() => {
                    if (untrack(readyState) === own) checkEnded(own.terminal)
                  }}
                  ended={endedTerminal() === shown().terminal}
                  onReattach={reattach}
                  {...(props.onWorktreeCwd ? { onWorktreeCwd: props.onWorktreeCwd } : {})}
                  {...(props.takesFocus ? { takesFocus: props.takesFocus } : {})}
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
            )
          }}
        </Show>
      )}
    </Show>
  )
}
