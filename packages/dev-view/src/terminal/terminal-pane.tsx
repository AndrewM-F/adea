// The terminal pane (issue #396): xterm renderer with lazy WebGL and DOM
// recovery, the authenticated transport, the command-block rail, the bottom
// input editor, and the pane UX depth — OSC 7/133 stream parsing with typed
// shell-integration availability, selection + permissioned clipboard copy,
// consented external links, in-pane search with match counts, confirmed
// multiline paste (bracketed), IME-safe shortcuts, raw-mode TUI pass-through,
// per-worktree identity, and the typed fallback shell chooser. Composition
// only — every decision lives in the tested pure modules beside this file.
import { matchShortcut, shortcutText } from '../shortcuts'
import type { HarnessInstallPort } from '../harness-install'
import { pasteText } from '../chat/model/tui-reply'
import {
  createEffect,
  createMemo,
  createRenderEffect,
  createSignal,
  createUniqueId,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from 'solid-js'
import { type JSX } from '@solidjs/web'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
// xterm's own structural stylesheet: the pane depends on the `.xterm`,
// `.xterm-rows`, and `.xterm-viewport` layout rules, so it loads them itself
// instead of relying on the consumer to bring them out of band (#595).
import '@xterm/xterm/css/xterm.css'

import type { DevErrorCode, ShellProfile } from '@adea-ai/types/dev-runtime'
import { applyObservation, createBlocksState, type ShellObservation } from './blocks'
import {
  applyCopyOutcome,
  classifyClipboardFailure,
  clipboardPresentation,
  createClipboardState,
  osc52ClipboardText,
  type ClipboardOutcome,
} from './clipboard'
import { createCellFitWatch, readCellSize } from './cell-fit'
import { claimSurfacePaste, createEditorState, pasteConfirmationDescription } from './editor'
import {
  createIntegrationState,
  integrationAnnouncement,
  integrationPresentation,
  reduceIntegration,
} from './integration'
import { isDevChordInTerminal } from '../keyboard'
import { isImeComposing, routePaneKey } from './pane-keys'
import { attachLazyWebgl, createLazySearch } from './lazy-addons'
import { createRendererPolicy, surfaceShown } from './renderer-policy'
import { createAttachGate, createTerminalRepaint, logTerminalPaint } from './terminal-paint'
import {
  createSearchState,
  searchClose,
  searchConsumeStep,
  searchOpen as searchOpenState,
  searchPresentation,
  searchSetQuery,
  searchSetResults,
  searchSetUnavailable,
  searchStep,
  searchToggleCaseSensitive,
} from './search-model'
import {
  chooseShellProfile,
  createShellSelection,
  profileIntegrationNote,
  shellSelectionPresentation,
} from './shell-fallback'
import { parseOsc133Marker, parseOsc7Cwd } from './shell-events'
import {
  createTerminalTransport,
  type TerminalAttachContext,
  type TerminalStreamHandlers,
  type TerminalStreamSocket,
} from './transport'
import { terminalConnectionErrorMessage } from './connection-errors'
import type { LaunchableHarness } from './harness-launch'
import type { TerminalLaunchOptions } from './toolbar-menus'
import { TerminalSessionTips, sessionTipsHidden } from './session-tips'
import { leaveTerminal } from './leave-terminal'
import { agentToolbarSide, toolbarPreferences, type TerminalView } from './toolbar-preferences'
import {
  cliAgentOfProcess,
  agentExitPlan,
  detectCliAgent,
  runningCliAgent,
  type CliAgent,
} from './agents'
import { rememberCommand } from './completions'
import { detectPasswordPrompt } from './password-prompt'
import { registerTuiBridge } from './tui-bridge'
import { readTuiScreen } from './tui-screen'
import { useWideEmoji } from './unicode-widths'
import {
  blockMarkdown,
  commandPayload,
  createBlockTracker,
  parseShellEvent,
  type BlockSnapshot,
} from './command-blocks'
import {
  AgentToolbar,
  BlockActions,
  StickyBlockHeader,
  type TerminalAgentTools,
  CommandInput,
  exitLabel,
} from './adea-view'
import { createTerminalFontBinding, matchBackground, observeTerminalTheme } from './theme-binding'
import { installColorSchemeReports, installHostAnswers, packedColor } from './color-scheme'
import { createGuestStartWait } from './guest-start-wait'
import { SandboxWait } from './terminal-attaching'
import { withTerminalSelectionPreserved } from './selection-preserver'
import './terminal-pane.css'
import { AGENT_PATH_DRAG_TYPE, listenInsertText } from '../insert-text'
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
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Toggle } from '@adea-ai/ui/components/ui/toggle'
import { ArrowDown, ArrowUp, X } from '@lucide/solid'
import { programReadsKeys } from './interactive-program'
import {
  NO_LAUNCH_ADDITIONS,
  withLaunchDefaults,
  type LaunchAdditionsTable,
} from './launch-defaults'
import { Heading, Text } from '@adea-ai/ui/components/ui/typography'

export type TerminalPaneProps = {
  /** Opens one authenticated terminal-bytes-v1 stream (new grant per call). */
  connect: (
    handlers: TerminalStreamHandlers,
    context: TerminalAttachContext
  ) => TerminalStreamSocket
  /** The grant's starting sequence for this attach; replay restores scrollback. */
  fromSequence: string
  /**
   * Subscribes to authenticated shell-protocol observations from the host
   * wrapper (OSC 133/7, MAC-verified server-side). Returns the unsubscribe
   * function. This is the ONLY authority for command blocks and exit codes.
   */
  subscribeToObservations?: (handler: (observation: ShellObservation) => void) => () => void
  /** Native streams send heartbeats from the server only. */
  heartbeatMode?: 'bidirectional' | 'server_only'
  /** Automatic fitting may resize the PTY only with manage capability. */
  resizeEnabled?: boolean
  /**
   * The terminal's own size while another view sets it: the grid takes it and scrolls in its box
   * instead of fitting, and the size reported stays the one this box would fit. Absent = fit.
   */
  hostGrid?: Readonly<{ cols: number; rows: number }>
  /**
   * For a host that answers the program's queries itself: the renderer stays silent, and the host
   * is told the colours to answer with (0xRRGGBB) each time the theme changes.
   */
  onHostColors?: (colors: Readonly<{ foreground: number; background: number }>) => void
  /**
   * The permissioned clipboard seam (#471 substrate). When absent the pane
   * degrades to the browser clipboard with typed denial handling.
   */
  copyText?: (text: string) => Promise<ClipboardOutcome>
  /**
   * The consented external-open seam. When absent, links are reported as
   * unavailable — the pane never opens a URL on its own authority.
   */
  openExternal?: (url: string) => Promise<ClipboardOutcome>
  /** Wrapper feature set the host declared for this terminal (may be empty). */
  hostFeatures?: readonly string[]
  /** Per-worktree identity for the pane header and DOM (tab identity). */
  worktreeId?: string
  worktreeLabel?: string
  /** The name the person gave the machine this terminal runs on, for its offline line (adea#341). */
  machineTitle?: string
  /** The branch checked out in this worktree; the branch chip shows it until the shell reports one. */
  branch?: string | undefined
  /**
   * Host-advertised shell profiles (each backed by an installed wrapper).
   * Provided together with `onShellProfileSelected`, they power the typed
   * fallback chooser when the preferred shell is missing.
   */
  shellProfiles?: readonly ShellProfile[]
  /** The user's preferred shell ($SHELL), when the host knows it. */
  preferredShell?: string
  /** The profile this terminal was started with, when the host reports it. */
  currentShellProfileId?: string
  /**
   * The host already started this terminal, so its shell is not a pending choice: the chooser
   * (which says nothing starts until you pick) never covers a running terminal.
   */
  started?: boolean
  /**
   * Starts a new terminal with the default shell. Absent where the surface
   * cannot create terminals; the launch menu then has no such row.
   */
  onNewTerminal?: () => void
  /**
   * Starts a new terminal that runs `command` as it opens: where the launch menu starts an agent
   * while this terminal is busy (an agent or a command runs in it). `harness` is the agent's
   * family (`claude-code`, `pi`, …), so the host can start it as a run of its own. Absent where
   * the surface cannot create terminals.
   */
  onNewAgentTerminal?: (command: string, harness?: string) => void
  /**
   * An agent picked from the launch menu at this terminal's idle shell, before it is typed there:
   * true when the owner started it another way (through the host, in this pane's place).
   */
  onLaunchAgentHere?: (command: string, harness?: string) => boolean
  /** The agent whose run ended in this pane, for the launch menu's "Start … again". */
  readEndedAgent?: TerminalLaunchOptions['readEndedAgent']
  /**
   * Told whenever the CLI agent the toolbar shows changes (undefined: a plain shell again). Not
   * told on unmount: the terminal keeps running.
   */
  onAgent?: (agent: CliAgent | undefined) => void
  /** What runs at the prompt now (the agent's name, else the command), undefined when idle. */
  onRunningCommand?: (running: string | undefined) => void
  /**
   * The process in the terminal's foreground, as the host reports it (undefined: the shell). Names
   * the app a pane runs where the command line cannot (an alias, a script, `git commit`'s editor).
   */
  onForeground?: (program: string | undefined) => void
  /**
   * The window title the running program set (OSC 0 or 2): Neovim's file, an agent's task. Cleared
   * (undefined) as a command starts or ends, since a title belongs to the program that set it.
   */
  onWindowTitle?: (title: string | undefined) => void
  /** Told each time the stream to the terminal closes for good, as it does when the terminal exits. */
  onConnectionClosed?: () => void
  /**
   * The host confirmed the terminal's process exited: the pane keeps its last output and says the
   * terminal ended, instead of a closed stream's "Reconnecting…" that no reconnect follows.
   */
  ended?: boolean
  /** Reports the user's confirmed shell choice; never called automatically. */
  onShellProfileSelected?: (profileId: string) => void
  /**
   * The project's command history, newest first, for the command input's suggestions. When given
   * it is followed as it changes (other terminals of the project add to it); `onCommand` reports
   * each command this terminal runs so the owner can add it.
   */
  commandHistory?: readonly string[]
  /** Told each command this terminal runs, from the shell's report or the command input. */
  onCommand?: (command: string) => void
  /** Told the shell's name (zsh, bash, fish) when the shell wrapper reports it. */
  onShell?: (shell: string | undefined) => void
  /**
   * A CLI agent the host started as this terminal's program (no shell), such as the default
   * harness a new session opens with: the agent toolbar shows it the whole time. Agents started
   * from a shell are found from the command line instead.
   */
  agentProgram?: CliAgent
  /**
   * The agent this terminal ran when a pane last showed it. A pane attaching again sees the
   * screen repainted but none of the shell's reports, so this names the agent until the shell
   * reports again (#344 Q11: a Codex pane read "Terminal zsh" after it was shown again).
   */
  rememberedAgent?: CliAgent
  /** What the terminal's program last reported about itself (OSC 7501). */
  agentStatus?: { state: string; kind?: string }
  /** Voice input and a file picker for the agent toolbar, when the host has them. */
  agentTools?: TerminalAgentTools
  /** Files and folders that complete a path word, from the shell's working directory. */
  completePath?: (prefix: string) => Promise<readonly { value: string; directory: boolean }[]>
  /** This machine's CLI agents, for the toolbar's launch menu. */
  listHarnesses?: () => Promise<readonly LaunchableHarness[]>
  /**
   * What each agent's launch adds by default (Settings › Harnesses › Launch defaults), so an agent
   * command typed here starts with the person's flags, as a launch from a button does.
   */
  launchAdditions?: () => Promise<LaunchAdditionsTable>
  /** Installs a harness from the launch menu, where this surface can. */
  installHarness?: HarnessInstallPort
  /**
   * A command to run as the terminal opens (an agent picked for a new tab), typed at the prompt
   * as the person would. Read once; `onInitialCommandSent` tells the owner not to offer it again.
   */
  initialCommand?: string
  onInitialCommandSent?: () => void
  /**
   * Whether the terminal may take the keyboard as it opens: false when it opens in a pane beside
   * the one the person is in. Absent takes it.
   */
  takesFocus?: () => boolean
  /**
   * The host is starting a harness here by typing it at the shell's first prompt. Read once: the
   * pane stays blank (as it was while attaching) through the shell's start and the typed command
   * line, clears them away as the harness's command starts, and fades the harness in.
   */
  launchingHarness?: boolean
  /**
   * A new Sandbox pane: the sandbox's start animation stays over the terminal until the guest's
   * shell is ready (guest-start-wait.ts), and a harness launched in it is not hidden: the guest's
   * banner and prompt show, then the harness takes over. Read once.
   */
  guestStarting?: boolean
  /**
   * False while the owner cannot yet tell this is a plain new terminal (it is still asking the
   * host whether a harness runs here): the "New terminal session" card waits. Absent = ready.
   */
  sessionTipsReady?: boolean
  /**
   * Attaches the pane to its terminal again with a fresh stream, typing `command` once it opens.
   * Absent where the pane cannot attach again (the fixture terminal).
   */
  onReattach?: (command?: string) => void
  /**
   * The pane replaces one of the same terminal whose stream ended, without the person asking: it
   * takes the keyboard only when nothing else has it. Read once.
   */
  attachedAgain?: boolean
  /** The shell's working directory, each time it reports one (after every `cd`). */
  onCwd?: (cwd: string) => void
  /**
   * The working directory relative to the terminal's worktree root, as the host computed it (''
   * is the root); undefined when the shell is outside the worktree.
   */
  onWorktreeCwd?: (relativePath: string | undefined) => void
  onClose?: () => void
  /**
   * The terminal's id, to offer this pane's terminal to Chat UI (tui-bridge): chat over an agent
   * pane types into the CLI here and reads its replies off this screen.
   */
  tuiBridgeId?: string
}

