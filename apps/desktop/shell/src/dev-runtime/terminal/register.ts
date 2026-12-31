// Terminal runtime registration: wires the Core-backed terminal domain
// (core-terminals.ts) onto the Dev Runtime command/channel registry. Everything
// here runs behind the channel gate (envelope, capability set, replay and
// expiry checks have passed before a handler runs); this module re-checks the
// resource/generation/scope bindings it owns and fails closed. Herdr Core owns
// the processes and their screens; the authority over who may see or type
// stays here.
import { randomUUID } from 'node:crypto'
import { accessSync, constants, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type {
  DevCommand,
  DevError,
  DevOperation,
  Scope,
  ShellProfile,
  TerminalRecord,
  TerminalSearchMatch,
  TerminalState,
} from '../../../../../../packages/types/src/dev-runtime'
import { devOperationDecoders } from '../../../../../../packages/types/src/dev-runtime'
import type { CoreHost } from '../../herdr-core'
import type { CarriedSessions } from '../carried-sessions'
import type { ChannelAuthority, ChannelIdentity } from '../channel/authority'
import type { ChannelGateway, StreamProvider } from '../channel/server'
import type { VaultSecret } from '../vault'
import {
  createTerminalBackend,
  mapCoreError,
  type AdeaTerminal,
  type TerminalBackend,
  type TerminalStatusNotice,
  type TerminalViewer,
} from './core-terminals'
import { GUEST_HARNESS_ENV_KEYS } from '../harness/launch-options'
import { endProcessTree, ownsTerminal, processTree } from '../harness/process-tree'
import { createInputAuthority, fencedWrite, type InputFence } from './input-authority'
import { prepareCredentialLaunch } from './launch-credential'
import {
  createHarnessShellWatcher,
  harnessCommandLine,
  harnessProgram,
  sandboxHarnessLine,
  typedGuestHarnessLine,
  typedHarnessLine,
  agentMessageInput,
  typedText,
  type HarnessShellWatcher,
} from './harness-in-shell'
import { TERMINAL_LIMITS } from './limits'
import {
  createShellEventFilter,
  createShellIntegration,
  encodeShellState,
  encodeWindowTitle,
  encodeVerifiedEvent,
  FOREGROUND_STATE_KEY,
  RUNNING_COMMAND_KEY,
  initialShellState,
  integratedShell,
  isAbsoluteCwd,
  isShellStateEvent,
  posixIntegratedShell,
  rememberShellState,
  shellRunsCommand,
  type GuestBashWrapper,
  type PromptMode,
  type ShellIntegration,
  type VerifiedShellEvent,
} from './shell-integration'
import { completePath, nodePathCompletionDeps } from './path-completion'
import { readGitBranch } from './git-head'
import { foregroundProgramLabel } from './foreground-program-label'
import {
  detectShells,
  nodeShellDetectionDeps,
  shellArgv,
  shellKindOf,
  type ShellDetectionDeps,
} from './shells'
import { devError } from '../dev-error'

export type RegisterTerminalRuntimeInput = {
  /** The app log: input ownership changes and foreground reports, for a device run to read. */
  log?: (line: string) => void
  assertSessionInputAvailable?: (runtimeSessionId: string) => void
  resolveSessionGeneration?: (runtimeSessionId: string) => number | undefined
  /** Stops the agent in a terminal its own way (HarnessRuntimeRegistration's words). */
  interruptAgent?: (terminalId: string, generation: number) => Promise<boolean> | undefined
  /**
   * Told when a session's terminal receives a submitted line of text (scanSubmittedText): a
   * person's line or a prompt the Chat UI typed in. Typing never submitted, and Enter alone or
   * after arrow keys (a TUI menu), do not count. The composition decides what the line was by the
   * terminal: only a line to an agent running there is a prompt (archive-policy.ts).
   */
  onSessionInput?: (runtimeSessionId: string, terminalId: string) => void
  authority: ChannelAuthority
  gateway: ChannelGateway
  /** The app's Herdr Core host: the only terminal execution backend. */
  core: CoreHost
  /** The local device lane's scope; the shell IS the runtime node here. */
  scope: Scope
  /** Sessions carried between scopes at sign-in (`carry-over.ts`): their terminals follow. */
  carried?: readonly CarriedSessions[]
  /** Owner-only runtime root (credential launch pipes live beneath it). */
  runtimeRoot: string
  /**
   * Worktree root resolution. #397 owns the worktree service; until its
   * registry is bound, create fails closed rather than guessing a cwd.
   */
  resolveWorktreeRoot: (worktreeId: string) => string | null
  /**
   * Re-proves the worktree's folder authority (project-roots.ts) before anything spawns in it:
   * throws the typed refusal for a root whose access was removed or whose folder was replaced.
   * A terminal opens in a project folder only under the same check a harness start runs.
   */
  assertWorktreeRoot?: (worktreeId: string) => void
  /**
   * Sandbox sessions (adea#329): a terminal of one runs the provider's pane launch on a host PTY
   * (`sbx exec -it <name> bash ...`, with ADEA's wrapper when `wrapper` is given), never a host
   * shell. `launch` is told the session's terminals that are still running.
   */
  sandbox?: Readonly<{
    isSandboxSession(runtimeSessionId: string): boolean
    /**
     * Whether the session's sandbox has the harness of `family` (its agent kit, or a guest install
     * ADEA fetches): false when it was made without it. Absent or undefined when unknown.
     */
    hasHarness?(runtimeSessionId: string, family: string | undefined): Promise<boolean | undefined>
    launch(
      runtimeSessionId: string,
      terminalId: string,
      liveTerminalIds: readonly string[],
      wrapper?: GuestBashWrapper
    ): Promise<
      Readonly<{
        argv: readonly string[]
        env: Readonly<Record<string, string>>
        /** Whether the guest shell runs ADEA's wrapper. */
        wrapped?: boolean
        /** The pane's folder in the guest. */
        cwd?: string
      }>
    >
    /** Writes a harness line that cannot be typed as a script in the guest; answers its path. */
    writeLaunchScript?(runtimeSessionId: string, terminalId: string, line: string): Promise<string>
  }>
  /** An approved root on an SSH machine, proven on the machine: where a remote terminal may run. */
  resolveMachineRoot?: (
    rootId: string,
    path: string
  ) => Promise<{ machine: string; cwd: string; runtimeSessionId: string }>
  /**
   * Where a known harness is installed on a machine, found by Adea on the machine. Throws a typed
   * refusal when it is not installed. A caller never supplies the program to run.
   */
  resolveMachineHarness?: (machine: string, family: string) => Promise<string>
  /** The machine an approved root is on, without reaching it. */
  machineOfRoot?: (rootId: string) => string | undefined
  /**
   * The typed refusal for a failure on a machine: while it is not connected, the line Settings,
   * Your machines shows for it, instead of Core's reason or an untyped error (adea#341).
   */
  machineRefusal?: (error: unknown, machine: string) => Promise<DevError>
  /**
   * Runs the read-only steps before a terminal starts on a machine while it answers: one that is
   * or goes offline meanwhile waits for it to come back and runs them again (adea#341).
   */
  whileMachineReachable?: <T>(machine: string, step: () => Promise<T>) => Promise<T>
  /**
   * Whether a session id is the location session of an approved machine root. Such a session has no
   * project-session generation: the root's existence is its authority, and the terminal's own
   * generation fences stale writers.
   */
  isLocationSession?: (runtimeSessionId: string) => boolean
  now?: () => number
  /** Test seam: where shells are looked for. Production reads the account record and /etc/shells. */
  shellDetection?: ShellDetectionDeps
  /**
   * The authenticated shell wrapper. Production installs it under runtimeRoot; null runs every
   * shell without it (blocks and exit codes then stay unavailable, as for any other shell).
   */
  shellIntegration?: ShellIntegration | null
  /**
   * Whether a harness launched into a terminal runs inside the login shell (typed at its first
   * prompt, so quitting it leaves that shell) rather than as the terminal's program. Defaults to
   * true; a host with no wrapped login shell, and a workspace-credential launch, run it as the
   * program regardless.
   */
  harnessInShell?: boolean
  /** Test seam for the harness-in-shell watcher's ready timeout. */
  harnessShellReadyTimeoutMs?: number
  /** Test seam for the normative 15s read-stream heartbeat scheduler. */
  scheduleHeartbeat?: (tick: () => void, intervalMs: number) => () => void
}

export type TerminalRuntimeRegistration = {
  readonly commands: readonly DevOperation[]
  /**
   * #400 residue: guarded prompt delivery into a runtime session's PTY.
   * Acquires the terminal's input authority as the `prompt_delivery` source
   * (the TerminalInputAuthority single-writer contract), writes the prompt
   * through the fenced chunk writer, and releases. An in-flight user writer
   * loses ownership atomically and its later chunks are rejected.
   */
  deliverPrompt(input: { runtimeSessionId: string; prompt: string }): Promise<
    | {
        ok: true
        terminalId: string
        terminalGeneration: number
        chunks: number
        bytes: number
      }
    | { ok: false; code: DevError['code']; message: string }
  >
  /** Types a message into the agent TUI of a session's terminal and submits it (#395). */
  deliverTyped(input: {
    runtimeSessionId: string
    terminalId: string
    terminalGeneration: number
    text: string
  }): Promise<{ ok: true; bytes: number } | { ok: false; code: DevError['code']; message: string }>
  /** Writes text to a terminal exactly as given, no paste and no Enter (`adea-dev terminal send`). */
  sendText(input: {
    terminalId: string
    text: string
  }): Promise<{ ok: true; bytes: number } | { ok: false; code: DevError['code']; message: string }>
  /** Detaches every stream; terminals and their processes live on in Core. */
  dispose(): void
  /**
   * #400 residue: harness-in-terminal spawn. Runs a HOST-RESOLVED harness
   * executable (never renderer-supplied argv) in a new terminal bound to the
   * runtime session, registers it like any terminal, and binds the caller to
   * the terminal id/generation. With a wrapped login shell the terminal's
   * program is that shell and the harness is typed at its first prompt, so
   * quitting the harness leaves the shell (harness-in-shell.ts); otherwise the
   * harness is the program. Either way its exit is OBSERVED (Core's exit, or
   * the wrapper's verified end of the harness command) through
   * `onTerminalExited`, never assumed.
   */
  spawnHarnessTerminal(request: {
    runtimeSessionId: string
    worktreeId: string
    /** The host-resolved harness executable identity (absolute argv[0]). */
    shell: string
    /** The harness's discovery family (`claude-code`): names its command inside a sandbox. */
    family?: string
    /** Flags the host built from a validated model and reasoning level; never renderer argv. */
    args?: readonly string[]
    /** Non-secret environment the host built for the harness (its config isolation, A37). */
    env?: Readonly<Record<string, string>>
    /** Variables the harness must not see: credentials other than the account it was given. */
    unsetEnv?: readonly string[]
    cols?: number
    rows?: number
    /** A workspace harness account (ADR 0012), delivered only to this one child. */
    launchCredential?: Readonly<{ envKey: string; secret: VaultSecret }>
  }): Promise<
    | { ok: true; terminalId: string; terminalGeneration: number }
    | { ok: false; code: DevError['code']; message: string }
  >
  /**
   * Watches again for the end of a harness an earlier app process typed into a wrapped shell: only
   * the host that typed it was watching, and the shell outlives the harness, so Core reports no
   * exit. One that already quit is reported through `onTerminalExited` too, with no exit status.
   * Does nothing for a terminal whose program is the harness itself. Settles once it is watching.
   */
  rewatchHarness(terminalId: string, generation: number): Promise<void>
  /**
   * #400 residue: subscribes to Core-OBSERVED terminal terminations (the notice
   * carries the observed exit code, or null when the process ended by signal —
   * a signal is never treated as an exit status). Returns the unsubscribe.
   */
  onTerminalExited(
    cb: (notice: { terminalId: string; generation: number; exitCode: number | null }) => void
  ): () => void
  /**
   * Subscribes to what programs report about themselves over OSC 7501 (a
   * reported state only; nothing is inferred from output). Returns the unsubscribe.
   */
  onTerminalStatus(cb: (notice: TerminalStatusNotice) => void): () => void
  /** What a terminal's program last reported, for a subscriber that started after the report. */
  terminalStatus(terminalId: string): TerminalStatusNotice | undefined
  /**
   * Whether this terminal generation still has its process. `false` only when Core is reachable and
   * says the terminal is gone or finished; `undefined` while Core cannot be asked, so a caller never
   * takes a pause in Core for an exit.
   */
  terminalAlive(terminalId: string, generation: number | undefined): boolean | undefined
  /** Whether the harness started in this terminal generation has it now, not the shell around it. */
  harnessInFront(terminalId: string, generation: number): boolean
  /**
   * #424 read-only live census: one entry per terminal bound to this scope
   * whose process is still running. A Core failure THROWS rather than
   * resolving empty: a census that cannot observe cannot prove absence.
   */
  census(): Promise<readonly TerminalCensusEntry[]>
  observeSessionProcesses: TerminalBackend['observeSessionProcesses']
  /** Every terminal of this scope Core holds right now, live or finished, with its binding. */
  terminals(): readonly TerminalCensusEntry[]
  /**
   * Ends terminals for good (Remove project): their streams close with `reason`, each program ends
   * through Core's kill (hangup, then terminate, then kill) with restart switched off, and each
   * terminal is removed from Core, so a kept shell never comes back in the folder. Settles once
   * every one was tried; one that cannot be ended never stops the others.
   */
  endTerminals(terminalIds: readonly string[], reason: string): Promise<void>
  /**
   * Stops the agent in one terminal (adea#446): ends the terminal as `endTerminals` does, and with
   * it every process the agent started, also one in a session of its own that Core's hangup does
   * not reach. Answers whether all of it was seen to end. Only the terminal at `generation` is
   * touched: a later process in it is not this agent's.
   */
  stopHarnessTerminal(terminalId: string, generation: number, reason: string): Promise<boolean>
  /**
   * How many terminals Core keeps running for another workspace or account on this device. They
   * stay up across a workspace switch; Resources shows the count so they are not invisible.
   */
  otherScopeTerminals(): number
  /**
   * Ends every Adea terminal Core holds for another account or workspace and removes it from
   * Core. A workspace switch keeps them; signing out, another sign-in, or an ended account ends
   * them so their shells cannot outlive the scope that could reach them. Answers how many ended.
   */
  endOtherScopeTerminals(reason: string): Promise<number>
  /** The program PIDs of every live Adea terminal on this device, whatever its scope. */
  livePids(): readonly number[]
  /**
   * A viewer for a paired machine's request (adea#315, dev-runtime/peer/): this machine's own
   * terminal, attached the way a read stream attaches (Core repaints the screen first, and the
   * shell wrapper's private sequences are filtered out exactly as for a local pane). Writes take
   * the terminal's input authority as a `terminal_user`, like a local write stream, and re-take it
   * when a later writer took it in between.
   */
  openPeerViewer(request: {
    terminalId: string
    generation: number
    onData: (bytes: Uint8Array) => void
    onClose: (reason: 'exited' | 'lost') => void
  }): Promise<PeerTerminalViewer>
  /**
   * Whether a paired machine may see or use this terminal (round-2 N2): only a terminal of a Dev
   * session, never a shell on an SSH folder or one with no session here.
   */
  peerMaySee(terminalId: string): boolean
  /** Whether a runtime session id names a Dev session (not an SSH folder's location session). */
  isDevSession(runtimeSessionId: string): boolean
  /**
   * How many viewers on paired machines have one of the session's terminals open (adea#394): a
   * session someone watches elsewhere never goes to sleep under them.
   */
  peerViewers(runtimeSessionId: string): number
}

/** A paired machine's view of one terminal here. */
export type PeerTerminalViewer = Readonly<{
  write(bytes: Uint8Array): Promise<void>
  detach(): void
}>

/** One census entry: a live terminal, cited by terminal id (the #424 provenance unit). */
type TerminalCensusEntry = {
  terminalId: string
  runtimeSessionId: string
  worktreeId: string
  generation: number
  state: TerminalState
}

function isDevError(value: unknown): value is DevError {
  return typeof value === 'object' && value !== null && 'code' in value && 'retryable' in value
}

function coreFailure(error: unknown): DevError {
  const mapped = mapCoreError(error)
  return devError(
    mapped.code as DevError['code'],
    mapped.message,
    mapped.code === 'timeout' || mapped.code === 'unavailable'
  )
}

/** The machine a Core terminal runs on (`machine/t7`), or undefined for one on this computer. */
function machineOfAddress(address: string): string | undefined {
  const slash = address.indexOf('/')
  return slash > 0 ? address.slice(0, slash) : undefined
}

/** Fixed DevError for a worktree root that no longer exists on disk. */
function missingFolder(cwd: string): DevError {
  return devError('not_found', `Project folder is missing: ${cwd}`)
}

/**
 * Whether a terminal's working directory is a folder that exists. Core spawns with a chdir, so a
 * deleted root (a stale worktree record) fails as "cannot start <shell>", which names the wrong
 * thing; checking first lets the refusal name the folder instead.
 */
function folderExists(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** Every attach starts from Core's first paint; the stream cursor counts chunks from there. */
/** How long a sandbox pane's guest shell may take to draw its first prompt for a harness line. */
const SANDBOX_HARNESS_READY_TIMEOUT_MS = 60_000
const FIRST_PAINT_SEQUENCE = '0'
type OutputCredit = { renderer: number; source: number; next?: OutputCredit }

/** Credits the input represented by fully parsed output, not the size after filtering. */
export function createOutputCredit() {
  let first: OutputCredit | undefined
  let last: OutputCredit | undefined
  return {
    append(renderer: number, source: number) {
      const segment = { renderer, source }
      if (last) last.next = segment
      else first = segment
      last = segment
    },
    acknowledge(renderer: number) {
      let source = 0
      while (renderer > 0 && first) {
        const taken = Math.min(renderer, first.renderer)
        renderer -= taken
        first.renderer -= taken
        if (first.renderer > 0) break
        source += first.source
        first = first.next
      }
      if (!first) last = undefined
      return source
    },
  }
}
/** Scrollback lines Core replays above the screen on attach: the pane's own scrollback (xterm's 1000). */
const REPLAY_HISTORY_LINES = 1000
/** The credit a viewer holds before it returns any: Core's initial window (checked against the pinned core: 262,144 bytes). */
export const CORE_INITIAL_WINDOW_BYTES = 256 * 1024
/**
 * Most output a read stream keeps in flight to the renderer. The renderer returns credit as it takes
 * output, so a background webview whose timers are throttled acknowledges late and the terminal slows
 * down rather than stops.
 */
export const READ_WINDOW_BYTES = 1024 * 1024

/**
 * Reads one input chunk for a submitted line of text: Enter (CR or LF) after printable input that
 * was not cleared (Ctrl-C, Ctrl-U). Escape sequences (arrow keys, focus reports, the bracketed
 * paste markers) are not text, so arrowing through a menu and pressing Enter submits nothing; the
 * text inside a bracketed paste is. `pending` carries typed text across chunks of one writer.
 */
export function scanSubmittedText(
  bytes: Uint8Array,
  pending: boolean
): Readonly<{ pending: boolean; submitted: boolean }> {
  let submitted = false
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index]!
    if (byte === 0x1b) {
      const next = bytes[index + 1]
      if (next === 0x5b) {
        // CSI: parameters and intermediates up to one final byte in @..~.
        index += 2
        while (index < bytes.length && (bytes[index]! < 0x40 || bytes[index]! > 0x7e)) index += 1
      } else if (next === 0x5d) {
        // OSC: up to BEL or ST (ESC \).
        index += 2
        while (
          index < bytes.length &&
          bytes[index] !== 0x07 &&
          !(bytes[index] === 0x1b && bytes[index + 1] === 0x5c)
        )
          index += 1
        if (bytes[index] === 0x1b) index += 1
      } else if (next === 0x4f) {
        // SS3 (application cursor keys): one more byte.
        index += 2
      } else {
        index += 1
      }
    } else if (byte === 0x0d || byte === 0x0a) {
      if (pending) submitted = true
      pending = false
    } else if (byte === 0x03 || byte === 0x15) {
      pending = false
    } else if (byte >= 0x20 && byte !== 0x7f) {
      pending = true
    }
  }
  return { pending, submitted }
}

/** Programs that pass their terminal on to a shell of their own while they stay in front. */
const SHELL_CARRIERS = new Set(['sudo', 'su', 'doas', 'nix', 'login', 'tmux', 'screen', 'ssh'])

/** Whether a program, by its path or name, reads commands rather than a message. */
function isShellProgram(program: string): boolean {
  const name = (program.split(/[\\/]/).at(-1) ?? '').replace(/\.exe$/i, '')
  return (
    shellKindOf(program) !== 'other' || /^-?[a-z]{0,2}sh$/.test(name) || SHELL_CARRIERS.has(name)
  )
}

/**
 * A sandbox pane's wrapped guest shell, read from the host PTY's argv (`sbx exec -it ... -w
 * <guest folder> ... bash --init-file ...`): its folder in the guest. Undefined for any other
 * terminal.
 */
function sandboxPaneShell(argv: readonly string[]): Readonly<{ cwd: string }> | undefined {
  const program = argv.find((word) => /(^|[\\/])sbx(\.exe)?$/.test(word))
  if (!program || !argv.includes('--init-file')) return undefined
  const at = argv.indexOf('-w')
  const cwd = at >= 0 ? argv[at + 1] : undefined
  return cwd?.startsWith('/') ? { cwd } : undefined
}

/** An id cut to its first 8 characters: enough to follow one terminal through the app log. */
function short(id: string | undefined): string {
  return id === undefined ? '-' : id.slice(0, 8)
}

/**
 * Reports a terminal emulator sends on its own, never typed by a person: focus in/out
 * (`ESC [ I`, `ESC [ O`), cursor position and status replies (`ESC [ … R`, `ESC [ … n`), device
 * attributes (`ESC [ ? … c`, `ESC [ > … c`), mode and window reports (`ESC [ … $ y`, `ESC [ … t`),
 * and OSC or DCS answers (colour queries, XTGETTCAP). A chunk made only of these is a pane
 * answering its program; anything else (a key, a paste, a mouse click) is the person.
 */
const ESC = String.fromCharCode(0x1b)
const BEL = String.fromCharCode(0x07)
const TERMINAL_REPLY = new RegExp(
  `^(?:${ESC}\\[[IO]|${ESC}\\[[?>=]?[\\d;]*(?:R|n|c|\\$y|t)|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}P[^${ESC}]*${ESC}\\\\)+$`
)

export function isTerminalReply(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) return true
  return TERMINAL_REPLY.test(new TextDecoder().decode(bytes))
}

/** How long Core may take to report the program a command put in front of its shell. */
const FOREGROUND_SETTLE_MS = 1_000