/** Keys that would edit the shell's own (hidden) line in ADEA view; the command input takes them. */
const GRID_EDITING_KEYS: ReadonlySet<string> = new Set([
  'Enter',
  'Backspace',
  'Delete',
  'Tab',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
])

/** One encoder for every input path: typing runs per keystroke. */
const ENCODER = new TextEncoder()
/** A shell by the name of the process in front of a terminal. */
const SHELL_NAME = /^(?:[a-z]{0,2}sh|nu|pwsh|powershell)(?:\.exe)?$/i
/** What a person types to leave an agent. */
const AGENT_EXIT_LINES: ReadonlySet<string> = new Set(['exit', 'quit', '/exit', '/quit', ':q'])

const appearance = () => toolbarPreferences().appearance
/** How long a surface size must hold before the PTY is told about it. */
const PTY_RESIZE_SETTLE_MS = 100
/** How often a fit held while the view is hidden checks whether it shows again. */
const HIDDEN_FIT_POLL_MS = 200
/**
 * The longest the stream waits for the terminal font and renderer before it attaches anyway: the
 * replayed history wraps at the grid's width, so it is written once the grid has its real cells.
 */
export const ATTACH_SETTLE_MAX_MS = 1000
/** The longest a launching harness keeps the pane blank: past it the shell shows as it is. */
export const HARNESS_LAUNCH_COVER_MAX_MS = 8000
/** An agent typed before the shell's first prompt is bound to the prompt the shell draws next. */
const LAUNCH_AT_NEXT_PROMPT = -1
/** The longest a command sent between two prompts waits for the next one to be reported. */
const PROMPT_WAIT_MS = 1500
/** How long a launching harness's terminal may go without a shell event before it is shown. */
export const HARNESS_LAUNCH_SHELL_WAIT_MS = 1500

/**
 * The connection state while not open, as a spinner's accessible name: the pane draws no loading
 * text, only the spinner.
 */
const CONNECTION_LABELS: Readonly<Record<string, string>> = {
  idle: 'Connecting',
  connecting: 'Connecting',
  reconnecting: 'Reconnecting',
  closed: 'Disconnected, reconnecting',
}

export function TerminalPane(props: TerminalPaneProps) {
  const [surface, setSurface] = createSignal<HTMLDivElement | null>(null)
  const policy = createRendererPolicy()
  const [policyVersion, setPolicyVersion] = createSignal(0)
  const [blocks, setBlocks] = createSignal(createBlocksState())
  const [editor] = createSignal(untrack(() => createEditorState(props.commandHistory ?? [])))
  const [connection, setConnection] = createSignal('connecting')
  /** The process exited and the stream is gone: an ended terminal, not a reconnect to wait for. */
  const ended = () => props.ended === true && connection() !== 'open'
  const [connectionError, setConnectionError] = createSignal<{
    code: DevErrorCode
    message: string
  } | null>(null)
  const [clipboard, setClipboard] = createSignal(createClipboardState())
  const [search, setSearch] = createSignal(createSearchState())
  // These start from the props as the pane opens; the pane follows the terminal from then on.
  const [integration, setIntegration] = createSignal(
    untrack(() => createIntegrationState(props.hostFeatures ?? []))
  )
  const [cwd, setCwd] = createSignal<
    { cwd: string; source: 'authenticated' | 'stream' } | undefined
  >(undefined)
  const [hasSelection, setHasSelection] = createSignal(false)
  const [surfacePaste, setSurfacePaste] = createSignal<string | undefined>(undefined)
  const [announcement, setAnnouncement] = createSignal('')
  const [shellSelection, setShellSelection] = createSignal(
    untrack(() =>
      createShellSelection({
        preferredShell: props.preferredShell,
        profiles: props.shellProfiles ?? [],
      })
    )
  )

  const terminal = new Terminal({
    allowProposedApi: true,
    // Text a program prints in a palette or its own colour is moved until it reads at 4.5:1 on its
    // cell. Most themes' bright black, which shells and agents use for hints, is 1.5 to 4:1.
    minimumContrastRatio: 4.5,
    // An agent TUI that reports the mouse (Antigravity, Codex) takes every drag, so text in it
    // could not be selected to copy. Option-drag selects anyway on a Mac, as in iTerm and
    // Ghostty; Shift-drag already does elsewhere.
    macOptionClickForcesSelection: true,
    // OSC 8 hyperlinks open only through the consented seam below.
    linkHandler: {
      activate: (_event, text) => {
        void openWithConsent(text)
      },
    },
  })
  useWideEmoji(terminal)
  const fit = new FitAddon()
  let terminalDisposed = false
  // A full redraw and a fresh composite when the renderer changes or the surface shows (#346).
  const repaint = createTerminalRepaint({
    terminal,
    frames: {
      request: (callback) => requestAnimationFrame(callback),
      cancel: (handle) => cancelAnimationFrame(handle),
    },
    isDisposed: () => terminalDisposed,
  })

  // ── Adea view: blocks in the grid, prompt chips, input, agent toolbar ─────
  const blockTracker = createBlockTracker(terminal)
  const [blockVersion, setBlockVersion] = createSignal(0)
  /**
   * The view the shell was started in, whatever the setting says by now: its wrapper cleared the
   * prompt for the ADEA view then, or left it. A terminal no wrapper reports follows the setting.
   */
  const view = createMemo((): TerminalView => {
    blockVersion()
    const started = blockTracker.shell()?.promptMode
    return started === 'adea' || started === 'shell' ? started : toolbarPreferences().view
  })
  const [scrollVersion, setScrollVersion] = createSignal(0)
  const [hover, setHover] = createSignal<{ id: number; top: number } | undefined>()
  const [selectedBlock, setSelectedBlock] = createSignal<number | undefined>()
  const [steppedBlock, setSteppedBlock] = createSignal<number | undefined>()
  const [altScreen, setAltScreen] = createSignal(false)
  /** The terminal modes ask for raw keys (bracketed paste, mouse, focus, cursor keys): a TUI's. */
  const [keyModes, setKeyModes] = createSignal(false)
  /** The shell itself asked for paste marks at a prompt; it takes them back while a command runs. */
  let shellPasteMarks = false
  const readKeyModes = () => {
    setKeyModes(programReadsKeys(terminal.modes))
    if (terminal.modes.bracketedPasteMode && blockTracker.current()?.state === 'prompt')
      shellPasteMarks = true
  }
  // A harness typed at the first prompt shows from its own first frame, never the prompt and the
  // command line before it: a raw prompt with a folder and a session id flashed in and out.
  const [launching, setLaunching] = createSignal(
    untrack(() => props.launchingHarness === true && props.guestStarting !== true)
  )
  const [guestWaiting, setGuestWaiting] = createSignal(untrack(() => props.guestStarting === true))
  const guestWait = untrack(guestWaiting)
    ? createGuestStartWait({ onDone: () => setGuestWaiting(false) })
    : undefined
  const launchCover = untrack(launching)
    ? setTimeout(() => setLaunching(false), HARNESS_LAUNCH_COVER_MAX_MS)
    : undefined
  // A harness the host runs as the program (no wrapper shell around it) never reports a prompt or
  // a command start: with no shell event by now, there is no prompt to hide.
  let shellEventSeen = false
  const launchProgramCheck = untrack(launching)
    ? setTimeout(() => {
        if (!shellEventSeen) setLaunching(false)
      }, HARNESS_LAUNCH_SHELL_WAIT_MS)
    : undefined
  onCleanup(() => {
    clearTimeout(launchCover)
    clearTimeout(launchProgramCheck)
    guestWait?.dispose()
  })
  // A full-screen harness takes the alternate screen: the prompt is not on it.
  createEffect(altScreen, (on) => {
    if (on) {
      setLaunching(false)
      guestWait?.done()
    }
  })
  // An ended terminal has no shell to wait for.
  createEffect(ended, (over) => {
    if (over) guestWait?.done()
  })
  const [localHistory, setLocalHistory] = createSignal<readonly string[]>(
    untrack(() => props.commandHistory ?? [])
  )
  /** Newest first: the project's history when the owner keeps one, else this terminal's own. */
  const history = () => props.commandHistory ?? localHistory()
  function rememberRun(command: string): void {
    if (command.trim() === '') return
    setLocalHistory((current) => rememberCommand(current, command))
    props.onCommand?.(command.trim())
  }
  const [inputDraft, setInputDraft] = createSignal('')
  const [inputHistoryIndex, setInputHistoryIndex] = createSignal<number | null>(null)
  let commandInputElement: HTMLTextAreaElement | undefined
  const [passwordPrompt, setPasswordPrompt] = createSignal<
    { prompt: string; lineY: number } | undefined
  >(undefined)
  // `ownedWrite`: the cleanup below empties it while the pane is being removed.
  const [passwordDraft, setPasswordDraft] = createSignal('', { ownedWrite: true })
  let passwordInputElement: HTMLInputElement | undefined
  let dismissedPasswordLine: { lineY: number; raw: string } | undefined
  onCleanup(() => setPasswordDraft(''))
  const currentBlock = createMemo(() => {
    blockVersion()
    return blockTracker.current()
  })
  /** The wrapper is live: the shell says when a command starts and ends, in either view. */
  const shellReports = () => {
    blockVersion()
    return blockTracker.shell() !== undefined
  }
  /** Adea view with blocks: the wrapper is live and the screen is the normal one. */
  const gridBlocks = () => view() === 'adea' && shellReports()
  /**
   * The ADEA view keeps its command input fixed above the bottom toolbar, the way an agent CLI
   * keeps its own: it stays in place while a command runs (so the screen above never resizes) and
   * gives way only to a CLI agent or a full-screen program, which draw their own input. Shell
   * view never shows it: the terminal takes typing directly.
   *
   * It needs a shell the wrapper reports, because that is the only state in which typing is routed
   * to it (`promptTakesInput`). A terminal that runs a program instead — an agent the host started
   * as its program, which no prompt mark ever describes — keeps the grid as its input, so the pane
   * never sits over the program's own question (a trust confirmation, a password, a TUI) holding
   * keys that cannot reach it.
   */
  const showCommandInput = () =>
    view() === 'adea' &&
    editor().mode === 'compose' &&
    !altScreen() &&
    runningAgent() === undefined &&
    !tuiRuns() &&
    gridBlocks()
  /** A command runs: the input holds its place but takes no typing; the program reads the keys. */
  const inputBusy = () => gridBlocks() && currentBlock()?.state === 'running'
  /**
   * Whatever runs is an interactive TUI, agent or not: it asked the terminal for raw keys. Its own
   * input is on screen, so the command input gives way entirely and the grid takes the keys, the
   * same as for an agent ADEA knows by name.
   */
  const tuiRuns = () => inputBusy() && keyModes()
  // A TUI that draws inline (no alternate screen) has its first frame up once it asks for the keys.
  createEffect(tuiRuns, (on) => {
    if (on) setLaunching(false)
  })
  const busyPlaceholder = () => {
    const command = currentBlock()?.command
    return command
      ? `Running ${command}. Keys go to the program.`
      : 'Running. Keys go to the program.'
  }
  /**
   * ADEA view with the shell wrapper live and nothing running: typing belongs to the command input,
   * never the grid. The grid's blank prompt line is the shell's own (PS1) line editor, which only
   * Shell view uses. A pane that attached to a shell already at its prompt has seen no prompt mark
   * yet (the screen is repainted, the mark is not), so "no block yet" counts as idle too. While a
   * program runs (a block in its running state, a full-screen program, or a CLI agent, including
   * the host's harness running inside the wrapper shell) the input is hidden or busy, so the grid
   * keeps the keys and passes them to the program.
   */
  const promptTakesInput = () => gridBlocks() && showCommandInput() && !inputBusy()
  /**
   * The host's harness quit back to the shell it ran in (a newer host types it at the shell's
   * first prompt): from then on the shell's own reports name what runs, not `agentProgram`.
   */
  const [programQuit, setProgramQuit] = createSignal(false)
  // The process in the terminal's foreground, as Herdr Core reports it (undefined: the shell).
  const [reportedForeground, setReportedForeground] = createSignal<string>()
  /**
   * The report is stale once the command it was made during ended, until Core reports again or
   * another command starts: Core's next report can lag the shell's prompt.
   */
  const [foregroundStale, setForegroundStale] = createSignal(false)
  /**
   * The foreground process every surface reads (this toolbar, and through `onForeground` the
   * pane's header and its session tab), so they all name the same agent: one only the foreground
   * names (`kiro-cli-chat`, `devin`) whatever state the shell's own reports are in.
   */
  const foregroundProgram = createMemo(() => (foregroundStale() ? undefined : reportedForeground()))
  createEffect(foregroundProgram, (program) => {
    untrack(() => props.onForeground)?.(program)
  })
  /** The host's harness, until it quit back to its shell. */
  const program = () => (props.agentProgram && !programQuit() ? props.agentProgram : undefined)
  /**
   * The prompt the host's harness was typed at, for a shell that never reported its start: the
   * first prompt seen while a live host run named the harness and nothing was reported running.
   * Its shell draws its next prompt only once the harness quit.
   */
  const [programPrompt, setProgramPrompt] = createSignal<number>()
  createEffect(
    () => ({
      agent: program(),
      block: shellReports() ? currentBlock() : undefined,
    }),
    ({ agent, block }) => {
      if (!agent) {
        setProgramPrompt(undefined)
        return
      }
      if (untrack(programPrompt) === undefined && block?.state === 'prompt')
        setProgramPrompt(block.id)
    }
  )
  const runningAgent = createMemo(() =>
    runningCliAgent({
      block: currentBlock(),
      shellReports: shellReports(),
      ...(program() ? { program: program() } : {}),
      ...(foregroundProgram() ? { foreground: foregroundProgram() } : {}),
      ...(programPrompt() !== undefined && currentBlock()?.id === programPrompt()
        ? { atProgramPrompt: true }
        : {}),
    })
  )
  /**
   * The agent this pane was last asked to start (the launch menu, the command input, or a command
   * typed at the terminal). The shell's own report is the authority when it has one; this names
   * the agent in the moment before that report arrives, and for a shell that reports nothing, so
   * the toolbar shows the agent's logo either way.
   */
  const [hintedAgent, setHintedAgent] = createSignal<CliAgent | undefined>(
    untrack(() => props.rememberedAgent)
  )
  let previousBlockState: string | undefined
  createEffect(
    () => (shellReports() ? currentBlock()?.state : undefined),
    (state) => {
      const previous = previousBlockState
      previousBlockState = state
      if (state === 'running') setForegroundStale(false)
      // The command ended (done, or straight to the next prompt): the process Core last named
      // with it is gone, whether or not its report has come in yet.
      else if (previous === 'running' && untrack(reportedForeground) !== undefined)
        setForegroundStale(true)
      // Back at the prompt: whatever ran has exited, the host's harness included.
      if (state === 'prompt' && previous === 'running') {
        setHintedAgent(undefined)
        if (untrack(() => props.agentProgram)) setProgramQuit(true)
      }
    }
  )
  /**
   * The prompt an agent was started at from this pane (the launch menu, the command input, a new
   * terminal's first command); `LAUNCH_AT_NEXT_PROMPT` when it was typed before the shell's first
   * prompt. A shell whose own hooks swallow the "command started" mark (systemd's OSC 3008 PS0 on
   * Arch) leaves that prompt in place while the agent runs, so the agent is named until the shell
   * draws its next prompt, which is when the agent has quit.
   */
  const [launchPrompt, setLaunchPrompt] = createSignal<number>()
  const markLaunch = () => setLaunchPrompt(untrack(currentBlock)?.id ?? LAUNCH_AT_NEXT_PROMPT)
  createEffect(
    () => (shellReports() ? currentBlock()?.id : undefined),
    (id) => {
      const launched = untrack(launchPrompt)
      if (launched === undefined || id === undefined || id === launched) return
      if (launched === LAUNCH_AT_NEXT_PROMPT) {
        setLaunchPrompt(id)
        return
      }
      // A newer prompt: the launched command ended. One that never reported its start took its
      // hint along; one that did was already cleared when its block went back to the prompt.
      setLaunchPrompt(undefined)
      if (untrack(currentBlock)?.state === 'prompt' && previousBlockState !== 'running')
        setHintedAgent(undefined)
    }
  )
  const launchStillRunning = () => {
    const block = currentBlock()
    return block?.state === 'prompt' && block.id === launchPrompt()
  }
  const inTui = () => altScreen() || tuiRuns()
  /**
   * An agent or a TUI has the pane, full screen or drawn inline (Kiro Crew's REPL, Devin): it is
   * shown as the program, edge to edge, never as a command block with a header and block actions.
   */
  const programOwnsPane = () => inTui() || runningAgent() !== undefined
  const toolbarAgent = createMemo(
    () =>
      runningAgent() ??
      (!shellReports() || currentBlock()?.state === 'running' || launchStillRunning() || inTui()
        ? hintedAgent()
        : undefined)
  )
  createEffect(
    () => ({ notify: props.onAgent, agent: toolbarAgent() }),
    ({ notify, agent }) => {
      notify?.(agent)
    }
  )
  // No report on unmount: the terminal (and its agent) keeps running while its pane is off screen.
  // The owner clears the agent when the terminal ends.
  createEffect(
    () => ({
      notify: props.onRunningCommand,
      command:
        (gridBlocks() && currentBlock()?.state === 'running') || inTui()
          ? (toolbarAgent()?.name ?? currentBlock()?.command?.trim() ?? undefined) || undefined
          : undefined,
    }),
    ({ notify, command }) => {
      notify?.(command)
    }
  )
  onCleanup(() => props.onRunningCommand?.(undefined))
  onCleanup(() => props.onForeground?.(undefined))
  onCleanup(() => props.onWindowTitle?.(undefined))
  // Keys typed straight into the terminal, kept only to read the command line at Enter.
  let typedLine = ''
  let lastInterruptAt = 0
  function noteTypedInput(data: string): void {
    for (const char of data) {
      if (char === '\r') {
        const line = typedLine.trim()
        typedLine = ''
        if (hintedAgent() === undefined) setHintedAgent(detectCliAgent(line))
        else if (AGENT_EXIT_LINES.has(line)) setHintedAgent(undefined)
      } else if (char === '\x7f') typedLine = typedLine.slice(0, -1)
      else if (char === '\x04') setHintedAgent(undefined)
      else if (char === '\x03') {
        // Agents quit on a second Ctrl+C; a shell just clears its line.
        const now = Date.now()
        if (now - lastInterruptAt < 2000) setHintedAgent(undefined)
        lastInterruptAt = now
        typedLine = ''
      } else if (char >= ' ' && typedLine.length < 512) typedLine += char
      else if (char === '\x1b') typedLine = ''
    }
  }
  const searchDecorations = () => {
    const theme = terminal.options.theme
    if (!theme?.cursor || !theme.selectionBackground) return undefined
    const background = matchBackground(theme)
    return {
      matchBackground: background,
      matchOverviewRuler: theme.cursor,
      // The match stepped to is selected: a selection drawn reversed is its background.
      activeMatchBackground: theme.selectionForeground ? undefined : background,
      activeMatchBorder: theme.cursor,
      activeMatchColorOverviewRuler: theme.cursor,
    }
  }
  terminal.loadAddon(fit)
  // Search loads on first open, not with the terminal: the addon chunk stays
  // out of the pane's initial download and the terminal is usable without it.
  const lazySearch = createLazySearch({
    terminal,
    load: async () => {
      const { SearchAddon } = await import('@xterm/addon-search')
      return new SearchAddon()
    },
    isDisposed: () => terminalDisposed,
    decorations: searchDecorations,
    onResults: (results) => setSearch((state) => searchSetResults(state, results)),
    onUnavailable: () => {
      setSearch((state) => searchSetUnavailable(state))
      setAnnouncement('Terminal search could not be loaded')
    },
  })

  // The pane is keyed on its terminal, so the connection it opens with is the one it keeps.
  const transport = createTerminalTransport({
    connect: untrack(() => props.connect),
    heartbeatMode: untrack(() => props.heartbeatMode),
    onOutput: (sequence, bytes, parsed) => {
      guestWait?.output()
      if (sequence !== '0') {
        terminal.write(bytes, parsed)
        return
      }
      // A stream opens with the host's account of the shell, a command long running included.
      terminal.write('', () => (replaying = true))
      terminal.write(bytes, () => {
        replaying = false
        parsed()
      })
    },
    onConnectionState: (state) => {
      // Disposal closes the transport synchronously while this pane is being removed.
      if (terminalDisposed) return
      setConnection(state)
      if (state === 'open') setConnectionError(null)
      if (state === 'closed') props.onConnectionClosed?.()
    },
    onConnectionError: ({ code }) =>
      setConnectionError({
        code,
        message: terminalConnectionErrorMessage(
          code,
          untrack(() => props.machineTitle)
        ),
      }),
    grid: () =>
      untrack(() => props.hostGrid) || untrack(() => props.resizeEnabled) === false
        ? undefined
        : { cols: terminal.cols, rows: terminal.rows },
    onSequenceGap: () => transport.resyncFrom('0'),
    onResyncRequired: (checkpointSequence) => transport.resyncFrom(checkpointSequence),
    // The reattached stream opens with Core's repaint of the whole screen.
    // Queue reset between the old writes and the repaint, not ahead of the parser.
    onRepaint: () =>
      terminal.write('', () => {
        terminal.reset()
        // A reset leaves the old screen's markers at their rows, over whatever is painted there now.
        blockTracker.clear()
        setSelectedBlock(undefined)
        setBlockVersion((version) => version + 1)
      }),
    onInputOverflow: () => {
      // Output held for the next frame is written first, so the notice follows it.
      transport.flushOutput()
      terminal.writeln('\r\n[adea: input queue full — backpressure]')
    },
  })

  // Chat UI over this terminal's agent types into it and reads its screen (tui-bridge).
  const tuiBridgeId = untrack(() => props.tuiBridgeId)
  const guestPane = untrack(() => props.guestStarting === true)
  if (tuiBridgeId)
    onCleanup(
      registerTuiBridge(tuiBridgeId, {
        write: (text) => transport.write(ENCODER.encode(text)),
        bracketedPaste: () => terminal.modes.bracketedPasteMode,
        screen: () => readTuiScreen(terminal),
        programRunning: () =>
          untrack(() => {
            // A sandbox's shell that has said nothing may still be starting.
            if (blockTracker.shell() === undefined) return guestPane ? altScreen() : undefined
            const state = currentBlock()?.state
            if (state === 'running' || altScreen()) return true
            // Core names what is in front of a shell that reports no starts.
            const inFront = foregroundProgram()
            if (inFront === undefined || SHELL_NAME.test(inFront)) return false
            if (state === 'prompt' || cliAgentOfProcess(inFront)) return true
            // No prompt reported: the shell is starting, or its start-up files replaced it
            // (`exec fish`). Only a program that takes pasted text has an input for a message.
            return terminal.modes.bracketedPasteMode
          }),
        onChange: (listener) => {
          const parsed = terminal.onWriteParsed(listener)
          return () => parsed.dispose()
        },
      })
    )

  function recordObservation(observation: ShellObservation, sequence: string): void {
    const at = new Date().toISOString()
    setIntegration((state) => reduceIntegration(state, { type: 'observation' }))
    if (observation.kind === 'preexec') {
      setBlocks(
        applyObservation(blocks(), { kind: 'preexec', command: observation.command, at, sequence })
      )
      return
    }
    if (observation.kind === 'precmd') {
      setBlocks(
        applyObservation(blocks(), {
          kind: 'precmd',
          exitCode: observation.exitCode,
          at,
          sequence,
        })
      )
      return
    }
    setBlocks(applyObservation(blocks(), { kind: 'cwd', cwd: observation.cwd, at }))
    setCwd({ cwd: observation.cwd, source: 'authenticated' })
  }

  /** The host tells what the shell was already doing: nothing in it starts now. */
  let replaying = false
  /** The multi-line command sent last, until the shell reports its start. */
  let sentLines: string | undefined
  /** The wrapper reports one line (newlines as spaces, or bash's first command): what was sent is whole. */
  function wholeCommand(reported: string): string {
    const sent = sentLines
    sentLines = undefined
    return sent?.replace(/\s/g, ' ').startsWith(reported.trim()) ? sent : reported
  }
  function sendCommand(command: string, payload: string): boolean {
    if (!transport.write(ENCODER.encode(payload))) return false
    sentLines = command.includes('\n') ? command : undefined
    // As xterm does for a key typed into it: what the command prints is in view.
    terminal.scrollToBottom()
    return true
  }

  function onShellEvent(data: string): boolean {
    const parsed = parseShellEvent(data)
    if (!parsed) return true
    const event =
      parsed.kind === 'C' ? { ...parsed, command: wholeCommand(parsed.command) } : parsed
    const sequence = transport.snapshot().nextOutputSeq
    shellEventSeen = true
    guestWait?.shellEvent(event.kind)
    if (event.kind === 'C' && untrack(launching)) {
      // The harness's command starts: the shell's start and the typed line go before it draws.
      terminal.clear()
      setLaunching(false)
    }
    // A title belongs to the program that set it: a new command, or the prompt coming back, clears it.
    if (event.kind === 'C' || event.kind === 'A') props.onWindowTitle?.(undefined)
    if (event.kind === 'C') {
      recordObservation(
        { kind: 'preexec', command: event.command, at: new Date().toISOString(), sequence },
        sequence
      )
      if (!replaying) rememberRun(event.command)
    } else if (event.kind === 'D') {
      recordObservation(
        { kind: 'precmd', exitCode: event.exitCode, at: new Date().toISOString(), sequence },
        sequence
      )
    } else if (event.kind === 'P') {
      recordObservation({ kind: 'cwd', cwd: event.cwd, at: new Date().toISOString() }, sequence)
    } else if (event.kind === 'S') {
      setIntegration((state) => reduceIntegration(state, { type: 'observation' }))
    }
    // Read focus before the update: a starting agent unmounts the focused input synchronously.
    const focused = surface()?.ownerDocument.activeElement ?? null
    const inputFocused = focused !== null && focused === commandInputElement
    // The search box keeps the keys when a command ends.
    const paneFocused =
      inputFocused ||
      (!focused?.closest('.dev-terminal-search') &&
        surface()?.closest('.dev-terminal-pane')?.contains(focused) === true)
    if (event.kind === 'P' || event.kind === 'G' || event.kind === 'N') {
      blockTracker.apply(event)
      setBlockVersion((version) => version + 1)
      if (event.kind === 'P') props.onCwd?.(event.cwd)
      return true
    }
    if (event.kind === 'W') {
      props.onWorktreeCwd?.(event.relativePath)
      return true
    }
    if (event.kind === 'F') {
      setReportedForeground(event.program === '' ? undefined : event.program)
      setForegroundStale(false)
      return true
    }
    if (blockTracker.apply(event) || event.kind === 'S') {
      blockTracker.decorate(selectedBlock())
      setBlockVersion((version) => version + 1)
      afterBlockChange(event.kind, paneFocused, inputFocused)
    }
    return true
  }

  /** Moves focus between the input and the grid as the shell goes idle or busy. */
  function afterBlockChange(kind: string, paneFocused: boolean, inputFocused: boolean): void {
    // A stream that attached again replays the prompt of a command that still runs, its start right
    // behind it: only a prompt that stays one takes the next held command.
    if (kind === 'A' && heldCommands.length > 0)
      queueMicrotask(() => {
        if (blockTracker.current()?.state !== 'prompt') return
        sendHeldCommand()
      })
    if (view() !== 'adea' || !paneFocused) return
    // A prompt hands typing to the command input only when the input takes it: the host's harness
    // runs inside the wrapper shell, so the shell's first prompt comes before the harness starts,
    // and the grid must keep the keys for it.
    if (kind === 'A')
      queueMicrotask(() => {
        if (promptTakesInput()) commandInputElement?.focus()
      })
    if (kind === 'C' && inputFocused) terminal.focus()
  }

  function snapshotFor(id: number | undefined): BlockSnapshot | undefined {
    blockVersion()
    if (id === undefined) return undefined
    return blockTracker.blocks().find((block) => block.id === id)
  }

  async function copyBlockPart(id: number, part: 'command' | 'output' | 'markdown'): Promise<void> {
    const block = snapshotFor(id)
    if (!block) return
    const output = blockTracker.outputText(id) ?? ''
    const text =
      part === 'command'
        ? (block.command ?? '')
        : part === 'output'
          ? output
          : blockMarkdown(block, output)
    if (text === '') return
    const outcome = await copyThroughSeam(text)
    setClipboard(applyCopyOutcome(clipboard(), outcome))
    if (outcome === 'granted')
      setAnnouncement(
        part === 'command'
          ? 'Copied command'
          : part === 'output'
            ? 'Copied output'
            : 'Copied block as Markdown'
      )
  }

  function cellHeight(): number {
    const screen = surface()?.querySelector<HTMLElement>('.xterm-screen')
    return screen && terminal.rows > 0 ? screen.clientHeight / terminal.rows : 0
  }

  /** The fraction of a row the fit left over, which sits above the grid (terminal-pane.css). */
  function gridSlack(): number {
    const element = surface()
    const grid = element?.querySelector<HTMLElement>('.xterm')
    return element && grid ? Math.max(0, element.clientHeight - grid.offsetHeight) : 0
  }

  function blockTopPx(block: BlockSnapshot): number {
    scrollVersion()
    return gridSlack() + (block.top - terminal.buffer.active.viewportY) * cellHeight()
  }

  function onSurfaceMouseMove(event: MouseEvent): void {
    if (!gridBlocks() || programOwnsPane()) {
      if (hover()) setHover(undefined)
      return
    }
    const screen = surface()?.querySelector<HTMLElement>('.xterm-screen')
    const height = cellHeight()
    if (!screen || height <= 0) return
    const row = Math.floor((event.clientY - screen.getBoundingClientRect().top) / height)
    const block = blockTracker.blockAt(terminal.buffer.active.viewportY + row)
    if (!block || block.state === 'prompt') {
      if (hover()) setHover(undefined)
      return
    }
    if (hover()?.id !== block.id) setHover({ id: block.id, top: 0 })
  }

  function selectBlock(id: number | undefined, scroll = false): void {
    setSelectedBlock(id)
    setSteppedBlock(undefined)
    blockTracker.decorate(id)
    setBlockVersion((version) => version + 1)
    const block = snapshotFor(id)
    if (scroll && block && block.top >= 0) terminal.scrollToLine(Math.max(0, block.top - 1))
  }

  function stepBlock(direction: -1 | 1): void {
    const candidates = blockTracker
      .blocks()
      .filter((block) => block.state !== 'prompt' && block.top >= 0)
    if (candidates.length === 0) return
    const index = candidates.findIndex((block) => block.id === selectedBlock())
    const next =
      index < 0
        ? direction < 0
          ? candidates.at(-1)
          : candidates[0]
        : candidates[Math.min(candidates.length - 1, Math.max(0, index + direction))]
    selectBlock(next?.id, true)
    if (!next) return
    // The pointer finds a block's actions by hovering it; the keys show them on the stepped block.
    setSteppedBlock(next.id)
    setAnnouncement(`${next.command ?? 'Command'}, ${exitLabel(next)}`)
  }

  /** The block whose actions show: the hovered one, else the one the keys stepped to. */
  const actionsBlock = () =>
    snapshotFor(hover()?.id ?? (programOwnsPane() ? undefined : steppedBlock()))

  /** The block whose start scrolled above the viewport while its body is still on screen. */
  const stickyBlock = createMemo(() => {
    scrollVersion()
    blockVersion()
    if (!gridBlocks() || programOwnsPane()) return undefined
    const top = terminal.buffer.active.viewportY
    const block = blockTracker.blockAt(top)
    return block && block.top < top && block.command ? block : undefined
  })

  /**
   * Commands sent after the last one finished but before the shell drew its next prompt. Each waits
   * for a prompt of its own, in order, so the terminal never echoes it as type-ahead and then draws
   * it a second time. Ctrl+C drops them, as a terminal drops type-ahead.
   */
  const heldCommands: { command: string; payload: string }[] = []
  let heldTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(heldTimer))
  function sendHeldCommand(): void {
    clearTimeout(heldTimer)
    const held = heldCommands.shift()
    if (held !== undefined) sendCommand(held.command, held.payload)
  }
  function holdCommand(command: string, payload: string): void {
    heldCommands.push({ command, payload })
    clearTimeout(heldTimer)
    // A prompt that Ctrl+C reached while it was drawn is never reported: do not wait for it forever.
    heldTimer = setTimeout(() => {
      if (blockTracker.current()?.state === 'done') sendHeldCommand()
    }, PROMPT_WAIT_MS)
  }

  /** The program stopped asking (it timed out, or was killed): the keys go back to the terminal. */
  function dropPasswordPrompt(): void {
    const active = surface()?.ownerDocument.activeElement
    // The masked input may already be gone, taking the focus to the body with it.
    const hadFocus =
      active === passwordInputElement ||
      (active === surface()?.ownerDocument.body && passwordInputElement?.isConnected === false)
    setPasswordPrompt(undefined)
    setPasswordDraft('')
    if (hadFocus) terminal.focus()
  }

  function syncPasswordPrompt(): void {
    if (!showCommandInput() || !inputBusy()) {
      if (passwordPrompt()) dropPasswordPrompt()
      dismissedPasswordLine = undefined
      return
    }
    const buffer = terminal.buffer.active
    const lineY = buffer.baseY + buffer.cursorY
    const raw = buffer.getLine(lineY)?.translateToString(true) ?? ''
    if (
      dismissedPasswordLine &&
      (dismissedPasswordLine.lineY !== lineY || dismissedPasswordLine.raw !== raw)
    ) {
      dismissedPasswordLine = undefined
    }
    const detected =
      dismissedPasswordLine &&
      dismissedPasswordLine.lineY === lineY &&
      dismissedPasswordLine.raw === raw
        ? undefined
        : detectPasswordPrompt(raw)
    const current = passwordPrompt()
    if (detected === undefined) {
      if (current) dropPasswordPrompt()
      return
    }
    if (current?.prompt !== detected || current?.lineY !== lineY) {
      setPasswordPrompt({ prompt: detected, lineY })
    }
  }

  function submitPasswordDraft(): void {
    if (!passwordPrompt()) return
    const secret = passwordDraft()
    const buffer = terminal.buffer.active
    const lineY = buffer.baseY + buffer.cursorY
    const raw = buffer.getLine(lineY)?.translateToString(true) ?? ''
    dismissedPasswordLine = { lineY, raw }
    setPasswordDraft('')
    setPasswordPrompt(undefined)
    // Never record passwords in command history; write directly to the PTY stream.
    transport.write(ENCODER.encode(`${secret}\r`))
    terminal.focus()
  }

  function interruptPasswordPrompt(): void {
    const buffer = terminal.buffer.active
    const lineY = buffer.baseY + buffer.cursorY
    const raw = buffer.getLine(lineY)?.translateToString(true) ?? ''
    dismissedPasswordLine = { lineY, raw }
    setPasswordDraft('')
    setPasswordPrompt(undefined)
    interruptTerminal()
    terminal.focus()
  }

  // The launch defaults, read as the pane opens and again whenever the draft starts an agent, so
  // a change in Settings reaches the next command typed here. Enter never waits for the read.
  const [launchAdditions, setLaunchAdditions] =
    createSignal<LaunchAdditionsTable>(NO_LAUNCH_ADDITIONS)
  let launchAdditionsReadAt = 0
  function refreshLaunchAdditions(): void {
    const read = props.launchAdditions
    if (!read || Date.now() - launchAdditionsReadAt < 1000) return
    launchAdditionsReadAt = Date.now()
    void read().then(setLaunchAdditions, () => {})
  }
  refreshLaunchAdditions()
  createEffect(
    () => inputDraft(),
    (draft) => {
      if (detectCliAgent(draft)) refreshLaunchAdditions()
    },
    { defer: true }
  )

  function sendInputDraft(): void {
    if (inputBusy()) return
    const typed = inputDraft()
    const draft = withLaunchDefaults(typed, launchAdditions(), blockTracker.shell()?.shell)
    if (draft.trim() === '') {
      transport.write(ENCODER.encode('\r'))
      return
    }
    const shell = blockTracker.shell()
    const payload = commandPayload(
      draft,
      shell?.inserts === true,
      shell?.shell !== 'bash' || shellPasteMarks || terminal.modes.bracketedPasteMode
    )
    if (!gridBlocks()) rememberRun(typed)
    if (gridBlocks() && (currentBlock()?.state === 'done' || heldCommands.length > 0)) {
      holdCommand(draft, payload)
      setInputDraft('')
      setInputHistoryIndex(null)
      return
    }
    if (sendCommand(draft, payload)) {
      const agent = detectCliAgent(draft)
      setHintedAgent(agent)
      if (agent) markLaunch()
      setInputDraft('')
      setInputHistoryIndex(null)
    }
  }

  /** What was typed when Up first reached for the history; Down past the newest brings it back. */
  let draftBeforeHistory = ''
  function stepInputHistory(direction: 'up' | 'down'): void {
    const entries = history()
    const index = inputHistoryIndex()
    if (direction === 'up') {
      if (index === null) draftBeforeHistory = inputDraft()
      const next = index === null ? 0 : Math.min(entries.length - 1, index + 1)
      if (entries[next] === undefined) return
      setInputHistoryIndex(next)
      setInputDraft(entries[next]!)
      return
    }
    if (index === null) return
    if (index === 0) {
      setInputHistoryIndex(null)
      setInputDraft(draftBeforeHistory)
      return
    }
    setInputHistoryIndex(index - 1)
    setInputDraft(entries[index - 1]!)
  }

  /**
   * `text` as one paste, without control characters: they are keys to the program, and an escape
   * could end the paste early. Marked as a paste only for a program that asked: others print the marks.
   */
  function pasteToAgent(text: string): void {
    terminal.paste(pasteText(text, terminal.modes.bracketedPasteMode))
  }

  function sendToAgent(text: string): void {
    pasteToAgent(text)
    // Enter goes separately so the agent sees a finished paste first.
    setTimeout(() => transport.write(ENCODER.encode('\r')), 30)
  }

  /**
   * Quits the agent running at the shell prompt, so the pane is back at its shell. The steps stop
   * once it has quit: a spare Ctrl+C must not reach the shell it went back to.
   */
  function endAgent(agent: CliAgent): void {
    const plan = agentExitPlan(agent.id)
    const send = (index: number) => {
      if (terminalDisposed || index >= plan.steps.length) return
      if (index > 0 && untrack(toolbarAgent)?.id !== agent.id) return
      transport.write(ENCODER.encode(plan.steps[index]!))
      if (index + 1 < plan.steps.length) setTimeout(() => send(index + 1), plan.gapMs)
    }
    send(0)
  }

  /** Types text into whatever reads the terminal (the agent's input) as one paste, no Enter. */
  function insertForAgent(text: string): void {
    pasteToAgent(text)
    terminal.focus()
  }

  /** At the ADEA prompt, toolbar text goes into the command input; otherwise into the terminal. */
  function insertFromToolbar(text: string): void {
    if (!showCommandInput() || inputBusy()) {
      insertForAgent(text)
      return
    }
    setInputDraft((draft) =>
      draft === '' || draft.endsWith(' ') ? draft + text : `${draft} ${text}`
    )
    commandInputElement?.focus()
  }

  /** Starts an agent in this terminal: its command typed at the prompt, as the person would. */
  function launchHarness(harness: LaunchableHarness): void {
    if (props.onLaunchAgentHere?.(harness.command, harness.id)) return
    // A closed stream takes no input: attach again and type the command once it opens, rather
    // than queue it behind a stream that never reopens.
    if (connection() === 'closed' && props.onReattach) {
      setAnnouncement(`Reconnecting to start ${harness.name}`)
      props.onReattach(harness.command)
      return
    }
    if (transport.write(ENCODER.encode(`${harness.command}\r`))) {
      setHintedAgent({ id: harness.id, name: harness.name })
      markLaunch()
      setInputDraft('')
      setInputHistoryIndex(null)
      terminal.focus()
    }
  }

  /** The shell the wrapper reported (zsh, bash, fish), when it has. */
  const gridShellName = () => {
    blockVersion()
    return blockTracker.shell()?.shell || undefined
  }

  /** The shell's name for the toolbar when no wrapper reported it. */
  const shellLabel = () =>
    props.shellProfiles?.find((profile) => profile.id === props.currentShellProfileId)?.label

  const interruptTerminal = () => {
    heldCommands.length = 0
    return transport.write(ENCODER.encode('\x03'))
  }

  // ── Permissioned clipboard copy ───────────────────────────────────────────

  async function copyThroughSeam(text: string): Promise<ClipboardOutcome> {
    if (props.copyText) return props.copyText(text)
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return 'unavailable'
    try {
      await navigator.clipboard.writeText(text)
      return 'granted'
    } catch (error) {
      return classifyClipboardFailure(error)
    }
  }

  async function copySelection(): Promise<void> {
    const text = terminal.hasSelection() ? terminal.getSelection() : ''
    const block = selectedBlock()
    if (text === '' && block !== undefined) {
      await copyBlockPart(block, 'markdown')
      return
    }
    if (text === '') return
    const outcome = await copyThroughSeam(text)
    setClipboard(applyCopyOutcome(clipboard(), outcome))
  }

  const clipboardPresent = createMemo(() => clipboardPresentation(clipboard()))

  // ── Consented external links (OSC 8 + URL detection) ─────────────────────

  // Link outcomes share the one live region with the other announcements, so the latest one is
  // read: a standing announcement (shell integration turning on, say) must not hide them.
  async function openWithConsent(url: string): Promise<void> {
    if (!/^https?:\/\//i.test(url)) {
      setAnnouncement('Link not opened: only http and https links are supported')
      return
    }
    if (!props.openExternal) {
      setAnnouncement('Link not opened: no external-open permission is bound')
      return
    }
    const outcome = await props.openExternal(url)
    setAnnouncement(
      outcome === 'granted'
        ? `Opened link: ${url}`
        : outcome === 'denied'
          ? 'Link not opened: external open was denied'
          : 'Link not opened: external open is unavailable'
    )
  }

  // ── Key routing (IME-safe, TUI pass-through) ──────────────────────────────

  function runPaneKeyAction(action: ReturnType<typeof routePaneKey>, event: Event): boolean {
    if (action === 'search') {
      event.preventDefault()
      setSearch((state) => searchOpenState(state))
      // The search box mounts with this update; one already open takes the keys again.
      queueMicrotask(() => {
        searchInputElement?.focus()
        searchInputElement?.select()
      })
      return true
    }
    if (action === 'leave') {
      event.preventDefault()
      const pane = surface()?.closest<HTMLElement>('.dev-terminal-pane')
      if (pane) leaveTerminal(pane)
      return true
    }
    if (action === 'copy-selection') {
      // In the command input with nothing selected in the grid, copy is the input's own.
      if (event.target === commandInputElement && !terminal.hasSelection()) return false
      event.preventDefault()
      void copySelection()
      return true
    }
    return false
  }

  /** Previous and next command block, from the grid or anywhere else in the pane. */
  function runBlockKey(event: KeyboardEvent): boolean {
    if (isImeComposing(event) || !gridBlocks() || altScreen()) return false
    const blockStep = matchShortcut(event, 'dev.terminal-block-previous')
      ? -1
      : matchShortcut(event, 'dev.terminal-block-next')
        ? 1
        : 0
    if (blockStep === 0) return false
    event.preventDefault()
    stepBlock(blockStep)
    return true
  }

  /** Adea view keys on the grid: block navigation, and typing at the prompt goes to the input. */
  function runGridKey(event: KeyboardEvent): boolean {
    if (event.type !== 'keydown' || isImeComposing(event) || !gridBlocks() || altScreen())
      return false
    if (runBlockKey(event)) return true
    if (event.key === 'Escape' && selectedBlock() !== undefined) {
      selectBlock(undefined)
      return true
    }
    if (!promptTakesInput() || !commandInputElement) return false
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      setInputDraft((draft) => draft + event.key)
      commandInputElement.focus()
      return true
    }
    // Editing keys never reach the shell's hidden line editor: they go to the command input.
    if (GRID_EDITING_KEYS.has(event.key) && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      commandInputElement.focus()
      return true
    }
    return false
  }

  function onSectionKeyDown(event: KeyboardEvent): void {
    // The terminal's own textarea bubbles keydowns here; its path is owned by
    // the custom key handler below, so only editor/chooser targets route here.
    if (event.target === terminal.textarea) return
    // A dialog the toolbar opened (the install picker, the prompt) is portaled out of the pane,
    // but its keys still bubble here through the component tree: they are the dialog's own.
    if (
      event.target instanceof Node &&
      event.currentTarget instanceof Node &&
      !event.currentTarget.contains(event.target)
    )
      return
    if (runPaneKeyAction(routePaneKey(event, editor().mode), event) || runBlockKey(event)) return
    if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) return
    const target = event.target instanceof Element ? event.target : undefined
    if (target?.closest('.dev-terminal-search')) {
      event.preventDefault()
      closeSearch()
    } else if (selectedBlock() !== undefined) {
      event.preventDefault()
      // The actions go with the selection: focus in them moves on first.
      if (target?.closest('[data-terminal-block-actions]')) terminal.focus()
      selectBlock(undefined)
    }
  }

  // ── In-pane search ────────────────────────────────────────────────────────

  let searchInputElement: HTMLInputElement | undefined

  function runFind(
    state: ReturnType<typeof createSearchState>,
    direction: 'next' | 'previous'
  ): void {
    const options = {
      caseSensitive: state.caseSensitive,
      decorations: searchDecorations(),
      noScroll: false,
    }
    // A step before the addon has loaded is a no-op: the load applies the
    // current query itself, and stepping is disabled until results exist.
    const addon = lazySearch.current()
    if (direction === 'next') void addon?.findNext(state.query, options)
    else void addon?.findPrevious(state.query, options)
  }

  // The search signal changes on every results event too, so the effect must
  // not blindly re-find on each of its own updates: it would fight the
  // Previous stepper (every step's findPrevious is undone by the effect's
  // findNext) and eventually overflow the stack. Re-find only when the search
  // inputs themselves changed. (Found by the dev-view-terminal-pane
  // Playwright lane, #538.) The controller applies the latest inputs once the
  // lazily loaded addon is attached.
  let lastFindKey = ''
  let searchWasOpen = false
  createEffect(search, (state) => {
    // Opening it moves the keys to its field, whatever had them; a later edit never does.
    if (state.open && !searchWasOpen) searchInputElement?.focus()
    searchWasOpen = state.open
    const key = `${state.open}\u0000${state.query}\u0000${state.caseSensitive}`
    if (key === lastFindKey) return
    lastFindKey = key
    lazySearch.update({
      open: state.open,
      query: state.query,
      caseSensitive: state.caseSensitive,
    })
  })

  // ── Surface paste (bracketed) with massive-paste confirmation ───────────────

  function onSurfacePaste(event: ClipboardEvent): void {
    // The pane owns every surface paste: claimSurfacePaste stops propagation so
    // xterm's own textarea/element paste listeners never double-paste, bracketed-paste
    // framing is applied by terminal.paste, and massive or control-bearing text confirms first.
    const claimed = claimSurfacePaste(event)
    if (claimed.action === 'ignore') return
    if (claimed.action === 'confirm') {
      setSurfacePaste(claimed.text)
      return
    }
    terminal.paste(claimed.text)
  }

  /** "Add to agent", a row dropped from Files, and what the browser pane sends to a terminal. */
  function insertFromWorkspace(text: string): void {
    // Wherever the ADEA command input takes typing, the text lands there. This holds before the
    // shell reports its first prompt too (a reattached pane whose replay carried no prompt mark).
    if (showCommandInput() && !inputBusy() && commandInputElement) {
      setInputDraft((draft) => draft + pasteText(text))
      commandInputElement.focus()
      return
    }
    terminal.paste(pasteText(text, terminal.modes.bracketedPasteMode))
    terminal.focus()
  }

  function confirmSurfacePaste(): void {
    const text = surfacePaste()
    setSurfacePaste(undefined)
    if (text !== undefined) terminal.paste(text)
    terminal.focus()
  }

  function rejectSurfacePaste(): void {
    setSurfacePaste(undefined)
    terminal.focus()
  }

  // ── Typed fallback shell selection ────────────────────────────────────────

  const shellPresent = createMemo(() => {
    const presentation = shellSelectionPresentation(shellSelection())
    return props.started ? { ...presentation, showChooser: false } : presentation
  })

  function pickShellProfile(profileId: string): void {
    const profiles = props.shellProfiles ?? []
    const next = chooseShellProfile(shellSelection(), profiles, profileId)
    if (!next.confirmed) return
    setShellSelection(next)
    props.onShellProfileSelected?.(profileId)
  }

  // ── Integration announcements ─────────────────────────────────────────────

  const integrationPresent = createMemo(() => integrationPresentation(integration()))
  let previousIntegration = untrack(integrationPresent)
  createRenderEffect(integrationPresent, (after) => {
    const message = integrationAnnouncement(previousIntegration, after)
    if (message) setAnnouncement(message)
    previousIntegration = after
  })

  // xterm can measure its cell again after a fit counted the columns (cell-fit.ts): refit then.
  const cellFit = createCellFitWatch({ read: () => readCellSize(terminal), refit: scheduleFit })

  let resizeReported = false
  let reportedSize: Readonly<{ cols: number; rows: number }> | undefined
  /** The surface was on screen at the last fit; false until the first. */
  let surfaceWasShown = false
  /**
   * Set from a return to the page until xterm draws again. It measures nothing off the page: fitted
   * before that, it scrolls by its old measures and leaves the newest output below the view.
   */
  let redraw: { dispose(): void } | undefined
  // A drag of a split resizes the surface every frame. The refit runs at most
  // once per animation frame, and the PTY hears the size once it settles: each
  // intermediate size made full-screen programs redraw.
  let fitFrame: number | undefined
  let ptyResizeTimer: ReturnType<typeof setTimeout> | undefined
  function scheduleFit(): void {
    if (fitFrame !== undefined || terminalDisposed) return
    fitFrame = requestAnimationFrame(() => {
      fitFrame = undefined
      if (surface()) fitAndReportResize(undefined, { settle: true })
    })
  }
  /** A fit asked for while the surface was hidden; it runs once the surface shows again. */
  let hiddenFitTimer: ReturnType<typeof setTimeout> | undefined
  function fitWhenShown(): void {
    if (hiddenFitTimer !== undefined || terminalDisposed) return
    hiddenFitTimer = setTimeout(() => {
      hiddenFitTimer = undefined
      const element = surface()
      if (terminalDisposed || !element) return
      if (surfaceShown(element)) fitAndReportResize(undefined, { settle: true })
      else fitWhenShown()
    }, HIDDEN_FIT_POLL_MS)
  }
  function fitAndReportResize(updateFont?: () => void, options: { settle?: boolean } = {}): void {
    if (terminalDisposed) return
    const element = surface()
    // A hidden view measures as nothing: fitting would shrink the grid and the PTY to a sliver and
    // make the program redraw reflowed. The size stays as it was and the fit waits for the view.
    if (element && !surfaceShown(element)) {
      updateFont?.()
      surfaceWasShown = false
      fitWhenShown()
      return
    }
    // Shown again (or for the first time): the compositor may still hold an older picture.
    if (element && !surfaceWasShown) {
      surfaceWasShown = true
      repaint.request()
      if (resizeReported)
        redraw ??= terminal.onRender(() => {
          redraw?.dispose()
          redraw = undefined
          scheduleFit()
        })
    }
    if (redraw) {
      updateFont?.()
      return
    }
    const hostGrid = untrack(() => props.hostGrid)
    const { cols, rows } = reportedSize ?? terminal
    withTerminalSelectionPreserved(terminal, () => {
      updateFont?.()
      cellFit.fitting()
      if (hostGrid) terminal.resize(hostGrid.cols, hostGrid.rows)
      else fit.fit()
    })
    const box = (hostGrid && fit.proposeDimensions()) ?? terminal
    // xterm clears the selection when the row count changes and announces it, but a restore of
    // the same range is not announced (it matches the last range xterm reported), so read it again.
    setHasSelection(terminal.hasSelection())
    if (
      // Effects and observers call this; whether resizing is on is read as it is now.
      untrack(() => props.resizeEnabled) !== false &&
      (!resizeReported || box.cols !== cols || box.rows !== rows)
    ) {
      resizeReported = true
      reportedSize = { cols: box.cols, rows: box.rows }
      // The transport retains the latest dimensions until an authenticated
      // current-generation connection can send the resize control frame.
      if (ptyResizeTimer !== undefined) clearTimeout(ptyResizeTimer)
      ptyResizeTimer = undefined
      if (!options.settle) {
        transport.resize(box.cols, box.rows)
        return
      }
      ptyResizeTimer = setTimeout(() => {
        ptyResizeTimer = undefined
        if (!terminalDisposed) transport.resize(box.cols, box.rows)
      }, PTY_RESIZE_SETTLE_MS)
    }
  }

  const [opened, setOpened] = createSignal(false)
  onSettled(() => {
    const element = surface()
    if (!element) return
    // Teardown for what this setup attaches, run in reverse when the pane goes.
    const cleanups: (() => void)[] = []
    let gridOpen = false
    // The typeface is Appearance's Terminal font, read from the surface's computed style.
    const applyTypography = (typography: { fontFamily: string; fontSize: number }) => {
      const familyChanged = typography.fontFamily !== terminal.options.fontFamily
      const sizeChanged = typography.fontSize !== terminal.options.fontSize
      if (!familyChanged && !sizeChanged) return
      const setFont = () => {
        if (familyChanged) terminal.options.fontFamily = typography.fontFamily
        if (sizeChanged) terminal.options.fontSize = typography.fontSize
      }
      if (gridOpen) fitAndReportResize(setFont)
      else setFont()
    }
    // Set below once the stream waits on the font; the binding commits a pending load through it.
    let fontReady: (() => void) | undefined
    const fontBinding = createTerminalFontBinding(element.ownerDocument.fonts, (typography) => {
      applyTypography(typography)
      fontReady?.()
    })
    cleanups.push(() => fontBinding.dispose())
    // Agent TUIs theme themselves from the terminal: dark/light queries and switch notifications
    // (mode 2031), and the real background while the window is layered (color-scheme.ts).
    const hostColors = props.onHostColors
    const colorReports = hostColors
      ? undefined
      : installColorSchemeReports(terminal, (data) => terminal.input(data, false))
    cleanups.push(() => colorReports?.dispose())
    if (hostColors) {
      const hostAnswers = installHostAnswers(terminal)
      cleanups.push(() => hostAnswers.dispose())
    }
    cleanups.push(
      observeTerminalTheme(element, (theme, styles) => {
        terminal.options.theme = theme
        // Programs asking for the colours (OSC 11, light/dark) hear the theme xterm paints.
        colorReports?.update(theme)
        const foreground = hostColors && packedColor(theme.foreground)
        const background = hostColors && packedColor(theme.background)
        if (foreground !== undefined && background !== undefined) {
          hostColors?.({ foreground, background })
        }
        fontBinding.update(styles)
        const currentSearch = search()
        const searchAddon = lazySearch.current()
        if (searchAddon && currentSearch.open && currentSearch.query) {
          const selection = terminal.getSelectionPosition()
          const viewportLine = terminal.buffer.active.viewportY
          // The same words again keep the old theme's colours and step to the next match.
          searchAddon.clearDecorations()
          searchAddon.findNext(currentSearch.query, {
            caseSensitive: currentSearch.caseSensitive,
            decorations: searchDecorations(),
            incremental: true,
          })
          if (selection)
            terminal.select(
              selection.start.x,
              selection.start.y,
              (selection.end.y - selection.start.y) * terminal.cols +
                selection.end.x -
                selection.start.x
            )
          terminal.scrollToLine(viewportLine)
        }
      })
    )
    // Opened once it has the pane's colours and font: xterm measures its glyphs, laying out the
    // whole page, when it opens and again for every option that changes after.
    terminal.open(element)
    gridOpen = true
    // Hover focus (Settings > Input) hands the keys to this input when the pointer reaches the pane.
    terminal.textarea?.setAttribute('data-pane-focus-target', '')
    terminal.textarea?.setAttribute('aria-describedby', `${leaveHintId} ${readerHintId}`)
    // ADEA view opens on its command input; Shell view (and a program that draws its own input)
    // on the grid.
    // A dialog open over the pane (the first project's GitButler offer) keeps the keys: typing at it
    // must not run in the shell behind it.
    const { activeElement, body } = element.ownerDocument
    const dialog = activeElement?.closest('[role="dialog"], [role="alertdialog"]')
    // Nothing to focus until the person comes to the pane.
    const behindDialog = dialog != null && !dialog.contains(element)
    const typingElsewhere = props.attachedAgain && activeElement !== null && activeElement !== body
    if ((props.takesFocus?.() ?? true) && !typingElsewhere && !behindDialog) {
      if (view() === 'adea' && showCommandInput() && !inputBusy() && commandInputElement)
        commandInputElement.focus()
      else terminal.focus()
    }
    // The resize observer must actually observe the surface: without this the
    // fit/refit ladder never runs and props.resize can never fire (found by
    // the dev-view-terminal-pane Playwright lane, #538).
    observer.observe(element)
    const cellWatch = terminal.onRender(() => cellFit.check())
    cleanups.push(() => cellWatch.dispose())
    fitAndReportResize()
    // The display stream is the raw Core stream, so the renderer is the only
    // place a program's OSC reaches. OSC 52 is how agent TUIs copy (Antigravity, Claude Code and
    // Codex copy their own selection or a reply with it): a write reaches the clipboard, as in
    // Ghostty and iTerm, and a read (`?`) is never answered. A controlled machine's terminal never
    // gets here: its OSC 52 is blanked before the renderer (peer-terminal-filter).
    terminal.parser.registerOscHandler(52, (data) => {
      const text = osc52ClipboardText(data)
      if (text !== undefined)
        void copyThroughSeam(text).then((outcome) =>
          setClipboard(applyCopyOutcome(clipboard(), outcome))
        )
      return true
    })
    // OSC 7 and standard OSC 133 arrive in the display stream only when the
    // user's own shell emits them. They feed the cwd hint and the integration
    // detector — never command blocks.
    terminal.parser.registerOscHandler(7, (data) => {
      const parsed = parseOsc7Cwd(data)
      if (!parsed) return false
      setIntegration((state) => reduceIntegration(state, { type: 'stream-cwd' }))
      setCwd((current) =>
        current?.source === 'authenticated' ? current : { cwd: parsed.cwd, source: 'stream' }
      )
      return false
    })
    // Verified shell-wrapper events. The host strips any 6974 a program prints and
    // re-emits only events it verified, so this channel is the wrapper's own.
    terminal.parser.registerOscHandler(6974, onShellEvent)
    // The window title a program sets (Neovim's file, an agent's task) names what its pane shows.
    const titled = terminal.onTitleChange((title) => props.onWindowTitle?.(title || undefined))
    const bufferChange = terminal.buffer.onBufferChange((buffer) => {
      setAltScreen(buffer.type === 'alternate')
      setHover(undefined)
    })
    const scrolled = terminal.onScroll(() => setScrollVersion((version) => version + 1))
    let growFrame = 0
    const written = terminal.onWriteParsed(() => {
      readKeyModes()
      syncPasswordPrompt()
      if (growFrame || currentBlock()?.state !== 'running') return
      growFrame = requestAnimationFrame(() => {
        growFrame = 0
        blockTracker.refreshCurrent()
        setScrollVersion((version) => version + 1)
      })
    })
    const resized = terminal.onResize(() => {
      blockTracker.decorate(selectedBlock())
      setBlockVersion((version) => version + 1)
    })
    cleanups.push(() => {
      bufferChange.dispose()
      titled.dispose()
      scrolled.dispose()
      written.dispose()
      resized.dispose()
      if (growFrame) cancelAnimationFrame(growFrame)
      blockTracker.clear()
    })
    element.addEventListener('mousemove', onSurfaceMouseMove)
    // ADEA view: at the prompt the grid takes no typing. The command input above the toolbar is
    // the only input, so the grid never keeps focus there: a click in the output (xterm focuses
    // its textarea on mousedown) hands focus straight back to the input, in the same task, so the
    // grid never paints a focused cursor. A drag still selects text (xterm's selection does not
    // need focus) and the pane copies it from the input (`copy-selection`).
    // Focus the pane gives the grid itself (a command starting, a program taking the keys) is
    // checked once its state has settled, as before.
    let pointerDown = false
    const toCommandInput = () => {
      if (passwordPrompt() && passwordInputElement) {
        passwordInputElement.focus({ preventScroll: true })
        const row = terminal.buffer.active.cursorY
        terminal.refresh(row, row)
        return
      }
      if (!promptTakesInput() || !commandInputElement) return
      commandInputElement.focus({ preventScroll: true })
      // The grid painted its cursor for the moment it held focus: draw that row again unfocused.
      const row = terminal.buffer.active.cursorY
      terminal.refresh(row, row)
    }
    // The button can come up anywhere: a selection dragged out of the pane ends outside it.
    const pointerReleased = () => {
      if (!pointerDown) return
      pointerDown = false
      if (surface()?.ownerDocument.activeElement === terminal.textarea) toCommandInput()
    }
    element.addEventListener(
      'pointerdown',
      () => {
        pointerDown = true
      },
      { capture: true }
    )
    const releaseTarget = element.ownerDocument
    for (const type of ['pointerup', 'pointercancel'] as const) {
      releaseTarget.addEventListener(type, pointerReleased, { capture: true })
      cleanups.push(() =>
        releaseTarget.removeEventListener(type, pointerReleased, { capture: true })
      )
    }
    terminal.textarea?.addEventListener('focus', () => {
      if (pointerDown) toCommandInput()
      else queueMicrotask(toCommandInput)
    })
    // Moving onto the block's own actions keeps them open.
    element.addEventListener('mouseleave', (event) => {
      const next = event.relatedTarget
      if (next instanceof Element && next.closest('.dev-terminal-block-actions')) return
      setHover(undefined)
    })
    element.addEventListener('mouseup', () => {
      const current = hover()
      if (current && !terminal.hasSelection())
        selectBlock(selectedBlock() === current.id ? undefined : current.id)
    })
    terminal.parser.registerOscHandler(133, (data) => {
      const parsed = parseOsc133Marker(data)
      if (!parsed) return false
      setIntegration((state) => reduceIntegration(state, { type: 'stream-marker' }))
      return false
    })
    // URL detection rides the consented open seam; OSC 8 hyperlinks go through
    // the linkHandler above.
    terminal.loadAddon(new WebLinksAddon((_event, uri) => void openWithConsent(uri)))
    terminal.onSelectionChange(() => setHasSelection(terminal.hasSelection()))
    terminal.attachCustomKeyEventHandler((event) => {
      // The pane's own keys (search, copy) come first: off a Mac, Ctrl+Shift+F is both the
      // terminal's search and the Dev view's focus mode, and in a terminal it means search
      // (the Dev view's keyboard controller leaves pane keys to the pane). xterm asks again for
      // the key's keypress and keyup: those are swallowed, so one press copies once.
      const paneAction = routePaneKey(event, editor().mode)
      if (paneAction !== 'none') {
        if (event.type === 'keydown') runPaneKeyAction(paneAction, event)
        return false
      }
      // A Dev view chord (new terminal, split, close) is handled by the workspace as the key
      // bubbles; the terminal must not also encode it for the program.
      if (isDevChordInTerminal(event)) return false
      return !runGridKey(event)
    })
    // Captured before xterm's textarea: the pane owns the paste path.
    element.addEventListener('paste', onSurfacePaste, true)
    cleanups.push(() => element.removeEventListener('paste', onSurfacePaste, true))
    // Raw typing (and committed IME composition) rides the transport's bounded
    // input queue — generation-stamped, queued across a reconnect, and reported
    // through onInputOverflow instead of dropped. Pane shortcuts were already
    // claimed by the custom key handler above, so they never reach this seam;
    // xterm emits data only after a composition commits, which keeps IME input
    // whole. Without this subscription the surface was a local echo: xterm
    // rendered every key and the PTY never received a byte (#595).
    const typedInput = terminal.onData((data) => {
      noteTypedInput(data)
      if (data === '\x03') heldCommands.length = 0
      transport.write(ENCODER.encode(data))
    })
    cleanups.push(() => typedInput.dispose())
    // The replay is history written for the PTY's width: it starts once the font and the renderer
    // have settled the grid's cells, after a last fit (#348 Q36). Input and a resize queue until
    // then, and a pane that stays hidden attaches after the bound all the same.
    const fromSequence = props.fromSequence
    const attachGate = createAttachGate({
      waitFor: ['font', 'renderer'],
      maxWaitMs: ATTACH_SETTLE_MAX_MS,
      start: () => {
        if (terminalDisposed) return
        fitAndReportResize()
        transport.start(fromSequence)
      },
    })
    cleanups.push(() => attachGate.dispose())
    if (!fontBinding.pending()) attachGate.ready('font')
    else fontReady = () => attachGate.ready('font')
    // Input queues until the stream opens, so the command reaches the shell once it reads.
    const initialCommand = props.initialCommand
    if (initialCommand && transport.write(ENCODER.encode(`${initialCommand}\r`))) {
      // An agent picked for a new terminal shows its mark at once, as a launch from the menu does.
      const agent = detectCliAgent(initialCommand)
      setHintedAgent(agent)
      if (agent) markLaunch()
      props.onInitialCommandSent?.()
    }
    const unsubscribe = props.subscribeToObservations?.((observation) =>
      recordObservation(observation, transport.snapshot().nextOutputSeq)
    )
    if (unsubscribe) cleanups.push(unsubscribe)
    // WebGL is an enhancement over the DOM renderer that is already live: fetch
    // it only now that the terminal is open and fitted. A failed import, a
    // failed context or an unmount mid-download leaves DOM drawing. Either way
    // the renderer is settled, and the stream may start (see the gate above).
    void attachLazyWebgl({
      terminal,
      policy,
      load: () => import('@xterm/addon-webgl'),
      isDisposed: () => terminalDisposed,
      onPolicyChange: () => {
        setPolicyVersion((version) => version + 1)
        // The canvas took over from the DOM rows (or gave back): draw it all again (#346).
        repaint.request()
        if (import.meta.env.DEV) {
          logTerminalPaint('renderer', element.ownerDocument, policy.snapshot().active)
        }
      },
    }).finally(() => attachGate.ready('renderer'))
    // The window shows again: the compositor may hold an older frame of the surface.
    const onVisibility = () => {
      if (element.ownerDocument.visibilityState === 'visible') repaint.request()
    }
    element.ownerDocument.addEventListener('visibilitychange', onVisibility)
    cleanups.push(() => element.ownerDocument.removeEventListener('visibilitychange', onVisibility))
    if (import.meta.env.DEV) {
      logTerminalPaint('shown', element.ownerDocument, policy.snapshot().active)
    }
    setOpened(true)
    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup()
    }
  })
  // These follow their settings once the terminal is open; Solid 2 creates no effect inside the
  // settle callback above, so they live here and wait for it.
  createEffect(
    () => (opened() ? { current: appearance(), adea: view() === 'adea' } : undefined),
    (state) => {
      if (!state) return
      const { current, adea } = state
      if (terminal.options.lineHeight !== current.lineHeight)
        fitAndReportResize(() => {
          terminal.options.lineHeight = current.lineHeight
        })
      terminal.options.cursorStyle = current.cursorStyle
      terminal.options.cursorBlink = current.cursorBlink
      terminal.options.screenReaderMode = current.screenReader
      // ADEA view: the input above the toolbar holds the caret, so the grid draws none while the
      // terminal is not focused (a block cursor on the blank prompt line would be a second caret).
      terminal.options.cursorInactiveStyle = adea ? 'none' : 'outline'
    }
  )
  // A pane that opened before it could resize its terminal (its rights still loading) fitted the
  // grid without telling the PTY; once it may, the PTY hears the size the grid has.
  createEffect(
    () => opened() && props.resizeEnabled !== false,
    (enabled) => {
      if (enabled && !resizeReported) fitAndReportResize()
    }
  )
  createEffect(
    () => (opened() ? { grid: props.hostGrid } : undefined),
    (state) => {
      if (state) fitAndReportResize()
    }
  )
  createEffect(
    () => (opened() ? view() === 'adea' : undefined),
    (framesVisible) => {
      if (framesVisible !== undefined) blockTracker.setFramesVisible(framesVisible)
    }
  )
  // Clear any active password prompt once the running command finishes or the input hides.
  createEffect(
    () => opened() && showCommandInput() && inputBusy(),
    () => {
      syncPasswordPrompt()
    }
  )
  // When a password prompt appears while this terminal has focus, move focus to the masked input.
  createEffect(
    () => opened() && passwordPrompt() !== undefined,
    (active) => {
      if (!active) return
      queueMicrotask(() => {
        if (!passwordPrompt() || !passwordInputElement) return
        const document = surface()?.ownerDocument
        if (document?.activeElement === terminal.textarea) {
          passwordInputElement.focus({ preventScroll: true })
        }
      })
    }
  )
  // The wrapper's report arrives after the grid took focus (a pane opening, or attaching again to
  // a shell at its prompt): the command input takes it over, unless a drag left text selected.
  createEffect(
    () => opened() && promptTakesInput(),
    (takes) => {
      // The grid hands focus straight on at the prompt, so as a Tab stop it would trap Shift+Tab.
      if (terminal.textarea) terminal.textarea.tabIndex = takes ? -1 : 0
      if (!takes || terminal.hasSelection()) return
      const document = surface()?.ownerDocument
      if (document?.activeElement === terminal.textarea) commandInputElement?.focus()
    }
  )
  // The other way: the host names a harness running here after the pane opened on its input (a
  // pane attaching again mid-run learns it from the host's run): the grid takes the keys.
  createEffect(
    () => opened() && (runningAgent() !== undefined || tuiRuns()),
    (agentRuns) => {
      if (!agentRuns || !commandInputElement) return
      const active = surface()?.ownerDocument.activeElement
      // The input may already be gone, taking the focus to the body with it.
      const inputHadFocus =
        active === commandInputElement ||
        (active === surface()?.ownerDocument.body && !commandInputElement.isConnected)
      if (inputHadFocus) terminal.focus()
    }
  )
  createEffect(
    () => ({ notify: props.onShell, shell: gridShellName() }),
    ({ notify, shell }) => {
      notify?.(shell)
    }
  )

  const observer = new ResizeObserver(() => {
    if (surface()) scheduleFit()
  })
  onCleanup(() => {
    terminalDisposed = true
    if (fitFrame !== undefined) cancelAnimationFrame(fitFrame)
    if (ptyResizeTimer !== undefined) clearTimeout(ptyResizeTimer)
    if (hiddenFitTimer !== undefined) clearTimeout(hiddenFitTimer)
    observer.disconnect()
    repaint.dispose()
    transport.dispose()
    terminal.dispose()
  })

  function closeSearch(): void {
    setSearch((state) => searchClose(state))
    terminal.focus()
  }

  function onSearchInputKeyDown(event: KeyboardEvent): void {
    if (isImeComposing(event)) return
    if (event.key === 'Enter') {
      event.preventDefault()
      const direction = event.shiftKey ? 'previous' : 'next'
      const stepped = searchStep(search(), direction)
      setSearch(stepped)
      if (stepped.requested !== undefined) {
        runFind(stepped, stepped.requested)
        setSearch(searchConsumeStep(stepped))
      }
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      closeSearch()
    }
  }

  const searchPresent = createMemo(() => searchPresentation(search()))
  // The tracker is not reactive: each read names the block version, which every shell event bumps.
  const toolbarCwd = createMemo(() => {
    blockVersion()
    return blockTracker.latestCwd() ?? cwd()?.cwd
  })
  const toolbarBranch = createMemo(() => {
    blockVersion()
    // Until the shell reports one, the branch the workspace has checked out here.
    return blockTracker.latestBranch() ?? props.branch
  })
  const toolbarNodeVersion = createMemo(() => {
    blockVersion()
    return blockTracker.nodeVersion()
  })
  const toolbarContext = createMemo(() => {
    blockVersion()
    return blockTracker.context()
  })

  const agentToolbar = (placement: 'top' | 'bottom'): JSX.Element => (
    <AgentToolbar
      placement={placement}
      {...(toolbarAgent() ? { agent: toolbarAgent()! } : {})}
      shell={blockTracker.shell()?.shell ?? shellLabel()}
      {...(toolbarAgent() && props.agentStatus ? { status: props.agentStatus } : {})}
      {...(currentBlock()?.state === 'running' && currentBlock()?.startedAt !== undefined
        ? { startedAt: currentBlock()!.startedAt! }
        : {})}
      cwd={toolbarCwd()}
      branch={toolbarBranch()}
      nodeVersion={toolbarNodeVersion()}
      context={toolbarContext()}
      {...(currentBlock()?.state === 'running' && currentBlock()?.command
        ? { runningCommand: currentBlock()!.command! }
        : {})}
      onOpenLink={(url) => void openWithConsent(url)}
      {...((gridBlocks() && currentBlock()?.state === 'running') ||
      props.agentProgram ||
      // A shell that never reported the agent's start still runs it: Core names it in front, or
      // the prompt it was started at is still the last one.
      runningAgent() ||
      (gridBlocks() && launchStillRunning())
        ? { onEndAgent: endAgent }
        : {})}
      onCompose={sendToAgent}
      onInterrupt={interruptTerminal}
      onInsert={insertFromToolbar}
      {...(props.agentTools ? { tools: props.agentTools } : {})}
      launch={{
        ...(props.listHarnesses ? { listHarnesses: props.listHarnesses } : {}),
        ...(props.readEndedAgent ? { readEndedAgent: props.readEndedAgent } : {}),
        ...(showCommandInput() && !inputBusy() ? { onLaunchHarness: launchHarness } : {}),
        // Busy here (an agent or a command runs): a pick starts in a new terminal instead.
        ...(props.onNewAgentTerminal
          ? {
              onLaunchHarnessInNewTerminal: (harness: LaunchableHarness) =>
                props.onNewAgentTerminal?.(harness.command, harness.id),
            }
          : {}),
        ...(props.onNewTerminal ? { onNewTerminal: props.onNewTerminal } : {}),
        ...(props.installHarness ? { installHarness: props.installHarness } : {}),
      }}
    />
  )

  // "New terminal session" (Warp's card): shown above the input of a terminal that has run nothing
  // yet, in ADEA view, unless turned off on this device.
  const [sessionTipsDismissed, setSessionTipsDismissed] = createSignal(sessionTipsHidden())
  // A tab opened to start an agent (a command or a harness launch handed over as it opens) is not
  // a new terminal session: the card would flash in before the command line reaches the shell.
  const openedWithStartup = untrack(
    () => Boolean(props.initialCommand) || props.launchingHarness === true
  )
  const sessionTipsShown = () =>
    !openedWithStartup &&
    props.sessionTipsReady !== false &&
    !props.rememberedAgent &&
    !sessionTipsDismissed() &&
    view() === 'adea' &&
    showCommandInput() &&
    !inputBusy() &&
    !launching() &&
    !props.agentProgram &&
    currentBlock() === undefined &&
    inputDraft() === ''

  const leaveHintId = createUniqueId()
  const readerHintId = createUniqueId()
  const leaveKeys = shortcutText('dev.terminal-leave')

  // A ref cannot register a cleanup in Solid 2; the listener goes with the component.
  let stopInsertText: (() => void) | undefined
  onCleanup(() => stopInsertText?.())
  return (
    <section
      class="dev-terminal-pane"
      aria-label={
        props.worktreeLabel ? `Integrated terminal — ${props.worktreeLabel}` : 'Integrated terminal'
      }
      data-policy-version={policyVersion()}
      data-renderer={policy.snapshot().active}
      data-worktree-id={props.worktreeId}
      data-attach-from={props.fromSequence}
      data-insert-text=""
      ref={(element) => {
        stopInsertText = listenInsertText(element, insertFromWorkspace)
      }}
      onKeyDown={onSectionKeyDown}
      data-terminal-view={view()}
      data-launching={launching() ? '' : undefined}
      data-guest-starting={guestWaiting() ? '' : undefined}
      aria-busy={launching() || guestWaiting() ? 'true' : undefined}
      data-block-density={appearance().blockDensity}
      data-alt-screen={altScreen() ? 'true' : undefined}
      data-program-owns={programOwnsPane() ? 'true' : undefined}
      // Copy is the platform shortcut (no button): these expose its state to tests and tools.
      data-has-selection={hasSelection() ? 'true' : 'false'}
      data-copy-state={clipboardPresent().label}
      data-integration={integrationPresent().status}
      data-cwd-source={cwd()?.source}
      onDragOver={(event) => {
        if (event.dataTransfer?.types.includes(AGENT_PATH_DRAG_TYPE)) event.preventDefault()
      }}
      onDrop={(event) => {
        const text = event.dataTransfer?.getData(AGENT_PATH_DRAG_TYPE)
        if (!text) return
        event.preventDefault()
        insertFromWorkspace(text)
      }}
    >
      <div class="dev-terminal-surface-anchor">
        <div
          class={cn('dev-terminal-surface', { 'dev-terminal-surface--host-grid': props.hostGrid })}
          data-terminal-surface=""
          ref={setSurface}
        />
        {/* No top bar: the connection state is for assistive technology, drawn only when it is a problem. */}
        <span
          class={cn('dev-terminal-pane-status', {
            'dev-terminal-sr': connectionError() === null && connection() === 'open',
          })}
          data-state={ended() ? 'ended' : connection()}
          data-error={ended() ? undefined : connectionError()?.code}
        >
          {ended() ? (
            'This terminal has ended.'
          ) : connectionError() ? (
            connectionError()!.message
          ) : CONNECTION_LABELS[connection()] ? (
            <Spinner size="inline" label={CONNECTION_LABELS[connection()]!} />
          ) : (
            ''
          )}
        </span>
        <Show when={stickyBlock()}>
          {(block) => (
            <StickyBlockHeader block={block()} onJump={() => selectBlock(block().id, true)} />
          )}
        </Show>
        <Show when={actionsBlock()}>
          {(block) => (
            <BlockActions
              onLeave={(next) => {
                if (!(next instanceof Element && surface()?.contains(next))) setHover(undefined)
              }}
              block={block()}
              top={blockTopPx(block()) + (stickyBlock()?.id === block().id ? 28 : 0)}
              onCopyCommand={() => void copyBlockPart(block().id, 'command')}
              onCopyOutput={() => void copyBlockPart(block().id, 'output')}
              onShare={() => void copyBlockPart(block().id, 'markdown')}
              onReinput={() => {
                setInputDraft(block().command ?? '')
                commandInputElement?.focus()
              }}
            />
          )}
        </Show>
        <Show when={search().open}>
          <div class="dev-terminal-search" role="search" aria-label="Search terminal">
            <Input
              ref={(element) => (searchInputElement = element)}
              type="text"
              size="sm"
              class="flex-1"
              placeholder="Search terminal"
              aria-label="Search terminal"
              value={search().query}
              onKeyDown={onSearchInputKeyDown}
              onInput={(event) => setSearch(searchSetQuery(search(), event.currentTarget.value))}
            />
            <ActionButton
              type="button"
              variant="outline"
              size="icon-sm"
              tooltip="Previous match"
              aria-label="Previous match"
              disabled={!searchPresent().steppable}
              onClick={() => {
                const stepped = searchStep(search(), 'previous')
                setSearch(stepped)
                if (stepped.requested !== undefined) {
                  runFind(stepped, stepped.requested)
                  setSearch(searchConsumeStep(stepped))
                }
              }}
            >
              <ArrowUp aria-hidden="true" />
            </ActionButton>
            <ActionButton
              type="button"
              variant="outline"
              size="icon-sm"
              tooltip="Next match"
              aria-label="Next match"
              disabled={!searchPresent().steppable}
              onClick={() => {
                const stepped = searchStep(search(), 'next')
                setSearch(stepped)
                if (stepped.requested !== undefined) {
                  runFind(stepped, stepped.requested)
                  setSearch(searchConsumeStep(stepped))
                }
              }}
            >
              <ArrowDown aria-hidden="true" />
            </ActionButton>
            <ActionButton
              type="button"
              variant="outline"
              size="icon-sm"
              tooltip="Close search"
              aria-label="Close search"
              onClick={closeSearch}
            >
              <X aria-hidden="true" />
            </ActionButton>
            <span class="dev-terminal-search-count" aria-live="polite">
              <Show when={searchPresent().searching} fallback={searchPresent().count}>
                <Spinner size="inline" label="Searching" />
              </Show>
            </span>
            <Toggle
              size="sm"
              title="Match case"
              aria-label="Match case (Aa)"
              pressed={search().caseSensitive}
              onChange={() => setSearch(searchToggleCaseSensitive(search()))}
            >
              Aa
            </Toggle>
          </div>
        </Show>
        <AlertDialog
          open={surfacePaste() !== undefined}
          onOpenChange={(open) => {
            if (!open && surfacePaste() !== undefined) rejectSurfacePaste()
          }}
        >
          <AlertDialogContent
            // confirm/rejectSurfacePaste hand focus back to the terminal themselves.
            onCloseAutoFocus={(event) => event.preventDefault()}
          >
            <AlertDialogHeader>
              <AlertDialogTitle>Confirm paste</AlertDialogTitle>
              <AlertDialogDescription>
                {(() => {
                  const text = surfacePaste()
                  return text !== undefined ? pasteConfirmationDescription(text) : ''
                })()}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel as={Button} type="button" variant="outline">
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction as={Button} type="button" onClick={confirmSurfacePaste}>
                Paste
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
      {/* ADEA view: the chips row above the command input (folder and branch by default). */}
      <Show when={view() === 'adea' && agentToolbarSide(toolbarPreferences(), 'top').length > 0}>
        {agentToolbar('top')}
      </Show>
      {/* A new session's helpers: the agents to start and the shortcuts, until a command runs. */}
      <Show when={sessionTipsShown()}>
        <TerminalSessionTips
          {...(props.listHarnesses ? { listHarnesses: props.listHarnesses } : {})}
          onLaunchHarness={launchHarness}
          onDismiss={() => setSessionTipsDismissed(true)}
        />
      </Show>
      <Show when={showCommandInput()}>
        <div class="dev-terminal-command-bottom">
          <CommandInput
            ref={(element) => (commandInputElement = element)}
            draft={inputDraft()}
            onDraft={(draft) => {
              setInputDraft(draft)
              setInputHistoryIndex(null)
            }}
            history={history()}
            onSend={sendInputDraft}
            onHistory={stepInputHistory}
            onInterrupt={interruptTerminal}
            describedBy={leaveHintId}
            {...(props.completePath ? { completePath: props.completePath } : {})}
            powershell={gridShellName() === 'pwsh'}
            {...(passwordPrompt()
              ? {
                  password: {
                    prompt: passwordPrompt()!.prompt,
                    value: passwordDraft(),
                    onInput: setPasswordDraft,
                    onSubmit: submitPasswordDraft,
                    onInterrupt: interruptPasswordPrompt,
                    ref: (element: HTMLInputElement) => {
                      passwordInputElement = element
                    },
                  },
                }
              : inputBusy()
                ? { busy: { placeholder: busyPlaceholder(), onFocus: () => terminal.focus() } }
                : {})}
          />
        </div>
      </Show>
      {/* ADEA view: the toolbar under every terminal, with the agent's logo while one runs
          and the terminal icon (its launch menu) otherwise. Shell view is a plain terminal. */}
      <Show when={view() === 'adea'}>{agentToolbar('bottom')}</Show>
      <Show when={shellPresent().showChooser}>
        <div class="dev-terminal-shell-chooser" role="group" aria-label={shellPresent().heading}>
          <Heading as="h2" size="subsection">
            {shellPresent().heading}
          </Heading>
          <Text variant="caption" tone="muted">
            {shellPresent().detail}
          </Text>
          <ul>
            {(props.shellProfiles ?? []).map((profile) => (
              <li>
                <Button
                  type="button"
                  variant={shellSelection().selectedProfileId === profile.id ? 'subtle' : 'outline'}
                  class="w-full justify-between"
                  onClick={() => pickShellProfile(profile.id)}
                  aria-pressed={
                    shellSelection().selectedProfileId === profile.id ? 'true' : 'false'
                  }
                >
                  <span class="min-w-0 truncate">{profile.label}</span>
                  <span class="min-w-0 truncate">
                    <Text variant="code" tone="muted">
                      {profile.argv.join(' ')}
                    </Text>
                  </span>
                </Button>
                <Show when={profileIntegrationNote(profile)}>
                  {(note) => <p class="dev-terminal-hint">{note()}</p>}
                </Show>
              </li>
            ))}
          </ul>
        </div>
      </Show>
      <span class="dev-terminal-sr" aria-live="polite">
        {ended()
          ? 'This terminal has ended.'
          : connectionError()?.message || announcement() || clipboardPresent().hint}
      </span>
      <span hidden id={leaveHintId}>
        {leaveKeys ? `Press ${leaveKeys} to leave the terminal.` : ''}
      </span>
      <span hidden id={readerHintId}>
        {appearance().screenReader
          ? ''
          : 'To have its output read, turn on Screen reader in Settings, Appearance, Terminal.'}
      </span>
      <Show when={guestWaiting()}>
        <div class="dev-terminal-guest-starting" data-terminal-guest-starting="">
          <SandboxWait detail="Starting shell" />
        </div>
      </Show>
    </section>
  )
}