export function registerTerminalRuntime(
  input: RegisterTerminalRuntimeInput
): TerminalRuntimeRegistration {
  const now = input.now ?? Date.now
  const log = (line: string): void => {
    try {
      input.log?.(line)
    } catch {
      // A log that fails never costs the person their terminal.
    }
  }
  const scheduleHeartbeat =
    input.scheduleHeartbeat ??
    ((tick: () => void, intervalMs: number) => {
      const timer = setInterval(tick, intervalMs)
      return () => clearInterval(timer)
    })
  const backend: TerminalBackend = createTerminalBackend({
    core: input.core,
    scope: input.scope,
    ...(input.carried ? { carried: input.carried } : {}),
  })
  const shellDetection = input.shellDetection ?? nodeShellDetectionDeps()
  /** The platform the terminals' shells run on: Windows shells take other arguments and paths. */
  const shellPlatform = shellDetection.platform ?? process.platform
  /** The cwd each terminal's shell last reported through the verified wrapper. */
  const terminalCwds = new Map<string, string>()
  /** Each terminal's last verified shell state events (S, P, G, N), replayed to a new viewer. */
  const terminalShellState = new Map<string, Map<string, string>>()
  const terminalForegrounds = new Map<string, string>()
  /** When each terminal's running command was reported. */
  const commandStarts = new Map<string, number>()
  /** Keeps a terminal's verified state events (and the command running now) for later viewers. */
  function rememberTerminalShellEvent(terminalId: string, event: VerifiedShellEvent): void {
    if (!isShellStateEvent(event.kind)) return
    const latest = terminalShellState.get(terminalId) ?? new Map<string, string>()
    rememberShellState(latest, event)
    terminalShellState.set(terminalId, latest)
    if (event.kind === 'C') commandStarts.set(terminalId, now())
  }
  /**
   * A command that ended while no pane read the terminal (a reload, another session in front) told
   * its end to nobody, so the next pane was sent it as still running and kept its command input
   * out of the way for good. Core still sees which process is in front: the shell itself means the
   * command is over. Core needs a moment to notice a command that just started, and a sandbox
   * pane's process in front is always `sbx`, so those are left as they are.
   */
  function endUnseenCommand(entry: AdeaTerminal, known: Map<string, string>): void {
    const { terminalId, core: record } = entry
    if (!known.has(RUNNING_COMMAND_KEY)) return
    if (record.pid == null || record.foreground?.pid !== record.pid) return
    if (now() - (commandStarts.get(terminalId) ?? 0) < FOREGROUND_SETTLE_MS) return
    if (sandboxPaneShell(record.argv)) return
    for (const state of readSessions.values())
      if (state.terminalId === terminalId && state.viewer) return
    rememberShellState(known, { kind: 'A', payload: '' })
  }
  /**
   * The state a new viewer is sent first. A wrapped shell reports its shell and prompt mode once,
   * when it starts, and that report lives only in this host's memory: after an app restart (or a
   * shell Core restarted while no viewer was attached) the pane never learned the shell was
   * wrapped and lost its command input for good. A terminal the wrapper launched is seeded from
   * Core's record instead: its shell, its folder now, and the prompt mode it was launched in.
   */
  function shellStateFor(entry: AdeaTerminal): Map<string, string> | undefined {
    const known = terminalShellState.get(entry.terminalId)
    if (known && known.size > 0) {
      endUnseenCommand(entry, known)
      return known
    }
    if (integration()?.launched?.(entry.terminalId) !== true) return known
    const program = entry.core.argv[0]
    if (!program) return known
    // A sandbox pane's shell runs in the guest: its folder is the guest's, never a host path.
    const guest = sandboxPaneShell(entry.core.argv)
    const cwd = guest?.cwd ?? (entry.core.foreground?.cwd || entry.core.cwd)
    const foreground = foregroundProgramLabel(entry.core)
    const seeded = initialShellState({
      shell: guest ? 'bash' : shellKindOf(program),
      promptMode: integration()?.promptMode?.(entry.terminalId) ?? 'adea',
      cwd,
      branch: guest ? undefined : (readGitBranch(cwd) ?? ''),
      command: foreground,
      foreground,
      promptReady: foreground === undefined,
    })
    terminalShellState.set(entry.terminalId, seeded)
    return seeded
  }
  let shellIntegration: ShellIntegration | null | undefined = input.shellIntegration
  /** Installed on first use; a failed install leaves shells running without the wrapper. */
  function integration(): ShellIntegration | null {
    if (shellIntegration !== undefined) return shellIntegration
    try {
      shellIntegration = createShellIntegration(input.runtimeRoot, { platform: shellPlatform })
    } catch {
      shellIntegration = null
    }
    return shellIntegration
  }
  const writeGrantGenerations = new Map<string, { generation: number; expiresAt: number }>()
  const inputAuthorities = new Map<string, ReturnType<typeof createInputAuthority>>()
  type ReadSession = {
    terminalId: string
    grantId: string
    session: Parameters<StreamProvider>[0]
    generation: number
    nextSequence: bigint
    viewer?: TerminalViewer
    stopHeartbeat?: () => void
    /** Renderer bytes awaiting parsing, mapped to the Core bytes they represent. */
    outputCredit: ReturnType<typeof createOutputCredit>
    /** Credit earned before a viewer is attached, handed over with the next credit call. */
    creditOwed: number
  }
  const readSessions = new Map<string, ReadSession>()
  const writeSessions = new Map<
    string,
    {
      terminalId: string
      generation: number
      session: Parameters<StreamProvider>[0]
      fence?: InputFence
    }
  >()

  function inputAuthorityFor(terminalId: string) {
    let authority = inputAuthorities.get(terminalId)
    if (!authority) {
      authority = createInputAuthority(terminalId)
      inputAuthorities.set(terminalId, authority)
    }
    return authority
  }

  function stopReadSession(
    state: ReadSession,
    options: {
      close?: { code: Parameters<ReadSession['session']['close']>[0]; reason: string }
      error?: DevError
    } = {}
  ): void {
    if (readSessions.get(state.grantId) !== state) return
    readSessions.delete(state.grantId)
    state.stopHeartbeat?.()
    state.stopHeartbeat = undefined
    state.viewer?.detach()
    if (options.error) {
      try {
        state.session.send({ type: 'error', error: options.error })
      } catch {
        /* the stream may already be gone */
      }
    }
    if (options.close) {
      try {
        state.session.close(options.close.code, options.close.reason)
      } catch {
        /* the stream may already be gone */
      }
    }
  }

  function closeWriteSessions(terminalId: string, reason: string, error?: DevError): void {
    for (const [grantId, state] of writeSessions) {
      if (state.terminalId !== terminalId) continue
      try {
        if (error) state.session.send({ type: 'error', error })
        state.session.close('stale_generation', reason)
      } catch {
        /* the stream may already be gone */
      }
      writeSessions.delete(grantId)
      if (state.fence) inputAuthorities.get(terminalId)?.releaseFence(state.fence)
    }
  }

  // A kept terminal that got a fresh shell is a new generation: the old
  // generation's streams end and its late events are dropped.
  backend.onGenerationChange((terminalId, generation) => {
    for (const state of readSessions.values()) {
      if (state.terminalId !== terminalId || state.generation === generation) continue
      stopReadSession(state, {
        close: { code: 'stale_generation', reason: 'terminal generation changed' },
        error: devError('stale_generation', 'terminal generation changed'),
      })
    }
    closeWriteSessions(
      terminalId,
      'terminal generation changed',
      devError('stale_generation', 'terminal generation changed')
    )
    inputAuthorities.delete(terminalId)
    // The fresh shell is at its start: the old one's command, folder and program are gone.
    const shell = terminalShellState.get(terminalId)?.get('S')
    terminalShellState.delete(terminalId)
    terminalCwds.delete(terminalId)
    terminalForegrounds.delete(terminalId)
    commandStarts.delete(terminalId)
    const entry = backend.get(terminalId)
    if (shell === undefined || !entry) return
    const guest = sandboxPaneShell(entry.core.argv)
    const cwd = guest?.cwd ?? entry.core.cwd
    const seeded = initialShellState({
      shell: '',
      promptMode: 'adea',
      cwd,
      branch: guest ? undefined : (readGitBranch(cwd) ?? ''),
    })
    terminalShellState.set(terminalId, seeded.set('S', shell))
  })

  // The process in front of a terminal's shell (lazygit behind an `lg` alias, the editor `git
  // commit` opens): Core sees it, the shell's command line cannot. Its name goes to each pane
  // showing the terminal as a verified F event, and into the state a pane attaching later is sent.
  backend.onForeground((notice) => {
    if (terminalForegrounds.get(notice.terminalId) === notice.program) return
    // What a pane's header and its session's tab go by when no harness names the session.
    log(
      `dev terminal: foreground terminal=${short(notice.terminalId)} session=${short(backend.get(notice.terminalId)?.runtimeSessionId)} program=${notice.program ?? '(shell)'}`
    )
    if (notice.program) terminalForegrounds.set(notice.terminalId, notice.program)
    else terminalForegrounds.delete(notice.terminalId)
    const known = terminalShellState.get(notice.terminalId)
    if (known) {
      if (notice.program) known.set(FOREGROUND_STATE_KEY, notice.program)
      else known.delete(FOREGROUND_STATE_KEY)
    }
    const bytes = encodeVerifiedEvent({ kind: 'F', payload: notice.program ?? '' })
    for (const state of readSessions.values()) {
      if (state.terminalId !== notice.terminalId || state.generation !== notice.generation) continue
      const sequence = state.nextSequence.toString()
      state.nextSequence += 1n
      // Host bytes: the renderer's acknowledgement of them returns no credit to Core.
      state.outputCredit.append(bytes.byteLength, 0)
      try {
        state.session.send({ type: 'data', sequence, bytes })
      } catch {
        stopReadSession(state)
      }
    }
  })

  const exitObservers = new Set<
    (notice: { terminalId: string; generation: number; exitCode: number | null }) => void
  >()
  function notifyExit(notice: {
    terminalId: string
    generation: number
    exitCode: number | null
  }): void {
    for (const observer of exitObservers) {
      try {
        observer(notice)
      } catch {
        /* an observer's failure never breaks the terminal runtime */
      }
    }
  }
  /**
   * The harnesses running inside a terminal's shell, by terminal id: a host viewer that types the
   * harness at the first prompt and observes its exit (harness-in-shell.ts).
   */
  const harnessWatchers = new Map<string, { watcher: HarnessShellWatcher; detach: () => void }>()
  /** Where a harness line too long to type is written for the shell to source (typedHarnessLine). */
  function harnessLaunchScript(terminalId: string): string {
    return join(input.runtimeRoot, 'harness-launch', `${terminalId}.sh`)
  }

  function stopHarnessWatcher(terminalId: string): void {
    // The script removes itself when sourced; one never sourced goes with its watcher.
    rmSync(harnessLaunchScript(terminalId), { force: true })
    const watching = harnessWatchers.get(terminalId)
    if (!watching) return
    harnessWatchers.delete(terminalId)
    watching.watcher.dispose()
    watching.detach()
  }
  /**
   * One-shot host viewers for newly created wrapped sandbox terminals: records the guest shell's
   * first prompt (A) if it arrives before any pane attaches (e.g. splitting a pane in an already
   * running sandbox), then detaches immediately.
   */
  const sandboxPromptWatchers = new Map<string, () => void>()
  function stopSandboxPromptWatcher(terminalId: string): void {
    const stop = sandboxPromptWatchers.get(terminalId)
    if (!stop) return
    sandboxPromptWatchers.delete(terminalId)
    stop()
  }
  function watchSandboxPrompt(terminalId: string, key: string, cwd: string): void {
    stopSandboxPromptWatcher(terminalId)
    let active = true
    let detach: () => void = () => undefined
    const timer = setTimeout(() => stopSandboxPromptWatcher(terminalId), 60_000)
    const stop = () => {
      if (!active) return
      active = false
      clearTimeout(timer)
      detach()
    }
    sandboxPromptWatchers.set(terminalId, stop)
    const filter = createShellEventFilter(
      key,
      (event) => {
        if (!active) return
        if (event.kind === 'P' && isAbsoluteCwd(event.payload))
          terminalCwds.set(terminalId, event.payload)
        rememberTerminalShellEvent(terminalId, event)
        if (event.kind === 'A' || event.kind === 'C') stopSandboxPromptWatcher(terminalId)
      },
      cwd
    )
    void backend
      .attach(terminalId, {
        onData: (bytes) => {
          if (active) filter.filter(bytes)
        },
        onClose: () => stopSandboxPromptWatcher(terminalId),
      })
      .then((viewer) => {
        if (active && sandboxPromptWatchers.get(terminalId) === stop) detach = () => viewer.detach()
        else viewer.detach()
      })
      .catch(() => stopSandboxPromptWatcher(terminalId))
  }
  /**
   * Lets go of everything this host keeps for a terminal that is over: its streams close with
   * `reason`, its harness watcher stops, and its input authority, folder, shell state and wrapper
   * key are dropped. A finished terminal never runs again (a kept shell's replacement is a new
   * generation, not an exit), so none of it is needed after.
   */
  function releaseTerminal(terminalId: string, reason: string): void {
    for (const state of readSessions.values()) {
      if (state.terminalId === terminalId)
        stopReadSession(state, { close: { code: 'normal', reason } })
    }
    closeWriteSessions(terminalId, reason)
    // A shell that ended with its harness still in it ends the harness with it.
    stopHarnessWatcher(terminalId)
    stopSandboxPromptWatcher(terminalId)
    inputAuthorities.delete(terminalId)
    terminalCwds.delete(terminalId)
    terminalShellState.delete(terminalId)
    commandStarts.delete(terminalId)
    terminalForegrounds.delete(terminalId)
    try {
      integration()?.forget(terminalId)
    } catch {
      /* a key file that cannot be removed is pruned at the next start */
    }
  }
  backend.onExit((notice) => {
    releaseTerminal(notice.terminalId, 'terminal exited')
    notifyExit(notice)
  })

  const statusObservers = new Set<(notice: TerminalStatusNotice) => void>()
  backend.onStatus((notice) => {
    for (const observer of statusObservers) {
      try {
        observer(notice)
      } catch {
        /* an observer's failure never breaks the terminal runtime */
      }
    }
  })

  function requireEntry(command: DevCommand): AdeaTerminal {
    const resource = command.resource
    if (!resource)
      throw devError('identity_mismatch', 'operation requires a terminal resource binding')
    const entry = backend.get(resource.id)
    if (!entry) throw devError('not_found', 'terminal is not registered on this runtime node')
    if (resource.kind !== 'terminal')
      throw devError('identity_mismatch', 'resource kind must be terminal')
    if (resource.generation !== entry.generation) {
      throw devError('stale_generation', 'resource generation does not match the terminal record')
    }
    if (
      entry.scope.accountId !== command.scope.accountId ||
      entry.scope.workspaceId !== command.scope.workspaceId ||
      entry.scope.runtimeNodeId !== command.scope.runtimeNodeId
    ) {
      throw devError('identity_mismatch', 'terminal belongs to another scope')
    }
    return entry
  }

  function stateOf(entry: AdeaTerminal): TerminalState {
    if (entry.core.state === 'finished') return 'exited'
    return entry.core.reason === 'spawn_pending' ? 'creating' : 'running'
  }

  function lastSequence(terminalId: string): string {
    let latest = 0n
    for (const state of readSessions.values())
      if (state.terminalId === terminalId && state.nextSequence > latest)
        latest = state.nextSequence
    return latest.toString()
  }

  /** Values one synchronous projection of several terminals needs only once, not per record. */
  type RecordProjection = Readonly<{
    sidecarId: string
    health: TerminalRecord['health']
    lastSequences: ReadonlyMap<string, bigint>
  }>

  function projectionFor(entries: readonly AdeaTerminal[]): RecordProjection {
    const wanted = new Set(entries.map((entry) => entry.terminalId))
    const lastSequences = new Map<string, bigint>()
    for (const state of readSessions.values()) {
      if (!wanted.has(state.terminalId)) continue
      const latest = lastSequences.get(state.terminalId)
      if (latest === undefined || state.nextSequence > latest)
        lastSequences.set(state.terminalId, state.nextSequence)
    }
    const state = input.core.state()
    return {
      sidecarId: state.status === 'ready' ? state.coreId : '',
      health: backend.health(),
      lastSequences,
    }
  }

  /** The running core's id: which Core instance holds the process. */
  function coreId(): string {
    const state = input.core.state()
    return state.status === 'ready' ? state.coreId : ''
  }

  const LOCATION_SESSION_GENERATION = 1
  const isLocation = (runtimeSessionId: string) =>
    input.isLocationSession?.(runtimeSessionId) === true
  function assertInputAvailable(runtimeSessionId: string): void {
    if (!isLocation(runtimeSessionId)) input.assertSessionInputAvailable?.(runtimeSessionId)
  }
  function sessionGenerationOf(runtimeSessionId: string): number | undefined {
    return isLocation(runtimeSessionId)
      ? LOCATION_SESSION_GENERATION
      : input.resolveSessionGeneration?.(runtimeSessionId)
  }

  function recordFor(entry: AdeaTerminal, projection?: RecordProjection): TerminalRecord {
    // A terminal Core has not reported a status for has none in the mirror either; skip the
    // lookup that would scan every Core terminal just to find that out.
    const reported =
      entry.core.reported && entry.core.status ? backend.status(entry.terminalId) : undefined
    return {
      id: entry.terminalId,
      scope: entry.scope,
      runtimeSessionId: entry.runtimeSessionId,
      worktreeId: entry.worktreeId,
      sidecarId: projection?.sidecarId ?? coreId(),
      processRecordId: entry.processRecordId,
      state: stateOf(entry),
      health: projection?.health ?? backend.health(),
      lastSeq: projection
        ? (projection.lastSequences.get(entry.terminalId) ?? 0n).toString()
        : lastSequence(entry.terminalId),
      generation: entry.generation,
      ...(entry.shellProfileId !== undefined ? { shellProfileId: entry.shellProfileId } : {}),
      ...(reported
        ? {
            agentStatus: {
              state: reported.state,
              ...(reported.kind !== undefined ? { kind: reported.kind } : {}),
              ...(reported.message !== undefined
                ? { message: reported.message.slice(0, 200) }
                : {}),
              ...(reported.app !== undefined ? { app: reported.app.slice(0, 64) } : {}),
            },
          }
        : {}),
    }
  }

  function currentRecord(command: DevCommand): TerminalRecord {
    const entry = backend.get(command.resource!.id) ?? requireEntry(command)
    return recordFor(entry)
  }

  function builtinShellProfiles(): ShellProfile[] {
    const envAllowlist = ['HOME', 'PATH', 'SHELL', 'TERM', 'TMPDIR', 'USER', 'LANG']
    const wrapper = integration() !== null
    return detectShells(shellDetection).map((shell) => ({
      id: shell.id,
      scope: input.scope,
      label: shell.label,
      argv: shellArgv(shell, shellPlatform),
      envAllowlistKeys: envAllowlist,
      builtin: true,
      version: 1,
      ...(shell.login ? { login: true } : {}),
      integration: wrapper && integratedShell(shell.kind),
    }))
  }

  /** A failure as a typed refusal; on a machine, the offline line while it is not connected. */
  async function failureOn(error: unknown, machine: string | undefined): Promise<DevError> {
    if (machine !== undefined && input.machineRefusal) {
      try {
        return await input.machineRefusal(error, machine)
      } catch {
        // Reading the machine's state failed: the failure is reported as it is.
      }
    }
    return isDevError(error) ? error : coreFailure(error)
  }
  const machineOfTerminal = (terminalId: string): string | undefined => {
    const entry = backend.get(terminalId)
    return entry ? machineOfAddress(entry.core.address) : undefined
  }

  async function createRemoteTerminal(
    operation: 'dev.machine.terminalCreate' | 'dev.machine.harnessLaunch',
    command: DevCommand,
    body: Record<string, unknown>,
    harness?: { family: string }
  ): Promise<unknown> {
    if (command.resource !== undefined)
      throw devError('identity_mismatch', `${operation} carries no resource binding`)
    if (
      command.scope.accountId !== input.scope.accountId ||
      command.scope.workspaceId !== input.scope.workspaceId ||
      command.scope.runtimeNodeId !== input.scope.runtimeNodeId
    )
      throw devError('workspace_unavailable', 'terminal creation is bound to this runtime node')
    if (!input.resolveMachineRoot)
      throw devError('capability_unavailable', 'machines are not available on this host')
    if (harness && !input.resolveMachineHarness)
      throw devError('capability_unavailable', 'machine harnesses are not available on this host')
    const terminalId = randomUUID()
    const resolveMachineRoot = input.resolveMachineRoot
    try {
      // The directory is proven on the machine under the approved root; Core never sees a path that was not.
      const prepare = async () => {
        const target = await resolveMachineRoot(body.rootId as string, (body.path as string) ?? '')
        const program = harness
          ? await input.resolveMachineHarness!(target.machine, harness.family)
          : undefined
        return { target, program }
      }
      // A machine that stopped answering (or that reads offline) is waited for, not timed out on.
      const machine = input.machineOfRoot?.(body.rootId as string)
      const { target, program } =
        machine !== undefined && input.whileMachineReachable
          ? await input.whileMachineReachable(machine, prepare)
          : await prepare()
      const created = await backend.create({
        terminalId,
        binding: {
          runtimeSessionId: target.runtimeSessionId,
          worktreeId: body.rootId as string,
          processRecordId: randomUUID(),
        },
        cwd: target.cwd,
        argv: program ? [program] : [],
        cols: body.cols as number,
        rows: body.rows as number,
        // A harness that ends ends; a shell is replaced so the directory stays usable.
        keep: program === undefined,
        machine: target.machine,
      })
      inputAuthorityFor(terminalId)
      return recordFor(backend.get(terminalId) ?? created)
    } catch (error) {
      throw await failureOn(error, input.machineOfRoot?.(body.rootId as string))
    }
  }

  const handlers: Partial<
    Record<DevOperation, (command: DevCommand, identity?: ChannelIdentity) => Promise<unknown>>
  > = {
    'dev.terminal.shellProfiles': async () => ({
      items: builtinShellProfiles(),
      observedAt: new Date(now()).toISOString(),
    }),

    'dev.machine.terminalCreate': async (command) => {
      const body = devOperationDecoders['dev.machine.terminalCreate'].request(command.body)
      return createRemoteTerminal('dev.machine.terminalCreate', command, body)
    },

    // A harness started in a remote terminal under an approved root. The program is the one Adea
    // found on that machine for a known family; no provider key is sent there, so the harness uses
    // the machine's own login. Its state comes from what it reports (OSC 7501), as for any terminal.
    'dev.machine.harnessLaunch': async (command) => {
      const body = devOperationDecoders['dev.machine.harnessLaunch'].request(command.body)
      return createRemoteTerminal('dev.machine.harnessLaunch', command, body, {
        family: body.family as string,
      })
    },

    'dev.terminal.create': async (command) => {
      const body = devOperationDecoders['dev.terminal.create'].request(command.body)
      if (command.resource !== undefined) {
        throw devError('identity_mismatch', 'dev.terminal.create carries no resource binding')
      }
      if (
        command.scope.accountId !== input.scope.accountId ||
        command.scope.workspaceId !== input.scope.workspaceId ||
        command.scope.runtimeNodeId !== input.scope.runtimeNodeId
      ) {
        throw devError(
          'workspace_unavailable',
          'terminal creation is bound to the local runtime node'
        )
      }
      const worktreeId = body.worktreeId as string
      const cwd = input.resolveWorktreeRoot(worktreeId)
      if (cwd === null) {
        throw devError('not_found', 'worktree root is not authorized on this runtime node')
      }
      input.assertWorktreeRoot?.(worktreeId)
      if (!folderExists(cwd)) throw missingFolder(cwd)
      const runtimeSessionId = body.runtimeSessionId as string
      if (input.sandbox?.isSandboxSession(runtimeSessionId))
        return createSandboxTerminal(runtimeSessionId, worktreeId, cwd, body)
      const shells = detectShells(shellDetection)
      // An explicit profile id is honoured or refused; it never silently falls
      // back to another shell. Without one the account's login shell runs, and
      // without a readable login shell Core runs the machine's own.
      const requestedProfileId = body.shellProfileId as string | undefined
      const shell =
        requestedProfileId === undefined
          ? shells.find((candidate) => candidate.login)
          : shells.find((candidate) => candidate.id === requestedProfileId)
      if (requestedProfileId !== undefined && !shell)
        throw devError('not_found', 'shell profile is not available on this host')
      const promptMode: PromptMode = body.promptMode === 'shell' ? 'shell' : 'adea'
      const terminalId = randomUUID()
      const wrapper = shell ? integration() : null
      const launch =
        shell && wrapper
          ? wrapper.launch({
              terminalId,
              shellPath: shell.path,
              kind: shell.kind,
              promptMode,
              env: process.env,
            })
          : null
      try {
        const created = await backend.create({
          terminalId,
          binding: {
            runtimeSessionId: body.runtimeSessionId as string,
            worktreeId,
            processRecordId: randomUUID(),
            ...(shell ? { shellProfileId: shell.id } : {}),
          },
          cwd,
          argv: launch ? launch.argv : shell ? shellArgv(shell, shellPlatform) : [],
          ...(launch ? { env: launch.env } : {}),
          cols: body.cols as number,
          rows: body.rows as number,
          keep: true,
        })
        inputAuthorityFor(terminalId)
        // The wrapped shell reports its state at its first prompt, usually before a pane attaches
        // to read it: seed what is known now, so the first pane shows folder, branch and blocks.
        if (launch && shell && !terminalShellState.has(terminalId))
          terminalShellState.set(
            terminalId,
            initialShellState({ shell: shell.kind, promptMode, cwd, branch: readGitBranch(cwd) })
          )
        return recordFor(backend.get(terminalId) ?? created)
      } catch (error) {
        throw coreFailure(error)
      }
    },

    'dev.terminal.list': async (command) => {
      const body = devOperationDecoders['dev.terminal.list'].request(command.body)
      const matching = backend.list().filter((entry) => {
        if (
          typeof body.runtimeSessionId === 'string' &&
          entry.runtimeSessionId !== body.runtimeSessionId
        )
          return false
        if (typeof body.worktreeId === 'string' && entry.worktreeId !== body.worktreeId)
          return false
        if (typeof body.state === 'string' && stateOf(entry) !== body.state) return false
        return true
      })
      const projection = matching.length > 0 ? projectionFor(matching) : undefined
      const items = matching.map((entry) => recordFor(entry, projection))
      return { items, observedAt: new Date(now()).toISOString() }
    },

    'dev.terminal.attach': async (command, identity) => {
      const entry = requireEntry(command)
      const body = devOperationDecoders['dev.terminal.attach'].request(command.body)
      if (body.terminalId !== command.resource!.id) {
        throw devError('identity_mismatch', 'body terminalId does not match the resource binding')
      }
      return input.authority.mintStreamGrant({
        identity: identity!,
        protocol: 'terminal-bytes-v1',
        scope: command.scope,
        resource: { kind: 'terminal', id: body.terminalId as string, generation: entry.generation },
        direction: 'read',
        fromSequence: (body.fromSequence as string | undefined) ?? FIRST_PAINT_SEQUENCE,
      })
    },

    'dev.terminal.input': async (command, identity) => {
      const entry = requireEntry(command)
      const body = devOperationDecoders['dev.terminal.input'].request(command.body)
      if (body.terminalId !== command.resource!.id) {
        throw devError('identity_mismatch', 'body terminalId does not match the resource binding')
      }
      assertInputAvailable(entry.runtimeSessionId)
      const sessionGeneration = sessionGenerationOf(entry.runtimeSessionId)
      if (input.resolveSessionGeneration && sessionGeneration === undefined)
        throw devError('invalid_state', 'terminal input requires a current canonical session')
      for (const [id, binding] of writeGrantGenerations)
        if (binding.expiresAt <= now()) writeGrantGenerations.delete(id)
      if (writeGrantGenerations.size >= 1024)
        throw devError('limit_exceeded', 'pending session-bound terminal input grant limit reached')
      const grant = input.authority.mintStreamGrant({
        identity: identity!,
        protocol: 'terminal-bytes-v1',
        scope: command.scope,
        resource: { kind: 'terminal', id: body.terminalId as string, generation: entry.generation },
        direction: 'write',
        fromSequence: (body.fromSequence as string | undefined) ?? FIRST_PAINT_SEQUENCE,
      })
      if (sessionGeneration !== undefined)
        writeGrantGenerations.set(grant.grantId, {
          generation: sessionGeneration,
          expiresAt: Date.parse(grant.expiresAt),
        })
      return grant
    },

    'dev.terminal.detach': async (command) => currentRecord(command),
    'dev.terminal.resize': async (command) => {
      const body = devOperationDecoders['dev.terminal.resize'].request(command.body)
      const entry = requireEntry(command)
      backend.resize(body.terminalId as string, body.cols as number, body.rows as number)
      return recordFor(entry)
    },
    // Core has no per-signal delivery: an interrupt presses the program's stop
    // key, unless its agent is stopped another way; terminate and kill both end the program with Core's escalation
    // (hangup, then terminate, then kill).
    'dev.terminal.signal': async (command) => {
      const body = devOperationDecoders['dev.terminal.signal'].request(command.body)
      const entry = requireEntry(command)
      if (body.signal === 'interrupt') {
        const stopped = await input.interruptAgent?.(entry.terminalId, entry.generation)
        if (stopped === false) throw devError('unavailable', 'the agent did not answer the stop')
        if (stopped) return currentRecord(command)
      }
      try {
        if (body.signal === 'interrupt') await backend.interrupt(body.terminalId as string)
        else await backend.kill(body.terminalId as string)
      } catch (error) {
        throw await failureOn(error, machineOfTerminal(body.terminalId as string))
      }
      return currentRecord(command)
    },
    // Ends the terminal for good, as closing its pane or tab means: restart off, the program and
    // everything below it ended, and the terminal removed from Core, so neither a kept shell nor a
    // finished record is left behind. The reply is the terminal as it ended.
    'dev.terminal.terminate': async (command) => {
      const body = devOperationDecoders['dev.terminal.terminate'].request(command.body)
      const entry = requireEntry(command)
      if (body.terminalId !== entry.terminalId) {
        throw devError('identity_mismatch', 'body terminalId does not match the resource binding')
      }
      if (typeof body.confirmationId !== 'string' || body.confirmationId.length < 6) {
        throw devError('invalid_state', 'terminate requires an explicit confirmation id')
      }
      try {
        await backend.end(entry.terminalId, entry.generation)
      } catch (error) {
        throw await failureOn(error, machineOfTerminal(body.terminalId as string))
      }
      releaseTerminal(entry.terminalId, 'terminal terminated')
      return recordFor({ ...entry, core: { ...entry.core, state: 'finished' } })
    },
    // Searches the screen and the scrollback Core retains for the terminal.
    // Files and folders that complete the word being typed, from the shell's verified cwd.
    'dev.terminal.pathComplete': async (command) => {
      const entry = requireEntry(command)
      const body = devOperationDecoders['dev.terminal.pathComplete'].request(command.body)
      if (body.terminalId !== command.resource!.id) {
        throw devError('identity_mismatch', 'body terminalId does not match the resource binding')
      }
      // A terminal on an added machine lists nothing here: its files are not on this computer.
      const remote = entry.core.address.includes('/')
      // A shell that has not reported since the app restarted is in the folder Core sees it in.
      const cwd =
        terminalCwds.get(entry.terminalId) ?? (entry.core.foreground?.cwd || entry.core.cwd)
      const items = remote
        ? []
        : completePath(
            {
              cwd,
              prefix: body.prefix as string,
              limit: (body.limit as number | undefined) ?? 50,
            },
            nodePathCompletionDeps(shellPlatform)
          )
      return { items, observedAt: new Date(now()).toISOString() }
    },

    'dev.terminal.search': async (command) => {
      const entry = requireEntry(command)
      const body = devOperationDecoders['dev.terminal.search'].request(command.body)
      if (body.terminalId !== command.resource!.id) {
        throw devError('identity_mismatch', 'body terminalId does not match the resource binding')
      }
      let text: string
      try {
        text = await backend.read(body.terminalId as string, 10_000)
      } catch (error) {
        throw await failureOn(error, machineOfTerminal(body.terminalId as string))
      }
      const query = (body.query as string).toLowerCase()
      const limit = (body.limit as number | undefined) ?? 100
      const matches: TerminalSearchMatch[] = []
      let offset = 0
      for (const line of text.split('\n')) {
        if (matches.length >= limit) break
        if (query.length > 0 && line.toLowerCase().includes(query))
          matches.push({
            terminalId: body.terminalId as string,
            generation: entry.generation,
            sequence: FIRST_PAINT_SEQUENCE,
            byteOffset: String(offset),
            preview: line.slice(0, 200),
          })
        offset += Buffer.byteLength(line) + 1
      }
      return { items: matches, observedAt: new Date(now()).toISOString() }
    },
  }

  // ── terminal-bytes-v1 stream provider ────────────────────────────────────

  /** Returns credit to Core for output the renderer has taken (or the filter dropped). */
  function returnCredit(state: ReadSession, bytes: number): void {
    if (bytes <= 0) return
    state.creditOwed += bytes
    if (!state.viewer) return
    const owed = state.creditOwed
    state.creditOwed = 0
    state.viewer.credit(owed)
  }

  function acknowledged(state: ReadSession, availableCreditBytes: number): void {
    returnCredit(state, state.outputCredit.acknowledge(availableCreditBytes))
  }

  function startReadHeartbeat(state: ReadSession): void {
    state.stopHeartbeat = scheduleHeartbeat(() => {
      if (readSessions.get(state.grantId) !== state) return
      const entry = backend.get(state.terminalId)
      if (!entry || entry.generation !== state.generation) {
        stopReadSession(state, {
          close: { code: 'stale_generation', reason: 'terminal generation changed' },
          error: devError('stale_generation', 'terminal generation changed'),
        })
        return
      }
      try {
        state.session.send({
          type: 'heartbeat',
          observedAt: new Date(now()).toISOString(),
          throughSequence: (state.nextSequence === 0n ? 0n : state.nextSequence - 1n).toString(),
        })
      } catch {
        // The terminal still runs: 'expired' lets the renderer attach again, where 'normal' would
        // tell it the terminal ended and leave its pane reading "closed".
        stopReadSession(state, {
          close: { code: 'expired', reason: 'terminal read stream is no longer writable' },
        })
      }
    }, TERMINAL_LIMITS.heartbeatIntervalMs)
  }

  function openReadStream(session: Parameters<StreamProvider>[0]): void {
    const grant = session.grant
    const terminalId = grant.resource.id
    const entry = backend.get(terminalId)
    if (!entry || entry.generation !== grant.resource.generation) {
      const error = entry
        ? devError('stale_generation', 'read grant generation is stale')
        : devError('not_found', 'terminal is not registered on this runtime node')
      session.send({ type: 'error', error })
      session.close(entry ? 'stale_generation' : 'incompatible', error.message)
      return
    }
    // Core can only repaint the current screen, never replay from a cursor: a
    // renderer resuming mid-stream is told to restart from the first paint.
    if (grant.fromSequence !== FIRST_PAINT_SEQUENCE) {
      session.send({
        type: 'resync',
        reason: 'checkpoint_required',
        checkpointSequence: FIRST_PAINT_SEQUENCE,
      })
      session.close('backpressure', 'terminal output restarts from the current screen')
      return
    }
    const state: ReadSession = {
      terminalId,
      grantId: grant.grantId,
      session,
      generation: grant.resource.generation,
      nextSequence: 0n,
      outputCredit: createOutputCredit(),
      creditOwed: 0,
    }
    readSessions.set(grant.grantId, state)
    // Wrapper events become the renderer's 6974 sequences here, and nothing a
    // program prints can pass as one (shell-integration.ts).
    const wrapper = integration()
    const shellEvents = createShellEventFilter(
      wrapper ? wrapper.keyFor(terminalId) : null,
      (event) => {
        if (event.kind === 'P' && isAbsoluteCwd(event.payload))
          terminalCwds.set(terminalId, event.payload)
        rememberTerminalShellEvent(terminalId, event)
      },
      // The terminal starts in its worktree's root, so the Files tree can follow `cd`.
      entry.core.cwd
    )
    // Core repaints the scrollback and the screen on attach, not the shell's state: that goes
    // first, so a reattached pane shows its folder, branch and prompt mode before the shell next
    // reports them. Both wait for Core's repaint and go out right ahead of it: a pane that knew the
    // shell, but not yet the full-screen program on its screen, showed the command input for a
    // moment, and the smaller grid that left cut off the top of the program's repaint.
    const knownState = shellStateFor(entry)
    let opening: Uint8Array[] = [
      knownState && knownState.size > 0
        ? encodeShellState(knownState, entry.core.cwd)
        : new Uint8Array(),
      // The program's window title, after the command it belongs to (the pane clears it at a start).
      encodeWindowTitle(entry.core.title),
    ].filter((bytes) => bytes.byteLength > 0)
    const sendOutput = (bytes: Uint8Array, sourceBytes: number) => {
      const sequence = state.nextSequence.toString()
      state.nextSequence += 1n
      // Record only the input that survived filtering; what the host adds itself earns no credit.
      state.outputCredit.append(bytes.byteLength, sourceBytes)
      session.send({ type: 'data', sequence, bytes })
    }
    session.onClose = () => {
      if (readSessions.get(grant.grantId) !== state) return
      readSessions.delete(grant.grantId)
      state.stopHeartbeat?.()
      state.stopHeartbeat = undefined
      state.viewer?.detach()
    }
    session.onFrame = (frame) => {
      if (frame.type === 'ack') {
        // An acknowledgement returns the credit Core needs to send more output (see acknowledged).
        if (Number.isSafeInteger(frame.availableCreditBytes) && frame.availableCreditBytes >= 0) {
          acknowledged(state, frame.availableCreditBytes)
          return
        }
        stopReadSession(state, {
          close: { code: 'incompatible', reason: 'acknowledgements return whole bytes' },
          error: devError('invalid_state', 'an acknowledgement returns whole, non-negative bytes'),
        })
        return
      }
      stopReadSession(state, {
        close: { code: 'incompatible', reason: 'read streams accept only ack frames' },
        error: devError('unsupported_version', 'read streams accept only ack frames'),
      })
    }
    void backend
      .attach(
        terminalId,
        {
          onData: (bytes) => {
            if (readSessions.get(grant.grantId) !== state) return
            const current = backend.get(terminalId)
            if (!current || current.generation !== state.generation) {
              stopReadSession(state, {
                error: devError('stale_generation', 'terminal output identity changed'),
                close: { code: 'stale_generation', reason: 'terminal output identity changed' },
              })
              return
            }
            const buffered = shellEvents.pending()
            const { bytes: taken, sourceBytes } = shellEvents.filterWithSource(bytes)
            const dropped = buffered + bytes.byteLength - shellEvents.pending() - sourceBytes
            // Dropped bytes return their credit without waiting for a parser callback.
            returnCredit(state, dropped)
            if (taken.byteLength === 0) return
            const first = opening
            opening = []
            try {
              for (const known of first) sendOutput(known, 0)
              sendOutput(taken, sourceBytes)
            } catch {
              stopReadSession(state)
            }
          },
          onClose: (close) => {
            if (readSessions.get(grant.grantId) !== state) return
            state.viewer = undefined
            const exited = close.reason === 'exited' || close.reason === 'killed'
            stopReadSession(state, {
              close: {
                // Only an exit ends the terminal for the renderer. Any other close of Core's stream
                // (a dropped connection, a lost viewer) is retryable, so the pane attaches again.
                code: exited ? 'normal' : 'expired',
                reason: exited ? 'terminal exited' : `terminal stream closed: ${close.reason}`,
              },
              ...(close.reason === 'disconnected'
                ? { error: devError('unavailable', 'Herdr Core disconnected', true) }
                : {}),
            })
          },
          // The renderer returns credit after parsing output (see acknowledged), so Core paces the viewer.
          manualCredit: true,
        },
        // A relaunched pane starts empty: Core replays the history above the screen as well, or
        // the output that scrolled off the screen before the quit was gone (#348 Q36).
        { history: REPLAY_HISTORY_LINES }
      )
      .then((viewer) => {
        if (readSessions.get(grant.grantId) !== state) {
          viewer.detach()
          return
        }
        state.viewer = viewer
        // Core starts the viewer with its initial window; this grants the rest of the read window.
        returnCredit(state, READ_WINDOW_BYTES - CORE_INITIAL_WINDOW_BYTES)
        startReadHeartbeat(state)
      })
      .catch(async (error: unknown) => {
        stopReadSession(state, {
          error: await failureOn(error, machineOfTerminal(terminalId)),
          close: { code: 'incompatible', reason: 'terminal attach failed' },
        })
      })
  }

  function openWriteStream(session: Parameters<StreamProvider>[0]): void {
    const grant = session.grant
    const terminalId = grant.resource.id
    const entry = backend.get(terminalId)
    if (!entry) {
      // An unregistered (or since-deregistered) terminal grants no write authority.
      session.send({
        type: 'error',
        error: devError('not_found', 'terminal is not registered on this runtime node'),
      })
      session.close('incompatible', 'terminal is not registered')
      return
    }
    if (grant.resource.generation !== entry.generation) {
      session.send({
        type: 'error',
        error: devError('stale_generation', 'grant generation is stale'),
      })
      session.close('stale_generation', 'input generation is stale')
      return
    }
    const sessionBinding = writeGrantGenerations.get(grant.grantId)
    writeGrantGenerations.delete(grant.grantId)
    if (
      input.resolveSessionGeneration &&
      (!sessionBinding || sessionBinding.generation !== sessionGenerationOf(entry.runtimeSessionId))
    ) {
      session.close(
        'stale_generation',
        'terminal input grant predates the current session authority'
      )
      return
    }
    const authority = inputAuthorityFor(terminalId)
    const writeState: {
      terminalId: string
      generation: number
      session: typeof session
      fence?: InputFence
    } = { terminalId, generation: grant.resource.generation, session }
    writeSessions.set(grant.grantId, writeState)
    // The stream grant becomes the terminal's current input owner. A later
    // grant atomically replaces this fence; every chunk from the old writer
    // is rejected before reaching the terminal.
    const admitted = authority.admit('terminal_user', grant.resource.generation)
    if (!admitted.ok) {
      session.close('stale_generation', admitted.message)
      writeSessions.delete(grant.grantId)
      return
    }
    writeState.fence = admitted.fence
    log(
      `dev terminal: input owner claimed terminal=${short(terminalId)} session=${short(entry.runtimeSessionId)} grant=${short(grant.grantId)} channel=${short(grant.channelId)}`
    )
    /** Printable input since this writer's last Enter. */
    let typed = false
    session.onFrame = (frame) => {
      if (frame.type !== 'input') {
        session.close('incompatible', 'write streams accept only input frames')
        return
      }
      if (frame.generation !== grant.resource.generation) {
        session.close('stale_generation', 'input frame generation is stale')
        writeSessions.delete(grant.grantId)
        return
      }
      if (
        writeSessions.get(grant.grantId) === writeState &&
        writeState.fence &&
        !authority.admitChunk(writeState.fence).ok
      ) {
        const owner = authority.snapshot().owner
        // Back to this writer when nobody holds the terminal (a pop-out window that closed, a
        // prompt or review note typed into the agent let go), or when the person types or pastes
        // here while another pane's writer holds it: the last person typing owns the terminal.
        // A pop-out whose close never reached the host (its stream still open) kept the main
        // window's paste and Chat from the program for good (omarchy device re-run, Dec 18, after
        // !1823). A pane's own replies (a focus report, an answer to a cursor query) never take
        // it, and a prompt delivery or browser takeover in progress is never cut into.
        const personTyped = !isTerminalReply(frame.bytes)
        if (owner === null || (personTyped && owner.source === 'terminal_user')) {
          const readmitted = authority.admit('terminal_user', grant.resource.generation)
          if (readmitted.ok) {
            writeState.fence = readmitted.fence
            log(
              `dev terminal: input owner ${owner === null ? 'reclaimed' : 'taken back from another pane'} terminal=${short(terminalId)} session=${short(entry.runtimeSessionId)} grant=${short(grant.grantId)}`
            )
          } else {
            log(
              `dev terminal: input claim refused terminal=${short(terminalId)} grant=${short(grant.grantId)} (${readmitted.message})`
            )
          }
        } else if (personTyped) {
          log(
            `dev terminal: typed input dropped terminal=${short(terminalId)} grant=${short(grant.grantId)}: ${owner.source} holds the terminal`
          )
        }
      }
      if (!writeState.fence || !authority.admitChunk(writeState.fence).ok) {
        // Inert, not ended: the chunk never reaches the program, and the stream stays open so the
        // writer owns the terminal again once the other owner lets go or the person types (above). A pane writes on
        // its own while another one owns the terminal (a focus change, an answer to the program's
        // cursor query), and ending its stream on that left the main window's terminal and Chat
        // unable to type after a pop-out closed, until a reload (omarchy device re-run, Dec 18):
        // the client takes a stale_generation close as final.
        return
      }
      try {
        assertInputAvailable(entry.runtimeSessionId)
        if (
          input.resolveSessionGeneration &&
          sessionBinding?.generation !== sessionGenerationOf(entry.runtimeSessionId)
        )
          throw devError('stale_generation', 'terminal writer must renew its session authority')
      } catch {
        session.close('stale_generation', 'checkpoint restore is pending physical reconciliation')
        writeSessions.delete(grant.grantId)
        return
      }
      // Every submitted line is told: what runs in the terminal can change between two of them.
      const scanned = scanSubmittedText(frame.bytes, typed)
      typed = scanned.pending
      if (scanned.submitted) {
        try {
          input.onSessionInput?.(entry.runtimeSessionId, terminalId)
        } catch {
          // Recording activity never costs the person their input.
        }
      }
      backend.write(terminalId, frame.bytes).catch(async (error: unknown) => {
        const refusal = await failureOn(error, machineOfTerminal(terminalId))
        try {
          session.send({ type: 'error', error: refusal })
        } catch {
          writeSessions.delete(grant.grantId)
        }
      })
    }
    session.onClose = () => {
      writeSessions.delete(grant.grantId)
      const released = writeState.fence ? authority.releaseFence(writeState.fence).ok : false
      log(
        `dev terminal: input stream closed terminal=${short(terminalId)} grant=${short(grant.grantId)} ${released ? 'released the terminal' : 'did not hold the terminal'}`
      )
    }
  }

  const isDevSession = (runtimeSessionId: string): boolean =>
    !isLocation(runtimeSessionId) &&
    input.resolveSessionGeneration?.(runtimeSessionId) !== undefined
  function peerMaySee(terminalId: string): boolean {
    const entry = backend.get(terminalId)
    return entry !== undefined && isDevSession(entry.runtimeSessionId)
  }

  const peerViewerCounts = new Map<string, number>()
  const countPeerViewer = (runtimeSessionId: string, delta: 1 | -1) => {
    const next = (peerViewerCounts.get(runtimeSessionId) ?? 0) + delta
    if (next > 0) peerViewerCounts.set(runtimeSessionId, next)
    else peerViewerCounts.delete(runtimeSessionId)
  }

  async function openPeerViewer(request: {
    terminalId: string
    generation: number
    onData: (bytes: Uint8Array) => void
    onClose: (reason: 'exited' | 'lost') => void
  }): Promise<PeerTerminalViewer> {
    const { terminalId, generation } = request
    const entry = backend.get(terminalId)
    // A terminal a paired machine may not see answers as one that does not exist.
    if (!entry || !isDevSession(entry.runtimeSessionId))
      throw devError('not_found', 'terminal is not registered on this runtime node')
    if (entry.generation !== generation)
      throw devError('stale_generation', 'terminal generation is stale')
    const wrapper = integration()
    const shellEvents = createShellEventFilter(
      wrapper ? wrapper.keyFor(terminalId) : null,
      undefined,
      entry.core.cwd
    )
    let open = true
    let fence: InputFence | undefined
    let counted = false
    const uncount = () => {
      if (!counted) return
      counted = false
      countPeerViewer(entry.runtimeSessionId, -1)
    }
    const finish = (reason: 'exited' | 'lost') => {
      if (!open) return
      open = false
      uncount()
      if (fence) inputAuthorities.get(terminalId)?.releaseFence(fence)
      request.onClose(reason)
    }
    const knownState = shellStateFor(entry)
    if (knownState && knownState.size > 0)
      request.onData(encodeShellState(knownState, entry.core.cwd))
    const title = encodeWindowTitle(entry.core.title)
    if (title.byteLength > 0) request.onData(title)
    let viewer: Awaited<ReturnType<typeof backend.attach>>
    try {
      viewer = await backend.attach(terminalId, {
        onData: (bytes) => {
          if (!open) return
          const current = backend.get(terminalId)
          if (!current || current.generation !== generation) {
            finish('lost')
            return
          }
          request.onData(shellEvents.filter(bytes))
        },
        onClose: (close) =>
          finish(close.reason === 'exited' || close.reason === 'killed' ? 'exited' : 'lost'),
      })
    } catch (error) {
      throw coreFailure(error)
    }
    if (open) {
      counted = true
      countPeerViewer(entry.runtimeSessionId, 1)
    }
    return {
      async write(bytes) {
        if (!open) throw devError('invalid_state', 'the terminal viewer closed')
        const current = backend.get(terminalId)
        if (!current || current.generation !== generation)
          throw devError('stale_generation', 'terminal generation is stale')
        const authority = inputAuthorityFor(terminalId)
        if (!fence || !authority.admitChunk(fence).ok) {
          const admitted = authority.admit('terminal_user', generation)
          if (!admitted.ok) throw devError('stale_generation', admitted.message)
          fence = admitted.fence
        }
        assertInputAvailable(current.runtimeSessionId)
        await backend.write(terminalId, bytes).catch((error: unknown) => {
          throw coreFailure(error)
        })
      },
      detach() {
        if (!open) return
        open = false
        uncount()
        viewer.detach()
        if (fence) inputAuthorities.get(terminalId)?.releaseFence(fence)
      },
    }
  }

  input.gateway.registerStreamHandler('terminal-bytes-v1', (session) => {
    if (session.grant.resource.kind !== 'terminal') {
      session.close('incompatible', 'terminal streams bind terminal resources')
      return
    }
    if (session.grant.direction === 'read') openReadStream(session)
    else openWriteStream(session)
  })

  for (const [operation, handler] of Object.entries(handlers)) {
    input.authority.registerCommandProvider(operation as DevOperation, handler)
  }

  // ── #400 residue: guarded prompt delivery (launch → terminal input) ──────
  //
  // Delivery is fenced exactly like a client write stream — one
  // `prompt_delivery` owner, per-chunk re-admission, explicit release — so a
  // prompt cannot interleave with a user's paste or cross an ownership change.
  // It is bounded to ONE submit (the verbatim prompt plus a single Enter
  // terminator); reconcile/retry stays a caller decision, never an automatic
  // re-delivery.

  const PROMPT_CHUNK_BYTES = 1024
  /** How long a typed message's body settles in the agent's TUI before its Enter. */
  const TYPED_SUBMIT_DELAY_MS = 40

  async function deliverPrompt(request: {
    runtimeSessionId: string
    prompt: string
  }): Promise<
    | { ok: true; terminalId: string; terminalGeneration: number; chunks: number; bytes: number }
    | { ok: false; code: DevError['code']; message: string }
  > {
    assertInputAvailable(request.runtimeSessionId)
    const sessionGeneration = sessionGenerationOf(request.runtimeSessionId)
    if (input.resolveSessionGeneration && sessionGeneration === undefined)
      return {
        ok: false,
        code: 'invalid_state',
        message: 'prompt input requires a current canonical session',
      }
    // The session's newest terminal is the delivery target; an absent or
    // non-live terminal is a typed non-delivery, never a silent skip.
    const target = backend
      .list()
      .filter((candidate) => candidate.runtimeSessionId === request.runtimeSessionId)
      .at(-1)
    if (!target) {
      return {
        ok: false,
        code: 'not_found',
        message: 'no terminal is attached to this runtime session',
      }
    }
    if (stateOf(target) !== 'running') {
      return {
        ok: false,
        code: 'invalid_state',
        message: 'the runtime session terminal is not live',
      }
    }
    // The prompt is for the agent: a shell with no program in front has none to read it.
    const program = target.core.argv[0] ?? ''
    const inFront = foregroundProgramLabel(target.core)
    const shellInFront =
      inFront === undefined
        ? integration()?.launched?.(target.terminalId) === true || isShellProgram(program)
        : isShellProgram(inFront)
    if (shellInFront) {
      return {
        ok: false,
        code: 'invalid_state',
        message: 'no agent is running in the runtime session terminal',
      }
    }
    const authority = inputAuthorityFor(target.terminalId)
    // Acquisition: an equal-generation takeover is the designed ownership
    // transfer; the source names the writer in the audit trail.
    const admitted = authority.admit('prompt_delivery', target.generation)
    if (!admitted.ok) return { ok: false, code: admitted.code, message: admitted.message }
    const fence = admitted.fence
    const prompt = typedText(request.prompt)
    const payload = new TextEncoder().encode(prompt.endsWith('\n') ? prompt : `${prompt}\n`)
    const chunks: Uint8Array[] = []
    for (let offset = 0; offset < payload.byteLength; offset += PROMPT_CHUNK_BYTES) {
      chunks.push(
        payload.subarray(offset, Math.min(offset + PROMPT_CHUNK_BYTES, payload.byteLength))
      )
    }
    const writes: Promise<unknown>[] = []
    let writeError: DevError | undefined
    try {
      const fenced = fencedWrite(authority, fence, chunks, (chunk) => {
        assertInputAvailable(request.runtimeSessionId)
        if (
          input.resolveSessionGeneration &&
          sessionGeneration !== sessionGenerationOf(request.runtimeSessionId)
        )
          throw devError('stale_generation', 'prompt writer lost its session authority')
        writes.push(
          backend.write(target.terminalId, chunk).catch((error: unknown) => {
            writeError ??= coreFailure(error)
          })
        )
      })
      // Byte order is preserved by the single Core connection; the awaits only
      // collect the correlated write results.
      for (const pending of writes) await pending
      if (writeError) return { ok: false, code: writeError.code, message: writeError.message }
      if (fenced.stopped) {
        return {
          ok: false,
          code: 'stale_generation',
          message: 'prompt delivery lost the terminal input ownership mid-write',
        }
      }
      return {
        ok: true,
        terminalId: target.terminalId,
        terminalGeneration: target.generation,
        chunks: fenced.written,
        bytes: payload.byteLength,
      }
    } finally {
      // Release only while the fence is still current; a taken-over fence
      // stays with its new owner.
      authority.releaseFence(fence)
    }
  }

  /**
   * Types a message into the agent TUI running in `terminalId` and submits it (#395: a follow-up
   * or review note for a harness launched in a terminal, which has no structured lane). Fenced like
   * `deliverPrompt`: one `prompt_delivery` owner for the body and its Enter, and the terminal must
   * still be the session's, at `terminalGeneration`, and running.
   */
  async function deliverTyped(request: {
    runtimeSessionId: string
    terminalId: string
    terminalGeneration: number
    text: string
  }): Promise<
    { ok: true; bytes: number } | { ok: false; code: DevError['code']; message: string }
  > {
    assertInputAvailable(request.runtimeSessionId)
    const target = backend.get(request.terminalId)
    if (
      !target ||
      target.runtimeSessionId !== request.runtimeSessionId ||
      target.generation !== request.terminalGeneration
    )
      return { ok: false, code: 'stale_generation', message: 'the agent terminal was replaced' }
    if (stateOf(target) !== 'running')
      return { ok: false, code: 'invalid_state', message: 'the agent terminal is not live' }
    const { body, submit } = agentMessageInput(request.text)
    return await writeOwned(target, body, submit)
  }

  /** Types text into a terminal as given, under the same single ownership of its input. */
  async function sendText(request: {
    terminalId: string
    text: string
  }): ReturnType<TerminalRuntimeRegistration['sendText']> {
    const target = backend.get(request.terminalId)
    if (!target) return { ok: false, code: 'not_found', message: 'terminal not found' }
    if (stateOf(target) !== 'running')
      return { ok: false, code: 'invalid_state', message: 'the terminal is not live' }
    return await writeOwned(target, request.text)
  }

  /** Writes `body`, then `submit` apart from it, as one `prompt_delivery` owner of the input. */
  async function writeOwned(
    target: NonNullable<ReturnType<typeof backend.get>>,
    body: string,
    submit?: string
  ): Promise<{ ok: true; bytes: number } | { ok: false; code: DevError['code']; message: string }> {
    const authority = inputAuthorityFor(target.terminalId)
    const admitted = authority.admit('prompt_delivery', target.generation)
    if (!admitted.ok) return { ok: false, code: admitted.code, message: admitted.message }
    const fence = admitted.fence
    const encoded = new TextEncoder().encode(body)
    const chunks: Uint8Array[] = []
    for (let offset = 0; offset < encoded.byteLength; offset += PROMPT_CHUNK_BYTES)
      chunks.push(
        encoded.subarray(offset, Math.min(offset + PROMPT_CHUNK_BYTES, encoded.byteLength))
      )
    try {
      const writeAll = async (parts: readonly Uint8Array[]) => {
        const writes: Promise<unknown>[] = []
        let failed: DevError | undefined
        const fenced = fencedWrite(authority, fence, parts, (chunk) => {
          assertInputAvailable(target.runtimeSessionId)
          writes.push(
            backend.write(target.terminalId, chunk).catch((error: unknown) => {
              failed ??= coreFailure(error)
            })
          )
        })
        for (const pending of writes) await pending
        if (failed) throw failed
        if (fenced.stopped)
          throw devError('stale_generation', 'typed delivery lost the terminal input ownership')
      }
      await writeAll(chunks)
      if (submit !== undefined) {
        // The TUI takes the pasted body before the Enter that submits it.
        await new Promise((resolve) => setTimeout(resolve, TYPED_SUBMIT_DELAY_MS))
        await writeAll([new TextEncoder().encode(submit)])
      }
      return { ok: true, bytes: encoded.byteLength }
    } catch (error) {
      const failure = error as Partial<DevError>
      return {
        ok: false,
        code: (failure.code as DevError['code']) ?? 'invalid_state',
        message: typeof failure.message === 'string' ? failure.message : 'typed delivery failed',
      }
    } finally {
      authority.releaseFence(fence)
    }
  }

  // ── #400 residue: harness-in-terminal spawn ──────────────────────────────
  //
  // A harness launch with the `attachTerminal` intent runs the harness
  // executable as the program of a NEW terminal bound to the runtime session,
  // with a worktree-resolved cwd. The argv[0] is the host-resolved installation
  // executable identity; this seam never accepts renderer-supplied argv. A
  // workspace harness account's credential reaches the child only through an
  // owner-only pipe (launch-credential.ts), never Core's argv, env or state.

  /**
   * A Sandbox session's terminal: the provider's pane launch on a host PTY. The host folder is only
   * where the PTY starts; everything the pane runs is in the guest. Not kept: a lost PTY is never
   * replaced with a host shell, and the guest pane is reattached by the next terminal instead.
   */
  async function createSandboxTerminal(
    runtimeSessionId: string,
    worktreeId: string,
    cwd: string,
    body: Readonly<Record<string, unknown>>,
    terminalId: string = randomUUID(),
    options: Readonly<{ watchPrompt?: boolean }> = {}
  ): Promise<TerminalRecord> {
    const live = backend
      .list()
      .filter((entry) => entry.runtimeSessionId === runtimeSessionId && stateOf(entry) !== 'exited')
      .map((entry) => entry.terminalId)
    // The guest's bash runs ADEA's wrapper, so the pane is the normal terminal view (blocks,
    // command input), its events checked against this terminal's key like a host shell's.
    const promptMode: PromptMode = body.promptMode === 'shell' ? 'shell' : 'adea'
    const wrapper = integration()?.guestBash?.({ terminalId, promptMode })
    const launch = await input.sandbox!.launch(runtimeSessionId, terminalId, live, wrapper)
    if (!launch.wrapped) integration()?.forget(terminalId)
    try {
      const created = await backend.create({
        terminalId,
        binding: { runtimeSessionId, worktreeId, processRecordId: randomUUID() },
        cwd,
        argv: launch.argv,
        env: launch.env,
        cols: body.cols as number,
        rows: body.rows as number,
        keep: false,
      })
      inputAuthorityFor(terminalId)
      if (launch.wrapped && launch.cwd && !terminalShellState.has(terminalId))
        terminalShellState.set(
          terminalId,
          initialShellState({ shell: 'bash', promptMode, cwd: launch.cwd })
        )
      const integrated = integration()
      if (launch.wrapped && options.watchPrompt !== false && integrated)
        watchSandboxPrompt(terminalId, integrated.keyFor(terminalId), cwd)
      return recordFor(backend.get(terminalId) ?? created)
    } catch (error) {
      throw coreFailure(error)
    }
  }

  async function spawnHarnessTerminal(request: {
    runtimeSessionId: string
    worktreeId: string
    shell: string
    family?: string
    args?: readonly string[]
    env?: Readonly<Record<string, string>>
    unsetEnv?: readonly string[]
    cols?: number
    rows?: number
    launchCredential?: Readonly<{ envKey: string; secret: VaultSecret }>
  }): Promise<
    | { ok: true; terminalId: string; terminalGeneration: number }
    | { ok: false; code: DevError['code']; message: string }
  > {
    if (request.shell.length === 0 || request.shell.includes('\0')) {
      return { ok: false, code: 'identity_mismatch', message: 'harness executable is unresolved' }
    }
    // A Sandbox session's harness runs in its sandbox: typed at the guest shell's first prompt.
    if (input.sandbox?.isSandboxSession(request.runtimeSessionId))
      return spawnSandboxHarness(request)
    const cwd = input.resolveWorktreeRoot(request.worktreeId)
    if (cwd === null) {
      return {
        ok: false,
        code: 'not_found',
        message: 'worktree root is not authorized on this runtime node',
      }
    }
    try {
      input.assertWorktreeRoot?.(request.worktreeId)
    } catch (error) {
      if (!isDevError(error)) throw error
      return { ok: false, code: error.code, message: error.message }
    }
    if (!folderExists(cwd)) {
      const missing = missingFolder(cwd)
      return { ok: false, code: missing.code, message: missing.message }
    }
    const terminalId = randomUUID()
    // The person's own login shell, wrapped, with the harness typed at its first prompt: quitting
    // the harness leaves that shell. A workspace credential reaches only a program Adea starts
    // itself (launch-credential.ts), so that launch keeps the harness as the program.
    const inShell = request.launchCredential ? null : harnessShellLaunch(terminalId)
    if (inShell) return spawnHarnessInShell(terminalId, cwd, request, inShell)
    const credential = request.launchCredential
      ? await prepareCredentialLaunch({
          runtimeRoot: input.runtimeRoot,
          envKey: request.launchCredential.envKey,
          executable: request.shell,
          ...(request.args ? { args: request.args } : {}),
        }).catch((error: unknown) => error as Error)
      : undefined
    if (credential instanceof Error)
      return { ok: false, code: 'spawn_failed', message: credential.message }
    const program = credential
      ? { argv: credential.argv, ...(request.env ? { env: request.env } : {}) }
      : harnessProgram(request)
    try {
      const created = await backend.create({
        terminalId,
        binding: {
          runtimeSessionId: request.runtimeSessionId,
          worktreeId: request.worktreeId,
          processRecordId: randomUUID(),
        },
        cwd,
        ...program,
        cols: request.cols ?? 80,
        rows: request.rows ?? 24,
        // A harness run is not restarted as a shell: its exit ends the run.
        keep: false,
      })
      if (credential && request.launchCredential)
        await credential.deliver(request.launchCredential.secret.reveal())
      inputAuthorityFor(terminalId)
      return { ok: true, terminalId, terminalGeneration: created.generation }
    } catch (error) {
      credential?.discard()
      // A terminal created before the credential failed to arrive must not linger.
      await backend.end(terminalId).catch(() => undefined)
      const failure = coreFailure(error)
      return { ok: false, code: failure.code, message: failure.message }
    }
  }

  type HarnessShell = {
    argv: string[]
    env: Record<string, string>
    shellProfileId: string
    kind: string
  }

  /** The wrapped login shell a harness runs inside, or null to run the harness as the program. */
  function harnessShellLaunch(terminalId: string): HarnessShell | null {
    if (input.harnessInShell === false) return null
    const wrapper = integration()
    if (!wrapper) return null
    const shell = detectShells(shellDetection).find((candidate) => candidate.login)
    // The harness command line is typed in POSIX shell syntax; PowerShell runs it as the program.
    if (!shell || !posixIntegratedShell(shell.kind)) return null
    const launch = wrapper.launch({
      terminalId,
      shellPath: shell.path,
      kind: shell.kind,
      promptMode: 'adea',
      env: process.env,
    })
    return launch ? { ...launch, shellProfileId: shell.id, kind: shell.kind } : null
  }

  /**
   * Types a harness at a wrapped shell's first prompt and ends the run when the shell's verified
   * events say the harness finished. The terminal itself lives on.
   */
  function watchHarnessShell(
    terminalId: string,
    generation: number,
    key: string,
    /** The line to type, or undefined when an earlier app process typed it. */
    command: string | undefined,
    /** How long its first prompt may take before the line is typed anyway. */
    readyTimeoutMs?: number
  ): Promise<void> {
    const watcher = createHarnessShellWatcher({
      key,
      command: command ?? '',
      typed: command === undefined,
      write: (text) =>
        void backend.write(terminalId, new TextEncoder().encode(text)).catch(() => undefined),
      // The harness quit and the shell is back at its prompt: the run ends with the status the
      // wrapper verified, as a program's exit would end it. The terminal lives on.
      onEnded: (exitCode) => {
        stopHarnessWatcher(terminalId)
        notifyExit({ terminalId, generation, exitCode })
      },
      // The host's viewer sees the harness start and finish even with no pane attached; a pane
      // attaching mid-run is told it runs (encodeShellState) instead of showing its prompt input.
      onEvent: (event) => rememberTerminalShellEvent(terminalId, event),
      ...(input.harnessShellReadyTimeoutMs !== undefined
        ? { readyTimeoutMs: input.harnessShellReadyTimeoutMs }
        : readyTimeoutMs !== undefined
          ? { readyTimeoutMs }
          : {}),
    })
    let detach: () => void = () => undefined
    harnessWatchers.set(terminalId, { watcher, detach: () => detach() })
    // A viewer of the host's own, so the prompt and the exit are seen with no pane open.
    return backend
      .attach(terminalId, {
        onData: (bytes) => watcher.onData(bytes),
        onClose: () => undefined,
      })
      .then(async (viewer) => {
        const watching = () => harnessWatchers.get(terminalId)?.watcher === watcher
        if (!watching()) return viewer.detach()
        detach = () => viewer.detach()
        // It quit while no app was watching: its shell will not say so again.
        if (command !== undefined || !(await backAtShell(terminalId)) || !watching()) return
        stopHarnessWatcher(terminalId)
        notifyExit({ terminalId, generation, exitCode: null })
      })
      .catch(() => undefined)
  }

  /**
   * Whether a terminal here is back at its own shell now. Never true where that cannot be asked: a
   * sandbox pane's guest, another machine.
   */
  async function backAtShell(terminalId: string): Promise<boolean> {
    const core = backend.get(terminalId)?.core
    if (core?.pid == null || !/^t\d+$/.test(core.address) || sandboxPaneShell(core.argv))
      return false
    return ownsTerminal(core.pid)
  }

  async function rewatchHarness(terminalId: string, generation: number): Promise<void> {
    const entry = backend.get(terminalId)
    const wrapper = integration()
    if (!entry || entry.generation !== generation || harnessWatchers.has(terminalId)) return
    if (wrapper?.launched?.(terminalId) !== true) return
    // Before the watcher's events, which alone would leave a later pane without the shell's kind.
    shellStateFor(entry)
    await watchHarnessShell(terminalId, generation, wrapper.keyFor(terminalId), undefined)
  }

  /**
   * A Sandbox session's harness: a new sandbox terminal (the guest's bash under ADEA's wrapper)
   * with the harness typed at its first prompt, by its command name: the sandbox has its own
   * install (Settings › Machines › Execution › Sandbox agents), never the host's executable path.
   * The host's harness environment stays on the host, but for its fullscreen switches.
   */
  async function spawnSandboxHarness(
    request: Parameters<TerminalRuntimeRegistration['spawnHarnessTerminal']>[0]
  ): Promise<
    | { ok: true; terminalId: string; terminalGeneration: number }
    | { ok: false; code: DevError['code']; message: string }
  > {
    if (request.launchCredential)
      return {
        ok: false,
        code: 'capability_unavailable',
        message: 'Workspace harness accounts do not reach a sandbox. Sign in inside it once.',
      }
    const cwd = input.resolveWorktreeRoot(request.worktreeId)
    if (cwd === null)
      return {
        ok: false,
        code: 'not_found',
        message: 'worktree root is not authorized on this runtime node',
      }
    // The guest's own install, by its command name, with only the host's fullscreen switches.
    const command = sandboxHarnessLine({
      executable: request.shell,
      ...(request.family !== undefined ? { family: request.family } : {}),
      ...(request.args ? { args: request.args } : {}),
      ...(request.env ? { env: request.env } : {}),
      guestEnvKeys: GUEST_HARNESS_ENV_KEYS,
    })
    if (!command)
      return { ok: false, code: 'spawn_failed', message: 'the harness has no command name' }
    // A sandbox made without this harness's kit has no such command: a shell opens instead.
    const has = await input.sandbox?.hasHarness?.(request.runtimeSessionId, request.family)
    if (has === false)
      return {
        ok: false,
        code: 'capability_unavailable',
        message: 'this sandbox was made without that agent',
      }
    const terminalId = randomUUID()
    let typed: string
    let record: TerminalRecord
    try {
      typed = await typedGuestHarnessLine(command, async (line) => {
        if (!input.sandbox?.writeLaunchScript)
          throw devError('capability_unavailable', 'this sandbox cannot take the launch line')
        return input.sandbox.writeLaunchScript(request.runtimeSessionId, terminalId, line)
      })
      record = await createSandboxTerminal(
        request.runtimeSessionId,
        request.worktreeId,
        cwd,
        { promptMode: 'adea', cols: request.cols ?? 80, rows: request.rows ?? 24 },
        terminalId,
        { watchPrompt: false }
      )
    } catch (error) {
      if (isDevError(error)) return { ok: false, code: error.code, message: error.message }
      return { ok: false, code: 'spawn_failed', message: (error as Error).message }
    }
    const integrated = integration()
    // The wrapper always reports the guest's prompt, and reaching the guest (`sbx exec`, its login
    // profile and banner) can take longer than a host shell's start: the line is typed at that
    // prompt, never into the start-up (Andrew, Dec 13: it showed over the banner and never ran).
    if (integrated?.launched?.(terminalId))
      void watchHarnessShell(
        terminalId,
        record.generation,
        integrated.keyFor(terminalId),
        typed,
        SANDBOX_HARNESS_READY_TIMEOUT_MS
      )
    // A guest shell without the wrapper reads the line once it starts.
    else
      void backend.write(terminalId, new TextEncoder().encode(`${typed}\r`)).catch(() => undefined)
    return { ok: true, terminalId, terminalGeneration: record.generation }
  }

  async function spawnHarnessInShell(
    terminalId: string,
    cwd: string,
    request: Parameters<TerminalRuntimeRegistration['spawnHarnessTerminal']>[0],
    shell: HarnessShell
  ): Promise<
    | { ok: true; terminalId: string; terminalGeneration: number }
    | { ok: false; code: DevError['code']; message: string }
  > {
    const key = integration()!.keyFor(terminalId)
    // Typed at a prompt, a missing executable would only print "not found": refuse it here, typed,
    // as a program Core cannot start is refused.
    try {
      accessSync(request.shell, constants.X_OK)
    } catch {
      return { ok: false, code: 'spawn_failed', message: 'the harness executable is not available' }
    }
    try {
      const created = await backend.create({
        terminalId,
        binding: {
          runtimeSessionId: request.runtimeSessionId,
          worktreeId: request.worktreeId,
          processRecordId: randomUUID(),
          shellProfileId: shell.shellProfileId,
        },
        cwd,
        argv: shell.argv,
        env: shell.env,
        cols: request.cols ?? 80,
        rows: request.rows ?? 24,
        // A shell, like any New terminal: replaced if Core loses it, never re-running the harness.
        keep: true,
      })
      // Until the shell reports, no prompt is drawn and no command runs, whatever its start-up
      // files put in front.
      if (!terminalShellState.has(terminalId))
        terminalShellState.set(
          terminalId,
          initialShellState({
            shell: shell.kind,
            promptMode: 'adea',
            cwd,
            branch: readGitBranch(cwd),
          })
        )
      inputAuthorityFor(terminalId)
      const generation = created.generation
      void watchHarnessShell(
        terminalId,
        generation,
        key,
        typedHarnessLine(
          harnessCommandLine({
            executable: request.shell,
            ...(request.args ? { args: request.args } : {}),
            ...(request.env ? { env: request.env } : {}),
            ...(request.unsetEnv ? { unsetEnv: request.unsetEnv } : {}),
          }),
          {
            path: harnessLaunchScript(terminalId),
            write: (content) => {
              mkdirSync(join(input.runtimeRoot, 'harness-launch'), { recursive: true, mode: 0o700 })
              writeFileSync(harnessLaunchScript(terminalId), content, { mode: 0o600 })
            },
          }
        )
      )
      return { ok: true, terminalId, terminalGeneration: generation }
    } catch (error) {
      await backend.end(terminalId).catch(() => undefined)
      const failure = coreFailure(error)
      return { ok: false, code: failure.code, message: failure.message }
    }
  }

  function terminalStatus(terminalId: string): TerminalStatusNotice | undefined {
    const entry = backend.get(terminalId)
    const status = entry && backend.status(terminalId)
    return entry && status
      ? { terminalId: entry.terminalId, generation: entry.generation, status }
      : undefined
  }

  function terminalAlive(terminalId: string, generation: number | undefined): boolean | undefined {
    if (input.core.state().status !== 'ready') return undefined
    const entry = backend.get(terminalId)
    if (!entry) return false
    if (generation !== undefined && entry.generation !== generation) return false
    return stateOf(entry) !== 'exited'
  }

  function harnessInFront(terminalId: string, generation: number): boolean {
    const entry = backend.get(terminalId)
    if (!entry || entry.generation !== generation || stateOf(entry) !== 'running') return false
    // In a wrapped shell its verified events say whether a command runs; a sandbox's plain shell
    // says nothing, and any other harness terminal runs the harness as its program.
    if (integration()?.launched?.(terminalId) === true) {
      if (shellRunsCommand(terminalShellState.get(terminalId))) return true
      // Start-up files can replace the shell (`exec fish`) and the wrapper with it. Once the line
      // is typed, Core's name for the program in front says whether the shell still has it. A
      // sandbox's program in front is the one that reaches the guest, so it says nothing.
      const inFront = foregroundProgramLabel(entry.core)
      return (
        !input.sandbox?.isSandboxSession(entry.runtimeSessionId) &&
        harnessWatchers.get(terminalId)?.watcher.typed() === true &&
        inFront !== undefined &&
        !isShellProgram(inFront)
      )
    }
    return !input.sandbox?.isSandboxSession(entry.runtimeSessionId)
  }

  function onTerminalStatus(cb: (notice: TerminalStatusNotice) => void): () => void {
    statusObservers.add(cb)
    return () => {
      statusObservers.delete(cb)
    }
  }

  function onTerminalExited(
    cb: (notice: { terminalId: string; generation: number; exitCode: number | null }) => void
  ): () => void {
    exitObservers.add(cb)
    return () => {
      exitObservers.delete(cb)
    }
  }

  async function census(): Promise<readonly TerminalCensusEntry[]> {
    await input.core.ready
    const entries: TerminalCensusEntry[] = []
    for (const entry of backend.list()) {
      const state = stateOf(entry)
      if (state === 'exited') continue
      entries.push({
        terminalId: entry.terminalId,
        runtimeSessionId: entry.runtimeSessionId,
        worktreeId: entry.worktreeId,
        generation: entry.generation,
        state,
      })
    }
    return entries
  }

  function terminals(): readonly TerminalCensusEntry[] {
    return backend.list().map((entry) => ({
      terminalId: entry.terminalId,
      runtimeSessionId: entry.runtimeSessionId,
      worktreeId: entry.worktreeId,
      generation: entry.generation,
      state: stateOf(entry),
    }))
  }

  async function endTerminals(terminalIds: readonly string[], reason: string): Promise<void> {
    await Promise.all(
      terminalIds.map(async (terminalId) => {
        releaseTerminal(terminalId, reason)
        await backend.end(terminalId).catch(() => undefined)
      })
    )
  }

  /** How long a stop waits for Core to answer. */
  const CORE_WAIT_MS = 5_000

  async function endOtherScopeTerminals(reason: string): Promise<number> {
    // Just after a start Core may still be connecting; without it nothing can be ended.
    if (input.core.state().status !== 'ready')
      await Promise.race([
        input.core.ready.catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, CORE_WAIT_MS)),
      ])
    if (input.core.state().status !== 'ready') return 0
    const ended = await backend.endOtherScopeTerminals()
    if (ended > 0) {
      integration()?.prune?.(backend.heldTerminalIds())
      input.log?.(`dev terminal: ended ${ended} from other scopes (${reason})`)
    }
    return ended
  }

  async function stopHarnessTerminal(
    terminalId: string,
    generation: number,
    reason: string
  ): Promise<boolean> {
    // Just after a start Core may still be connecting; without it nothing can be ended.
    if (input.core.state().status !== 'ready')
      await Promise.race([
        input.core.ready.catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, CORE_WAIT_MS)),
      ])
    if (input.core.state().status !== 'ready') return false
    const entry = backend.get(terminalId)
    if (!entry || entry.generation !== generation) return true
    // Read before the kill: once the agent ends, nothing links its commands to it. A terminal on
    // another machine (its address names the machine) has no process here to read.
    const local = /^t\d+$/.test(entry.core.address)
    const tree = local
      ? await processTree(entry.core.pid).catch(() => undefined)
      : new Map<number, number>()
    releaseTerminal(terminalId, reason)
    const [ended, gone] = await Promise.all([
      backend.end(terminalId, generation).then(
        () => true,
        () => false
      ),
      tree === undefined ? false : endProcessTree(tree),
    ])
    return ended && gone
  }

  let disposed = false
  // Once Core answers at start, wrapper keys of terminals Core no longer holds (in any scope) are
  // removed. A launch never ends terminals itself: a quit, a restart or a workspace switch keeps
  // every session's shells running. Sign-out and account changes call endOtherScopeTerminals.
  void input.core.ready
    .then(() => {
      if (!disposed) integration()?.prune?.(backend.heldTerminalIds())
    })
    .catch(() => undefined)

  return {
    commands: Object.keys(handlers) as DevOperation[],
    deliverPrompt,
    deliverTyped,
    sendText,
    terminals,
    endTerminals,
    stopHarnessTerminal,
    otherScopeTerminals: () => backend.otherScopeLiveCount(),
    endOtherScopeTerminals,
    livePids: () => backend.livePids(),
    spawnHarnessTerminal,
    rewatchHarness,
    onTerminalExited,
    onTerminalStatus,
    terminalStatus,
    terminalAlive,
    harnessInFront,
    census,
    async observeSessionProcesses(runtimeSessionId, worktreeId) {
      try {
        return await backend.observeSessionProcesses(runtimeSessionId, worktreeId)
      } catch (error) {
        throw coreFailure(error)
      }
    },
    openPeerViewer,
    peerMaySee,
    isDevSession,
    peerViewers: (runtimeSessionId) => peerViewerCounts.get(runtimeSessionId) ?? 0,
    dispose() {
      disposed = true
      for (const state of readSessions.values()) {
        stopReadSession(state, {
          close: { code: 'normal', reason: 'terminal runtime detached' },
        })
      }
      for (const [grantId, state] of writeSessions) {
        try {
          state.session.close('normal', 'terminal runtime detached')
        } catch {
          /* socket already gone */
        }
        writeSessions.delete(grantId)
        if (state.fence) inputAuthorities.get(state.terminalId)?.releaseFence(state.fence)
      }
      for (const terminalId of harnessWatchers.keys()) stopHarnessWatcher(terminalId)
      for (const terminalId of sandboxPromptWatchers.keys()) stopSandboxPromptWatcher(terminalId)
      backend.dispose()
    },
  }
}
