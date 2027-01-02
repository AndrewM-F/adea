// Harness runtime registration (#31/#32 substrate, #400 launch orchestration):
// wires the one-click harness installer, the ACP lane adapter, and the canonical-session
// run operations onto the M10 command registry, and registers the
// `dev.session.events` runtime-events-v1 stream.
//
// Everything here runs behind the M10 gate — envelope, capability set,
// replay, expiry, and scope admission have passed before a handler runs.
// This module re-checks what it owns and fails closed:
// - every operation re-checks the authenticated scope;
// - every runtime_session-bound operation re-checks the envelope resource
//   binding (kind, id, generation) against the canonical RuntimeSession
//   record before dispatch — the dev.session.create/transferInput pattern;
// - runs and connections bind to the canonical RuntimeSession identity.
//   Dev and Chat share the same runtimeSessionId; this slice never invents
//   a second session type;
// - genuine host absence (no harness installed, no ACP harness,
//   no launchable default) surfaces as typed contract errors — never a
//   fabricated session or run.
//
// Ownership boundary: this slice owns launch orchestration, status, history,
// and the event stream — never the harness's internal loop. No prompt
// rewriting, no compaction, no tool interception; status transitions are
// applied only from OBSERVED facts carried by the gate or by this register's
// own launch/resume/cancel decisions.
import type { NotifiedRun } from '@adea-ai/dev-view/chat/notifications'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'

import type { RuntimeQuestionAnswer } from '../../../../../../packages/types/src/dev-runtime-interactions'
import type { AuthorityAudit } from '../audit'
import {
  createRuntimeConnectionInventory,
  type RuntimeConnectionEntry,
  type RuntimeConnectionSnapshot,
} from '../discovery/inventory'
import type { HarnessDiscoverySource, HarnessProbeSelection } from '../discovery/types'
import type { ChannelAuthority, ChannelIdentity } from '../channel/authority'
import type { ChannelGateway, StreamProvider } from '../channel/server'
import type {
  AcpConnection,
  AcpConnectionState,
  DevCommand,
  DevError,
  DevOperation,
  HarnessAuthState,
  HarnessRunDiagnostic,
  HarnessPreference,
  HarnessPreferenceMutableFields,
  HarnessRun,
  HarnessRunState,
  InstallableHarnessId,
  RuntimeConnectionInventorySnapshot,
  MemoryProposalReceipt,
  RuntimeEvent,
  RuntimeEventHistoryPage,
  RuntimeSession,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import {
  devOperationDecoders,
  encodeCbor,
  isPiRuntimeSessionId,
} from '../../../../../../packages/types/src/dev-runtime'
import type { PiSessionResolver } from '../pi-sessions/resolver'
import {
  ACP_HARNESS_ENDED,
  ACP_HARNESS_NOT_RUNNING_AT_START,
  createAcpLane,
  type AcpLane,
  type AcpLaneDriver,
  type ResolvedHarnessInstallation,
} from './acp-lane'
import { createAcpEventProducer, providerQualifiedModel } from './acp-event-producer'
import { createDurableJsonStore } from '../host-store'
import { createHarnessApprovals } from './acp-approvals'
import type { MemoryPreamble } from '../../memory/preamble'
import type { MemoryAgentTrace } from '../../memory/provenance'
import type { HarnessAccountResolution } from '../connections/register'
import { harnessFamilySpec } from '../discovery/families'
import { createHarnessSignIn, HARNESS_SIGN_IN_ARGS, type HarnessSignInRun } from './sign-in'
import type { VaultSecret } from '../vault'
import {
  createSessionEventLog,
  EVENT_PAGE_MAX,
  RuntimeEventRecoveryRequiredError,
  type SessionEventLog,
} from './events'
import { transcriptEvent, transcriptPromptText } from './transcript-content'
import { VISIBLE_SUMMARY_TEXT_MAX } from '../../../../../../packages/types/src/dev-runtime-visible-summaries'
import { createConversationCheckpointRuntime, type CheckpointRestoreAdapter } from './checkpoints'
import {
  assignsHarnessConversationId,
  checkLaunchOptions,
  harnessConversationArgs,
  harnessInitialPromptArgs,
  harnessLaunchArgs,
  harnessTerminalLaunchDefaults,
  LAUNCH_DEFAULT_FAMILIES,
  parseHarnessExtraFlags,
  skipsHarnessPermissions,
  isHarnessConversationId,
  resumesHarnessConversation,
} from './launch-options'
import {
  appMcpServersForAgentPane,
  mergeCodexMcpOverrides,
  terminalMcpArgs,
  type HarnessMcpServer,
} from './mcp-servers'
import { removeSessionLaunchFiles, writeSessionLaunchFile } from './launch-files'
import { followAntigravityConversation, prepareAntigravityReport } from './antigravity-conversation'
import { nativeConfigIsolation, type NativeConfigIsolation } from './native-config-isolation'
import {
  createNativeTranscriptMapper,
  isNativeLogFormat,
  nativeTranscriptFormat,
  nativeTranscriptLocator,
  nativeTranscriptUserId,
  piSessionFileId,
  piSessionFolders,
  piSessionSuccessor,
  tailNativeTranscript,
  type NativeTranscriptItem,
} from './native-transcript'
import {
  codexControlSocket,
  followCodexAppServer,
  type CodexAppServerFollower,
  type OpenCodeServerFollower,
  followOpenCodeServer,
  loopbackPort,
  openCodeServesOnPort,
} from './native-session'
import { createHarnessInstaller, type HarnessInstaller, type HarnessInstallRunner } from './install'
import { createHarnessDeviceDefaultAuthority } from './device-default'
import { createHarnessLaunchDefaultsAuthority } from './launch-defaults'
import type { trustHarnessFolder } from './folder-trust'
import { createHarnessPreferenceAuthority, type HarnessPreferenceAuthority } from './preferences'
import { createRunHistoryStore, type RunHistoryStore } from './runs'
import { RUN_ACTIVE_STATES, RUN_TERMINAL_STATES, canTransitionRun, runEventKind } from './status'
import { summarizeWorkspaceRuns } from './workspace-summary'
import { registerFollowUpQueue } from './follow-up-register'
import { registerSteer } from './steer-register'
import {
  createLimitRecoveryHost,
  providerReachable,
  type LimitRecoveryHost,
} from './limit-recovery-host'
import { SESSION_SLEEPING, sessionSleepRefusal } from './session-sleep'
import type { FollowUpAttachmentReader } from './follow-ups'
import { createDeltaCoalescer } from './delta-coalescer'
import { forgetAcpModelListings } from '../discovery/models'
import { createHostFirstReplyRecorder } from './first-reply'
import type { FirstReplyRecorder } from '../../../../../../packages/types/src/first-reply-latency'
import { devError } from '../dev-error'
import { accountCredentialEnv, withoutEnv } from '../../provider-credential-env'
import { sameScope } from '../../../../../../packages/types/src/dev-runtime-scope'

/** How long a first message waits for its terminal harness to report itself ready. */
const FIRST_PROMPT_WAIT_MS = 120_000

/** The reason a stopped terminal run carries once its agent was seen to end. */
const AGENT_STOPPED = 'stopped; the agent and its processes ended'

/** The active and terminal run states as sets: membership is checked on every run projection. */
const ACTIVE_RUN_STATES: ReadonlySet<HarnessRunState> = new Set(RUN_ACTIVE_STATES)
const TERMINAL_RUN_STATES: ReadonlySet<HarnessRunState> = new Set(RUN_TERMINAL_STATES)

export type HarnessRuntimeInput = {
  /** The app log: each launch's lane, model and argv flags, for a device run to read. */
  log?: (line: string) => void
  /** Absent in production until a native/ACP adapter proves restore support. */
  checkpointRestoreAdapter?: CheckpointRestoreAdapter
  checkpointRestoreTimeoutMs?: number
  authority: ChannelAuthority
  /** The verified local-lane scope; the shell IS the runtime node here. */
  scope: Scope
  dataDir: string
  /** Canonical RuntimeSession resolution (project/session projection). */
  resolveSession: (runtimeSessionId: string) => RuntimeSession | undefined
  /** This workspace's Pi sessions: read-only, history only, resolved from the Pi host. */
  piSessions?: PiSessionResolver
  /** Persists canonical session mutations so both views observe them. */
  persistSession: (session: RuntimeSession, checkpointRestoreId?: string) => void
  /**
   * Told when a session has activity: a person's prompt delivered to its agent, or an agent turn
   * (a reply or a tool call). A launch alone is not activity: the default agent starts with every
   * new session.
   */
  markSessionActive?: (runtimeSessionId: string) => void
  getSessionRestoreCommit?: Parameters<
    typeof createConversationCheckpointRuntime
  >[0]['getSessionRestoreCommit']
  /** Shell event bus; harness changes publish so Dev and Chat share them. */
  publish?: (event: string, payload: unknown) => void
  /** Full-duplex gateway; the runtime-events-v1 stream serves through it. */
  gateway?: ChannelGateway
  /**
   * Time-to-first-reply phases of each turn (adea#449), kept in this process. Defaults to a
   * bounded in-memory recorder that also appends to a local file only when
   * `ADEA_FIRST_REPLY_TRACE=1`.
   */
  firstReply?: FirstReplyRecorder
  /** Runs a harness's official installer (tests script it; production runs Pi's own). */
  harnessInstallRunner?: HarnessInstallRunner
  /** Overrides the attach replay bound (tests only; production replays the newest 500). */
  streamReplayLimit?: number
  /** Overrides the ACP lane driver (tests inject scripted handshakes). */
  acpDriver?: AcpLaneDriver
  /** The directory of a worktree, handed to an ACP harness as its working directory. */
  resolveWorktreeRoot?: (worktreeId: string) => string | undefined
  /**
   * Re-proves the folder authority of a session's worktree before a harness starts: its root
   * bookmark must still validate (not revoked, missing, symlinked or replaced). Throws a refusal
   * with a short reason; absent, only the folder's existence is checked.
   */
  assertSessionRoot?: (worktreeId: string) => void
  /**
   * Discovery sources the explicit rescan (`dev.harness.inventoryRefresh`)
   * runs. Absent, the inventory is read-only: a rescan reports the stored
   * observation and never probes the machine.
   */
  discoverySources?: readonly HarnessDiscoverySource[]
  /**
   * Keeps the stored observation fresh without anyone asking: one scan when the runtime starts,
   * and one in the background whenever a read finds the observation stale, empty or not recent. A read still never
   * waits for a probe. The shipped shell sets it; tests leave it off so no scan runs unasked.
   */
  keepInventoryFresh?: boolean
  /**
   * #400 residue: guarded PTY prompt delivery (the terminal runtime's input
   * authority). Absent on hosts without a terminal runtime — delivery then
   * records a typed non-delivery instead of pretending the prompt shipped.
   */
  deliverPrompt?: PromptDeliverySeam
  /**
   * #395: types a follow-up into the agent TUI of a run launched in a terminal (the terminal
   * runtime's `deliverTyped`). Absent, such a run's follow-ups stay queued as undeliverable.
   */
  deliverTyped?: (request: {
    runtimeSessionId: string
    terminalId: string
    terminalGeneration: number
    text: string
  }) => Promise<{ ok: true; bytes: number } | { ok: false; code: string; message: string }>
  /** Whether the harness of a terminal has it now (the terminal runtime's `harnessInFront`). */
  harnessInFront?: (terminalId: string, generation: number) => boolean
  /** Test seam: how long a held first message waits for its harness to report itself ready. */
  firstPromptWaitMs?: number
  /**
   * #1392: opens a queued message's stored attachments at delivery. Read lazily because the
   * attachment store is composed after this runtime; absent, messages with attachments refuse.
   */
  readAttachments?: () => FollowUpAttachmentReader | undefined
  /**
   * #400 residue: harness-in-PTY spawn (the terminal runtime's spawn seam).
   * Spawns the host-resolved harness executable as the PTY child of a new
   * terminal bound to the runtime session and reports the binding. Absent on
   * hosts without a terminal runtime — an `attachTerminal` launch then
   * refuses typed before any run record exists.
   */
  spawnHarnessTerminal?: HarnessPtySpawnSeam
  /**
   * Trusts a session's folder in the harness's own config before its terminal starts
   * (folder-trust.ts), so it opens without a trust prompt. Absent, nothing is written.
   */
  trustFolder?: typeof trustHarnessFolder
  /**
   * What keeps the person's own hooks, plugins and MCP servers out of a terminal launch (A37).
   * Production reads them with the harness's own config listing (`nativeConfigIsolation`).
   */
  isolateNativeConfig?: (
    input: Parameters<typeof nativeConfigIsolation>[0]
  ) => Promise<NativeConfigIsolation>
  /**
   * The Design app's MCP servers (design tools the person turned on for agents). Each ACP and
   * Claude Code launch receives them next to Adea's own, which is none by default.
   */
  designMcpServers?: () => readonly HarnessMcpServer[]
  /**
   * Stdio MCP servers that installed App Library apps' sidecars offer to a launch in `cwd`
   * (app-packages/host.ts `mcpServers`, which starts the ones not yet running). Absent, none.
   */
  appMcpServers?: (
    cwd: string | undefined
  ) => readonly HarnessMcpServer[] | Promise<readonly HarnessMcpServer[]>
  /** Test seam for the harness CLI sign-in; production spawns the discovered executable. */
  runHarnessSignIn?: HarnessSignInRun
  /**
   * #400 residue: sidecar-OBSERVED terminal terminations. The register
   * derives bound-run status only from these observed facts — a signal is
   * never treated as an exit status, and the register never signals a
   * process the terminal runtime owns.
   */
  observeTerminalExit?: TerminalExitSubscription
  /**
   * Program-REPORTED status (OSC 7501) of terminals. The register moves a
   * bound run's state only from what the program itself reported; nothing is
   * inferred from output, and a run that ended is never reopened.
   */
  observeTerminalStatus?: TerminalStatusSubscription
  /** The last report of one terminal, so a run bound after the program reported still sees it. */
  readTerminalStatus?: (terminalId: string) => TerminalStatusNotice | undefined
  /**
   * Each item a terminal run's own session log says (native-transcript.ts), after it is recorded:
   * GitButler mode turns a prompt typed into the TUI into a session branch and turn (#344 Q06).
   */
  /**
   * A Sandbox session's guest, seen from this host (execution/sandbox): the folder its harnesses
   * run in, and the shared Claude Code folder its sandbox mounts as the guest's `~/.claude`.
   * `undefined` for any other session; `null` for a Sandbox session whose guest is not known yet.
   */
  sandboxHarnessView?: (
    runtimeSessionId: string
  ) => Readonly<{ guestPath: string; claudeHome?: string }> | null | undefined
  onNativeTranscriptItem?: (
    event: Readonly<{
      runtimeSessionId: string
      harnessRunId: string
      worktreeRoot: string
      item: NativeTranscriptItem
    }>
  ) => void
  /**
   * Whether a run's bound terminal still has its process (`undefined` when that cannot be asked).
   * An exit is normally observed as it happens, but one that happened while nothing was listening
   * (the app was restarted, or the terminal was closed first) leaves the run reading as active.
   */
  terminalAlive?: (terminalId: string, generation: number | undefined) => boolean | undefined
  /**
   * The live terminals of this scope, once Herdr Core is ready (it rejects when Core cannot be
   * asked: a census that cannot observe cannot prove absence). Given, the register reconciles the
   * runs it holds as active on start: a run whose terminal no longer runs ends `disconnected` (an
   * app quit took its exit with it), and one whose terminal outlived the app is observed again.
   */
  terminalCensus?: () => Promise<readonly Readonly<{ terminalId: string; generation: number }>[]>
  /**
   * Watches a surviving terminal's shell again for the end of the harness typed into it before this
   * start; its end, or that it had already quit, arrives through `observeTerminalExit`.
   */
  rewatchHarness?: (terminalId: string, generation: number) => Promise<void>
  /**
   * Session sleep (adea#394): ends the terminals a sleeping session's agent ran in, through the
   * terminal runtime (the register never signals a process itself). Absent, sleep is unavailable.
   */
  endHarnessTerminals?: (terminalIds: readonly string[], reason: string) => Promise<void>
  /**
   * Ends the terminal a stopped run's agent works in, with every process the agent started, through
   * the terminal runtime. Answers whether all of it was seen to end. Absent, a stop of a terminal
   * run cannot end its process, so the run is let go of as `disconnected`.
   */
  stopHarnessTerminal?: (terminalId: string, generation: number, reason: string) => Promise<boolean>
  /** When a person last typed a line into one of the session's terminals (epoch ms). */
  lastSessionInputAt?: (runtimeSessionId: string) => number | undefined
  /** How many viewers on other machines have the session's terminals open now. */
  externalSessionViewers?: (runtimeSessionId: string) => number
  /**
   * ADR 0012 workspace memory: compiles the bounded launch preamble for ONE
   * workspace's active entries (undefined when injection is off or there is
   * nothing to inject). The launch transaction always passes the session's
   * own `scope.workspaceId`; absent, launches inject nothing.
   */
  memoryPreamble?: (workspaceId: string) => MemoryPreamble | undefined
  /**
   * adea#316: the session's project as the harness should know it (the project's folders on this
   * computer and on other machines), or undefined when there is nothing to say. It joins the first
   * delivery after the memory preamble, and only when something is delivered anyway.
   */
  projectContext?: (session: RuntimeSession) => string | undefined
  /**
   * ADR 0012 agent proposals: stores `text` as a pending, agent-sourced
   * entry of the named workspace. Absent, `dev.memory.propose` refuses
   * typed `capability_unavailable`.
   */
  proposeMemory?: (
    workspaceId: string,
    text: string,
    origin: MemoryAgentTrace
  ) => Readonly<{ id: string; status: 'active' | 'pending'; createdAt: string }>
  /**
   * Workspace connections (ADR 0012): resolves the active workspace's harness
   * account binding for a family. Absent keeps every launch on the device's
   * own harness authentication (`device_default`).
   */
  resolveHarnessAccount?: (input: {
    harnessId: string
    operation: string
  }) => HarnessAccountResolution
  /**
   * Isolated provider accounts (adea#403, provider-profiles.ts): the environment that points the
   * harness's own CLI at one profile's config home (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`). Rejects
   * with a typed `{ code, message }` for an unknown, signed-out or other-family profile. Absent,
   * a launch naming a profile refuses `capability_unavailable`.
   */
  providerProfileEnv?: (
    profileId: string,
    family: string | undefined
  ) => Promise<Readonly<Record<string, string>>>
  /**
   * adea#403: whether the person allowed a structured run stopped by a usage limit to continue
   * once after the reset the provider reported (Settings › Machines › Providers). Read on every
   * check, so turning it off stops a resume that is waiting. Absent: no run ever continues alone.
   */
  resumeAfterLimitReset?: () => boolean
  /** Whether a harness family's provider can be reached now (limit-recovery-host.ts by default). */
  providerReachable?: (family: string | undefined) => Promise<boolean>
  audit?: AuthorityAudit
  now?: () => number
}

/**
 * The terminal runtime's harness-in-PTY spawn verdict. `ok: true` binds the
 * run to the terminal id/generation; `ok: false` is the typed spawn refusal.
 */
type HarnessPtySpawnResult =
  | Readonly<{ ok: true; terminalId: string; terminalGeneration: number }>
  | Readonly<{ ok: false; code: string; message: string }>

type HarnessPtySpawnSeam = (request: {
  runtimeSessionId: string
  worktreeId: string
  /** Host-resolved harness executable identity; never renderer-supplied. */
  shell: string
  /** The harness's discovery family (`claude-code`): names its command inside a sandbox. */
  family?: string
  /** Flags the host built from a validated model and reasoning level; never renderer argv. */
  args?: readonly string[]
  /** Non-secret environment the host built for the harness (its config isolation, A37). */
  env?: Readonly<Record<string, string>>
  /** Variables the harness must not see: credentials other than the picked account's. */
  unsetEnv?: readonly string[]
  /**
   * A workspace-bound harness account (ADR 0012): the sanitized-env key and
   * the just-unsealed vault secret, delivered only into this PTY child's
   * environment. Never persisted, logged, or echoed into a reply or event.
   */
  launchCredential?: Readonly<{ envKey: string; secret: VaultSecret }>
}) => HarnessPtySpawnResult | Promise<HarnessPtySpawnResult>

/** One sidecar-observed terminal termination. `exitCode: null` is a signal. */
type TerminalExitNotice = Readonly<{
  terminalId: string
  generation: number
  exitCode: number | null
}>

type TerminalStatusNotice = Readonly<{
  terminalId: string
  generation: number
  status: Readonly<{
    state: 'idle' | 'working' | 'done' | 'blocked' | 'error'
    kind?: 'permission' | 'question' | 'auth'
    message?: string
  }>
}>

type TerminalStatusSubscription = (cb: (notice: TerminalStatusNotice) => void) => () => void

type TerminalExitSubscription = (cb: (notice: TerminalExitNotice) => void) => () => void

/** A launch's initial-prompt delivery request into the session's PTY. */
type PromptDeliveryRequest = Readonly<{
  runtimeSessionId: string
  harnessRunId: string
  prompt: string
}>

/**
 * The terminal runtime's delivery verdict (its guarded fenced-write result).
 * `ok: true` carries the fenced-write provenance; `ok: false` is a typed
 * non-delivery the launch transaction records. The register defers to a live
 * ACP lane BEFORE calling the seam — the explicit split: an ACP lane owns the
 * session's structured transport, so its lane adapter delivers the prompt and
 * the host never touches the PTY input stream.
 */
type PromptDeliveryResult =
  | Readonly<{
      ok: true
      terminalId: string
      terminalGeneration: number
      chunks: number
      bytes: number
    }>
  | Readonly<{ ok: false; code: string; message: string }>

type PromptDeliverySeam = (
  request: PromptDeliveryRequest
) => PromptDeliveryResult | Promise<PromptDeliveryResult>

export type HarnessRuntimeRegistration = Readonly<{
  /** Settles once the start-up reconcile of terminal-bound runs is done (test/ops seam). */
  reconciled: Promise<void>
  checkpoints: ReturnType<typeof createConversationCheckpointRuntime>
  commands: readonly DevOperation[]
  /** One-click install of Pi as an ordinary user install, for a machine with no harness. */
  installer: HarnessInstaller
  lane: AcpLane
  /** Canonical event log backing dev.session.events (test/ops seam). */
  events: SessionEventLog
  /** Preference authority implementing the root-default policy. */
  preferences: HarnessPreferenceAuthority
  /** Bounded run history store (test/ops seam). */
  history: RunHistoryStore
  /** The runs as a person is told about them (notifications), never what decides on one. */
  presentedRuns(): readonly NotifiedRun[]
  /**
   * Whether the run's last turn was stopped before it finished, as its harness's own session says.
   * The run's state cannot tell: a stopped turn waits for input like a finished one, and Pi exits
   * with 0 after one (adea#499). Kept in memory, for runs this app has followed.
   */
  turnStopped(harnessRunId: string): boolean
  /** Whether the run's first message was recorded as not sent. In memory, as `turnStopped` is. */
  firstPromptUnsent(harnessRunId: string): boolean
  /** Runs waiting to continue after a usage limit resets (adea#403); absent when not opted in. */
  limitRecovery?: LimitRecoveryHost
  /**
   * Ends the runs bound to terminals Adea is about to end itself (Remove project), as `cancelled`
   * with `detail` as the reason, before the kill. The kill's exit and the start-up reconcile then
   * find a run that already ended and leave it as it is, instead of calling it disconnected.
   */
  endTerminalRuns(terminalIds: ReadonlySet<string>, detail: string): void
  /**
   * Stops the turn of the agent in a terminal through the agent's own server, where the terminal's
   * stop key would close it. Undefined where no such agent runs; else whether its server took it.
   */
  interruptTerminalAgent(terminalId: string, generation: number): Promise<boolean> | undefined
  /** Closes an archived session's structured harness lanes, its runs first as cancelled. */
  endSessionLanes(runtimeSessionId: string, detail: string): Promise<void>
  /**
   * Ingests shell-bus session facts (dev.session.updated) into the canonical
   * event log so the stream carries the register's session lifecycle too.
   * Harness publishes are emitted, never re-ingested.
   */
  ingestSessionPublish(event: string, payload: unknown): void
  /** Harness families this node can launch (the discovered inventory) — the
   *  workspace connections settings rows. */
  discoveredFamilies(): readonly {
    harnessId: string
    displayName: string
    auth: HarnessAuthState
    /** The installed version discovery read. */
    version?: string
    /** The real path of a user-managed install. */
    executable?: string
  }[]
  /**
   * Looks for installed harnesses and their sign-ins again (detection only, nothing is run) before
   * a settings page lists them; a scan that just ended counts.
   */
  renewInventory(): Promise<void>
  /** Probes this machine's harnesses again and stores what it finds. */
  /** Probes this harness, or every one when none is named (an explicit rescan). */
  rescan(harnessId?: string): Promise<void>
  /**
   * Runs a harness's own CLI sign-in on this machine (`claude auth login`, `codex login`); the CLI
   * opens the browser and keeps the tokens itself, so Adea never sees them. Resolves after the CLI
   * exits and discovery has re-read the harness, rejects when it refused or timed out.
   */
  signIn(harnessId: 'claude-code' | 'codex'): Promise<void>
  /** That sign-in was run elsewhere (Settings › Usage limits): look at the harness again. */
  signedIn(harnessId: 'claude-code' | 'codex'): Promise<void>
}>

/**
 * Refuses a launch whose session folder is gone (a stale worktree record whose root was deleted).
 * A harness spawned there fails with "cannot start <program>", naming the program, not the folder.
 */
function requireSessionFolder(root: string | undefined): void {
  if (root === undefined) return
  let exists = false
  try {
    exists = statSync(root).isDirectory()
  } catch {
    exists = false
  }
  if (!exists) throw devError('not_found', `Project folder is missing: ${root}`)
}

/**
 * Resolves a harness installation from the M10 #30 discovery inventory read
 * (never a re-probe — the inventory read is a pure projection of persisted facts).
 */
type InstallationResolution =
  | { kind: 'connection'; installation: ResolvedHarnessInstallation }
  | undefined

/**
 * How many transcript items may follow a run's model and level fact before a new turn says them
 * again: a chat opened on a long conversation reads only its newest events, and Pi names its model
 * once, when the session starts.
 */
const SETTINGS_RESTATED_AFTER = 200

/** How old the last scan may be before an inventory read starts another behind its reply. */
const RESCAN_AFTER_MS = 30_000
/** The same while no harness is known, when the person may be installing the first one. */
const RESCAN_EMPTY_AFTER_MS = 1_000

type ProviderHandler = (
  command: DevCommand,
  identity?: ChannelIdentity
) => unknown | Promise<unknown>

/** The typed code a refusal carries (`DevError.code`), or `unknown`. Never its message. */
function errorCodeOf(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
  return typeof code === 'string' ? code : 'unknown'
}

/** A harness update carrying reply text: what counts as the turn's first provider text. */
function isReplyText(update: unknown): boolean {
  if (typeof update !== 'object' || update === null) return false
  const { sessionUpdate, content } = update as { sessionUpdate?: unknown; content?: unknown }
  if (sessionUpdate !== 'agent_message_chunk' || typeof content !== 'object' || content === null)
    return false
  const { type, text } = content as { type?: unknown; text?: unknown }
  return type === 'text' && typeof text === 'string' && text.length > 0
}

export function registerHarnessRuntime(input: HarnessRuntimeInput): HarnessRuntimeRegistration {
  const now = input.now ?? Date.now
  const firstReply = input.firstReply ?? createHostFirstReplyRecorder({ dataDir: input.dataDir })
  const log = (line: string): void => {
    try {
      input.log?.(line)
    } catch {
      // A log that fails never costs a launch.
    }
  }
  const lane = createAcpLane({
    assertSessionInputAvailable: (id) => checkpoints.assertInputAvailable(id),
    scope: input.scope,
    dataDir: input.dataDir,
    driver: input.acpDriver ?? fallbackAcpDriver(),
    ...(input.audit ? { audit: input.audit } : {}),
    // The lane already refuses the connection; the run it served ends here.
    onConnectionEnded: (connection) => endAcpRuns(connection, connection.closeReason),
  })
  // The M10 #30 inventory read is store-backed: read() never probes; only the
  // explicit rescan (`dev.harness.inventoryRefresh`) runs the sources.
  const inventory = createRuntimeConnectionInventory({
    dataDir: input.dataDir,
    sources: input.discoverySources ?? [],
  })
  // Install Pi is the person's own install by Pi's official installer; once discovery finds it,
  // it is a harness like any other.
  const installer = createHarnessInstaller({
    scope: input.scope,
    now,
    ...(input.harnessInstallRunner ? { run: input.harnessInstallRunner } : {}),
    // Without discovery sources a pass would replace the stored observation with an empty one.
    rescan: (harnessId) => {
      if ((input.discoverySources?.length ?? 0) === 0) return Promise.resolve(undefined)
      // A new install lists its models afresh.
      forgetAcpModelListings()
      return runRescan(probeOnly(harnessId))
    },
    installed: (harnessId) => {
      const entry = inventory
        .read(input.scope)
        .connections.find((connection) => connection.family === harnessId)
      return entry
        ? {
            installationId: entry.id,
            ...(entry.version !== undefined ? { version: entry.version } : {}),
          }
        : undefined
    },
    onSettled: (status) =>
      publish('harness.installed', {
        harnessId: status.harnessId,
        state: status.state,
        ...(status.installationId !== undefined ? { installationId: status.installationId } : {}),
      }),
  })
  const runStore = createRunHistoryStore({ dataDir: input.dataDir, scope: input.scope })
  /** Every observed run change also reaches the steer coordinator (adea#451). */
  let onRunObserved: ((run: HarnessRun) => void) | undefined
  const runs: RunHistoryStore = {
    ...runStore,
    observe(observation) {
      const next = runStore.observe(observation)
      onRunObserved?.(next)
      return next
    },
    replace(run) {
      runStore.replace(run)
      onRunObserved?.(run)
    },
  }
  /** Runs whose bound terminal's exit and status this register observes. */
  const observedTerminalRuns = new Set<string>()
  /** Runs whose last turn was stopped before it finished; `turnStopped` in the registration. */
  const stoppedTurns = new Set<string>()
  /** Runs whose first message was recorded as not sent; `firstPromptUnsent` in the registration. */
  const unsentFirstPrompts = new Set<string>()
  /** Runs whose terminal program says it is blocked on an answer, not on its next message. */
  const askingRuns = new Set<string>()
  const noteTurnEnd = (runId: string, stopReason: unknown) => {
    if (stopReason === 'cancelled') stoppedTurns.add(runId)
    else stoppedTurns.delete(runId)
  }

  /**
   * Reasoning the native follower just read from a harness's own session log, by source event id:
   * the one observation the event log admits a `turn.reasoning_summary` on. Each is taken once.
   */
  const nativeReasoningSeen = new Set<string>()
  const events = createSessionEventLog({
    dataDir: input.dataDir,
    scope: input.scope,
    resolveSession: input.resolveSession,
    verifyVisibleSummary: (observation) =>
      observation.source === 'native' &&
      observation.kind === 'turn.reasoning_summary' &&
      nativeReasoningSeen.delete(observation.sourceEventId),
  })
  const checkpoints = createConversationCheckpointRuntime({
    dataDir: input.dataDir,
    scope: input.scope,
    events,
    resolveSession: input.resolveSession,
    persistSession: input.persistSession,
    getSessionRestoreCommit: input.getSessionRestoreCommit,
    adapter: input.checkpointRestoreAdapter,
    restoreTimeoutMs: input.checkpointRestoreTimeoutMs,
    now,
  })
  const followUps = registerFollowUpQueue({
    authority: input.authority,
    scope: input.scope,
    dataDir: input.dataDir,
    resolveSession: input.resolveSession,
    runs,
    events,
    lane,
    structuredDelivery: input.acpDriver?.deliverPrompt !== undefined,
    ...(input.deliverTyped && input.terminalAlive
      ? { typedDelivery: { alive: input.terminalAlive, deliver: input.deliverTyped } }
      : {}),
    ...(input.readAttachments ? { readAttachments: input.readAttachments } : {}),
    firstReply,
    familyOf: (installationId) => {
      try {
        return resolveInstallation(installationId)?.installation.family
      } catch {
        return undefined
      }
    },
    recordDelivered: ({ messageId, ...delivered }) =>
      recordLanePrompt({
        ...delivered,
        facts: { followUpMessageId: messageId },
        sourceEventId: `host:follow-up:${delivered.run.id}:${messageId}`,
      }),
  })
  /** Records a later message handed to a run's structured lane as its `turn.user_input`. */
  function recordLanePrompt(params: {
    session: RuntimeSession
    run: HarnessRun
    text: string
    bytes: number
    acpConnectionId: string
    acpConnectionGeneration: number
    facts: Readonly<Record<string, string>>
    sourceEventId: string
  }): void {
    appendEventFact({
      session: params.session,
      harnessRunId: params.run.id,
      kind: 'turn.user_input',
      classification: 'workspace_private',
      payload: {
        harnessRunId: params.run.id,
        ...transcriptPromptText(params.text),
        transport: 'acp',
        acpConnectionId: params.acpConnectionId,
        acpConnectionGeneration: params.acpConnectionGeneration,
        bytes: params.bytes,
        ...params.facts,
      },
      sourceEventId: params.sourceEventId,
    })
  }
  /**
   * adea#451: a correction for the running turn (`dev.session.steer`). Codex in its TUI takes it in
   * the turn through its own app-server; a structured lane takes it as the same run's next turn.
   */
  const steer = registerSteer({
    authority: input.authority,
    scope: input.scope,
    dataDir: input.dataDir,
    resolveSession: input.resolveSession,
    runs,
    lane,
    structuredDelivery: input.acpDriver?.deliverPrompt !== undefined,
    codexFollower: (harnessRunId) => codexFollowers.get(harnessRunId),
    family: (installationId) =>
      inventory.read(input.scope).connections.find((entry) => entry.id === installationId)?.family,
    recordDelivered: ({ commandId, ...delivered }) =>
      recordLanePrompt({
        ...delivered,
        facts: { steerCommandId: commandId },
        sourceEventId: `host:steer:${commandId}`,
      }),
  })
  onRunObserved = (run) => steer.observeRun(run)
  /**
   * A structured run's harness asking permission for a tool: held for the person's Approve or
   * Deny (`dev.session.answerHarnessApproval`), refused when it cannot be recorded, and expired
   * when the run ends, the session moves on, or nobody answers in time (acp-approvals.ts).
   */
  const approvals = createHarnessApprovals({
    events,
    lane,
    resolveSession: input.resolveSession,
    runState: (harnessRunId) => runs.get(harnessRunId)?.state,
    onChanged: ({ harnessRunId, runtimeSessionId, asked }) => {
      syncApprovalState(harnessRunId, runtimeSessionId)
      // An approval beside an open question, or a question beside an approval, leaves the run's
      // state as it was: said apart, or a person told of only one of them would hear nothing.
      if (asked) publish('run.waiting', { harnessRunId, runtimeSessionId, asked })
    },
    now,
  })

  /**
   * adea#403: a structured run stopped by a usage limit continues once after the reset, under the
   * account it was launched with, through its own follow-up queue, and only when the person opted
   * in. limit-recovery.ts decides; limit-recovery-host.ts records and acts.
   */
  const limitRecoveryHost = input.resumeAfterLimitReset
    ? createLimitRecoveryHost({
        dataDir: input.dataDir,
        now,
        run: (runId) => runs.get(runId),
        activeRunId: (runtimeSessionId) =>
          input.resolveSession(runtimeSessionId)?.activeHarnessRunId,
        autoResume: input.resumeAfterLimitReset,
        profileState: async (run) => {
          const entry = inventory
            .read(input.scope)
            .connections.find((connection) => connection.id === run.installationId)
          if (run.providerProfileId !== undefined) {
            // The launch's own check: a removed account refuses `not_found`, a signed-out one
            // `auth_required`. The environment it returns is dropped here.
            if (!input.providerProfileEnv) return 'revoked'
            try {
              await input.providerProfileEnv(run.providerProfileId, entry?.family)
              return 'signed_in'
            } catch (error) {
              return (error as { code?: unknown } | undefined)?.code === 'auth_required'
                ? 'signed_out'
                : 'revoked'
            }
          }
          // The machine's own sign-in, as discovery last read it; unknown is not signed in.
          return entry?.auth === 'ready'
            ? 'signed_in'
            : entry?.auth === 'expired'
              ? 'expired'
              : 'signed_out'
        },
        online: (run) =>
          (input.providerReachable ?? providerReachable)(
            inventory
              .read(input.scope)
              .connections.find((connection) => connection.id === run.installationId)?.family
          ),
        pendingRequest: (runId) => approvals.waiting(runId),
        send: async ({ runtimeSessionId, key, prompt }) => {
          const session = input.resolveSession(runtimeSessionId)
          if (!session) return 'refused'
          const target = { runtimeSessionId, expectedGeneration: session.generation }
          // The host's own message, through the queue's own fences (live run, input boundary,
          // one delivery at a time); the queue re-reads the session after every await.
          const authorize = async () => () => undefined
          const queue = await followUps.execute({ ...target, action: 'read' }, { authorize })
          // Messages the person queued go first, and only they send them.
          if (queue.items.length > 0 || queue.delivery !== 'ready') return 'refused'
          const digest = createHash('sha256').update(key).digest('hex').slice(0, 32)
          const messageId = `limit-${digest}`
          const queued = await followUps.execute(
            {
              ...target,
              action: 'enqueue',
              expectedVersion: queue.version,
              messageId,
              text: prompt,
            },
            { authorize, idempotencyKey: `limit-enqueue:${digest}` }
          )
          const sent = await followUps.execute(
            { ...target, action: 'deliver', expectedVersion: queued.version },
            { authorize, idempotencyKey: `limit-deliver:${digest}` }
          )
          return sent.lastDelivery?.messageId === messageId &&
            sent.lastDelivery.status === 'accepted'
            ? 'sent'
            : 'refused'
        },
        log,
      })
    : undefined

  /**
   * The runs as a person is told about them. A run held by a question alone waits for a reply, not
   * an approval; its own state stays `awaiting_approval`, so nothing sends it another message or
   * takes its turn for finished (`awaiting_input`) meanwhile.
   */
  function presentedRuns(): readonly NotifiedRun[] {
    const presented: NotifiedRun[] = []
    for (const run of runs.list()) {
      if (run.state === 'awaiting_input' && !askingRuns.has(run.id)) {
        presented.push({ ...run, turn: stoppedTurns.has(run.id) ? 'stopped' : 'finished' })
      } else if (
        run.state === 'awaiting_approval' &&
        approvals.questionFor(run.id) !== undefined &&
        approvals.pendingFor(run.id).length === 0
      ) {
        presented.push({ ...run, state: 'awaiting_input' as const })
      } else {
        presented.push(run)
      }
    }
    return presented
  }

  /** The run waits on the person while a request is held, and works again once none is. */
  function syncApprovalState(harnessRunId: string, runtimeSessionId: string): void {
    const session = input.resolveSession(runtimeSessionId)
    let run = runs.get(harnessRunId)
    if (!session || !run || TERMINAL_RUN_STATES.has(run.state)) return
    const waiting = approvals.waiting(harnessRunId)
    try {
      if (waiting && run.state !== 'awaiting_approval') {
        // A run waiting for its next message works again before it can wait on an approval.
        if (run.state === 'awaiting_input')
          run = applyRunTransition(session, run, 'working', 'host')
        applyRunTransition(session, run, 'awaiting_approval', 'host')
      } else if (!waiting && run.state === 'awaiting_approval') {
        applyRunTransition(session, run, 'working', 'host')
      }
    } catch {
      // The run moved on (stopped, ended); that state stands.
    }
  }

  /** The person's own Pi when one is installed here and nothing blocks it. */
  function userPiInstallationId(projectId?: string): string | undefined {
    try {
      return inventory
        .read(input.scope)
        .connections.find(
          (entry) =>
            entry.family === 'pi' &&
            entry.provenance === 'user_managed' &&
            entry.eligibility.blockers.length === 0 &&
            !preferences.isDisabled(entry.id, projectId)
        )?.id
    } catch {
      // An unreadable inventory has no user Pi to offer (fail closed).
      return undefined
    }
  }

  /** What the root default launches: the person's own Pi, when one is installed here. */
  function rootDefaultInstallationId(): string | undefined {
    return userPiInstallationId()
  }

  const deviceDefault = createHarnessDeviceDefaultAuthority({ dataDir: input.dataDir })
  const launchDefaults = createHarnessLaunchDefaultsAuthority({ dataDir: input.dataDir })

  /**
   * The launch defaults as `dev.harness.launchDefaults` answers them: the stored choices, and what
   * a launch of each family adds now, resolved with the version installed here when there is one.
   */
  function launchDefaultsReply(): Record<string, unknown> {
    const state = launchDefaults.read()
    const preferences = launchDefaults.preferences()
    const versions = new Map<string, string | undefined>()
    for (const family of discoveredFamilies()) versions.set(family.harnessId, family.version)
    const families = [
      ...new Set([
        ...LAUNCH_DEFAULT_FAMILIES,
        ...versions.keys(),
        ...Object.keys(preferences.extraFlags),
      ]),
    ]
      .toSorted()
      .flatMap((family) => {
        const additions = harnessTerminalLaunchDefaults(family, versions.get(family), preferences)
        if (additions.args.length === 0 && Object.keys(additions.env).length === 0) return []
        return [
          {
            family,
            args: [...additions.args],
            env: Object.entries(additions.env).map(([name, value]) => ({ name, value })),
          },
        ]
      })
    return {
      skipPermissions: state.skipPermissions,
      fullscreen: state.fullscreen,
      extraFlags: state.extraFlags,
      families,
      skipPermissionFamilies: LAUNCH_DEFAULT_FAMILIES.filter(skipsHarnessPermissions),
      version: state.version,
      observedAt: iso(),
    }
  }
  /**
   * The root installation id the last synchronous preference resolution read,
   * so launchDefault does not read the inventory a second time for the same
   * root_default choice.
   */
  let resolvedRootInstallationId: string | undefined
  const preferences = createHarnessPreferenceAuthority({
    dataDir: input.dataDir,
    scope: input.scope,
    deviceDefaultActive: () => deviceDefault.read().family !== undefined,
    // The root default is the person's own Pi when they have one; a desktop without Pi has no
    // auto-launch candidate at all until the person installs one or picks a default.
    rootInstallationId: () => {
      resolvedRootInstallationId = rootDefaultInstallationId()
      return resolvedRootInstallationId
    },
  })

  function iso(): string {
    return new Date(now()).toISOString()
  }

  function requireScope(command: DevCommand): void {
    if (!sameScope(command.scope, input.scope)) {
      throw devError('channel_unauthorized', 'harness scope is not authorized')
    }
  }

  function resolveSessionOrThrow(runtimeSessionId: string): RuntimeSession {
    // A Pi session is read through dev.session.history only; nothing here acts on it.
    if (isPiRuntimeSessionId(runtimeSessionId))
      throw devError('capability_unavailable', 'Pi sessions are read-only here')
    const session = input.resolveSession(runtimeSessionId)
    if (!session) throw devError('not_found', 'runtime session not found')
    if (!sameScope(session.scope, input.scope)) {
      throw devError('identity_mismatch', 'runtime session belongs to another scope')
    }
    return session
  }

  /** The envelope resource for runtime_session operations must name this
   * session at its current generation before the provider acts on it. */
  function requireSessionResource(command: DevCommand, session: RuntimeSession): void {
    const resource = command.resource
    if (resource === undefined) {
      throw devError('identity_mismatch', 'operation requires a runtime_session resource binding')
    }
    if (resource.kind !== 'runtime_session') {
      throw devError('identity_mismatch', 'resource kind must be runtime_session')
    }
    if (resource.id !== session.id) {
      throw devError('identity_mismatch', 'resource id does not match the request body')
    }
    if (resource.generation !== session.generation) {
      throw devError('stale_generation', 'resource generation does not match the session record')
    }
  }

  /**
   * The envelope body was already decoded by the provider; checking its expected
   * generation against the current session does not need a second decode.
   */
  function requireGeneration(
    body: Readonly<Record<string, unknown>>,
    session: RuntimeSession
  ): void {
    if (session.generation !== (body.expectedGeneration as number)) {
      throw devError('stale_generation', 'runtime session generation conflict')
    }
  }

  /** A Pi session's transcript from the Pi host, bound to its id at generation 1 like any other. */
  async function readPiSessionHistory(
    command: DevCommand,
    body: Readonly<Record<string, unknown>>
  ): Promise<RuntimeEventHistoryPage> {
    if (!input.piSessions)
      throw devError('capability_unavailable', 'Pi sessions are not available on this host', true)
    const runtimeSessionId = body.runtimeSessionId as string
    const resource = command.resource
    if (
      !resource ||
      resource.kind !== 'runtime_session' ||
      resource.id !== runtimeSessionId ||
      resource.generation !== 1
    )
      throw devError('identity_mismatch', 'resource binding does not name this Pi session')
    if (body.expectedGeneration !== 1)
      throw devError('stale_generation', 'runtime session generation conflict')
    return input.piSessions.history(runtimeSessionId, {
      ...(body.beforeSequence !== undefined
        ? { beforeSequence: body.beforeSequence as string }
        : {}),
      ...(body.cursor !== undefined ? { cursor: body.cursor as string } : {}),
      ...(body.limit !== undefined ? { limit: body.limit as number } : {}),
    })
  }

  function requireLaunchableSession(session: RuntimeSession): void {
    checkpoints.assertInputAvailable(session.id)
    if (session.archived) {
      throw devError('invalid_state', 'an archived session launches no harness run')
    }
  }

  function resolveInstallation(id: string): InstallationResolution {
    const entry = inventory.read(input.scope).connections.find((connection) => connection.id === id)
    if (!entry) return undefined
    return {
      kind: 'connection',
      installation: {
        id: entry.id,
        executableIdentity: entry.executableIdentity,
        executableLabel: entry.executableLabel,
        acpAvailability: entry.acpAvailability,
        ...(entry.acpVersion !== undefined ? { acpVersion: entry.acpVersion } : {}),
        ...(entry.version !== undefined ? { version: entry.version } : {}),
        family: entry.family,
        auth: entry.auth,
        health: entry.health,
        capabilities: entry.capabilities,
      },
    }
  }

  function discoveredFamilies(): {
    harnessId: string
    displayName: string
    auth: HarnessAuthState
    version?: string
    executable?: string
  }[] {
    const families = new Map<
      string,
      { displayName: string; auth: HarnessAuthState; version?: string; executable?: string }
    >()
    try {
      for (const entry of inventory.read(input.scope).connections) {
        const known = families.get(entry.family)
        // One signed-in installation is enough for the family to read as signed in.
        if (!known || (known.auth !== 'ready' && entry.auth === 'ready'))
          families.set(entry.family, {
            displayName: entry.displayName,
            auth: entry.auth,
            ...(entry.version !== undefined ? { version: entry.version } : {}),
            ...(entry.provenance === 'user_managed'
              ? { executable: entry.executableIdentity }
              : {}),
          })
      }
    } catch {
      // An unreadable inventory projects no discovered families (fail closed).
    }
    return [...families].map(([harnessId, family]) => ({ harnessId, ...family }))
  }

  const runSignIn = createHarnessSignIn(input.runHarnessSignIn)
  async function signIn(harnessId: 'claude-code' | 'codex'): Promise<void> {
    const entry = inventory
      .read(input.scope)
      .connections.find((candidate) => candidate.family === harnessId)
    if (!entry) throw devError('not_found', `${harnessId} is not installed on this machine`)
    await runSignIn(entry.executableIdentity, HARNESS_SIGN_IN_ARGS[harnessId])
    await signedIn(harnessId)
  }

  async function signedIn(harnessId: 'claude-code' | 'codex'): Promise<void> {
    const entry = inventory
      .read(input.scope)
      .connections.find((candidate) => candidate.family === harnessId)
    // Another account can list other models: read them afresh.
    if (entry) forgetAcpModelListings(entry.executableIdentity)
    await runRescan(probeOnly(harnessId))
  }

  /** Turns an installation resolution into a launch-eligible installation,
   * surfacing genuine absence as typed contract errors with remediation. */
  function requireLaunchInstallation(id: string): ResolvedHarnessInstallation {
    const resolution = resolveInstallation(id)
    if (!resolution) {
      throw devError('not_found', 'harness installation is not registered on this runtime node')
    }
    return resolution.installation
  }

  /** Auto-launch guard (spec: a missing, unauthenticated, incompatible, or
   * unhealthy installation is never auto-launched). Explicit selection
   * surfaces the same facts as typed launch refusals. */
  function requireAutoLaunchable(
    installation: ResolvedHarnessInstallation,
    options: { accountInjected?: boolean } = {}
  ): void {
    // A workspace-bound account delivered into the launch satisfies a
    // missing native login; an expired native login still refuses.
    const satisfiedByAccount =
      options.accountInjected === true &&
      (installation.auth === 'required' || installation.auth === 'unknown')
    if (installation.auth !== 'ready' && !satisfiedByAccount) {
      throw devError(
        'auth_required',
        `harness authentication is ${installation.auth}; it cannot launch until the owner authorizes it`
      )
    }
    if (installation.health !== 'healthy') {
      throw devError(
        'unavailable',
        `harness health is ${installation.health}; it is never auto-launched in that state`
      )
    }
  }

  /** Resolve account and eligibility before any process-owning seam runs.
   * Only the PTY seam can deliver a workspace credential today; a structured
   * driver must never silently use its ambient account in that binding's place. */
  function admitLaunch(
    installation: ResolvedHarnessInstallation,
    attachTerminal: boolean,
    operation = 'dev.session.launchHarness'
  ): { account: HarnessAccountResolution | undefined; injectAccount: boolean } {
    const account =
      installation.family !== undefined && input.resolveHarnessAccount
        ? input.resolveHarnessAccount({ harnessId: installation.family, operation })
        : undefined
    if (account?.connection === 'workspace' && attachTerminal) {
      throw devError(
        'capability_unavailable',
        'workspace-bound terminal credential handoff is temporarily unavailable'
      )
    }
    const injectAccount = account?.connection === 'workspace' && attachTerminal
    if (account?.connection === 'workspace' && !injectAccount) {
      throw devError(
        'capability_unavailable',
        'this workspace account requires a terminal launch; structured account delivery is unavailable'
      )
    }
    requireAutoLaunchable(installation, { accountInjected: injectAccount })
    return { account, injectAccount }
  }

  function accountBinding(account: HarnessAccountResolution | undefined): string {
    return account?.connection === 'workspace'
      ? JSON.stringify([
          account.harnessId,
          account.profileId,
          account.profileVersion,
          account.envKey,
        ])
      : 'device_default'
  }

  /** A handshake/spawn can yield while the session or account changes. */
  function revalidateLaunch(
    session: RuntimeSession,
    installation: ResolvedHarnessInstallation,
    attachTerminal: boolean,
    account: HarnessAccountResolution | undefined,
    operation = 'dev.session.launchHarness'
  ): void {
    const currentSession = resolveSessionOrThrow(session.id)
    if (
      currentSession.generation !== session.generation ||
      currentSession.worktreeId !== session.worktreeId
    ) {
      throw devError('stale_generation', 'the session changed while the harness was starting')
    }
    requireLaunchableSession(currentSession)
    const currentInstallation = requireLaunchInstallation(installation.id)
    if (
      currentInstallation.executableIdentity !== installation.executableIdentity ||
      currentInstallation.version !== installation.version ||
      currentInstallation.family !== installation.family
    ) {
      throw devError('invalid_state', 'the installation changed while the harness was starting')
    }
    const current = admitLaunch(currentInstallation, attachTerminal, operation)
    if (accountBinding(current.account) !== accountBinding(account)) {
      throw devError(
        'auth_required',
        'the workspace account changed while the harness was starting'
      )
    }
  }

  function appendEventFact(event: {
    session: RuntimeSession
    harnessRunId?: string
    kind: RuntimeEvent['kind']
    payload?: unknown
    sourceEventId: string
    /** Defaults to workspace_metadata; user-content facts are workspace_private. */
    classification?: RuntimeEvent['classification']
  }): void {
    if (
      event.kind === 'capability.degraded' &&
      event.harnessRunId !== undefined &&
      event.sourceEventId === `host:prompt:${event.harnessRunId}`
    )
      unsentFirstPrompts.add(event.harnessRunId)
    events.append({
      runtimeSessionId: event.session.id,
      generation: event.session.generation,
      ...(event.harnessRunId !== undefined ? { harnessRunId: event.harnessRunId } : {}),
      kind: event.kind,
      source: 'host',
      confidence: 'authoritative',
      classification: event.classification ?? 'workspace_metadata',
      payload: event.payload ?? {},
      sourceEventId: event.sourceEventId,
    })
  }

  /** The harness family's display name for a new run, when the family is a known one. */
  function harnessNameOf(family: string | undefined): { harnessName?: string } {
    const name = family ? harnessFamilySpec(family)?.displayName : undefined
    return name ? { harnessName: name } : {}
  }

  function createRun(params: {
    session: RuntimeSession
    installationId: string
    agentProfileId: string
    agentProfileVersion: number
    /** The harness the run is in (`Pi`, `Claude Code`): what Home and Resources name the run. */
    harnessName?: string
    modelId?: string
    effort?: string
    state: HarnessRunState
    generation: number
    terminalId?: string
    terminalGeneration?: number
    nativeConversationId?: string
    resumedFrom?: string
    alongside?: true
    providerProfileId?: string
    diagnostics?: readonly HarnessRunDiagnostic[]
  }): HarnessRun {
    if (!Number.isSafeInteger(params.agentProfileVersion) || params.agentProfileVersion < 1) {
      throw devError('invalid_state', 'agentProfileVersion must be a positive version integer')
    }
    const at = iso()
    return {
      id: randomUUID(),
      scope: { ...input.scope },
      runtimeSessionId: params.session.id,
      installationId: params.installationId,
      agentProfile: {
        id: params.agentProfileId,
        version: params.agentProfileVersion,
        // A person reads this (Home's Running now and Needs you, Resources): the harness's name,
        // never the profile id, which is an opaque `prf_…` key.
        displayName: params.harnessName ?? params.agentProfileId,
        capabilityPolicyVersion: params.agentProfileVersion,
      },
      ...(params.modelId !== undefined ? { modelId: params.modelId } : {}),
      ...(params.effort !== undefined ? { effort: params.effort } : {}),
      ...(params.terminalId !== undefined && params.terminalGeneration !== undefined
        ? { terminalId: params.terminalId, terminalGeneration: params.terminalGeneration }
        : {}),
      ...(params.nativeConversationId !== undefined
        ? { nativeConversationId: params.nativeConversationId }
        : {}),
      ...(params.resumedFrom !== undefined ? { resumedFrom: params.resumedFrom } : {}),
      ...(params.alongside ? { alongside: true as const } : {}),
      ...(params.providerProfileId !== undefined
        ? { providerProfileId: params.providerProfileId }
        : {}),
      state: params.state,
      generation: params.generation,
      startedAt: at,
      version: 1,
      ...(params.diagnostics && params.diagnostics.length > 0
        ? { diagnostics: [...params.diagnostics] }
        : {}),
    }
  }

  /**
   * The session's own active run. A run launched `alongside` it (another agent in another pane of
   * the session) is never the session's run: cancel, memory and relaunch keep answering for this one.
   */
  function activeRunFor(sessionId: string): HarnessRun | undefined {
    let newest: HarnessRun | undefined
    let newestStartedAt = ''
    for (const run of runs.list()) {
      if (
        run.runtimeSessionId !== sessionId ||
        run.alongside === true ||
        !ACTIVE_RUN_STATES.has(run.state)
      )
        continue
      const startedAt = run.startedAt ?? ''
      // Ties keep the first run in store order, as the stable descending sort did.
      if (newest === undefined || startedAt.localeCompare(newestStartedAt) > 0) {
        newest = run
        newestStartedAt = startedAt
      }
    }
    return newest
  }

  /** How many other active runs the session owns (for the sleep recheck). */
  function countOtherActiveRuns(sessionId: string, exceptRunId: string | undefined): number {
    let count = 0
    for (const other of runs.list()) {
      if (
        other.runtimeSessionId === sessionId &&
        other.id !== exceptRunId &&
        ACTIVE_RUN_STATES.has(other.state)
      )
        count += 1
    }
    return count
  }

  function applySession(session: RuntimeSession, patch: Partial<RuntimeSession>): RuntimeSession {
    // Requests asked in this generation cannot be answered in the next one.
    approvals.expireSession(session.id)
    const next: RuntimeSession = {
      ...session,
      ...patch,
      generation: session.generation + 1,
      version: session.version + 1,
    }
    input.persistSession(next)
    return next
  }

  function publish(kind: string, detail: Record<string, unknown>): void {
    input.publish?.('dev.harness.updated', {
      kind,
      scope: input.scope,
      observedAt: iso(),
      ...detail,
    })
  }

  /**
   * Whether this workspace opted in to the person's own settings for the installation's runs: only
   * its workspace-wide preference counts, and only an explicit `true` (adea-ai/adea#262).
   */
  function nativeSettingsFor(installationId: string): { nativeSettings?: true } {
    const workspace = preferences
      .stored()
      .find(
        (record) =>
          record.harnessInstallationId === installationId && record.projectId === undefined
      )
    return workspace?.nativeSettings === true ? { nativeSettings: true } : {}
  }

  /**
   * The MCP servers for a launch starting now in `cwd`, when there are any: the Design app's
   * connections and installed apps' sidecar servers.
   */
  async function designMcpFor(
    cwd: string | undefined,
    runtimeSessionId: string | undefined
  ): Promise<{ mcpServers?: readonly HarnessMcpServer[] }> {
    const servers = [
      ...(input.designMcpServers?.() ?? []),
      ...appMcpServersForAgentPane((await input.appMcpServers?.(cwd)) ?? [], runtimeSessionId),
    ]
    return servers.length > 0 ? { mcpServers: servers } : {}
  }

  /** Runs whose stop is being settled; a second stop of the same run is refused meanwhile. */
  const stopping = new Set<string>()

  /**
   * Stops a run. The stop is recorded as requested (`run.cancel_requested`) at once, and the run is
   * `cancelled` only when its agent was seen to stop: a terminal run's terminal and processes
   * ended, or the installation declares `cancel_confirmed` and closing its live lane saw the
   * harness process exit. Otherwise Adea lets go of the run without claiming it stopped, so it ends
   * `disconnected`.
   */
  async function stopRun(
    session: RuntimeSession,
    run: HarnessRun,
    body: Readonly<Record<string, unknown>>
  ): Promise<HarnessRun> {
    if (run.alongside === true) return stopAlongsideRun(session, run)
    const resolution = resolveInstallation(run.installationId)
    const confirmable =
      resolution?.kind === 'connection' &&
      resolution.installation.capabilities.includes('cancel_confirmed')
    // Capture the exact original transport before queue cleanup can yield.
    const live = lane.readyFor(session.id)
    const nextSession = applySession(session, {
      activeHarnessRunId: undefined,
      lifecycle: 'disconnected',
    })
    appendEventFact({
      session: nextSession,
      harnessRunId: run.id,
      kind: 'run.cancel_requested',
      payload: { harnessRunId: run.id },
      sourceEventId: `host:run-cancel-requested:${run.id}:${run.version}`,
    })
    // The canonical generation changes before awaiting queue cleanup. Any
    // old queued delivery is already inert even if its journal is unreadable.
    try {
      await followUps.cancelGeneration(session.id, session.generation)
    } catch {
      appendEventFact({
        session: nextSession,
        harnessRunId: run.id,
        kind: 'capability.degraded',
        payload: { reason: 'follow-up queue cleanup requires recovery' },
        sourceEventId: `host:queue-stop:${run.id}:${run.version}`,
      })
    }
    // A live ACP lane bound to this session loses its transport authority
    // with the run. Await close so Stop does not report an unsettled close as complete; a close
    // that resolves saw the harness exit. The queue independently retains any still-running
    // physical send claim.
    const closed = live
      ? await lane.close({ acpConnectionId: live.id, expectedGeneration: live.generation }).then(
          () => true,
          () => false
        )
      : false
    const confirmed = (await stopRunTerminal(run)) || (confirmable && closed)
    // Something else may have settled the run while the stop was awaited; that state stands.
    const current = runs.get(run.id)
    if (current && TERMINAL_RUN_STATES.has(current.state)) return current
    const next = runs.observe({
      runId: run.id,
      to: confirmed ? 'cancelled' : 'disconnected',
      source: 'host',
      observedAt: iso(),
      detail: [
        confirmed
          ? run.terminalId !== undefined
            ? AGENT_STOPPED
            : 'stop confirmed by the harness'
          : 'stop requested; the harness did not confirm it',
        ...(typeof body.confirmationId === 'string' ? [`confirmation ${body.confirmationId}`] : []),
      ].join('; '),
    })
    const outcome = confirmed ? 'cancelled' : 'disconnected'
    appendEventFact({
      session: nextSession,
      harnessRunId: next.id,
      kind: confirmed ? 'run.cancelled' : 'run.disconnected',
      payload: confirmed
        ? { harnessRunId: next.id }
        : { harnessRunId: next.id, reason: 'stop requested; not confirmed by the harness' },
      sourceEventId: `host:run-${outcome}:${next.id}:${next.version}`,
    })
    appendEventFact({
      session: nextSession,
      harnessRunId: next.id,
      kind: confirmed ? 'session.cancelled' : 'session.disconnected',
      payload: { harnessRunId: next.id },
      sourceEventId: `host:session-${outcome}:${next.id}:${next.version}`,
    })
    publish(`run.${outcome}`, {
      harnessRunId: next.id,
      runtimeSessionId: nextSession.id,
      generation: nextSession.generation,
      cancelRequested: true,
    })
    return next
  }

  /** Ends a terminal run's agent and its processes; whether all of it was seen to end. */
  async function stopRunTerminal(run: HarnessRun): Promise<boolean> {
    if (run.terminalId === undefined || run.terminalGeneration === undefined) return false
    if (!input.stopHarnessTerminal) return false
    // Codex's turn works in its shared app-server, not under its TUI.
    const interrupted = (await codexFollowers.get(run.id)?.interrupt()) ?? true
    stopNativeTranscript(run.id)
    const ended = await input
      .stopHarnessTerminal(run.terminalId, run.terminalGeneration, AGENT_STOPPED)
      .catch(() => false)
    return ended && interrupted
  }

  /**
   * Stops a run that runs alongside the session's own: it lives in its own terminal and holds no
   * structured connection, so it is `cancelled` once that terminal's agent ended. The
   * session, its generation, its connection and its queued messages belong to the session's own run
   * and stay as they are.
   */
  async function stopAlongsideRun(session: RuntimeSession, run: HarnessRun): Promise<HarnessRun> {
    appendEventFact({
      session,
      harnessRunId: run.id,
      kind: 'run.cancel_requested',
      payload: { harnessRunId: run.id },
      sourceEventId: `host:run-cancel-requested:${run.id}:${run.version}`,
    })
    const stopped = await stopRunTerminal(run)
    stopNativeTranscript(run.id)
    const settled = runs.get(run.id)
    if (settled && TERMINAL_RUN_STATES.has(settled.state)) return settled
    // The session's own run may have moved the session on while this one ended.
    const live = input.resolveSession(session.id) ?? session
    const outcome = stopped ? 'cancelled' : 'disconnected'
    const next = runs.observe({
      runId: run.id,
      to: outcome,
      source: 'host',
      observedAt: iso(),
      detail: stopped ? AGENT_STOPPED : 'stop requested; the harness did not confirm it',
    })
    appendEventFact({
      session: live,
      harnessRunId: next.id,
      kind: stopped ? 'run.cancelled' : 'run.disconnected',
      payload: stopped
        ? { harnessRunId: next.id }
        : { harnessRunId: next.id, reason: 'stop requested; not confirmed by the harness' },
      sourceEventId: `host:run-${outcome}:${next.id}:${next.version}`,
    })
    publish(`run.${outcome}`, {
      harnessRunId: next.id,
      runtimeSessionId: session.id,
      generation: live.generation,
      cancelRequested: true,
    })
    return next
  }

  /** Moves a run to `to` as `source` reported it, writing the canonical status events once. */
  function applyRunTransition(
    session: RuntimeSession,
    run: HarnessRun,
    to: HarnessRunState,
    source: RuntimeEvent['source'],
    detail?: string
  ): HarnessRun {
    // Refuse quarantined history before mutating its run projection.
    events.latestSequence(session.id, session.generation)
    // A run that ends answers nothing more: its held requests are refused first.
    if (TERMINAL_RUN_STATES.has(to)) approvals.expireRun(run.id)
    const observedAt = iso()
    const next = runs.observe({
      runId: run.id,
      to,
      source,
      observedAt,
      ...(detail !== undefined ? { detail } : {}),
    })
    // An idempotent same-state re-observation changes nothing and appends nothing; a real
    // transition surfaces as canonical events so Dev and Chat observe the same fact through the
    // same stream, never through a private side channel.
    if (next.version !== run.version) {
      const kind = runEventKind(next.state)
      if (kind) {
        appendEventFact({
          session,
          harnessRunId: next.id,
          kind,
          payload: { harnessRunId: next.id, from: run.state, to: next.state, source },
          sourceEventId: `host:run-status:${next.id}:${next.version}:${next.state}`,
        })
        // A run alongside the session's own says nothing about the session.
        const sessionKind = next.alongside === true ? undefined : sessionKindFor(next.state)
        if (sessionKind) {
          appendEventFact({
            session,
            harnessRunId: next.id,
            kind: sessionKind,
            payload: { harnessRunId: next.id },
            sourceEventId: `host:session-status:${next.id}:${next.version}:${next.state}`,
          })
        }
      }
      publish('run.status', {
        harnessRunId: next.id,
        runtimeSessionId: session.id,
        from: run.state,
        to: next.state,
      })
    }
    return next
  }

  /**
   * Records a structured run's harness updates on its stream and moves the run with them: a reply
   * or tool call makes it `working`, a finished prompt leaves it `awaiting_input`. Every ACP run
   * subscribes once, whether or not it is launched with a prompt, so follow-ups delivered later are
   * recorded and move the run the same way. With `hold`, updates wait for `release()` (the
   * delivery fact is recorded first). A driver without the seam subscribes nothing.
   */
  function observeAcpRun(params: {
    session: RuntimeSession
    run: HarnessRun
    connection: AcpConnection
    hold: boolean
  }): Readonly<{
    updates: ReturnType<typeof lane.subscribeUpdates>
    release(): void
  }> {
    const held: unknown[] = []
    let recorded = !params.hold
    // A finished prompt leaves the run waiting for the next message, not still working.
    const observeUpdate = (update: unknown): void => {
      if (
        typeof update === 'object' &&
        update !== null &&
        (update as { sessionUpdate?: unknown }).sessionUpdate === 'permission_request'
      ) {
        approvals.open({
          session: input.resolveSession(params.session.id) ?? params.session,
          harnessRunId: params.run.id,
          connection: params.connection,
          update,
          ...(worktreeRoot ? { worktreeRoot } : {}),
        })
        return
      }
      if (
        typeof update === 'object' &&
        update !== null &&
        (update as { sessionUpdate?: unknown }).sessionUpdate === 'permission_withdrawn'
      ) {
        approvals.withdraw({
          harnessRunId: params.run.id,
          connection: params.connection,
          requestId: (update as { requestId?: unknown }).requestId,
        })
        return
      }
      if (
        typeof update === 'object' &&
        update !== null &&
        (update as { sessionUpdate?: unknown }).sessionUpdate === 'question_request'
      ) {
        approvals.ask({
          session: input.resolveSession(params.session.id) ?? params.session,
          harnessRunId: params.run.id,
          connection: params.connection,
          update,
        })
        return
      }
      const observed = producer.observe(update)
      // The host has published this turn's first reply text; the paint is the renderer's.
      if (observed.outcome === 'appended' && observed.event.kind === 'turn.assistant_delta')
        firstReply.publish(params.session.id)
      const kind =
        typeof update === 'object' && update !== null
          ? (update as { sessionUpdate?: unknown }).sessionUpdate
          : undefined
      // The harness started on a turn (a reply or a tool call): the run is working again.
      if (kind === 'agent_message_chunk' || kind === 'tool_call') {
        input.markSessionActive?.(params.session.id)
        const current = runs.get(params.run.id)
        if (
          current &&
          !TERMINAL_RUN_STATES.has(current.state) &&
          current.state !== 'working' &&
          // Still waiting on the person: a reply streamed meanwhile does not end the wait.
          !approvals.waiting(current.id)
        ) {
          try {
            applyRunTransition(
              input.resolveSession(params.session.id) ?? params.session,
              current,
              'working',
              'acp'
            )
          } catch {
            // The run may have moved on; that state stands.
          }
        }
      }
      if (
        typeof update === 'object' &&
        update !== null &&
        (update as { sessionUpdate?: unknown }).sessionUpdate === 'prompt_response'
      ) {
        // The turn ended (finished or cancelled): what it still asked can no longer matter.
        approvals.expireRun(params.run.id)
        noteTurnEnd(params.run.id, (update as { stopReason?: unknown }).stopReason)
        const current = runs.get(params.run.id)
        if (!current || TERMINAL_RUN_STATES.has(current.state)) return
        try {
          applyRunTransition(
            input.resolveSession(params.session.id) ?? params.session,
            current,
            'awaiting_input',
            'acp'
          )
        } catch {
          // The run may have moved on (cancelled, failed); that state stands.
        }
        // A turn stopped by a usage limit is recorded for a resume after its reset (adea#403).
        try {
          limitRecoveryHost?.observeTurnEnd(
            runs.get(params.run.id) ?? current,
            update as Readonly<Record<string, unknown>>
          )
        } catch {
          // A record that cannot be written costs the resume, never the turn.
        }
      }
    }
    const worktreeRoot = input.resolveWorktreeRoot?.(params.session.worktreeId)
    // Usage is credited only to the provider the launch itself named.
    const launchModel = providerQualifiedModel(params.run.modelId)
    const producer = createAcpEventProducer({
      events,
      session: params.session,
      harnessRunId: params.run.id,
      ...(worktreeRoot ? { worktreeRoot } : {}),
      ...(launchModel ? { model: launchModel } : {}),
    })
    // The first text of each message is recorded at once; the rest of it is batched (#449).
    const coalescer = createDeltaCoalescer({ deliver: observeUpdate })
    const updates = lane.subscribeUpdates({
      acpConnectionId: params.connection.id,
      expectedGeneration: params.connection.generation,
      runtimeSessionId: params.session.id,
      harnessRunId: params.run.id,
      onUpdate: (update) => {
        if (isReplyText(update)) firstReply.mark(params.session.id, 'first_provider_text')
        if (recorded) coalescer.push(update)
        else held.push(update)
      },
    })
    return {
      updates: updates.ok
        ? {
            ok: true,
            close() {
              coalescer.close()
              updates.close()
            },
          }
        : updates,
      release() {
        recorded = true
        for (const update of held.splice(0)) coalescer.push(update)
      },
    }
  }

  /**
   * Records the first prompt a terminal harness was started with on its command line
   * (`harnessInitialPromptArgs`): the same `turn.user_input` a typed delivery records, with
   * `launch_argv` as its transport.
   */
  function recordLaunchArgvPrompt(params: {
    session: RuntimeSession
    run: HarnessRun
    terminalId: string
    terminalGeneration: number
    bytes: number
    userPrompt?: string
    memory?: Readonly<{ entries: number; bytes: number }>
  }): void {
    checkpoints.assertInputAvailable(params.session.id)
    if (params.userPrompt !== undefined) input.markSessionActive?.(params.session.id)
    appendEventFact({
      session: params.session,
      harnessRunId: params.run.id,
      kind: 'turn.user_input',
      classification: 'workspace_private',
      payload: {
        harnessRunId: params.run.id,
        ...(params.userPrompt !== undefined ? transcriptPromptText(params.userPrompt) : {}),
        ...(params.memory
          ? { memoryEntries: params.memory.entries, memoryBytes: params.memory.bytes }
          : {}),
        transport: 'launch_argv',
        terminalId: params.terminalId,
        terminalGeneration: params.terminalGeneration,
        bytes: params.bytes,
      },
      sourceEventId: `host:prompt:${params.run.id}`,
    })
  }

  /**
   * #400 residue: initial-prompt delivery for a launched run (launch
   * transaction steps 6-7). The transport split is explicit:
   * - a live ACP lane owns the session's structured transport, so the host
   *   hands the prompt to the lane adapter through the typed handoff
   *   (`lane.deliverPrompt`). An accepted handoff records ONE host
   *   `turn.user_input` provenance fact — transport `acp`, the lane's
   *   connection identity/generation and byte count plus a filtered projection
   *   of the original user prompt (never the workspace-memory preamble),
   *   never a harness turn event over the lane's own tier (the harness
   *   fabricates nothing here and the host fabricates nothing there). A
   *   typed lane refusal appends `capability.degraded` naming the reason;
   * - a run in a terminal the launch made is not typed to yet: its harness is
   *   still starting, so the message is held (`holdInitialPrompt`);
   * - otherwise a PTY-backed launch delivers through the terminal runtime's
   *   fenced input authority exactly once (dedupe key `host:prompt:<runId>`,
   *   and the idempotent-launch early return precedes delivery, so a retry
   *   never re-delivers). Delivery provenance lands as a canonical host
   *   event — `turn.user_input` for the delivered submit (the host performed
   *   this write; it never claims the harness consumed it), or
   *   `capability.degraded` naming the typed reason when nothing shipped.
   *   The content proves delivery only, never harness consumption or a reply.
   *   Failed delivery carries no user text. Legacy receipts stay textless.
   * A delivery failure does NOT fail the launch (partial failure retains the
   * terminal/worktree) and never retries blindly.
   */
  async function deliverInitialPrompt(params: {
    session: RuntimeSession
    run: HarnessRun
    prompt: string
    /** The admitted transport, captured before run creation; never select a later lane. */
    connection?: AcpConnection
    /** The run's harness is starting in a terminal this launch made. */
    startingInTerminal?: boolean
    /** Original user input only; never the memory preamble prepended to delivery. */
    userPrompt?: string
    /** Counts of the memory preamble leading `prompt`, when one does. */
    memory?: Readonly<{ entries: number; bytes: number }>
  }): Promise<void> {
    checkpoints.assertInputAvailable(params.session.id)
    // The person's own first message is activity; the memory preamble alone is not.
    if (params.userPrompt !== undefined) input.markSessionActive?.(params.session.id)
    const sourceEventId = `host:prompt:${params.run.id}`
    // Provenance names how much of the delivery was workspace memory —
    // counts only; neither the memory nor the prompt text enters the event.
    const memoryProvenance = params.memory
      ? { memoryEntries: params.memory.entries, memoryBytes: params.memory.bytes }
      : {}
    const content = params.userPrompt !== undefined ? transcriptPromptText(params.userPrompt) : {}
    const liveLane = params.connection
    if (liveLane) {
      // Subscribed before delivery so no update the harness sends first is missed; held until the
      // delivery is recorded, so the log reads user input first.
      const observed = observeAcpRun({
        session: params.session,
        run: params.run,
        connection: liveLane,
        hold: true,
      })
      const updates = observed.updates
      let result: Awaited<ReturnType<typeof lane.deliverPrompt>>
      try {
        result = await lane.deliverPrompt({
          acpConnectionId: liveLane.id,
          expectedGeneration: liveLane.generation,
          runtimeSessionId: params.session.id,
          harnessRunId: params.run.id,
          prompt: params.prompt,
        })
      } catch (error) {
        result = {
          ok: false,
          code: 'unavailable',
          message: error instanceof Error ? error.message : 'ACP prompt handoff failed',
        }
      }
      if (!result.ok && updates.ok) updates.close()
      if (result.ok) {
        appendEventFact({
          session: params.session,
          harnessRunId: params.run.id,
          kind: 'turn.user_input',
          classification: 'workspace_private',
          payload: {
            harnessRunId: params.run.id,
            ...content,
            ...memoryProvenance,
            transport: 'acp',
            acpConnectionId: liveLane.id,
            acpConnectionGeneration: liveLane.generation,
            bytes: result.bytes,
            processIdentity: result.processIdentity,
          },
          sourceEventId,
        })
        observed.release()
        return
      }
      appendEventFact({
        session: params.session,
        harnessRunId: params.run.id,
        kind: 'capability.degraded',
        payload: {
          harnessRunId: params.run.id,
          ...memoryProvenance,
          transport: 'acp',
          acpConnectionId: liveLane.id,
          reason: `${result.code}: ${result.message}`,
        },
        sourceEventId,
      })
      return
    }
    if (params.startingInTerminal) {
      holdInitialPrompt({ ...params, sourceEventId, facts: { ...content, ...memoryProvenance } })
      return
    }
    if (!input.deliverPrompt) {
      appendEventFact({
        session: params.session,
        harnessRunId: params.run.id,
        kind: 'capability.degraded',
        payload: {
          harnessRunId: params.run.id,
          ...memoryProvenance,
          transport: 'pty_input',
          reason: 'no terminal runtime is composed on this host',
        },
        sourceEventId,
      })
      return
    }
    let result: PromptDeliveryResult
    try {
      result = await input.deliverPrompt({
        runtimeSessionId: params.session.id,
        harnessRunId: params.run.id,
        prompt: params.prompt,
      })
    } catch (error) {
      result = {
        ok: false,
        code: 'invalid_state',
        message: error instanceof Error ? error.message : 'prompt delivery failed',
      }
    }
    if (result.ok) {
      appendEventFact({
        session: params.session,
        harnessRunId: params.run.id,
        kind: 'turn.user_input',
        classification: 'workspace_private',
        payload: {
          harnessRunId: params.run.id,
          ...content,
          ...memoryProvenance,
          transport: 'pty_input',
          terminalId: result.terminalId,
          terminalGeneration: result.terminalGeneration,
          chunks: result.chunks,
          bytes: result.bytes,
        },
        sourceEventId,
      })
      return
    }
    appendEventFact({
      session: params.session,
      harnessRunId: params.run.id,
      kind: 'capability.degraded',
      payload: {
        harnessRunId: params.run.id,
        ...memoryProvenance,
        transport: 'pty_input',
        reason: `${result.code}: ${result.message}`,
      },
      sourceEventId,
    })
  }

  /**
   * Holds a run's first message until its harness reports it waits for one (idle or done, from the
   * run's own terminal generation, with the harness in front), then types it once. A terminal that
   * ends first, a report that never comes, or a refused write records the message as not sent, with
   * its text, and nothing is tried again.
   */
  function holdInitialPrompt(held: {
    session: RuntimeSession
    run: HarnessRun
    prompt: string
    userPrompt?: string
    sourceEventId: string
    facts: Readonly<Record<string, unknown>>
  }): void {
    const { run } = held
    const { terminalId, terminalGeneration } = run
    let settled = false
    const release: (() => void)[] = []
    const settle = (): boolean => {
      if (settled) return false
      settled = true
      for (const stop of release) stop()
      return true
    }
    const record = (sent: boolean, facts: Readonly<Record<string, unknown>>): void => {
      appendEventFact({
        session: input.resolveSession(held.session.id) ?? held.session,
        harnessRunId: run.id,
        kind: sent ? 'turn.user_input' : 'capability.degraded',
        classification: 'workspace_private',
        payload: {
          harnessRunId: run.id,
          ...held.facts,
          transport: 'pty_input',
          terminalId,
          terminalGeneration,
          ...facts,
        },
        sourceEventId: held.sourceEventId,
      })
    }
    const notSent = (why: string): void => {
      const reason = `The first message was not sent: ${why}. Send it again from here.`
      const text = held.facts['text']
      record(false, {
        reason,
        ...(typeof text === 'string' && text !== ''
          ? { text: `${reason} Your message: ${text}` }
          : {}),
      })
    }
    const { deliverTyped, observeTerminalStatus, harnessInFront } = input
    if (
      !deliverTyped ||
      !observeTerminalStatus ||
      !harnessInFront ||
      terminalId === undefined ||
      terminalGeneration === undefined
    ) {
      notSent('this agent takes none as it starts')
      return
    }
    const onStatus = (notice: TerminalStatusNotice): void => {
      if (settled || notice.terminalId !== terminalId || notice.generation !== terminalGeneration)
        return
      if (notice.status.state !== 'idle' && notice.status.state !== 'done') return
      const current = runs.get(run.id)
      if (!current || TERMINAL_RUN_STATES.has(current.state)) {
        if (settle()) notSent('the agent ended first')
        return
      }
      // Something in the shell's own start-up may report too: wait for the harness's report.
      if (!harnessInFront(terminalId, terminalGeneration) || !settle()) return
      deliverTyped({
        runtimeSessionId: held.session.id,
        terminalId,
        terminalGeneration,
        text: held.prompt,
      }).then(
        (result) =>
          result.ok ? record(true, { bytes: result.bytes }) : notSent('its terminal refused it'),
        () => notSent('its terminal refused it')
      )
    }
    release.push(observeTerminalStatus(onStatus))
    const stopExit = input.observeTerminalExit?.((exit) => {
      if (exit.terminalId === terminalId && settle()) notSent('the agent ended first')
    })
    if (stopExit) release.push(stopExit)
    const timer = setTimeout(() => {
      if (settle()) notSent('the agent did not say it was ready')
    }, input.firstPromptWaitMs ?? FIRST_PROMPT_WAIT_MS)
    timer.unref?.()
    release.push(() => clearTimeout(timer))
    const reported = input.readTerminalStatus?.(terminalId)
    if (reported) onStatus(reported)
  }

  /** What follows each terminal run's native session, by run id (native-transcript.ts, native-session.ts). */
  const nativeTranscripts = new Map<string, Readonly<{ stop(): Promise<void> }>>()
  /** The followed Codex threads among them, which also take a steer (adea#451). */
  const codexFollowers = new Map<string, CodexAppServerFollower>()
  /** The followed OpenCode TUIs among them, which their own server stops. */
  const openCodeFollowers = new Map<string, OpenCodeServerFollower>()
  /** Terminal runs whose own process the host saw end, its shell possibly living on. */
  const endedInTerminal = new Set<string>()

  /**
   * The host's own notes on a terminal run's native session, kept across app restarts: the port and
   * password of the OpenCode server the host named, and the session's id once the harness made one.
   * Owner-only on disk; never in an event or the renderer.
   */
  type NativeSessionRecord = Readonly<{
    runId: string
    port?: number
    password?: string
    conversationId?: string
    /** The file an Antigravity terminal's launch reports its conversation in. */
    report?: string
  }>
  const nativeSessionStore = createDurableJsonStore<NativeSessionRecord>({
    file: join(input.dataDir, 'dev-runtime', 'harness', 'native-sessions.json'),
    schemaVersion: 1,
    label: 'native sessions',
  })
  const nativeSessionRecords = (): readonly NativeSessionRecord[] => {
    try {
      return nativeSessionStore.load().records
    } catch {
      return []
    }
  }
  const nativeSessionRecord = (runId: string) =>
    nativeSessionRecords().find((record) => record.runId === runId)
  const saveNativeSession = (record: NativeSessionRecord) => {
    try {
      nativeSessionStore.save([
        ...nativeSessionRecords().filter((other) => other.runId !== record.runId),
        record,
      ])
    } catch {
      // Without the note a restart falls back to reading the screen; nothing else depends on it.
    }
  }
  const forgetNativeSession = (runId: string) => {
    const records = nativeSessionRecords()
    if (!records.some((record) => record.runId === runId)) return
    try {
      nativeSessionStore.save(records.filter((record) => record.runId !== runId))
    } catch {
      /* kept until the next save */
    }
  }

  /**
   * Records the conversation an Antigravity terminal reports as its run's own, so a later launch
   * can reopen it (antigravity-conversation.ts). Chat reads that terminal's screen, as before.
   */
  function followReportedConversation(run: HarnessRun, session: RuntimeSession): void {
    const report = nativeSessionRecord(run.id)?.report
    const cwd = input.resolveWorktreeRoot?.(session.worktreeId)
    if (report === undefined || !cwd) return
    const cwds = [cwd]
    try {
      cwds.push(realpathSync(cwd))
    } catch {
      /* the folder as given is the only candidate */
    }
    nativeTranscripts.set(
      run.id,
      followAntigravityConversation({
        report,
        cwds,
        onConversation: (id) => {
          const current = runs.get(run.id)
          if (!current || current.nativeConversationId === id) return
          runs.replace({ ...current, nativeConversationId: id, version: current.version + 1 })
        },
      })
    )
  }

  /**
   * Chat UI over a harness running in its terminal: follows the harness's own session (its log, or
   * the local server its TUI is a client of) and records what it says as the run's transcript
   * (`source: 'native'`), so chat draws the session the TUI runs, live, without a second process.
   * Only for a family chat can follow. Once the session is found a `terminal.transcript_reference`
   * fact says so (never a path, port or password), which tells chat to draw these events rather
   * than read the screen. A resumed log is read from its end: its earlier turns are history.
   */
  function observeNativeTranscript(
    run: HarnessRun,
    session: RuntimeSession,
    options: Readonly<{
      fromEnd?: boolean
      env?: Readonly<Record<string, string | undefined>>
      /** When the run started (ms): an older Codex thread in the folder is another session's. */
      since?: number
      /** The launch's already-resolved family (null: the installation has none). */
      family?: string | null
      /** A shared installation lookup for a caller resolving many runs at once. */
      connectionOf?: (installationId: string) => RuntimeConnectionEntry | undefined
    }> = {}
  ): void {
    if (run.terminalId === undefined) return
    if (nativeTranscripts.has(run.id)) return
    const family =
      typeof options.family === 'string'
        ? options.family
        : options.family === null
          ? undefined
          : options.connectionOf
            ? options.connectionOf(run.installationId)?.family
            : resolveInstallation(run.installationId)?.installation.family
    if (family === 'antigravity') return followReportedConversation(run, session)
    const format = nativeTranscriptFormat(family)
    // A Sandbox session's harness runs in its guest: chat follows Claude Code there through the
    // shared folder the sandbox mounts as its `~/.claude`, named by the guest's own folder. Any
    // other harness in a sandbox keeps its session inside the guest, so chat reads its screen.
    const guest = input.sandboxHarnessView?.(session.id)
    if (guest === null) return
    if (guest && (format !== 'claude-code-jsonl' || !guest.claudeHome)) return
    const cwd = guest ? guest.guestPath : input.resolveWorktreeRoot?.(session.worktreeId)
    if (!format || !cwd) return
    if (isNativeLogFormat(format) && run.nativeConversationId === undefined) return
    const cwds = [cwd]
    if (!guest)
      try {
        const real = realpathSync(cwd)
        if (real !== cwd) cwds.push(real)
      } catch {
        /* the folder as given is the only candidate */
      }
    const env = {
      ...process.env,
      ...options.env,
      ...(guest?.claudeHome ? { CLAUDE_CONFIG_DIR: guest.claudeHome } : {}),
    }
    const producer = createAcpEventProducer({
      events,
      session,
      harnessRunId: run.id,
      source: 'native',
      worktreeRoot: cwd,
    })
    const live = () => input.resolveSession(session.id) ?? session
    // A resumed conversation's earlier turns, recorded as its history (adea#394): they say nothing
    // about the run now, so they move no run state and reach no turn hook.
    let replaying = false
    const moveRun = (to: HarnessRunState) => {
      if (replaying) return
      const current = runs.get(run.id)
      if (!current || current.state === to || TERMINAL_RUN_STATES.has(current.state)) return
      if (!canTransitionRun(current.state, to)) return
      try {
        applyRunTransition(live(), current, to, 'native', 'from the harness session')
      } catch {
        // The run moved on meanwhile; its state stands.
      }
    }
    // Ids a harness gives its messages are its own and unique, so a later run that reopens the
    // same session and catches up records nothing twice.
    const userKey = run.nativeConversationId ?? format
    const record = (item: NativeTranscriptItem) => {
      recordItem(item)
      if (replaying) return
      input.onNativeTranscriptItem?.({
        runtimeSessionId: session.id,
        harnessRunId: run.id,
        worktreeRoot: cwd,
        item,
      })
    }
    let settingsSeen = 0
    // Items recorded since the run's model and level were last: see SETTINGS_RESTATED_AFTER.
    let sinceSettings = 0
    // The person's messages already recorded for this run, by event key: where a log is read again
    // (the app restarted while the harness ran on) reading starts at the last of them.
    const recordedUsers = new Set<string>()
    const recordItem = (item: NativeTranscriptItem) => {
      sinceSettings = item.kind === 'settings' ? 0 : sinceSettings + 1
      if (item.kind === 'settings') {
        settingsSeen += 1
        appendEventFact({
          session: live(),
          harnessRunId: run.id,
          kind: 'run.settings_observed',
          payload: {
            harnessRunId: run.id,
            ...(item.modelId !== undefined ? { modelId: item.modelId } : {}),
            ...(item.effort !== undefined ? { effort: item.effort } : {}),
          },
          sourceEventId: `host:native-settings:${run.id}:${Date.now()}:${settingsSeen}`,
        })
        return
      }
      if (item.kind === 'reasoning') {
        const sourceEventId = `native:reasoning:${userKey}:${item.id}`
        nativeReasoningSeen.add(sourceEventId)
        try {
          events.append({
            runtimeSessionId: session.id,
            generation: session.generation,
            harnessRunId: run.id,
            kind: 'turn.reasoning_summary',
            source: 'native',
            confidence: 'authoritative',
            classification: 'workspace_private',
            payload: {
              schemaVersion: 1,
              provenance: 'source_reported',
              visibility: 'user_visible',
              format: 'snapshot',
              revision: 0,
              // The contract holds 4096 characters; a longer thought keeps its opening.
              text: [...item.text].slice(0, VISIBLE_SUMMARY_TEXT_MAX).join(''),
              status: 'completed',
              summaryId: item.id,
            },
            sourceEventId,
          })
        } catch {
          // A thought the contract refuses is left out; the reply around it still shows.
        } finally {
          nativeReasoningSeen.delete(sourceEventId)
        }
        return
      }
      if (item.kind === 'user') {
        events.append({
          runtimeSessionId: session.id,
          generation: session.generation,
          harnessRunId: run.id,
          kind: 'turn.user_input',
          source: 'native',
          confidence: 'authoritative',
          classification: 'workspace_private',
          payload: {
            harnessRunId: run.id,
            ...transcriptPromptText(item.text),
            transport: 'native_log',
          },
          sourceEventId: `native:user:${userKey}:${item.id}`,
        })
        recordedUsers.add(`native:user:${userKey}:${item.id}`)
        stoppedTurns.delete(run.id)
        moveRun('working')
        return
      }
      producer.observe(item.update)
      if (item.update['sessionUpdate'] === 'prompt_response') {
        noteTurnEnd(run.id, item.update['stopReason'])
        moveRun('awaiting_input')
      }
    }
    const onFound = () =>
      appendEventFact({
        session: live(),
        harnessRunId: run.id,
        kind: 'terminal.transcript_reference',
        payload: {
          harnessRunId: run.id,
          terminalId: run.terminalId,
          format,
        },
        sourceEventId: `host:native-transcript:${run.id}`,
      })
    const onConversation = (id: string) =>
      saveNativeSession({
        ...(nativeSessionRecord(run.id) ?? { runId: run.id }),
        conversationId: id,
      })
    const saved = nativeSessionRecord(run.id)
    if (isNativeLogFormat(format)) {
      const mapper = createNativeTranscriptMapper(format)
      const pi = format === 'pi-jsonl'
      // Pi writes another file on /new, /fork, /clone and /resume; the one it moved to last is
      // noted, so an app restart finds the harness where it is now.
      const conversationId = (pi ? saved?.conversationId : undefined) ?? run.nativeConversationId!
      for (const event of recordedNativeEvents(session, run.id))
        if (event.kind === 'turn.user_input') recordedUsers.add(event.sourceEventId)
      // Another run's Pi session in the same folder is never this run's. Within one
      // rotation check the runs and host notes are read once, not once per file.
      let takenRuns: readonly HarnessRun[] | undefined
      let takenRecords: readonly NativeSessionRecord[] | undefined
      const taken = (id: string) => {
        const allRuns = (takenRuns ??= runs.list())
        if (allRuns.some((other) => other.id !== run.id && other.nativeConversationId === id))
          return true
        const records = (takenRecords ??= nativeSessionRecords())
        return records.some((other) => other.runId !== run.id && other.conversationId === id)
      }
      const successor = pi
        ? piSessionSuccessor({
            folders: piSessionFolders({ cwds, env }),
            since: options.since ?? (Date.parse(run.startedAt ?? '') || 0),
            taken,
          })
        : undefined
      const findSuccessor = (current: string, modifiedMs: number): string | undefined => {
        takenRuns = undefined
        takenRecords = undefined
        try {
          return successor?.(current, modifiedMs)
        } finally {
          takenRuns = undefined
          takenRecords = undefined
        }
      }
      nativeTranscripts.set(
        run.id,
        tailNativeTranscript({
          locate: nativeTranscriptLocator(format, { cwds, conversationId, env }),
          ...(options.fromEnd
            ? {
                fromEnd: true,
                // Woken from sleep, or reopened by a later launch, the session is a new
                // generation whose chat would start empty: the conversation so far is replayed
                // into it as its history, so the chat shows what the TUI shows (adea#394).
                onHistory: (line: string) => {
                  replaying = true
                  try {
                    for (const item of mapper.line(line)) if (item.kind !== 'settings') record(item)
                  } finally {
                    replaying = false
                  }
                },
              }
            : {
                recorded: (line: string) => {
                  const id = nativeTranscriptUserId(format, line)
                  return id !== undefined && recordedUsers.has(`native:user:${userKey}:${id}`)
                },
              }),
          // What is not read again still says what the session runs on: Pi names its model once,
          // when the session starts. Recorded as the newest fact, so the composer shows it.
          onSkipped: (line) => mapper.skip(line),
          onStarted: () => {
            // The history's last turn end, held for the log to go quiet, is history too.
            replaying = true
            try {
              for (const item of mapper.settle()) record(item)
            } finally {
              replaying = false
            }
            for (const item of mapper.settings()) record(item)
          },
          onFound: (file) => {
            onFound()
            const id = pi ? piSessionFileId(file) : undefined
            const noted = nativeSessionRecord(run.id)?.conversationId ?? run.nativeConversationId
            if (id !== undefined && id !== noted) onConversation(id)
          },
          ...(successor ? { successor: findSuccessor } : {}),
          onLine: (line) => {
            for (const item of mapper.line(line)) {
              // The model is named once at a session's start (Pi) and its fact leaves the event
              // window of a long conversation; it is said again as a new turn starts.
              if (item.kind === 'user' && sinceSettings >= SETTINGS_RESTATED_AFTER)
                for (const settings of mapper.settings()) record(settings)
              record(item)
            }
          },
          onQuiet: () => {
            for (const item of mapper.settle()) record(item)
          },
        })
      )
      return
    }
    const known = run.nativeConversationId ?? saved?.conversationId
    const since = options.since ?? (Date.parse(run.startedAt ?? '') || 0)
    if (format === 'codex-app-server') {
      const follower = followCodexAppServer({
        socketPath: codexControlSocket(env),
        cwds,
        since,
        ...(known !== undefined ? { threadId: known } : {}),
        onFound,
        onConversation,
        onItem: record,
      })
      nativeTranscripts.set(run.id, follower)
      codexFollowers.set(run.id, follower)
      return
    }
    if (saved?.port === undefined || saved.password === undefined) return
    // What an earlier app process recorded as waiting is closed first; a request the TUI still
    // shows is read from its server again, under a connection of this process.
    approvals.expireRecorded({ session: live(), harnessRunId: run.id })
    syncApprovalState(run.id, session.id)
    const connection = { id: `opencode:${run.id}:${now()}`, generation: session.generation }
    const follower = followOpenCodeServer({
      port: saved.port,
      password: saved.password,
      cwds,
      since,
      ...(known !== undefined ? { sessionId: known } : {}),
      onFound,
      onConversation,
      onItem: record,
      onPermission: (update) =>
        approvals.open({
          session: live(),
          harnessRunId: run.id,
          connection,
          update,
          worktreeRoot: cwd,
          terminal: {
            answer: (decision) => follower.answerPermission(update.requestId, decision),
          },
        }),
      onPermissionClosed: (requestId) =>
        approvals.withdraw({ harnessRunId: run.id, connection, requestId }),
      onQuestions: (update) =>
        approvals.ask({
          session: live(),
          harnessRunId: run.id,
          connection,
          update,
          terminal: {
            answer: (answers) => follower.answerQuestions(update.requestId, answers),
          },
        }),
      onQuestionsClosed: (requestId) =>
        approvals.withdraw({ harnessRunId: run.id, connection, requestId }),
    })
    nativeTranscripts.set(run.id, follower)
    openCodeFollowers.set(run.id, follower)
  }

  /** The events recorded for a run from its harness's own session (`source: 'native'`). */
  function recordedNativeEvents(session: RuntimeSession, harnessRunId: string): RuntimeEvent[] {
    const found: RuntimeEvent[] = []
    let from = '0'
    for (;;) {
      const page = events.read(session.id, {
        fromSequence: from,
        limit: EVENT_PAGE_MAX,
        generation: session.generation,
      })
      for (const event of page)
        if (event.source === 'native' && event.harnessRunId === harnessRunId) found.push(event)
      if (page.length < EVENT_PAGE_MAX) return found
      from = (BigInt(page.at(-1)!.seq) + 1n).toString()
    }
  }

  function stopNativeTranscript(runId: string): void {
    forgetNativeSession(runId)
    codexFollowers.delete(runId)
    openCodeFollowers.delete(runId)
    const follower = nativeTranscripts.get(runId)
    if (!follower) return
    nativeTranscripts.delete(runId)
    void follower.stop()
  }

  /**
   * #400 residue: derives a bound run's status from a sidecar-OBSERVED
   * terminal termination. The first notice naming the bound terminal is the
   * consumed observation (a terminal exits exactly once); notices for other
   * terminals never move the run. The observation is applied only when it
   * carries the bound generation, and never overwrites a terminal state (a
   * cancelled run stays cancelled). The observed exit code maps through the
   * canonical machine: 0 → completed, non-zero → failed, null (signalled) →
   * disconnected — a signal is never treated as an exit status. A mapping
   * that would be an illegal edge (e.g. completed from `starting`) demotes
   * to the always-legal `disconnected`, with the observed code preserved in
   * the transition detail and event payload — never silently rewritten.
   */
  function observeBoundRunExit(run: HarnessRun, session: RuntimeSession): void {
    if (!input.observeTerminalExit || run.terminalId === undefined) return
    observedTerminalRuns.add(run.id)
    const unsubscribe = input.observeTerminalExit((notice: TerminalExitNotice) => {
      // A notice naming another terminal is not this run's process; keep
      // listening. The bound terminal exits exactly once, so the first
      // notice that names it is consumed.
      if (notice.terminalId !== run.terminalId) return
      unsubscribe()
      stopNativeTranscript(run.id)
      if (notice.generation !== run.terminalGeneration) return
      endedInTerminal.add(run.id)
      // The person's stop ended it, and `stopRun` says how.
      if (stopping.has(run.id)) return
      // What it still asked can no longer be answered.
      approvals.expireRun(run.id)
      const current = runs.get(run.id)
      if (!current || TERMINAL_RUN_STATES.has(current.state)) return
      const desired: HarnessRunState =
        notice.exitCode === 0 ? 'completed' : notice.exitCode !== null ? 'failed' : 'disconnected'
      const outcome: HarnessRunState = canTransitionRun(current.state, desired)
        ? desired
        : 'disconnected'
      const observedDetail =
        notice.exitCode === null
          ? 'terminal process ended by signal (no exit status observed)'
          : `terminal exit ${notice.exitCode}`
      const detail =
        outcome === desired ? observedDetail : `${observedDetail}; run demoted to disconnected`
      try {
        runs.observe({ runId: run.id, to: outcome, source: 'host', observedAt: iso(), detail })
      } catch {
        return // an illegal edge can no longer be applied; the record stays truthful
      }
      const live = input.resolveSession(session.id) ?? session
      appendEventFact({
        session: live,
        harnessRunId: run.id,
        kind: runEventKind(outcome) ?? 'run.disconnected',
        payload: {
          harnessRunId: run.id,
          terminalId: run.terminalId,
          terminalGeneration: run.terminalGeneration ?? notice.generation,
          exitCode: notice.exitCode,
          detail,
        },
        sourceEventId: `host:run-exit:${run.id}:${notice.generation}`,
      })
      const sessionKind = run.alongside === true ? undefined : sessionKindFor(outcome)
      if (sessionKind) {
        appendEventFact({
          session: live,
          harnessRunId: run.id,
          kind: sessionKind,
          payload: { harnessRunId: run.id },
          sourceEventId: `host:session-exit:${run.id}:${notice.generation}`,
        })
      }
      publish('run.status', {
        harnessRunId: run.id,
        runtimeSessionId: session.id,
        from: current.state,
        to: outcome,
      })
    })
  }

  /**
   * Maps a program-reported OSC 7501 state onto the bound run: working →
   * working, idle/done → awaiting_input, blocked(permission) →
   * awaiting_approval, other blocked → awaiting_input. `error` is the
   * program's own report of a problem, not an end of the run, so it moves
   * nothing; the run ends only through the observed exit. A program at its
   * prompt that then asks something, or one that left its own request, worked
   * in between without saying so: the run passes `working`, or that request
   * would be lost or untold. A request the host holds stands until it is
   * answered there. A report that names another generation is ignored.
   */
  function observeBoundRunStatus(run: HarnessRun, session: RuntimeSession): void {
    if (!input.observeTerminalStatus || run.terminalId === undefined) return
    let reported: TerminalStatusNotice['status']['state'] | undefined
    const apply = (notice: TerminalStatusNotice): void => {
      if (notice.terminalId !== run.terminalId) return
      if (notice.generation !== run.terminalGeneration) return
      const current = runs.get(run.id)
      if (!current || TERMINAL_RUN_STATES.has(current.state)) {
        unsubscribeStatus()
        return
      }
      const { state, kind } = notice.status
      if (state === 'blocked') askingRuns.add(run.id)
      else if (state !== 'error') askingRuns.delete(run.id)
      const atPrompt = reported === 'idle' || reported === 'done'
      reported = state
      const desired: HarnessRunState | undefined =
        state === 'working'
          ? 'working'
          : state === 'idle' || state === 'done'
            ? 'awaiting_input'
            : state === 'blocked'
              ? kind === 'permission'
                ? 'awaiting_approval'
                : 'awaiting_input'
              : undefined
      if (!desired) return
      const asksAgain = desired === current.state && atPrompt && state === 'blocked'
      if (desired === current.state && !asksAgain) return
      if (canTransitionRun(current.state, desired)) {
        move(notice.status, desired)
        return
      }
      if (approvals.waiting(run.id) || !canTransitionRun(current.state, 'working')) return
      if (move(notice.status, 'working')) move(notice.status, desired)
    }
    /** Records the move and tells it; false when the record refused it. */
    const move = (
      { state, kind, message }: TerminalStatusNotice['status'],
      desired: HarnessRunState
    ): boolean => {
      const current = runs.get(run.id)
      if (!current) return false
      const detail = `program reported ${state}${kind ? ` (${kind})` : ''} over OSC 7501`
      let next: HarnessRun
      try {
        next = runs.observe({
          runId: run.id,
          to: desired,
          source: 'terminal_fallback',
          observedAt: iso(),
          detail,
        })
      } catch {
        return false // an illegal edge can no longer be applied; the record stays truthful
      }
      const live = input.resolveSession(session.id) ?? session
      const eventKind = runEventKind(desired)
      if (eventKind) {
        appendEventFact({
          session: live,
          harnessRunId: run.id,
          kind: eventKind,
          payload: {
            harnessRunId: run.id,
            from: current.state,
            to: desired,
            source: 'terminal_fallback',
            reported: state,
            ...(kind ? { reportedKind: kind } : {}),
            ...(message ? { reportedMessage: message } : {}),
          },
          sourceEventId: `host:run-status:${run.id}:${next.version}:${desired}`,
        })
      }
      publish('run.status', {
        harnessRunId: run.id,
        runtimeSessionId: session.id,
        from: current.state,
        to: desired,
      })
      return true
    }
    const unsubscribeStatus = input.observeTerminalStatus(apply)
    const before = input.readTerminalStatus?.(run.terminalId)
    if (before) apply(before)
    // The subscription ends with the terminal's process.
    const unsubscribeExit = input.observeTerminalExit?.((exit: TerminalExitNotice) => {
      if (exit.terminalId !== run.terminalId) return
      unsubscribeStatus()
      unsubscribeExit?.()
    })
  }

  /**
   * ADR 0012: the launch's memory preamble for the session's own workspace
   * (`session.scope.workspaceId`, which the register already proved equals
   * the authenticated scope) — never another workspace's entries. A store
   * failure injects nothing and is reported, never retried.
   */
  function compileLaunchMemory(session: RuntimeSession): {
    preamble?: MemoryPreamble
    failed: boolean
  } {
    if (!input.memoryPreamble) return { failed: false }
    try {
      const preamble = input.memoryPreamble(session.scope.workspaceId)
      return preamble ? { preamble, failed: false } : { failed: false }
    } catch {
      return { failed: true }
    }
  }

  /**
   * Ends an active run whose bound terminal Core no longer runs, as `disconnected`: the exit itself
   * was never observed, so no exit status is claimed. Returns whether the run was ended.
   */
  function retireRunWithoutTerminal(run: HarnessRun, session: RuntimeSession): boolean {
    if (run.terminalId === undefined || !input.terminalAlive) return false
    if (input.terminalAlive(run.terminalId, run.terminalGeneration) !== false) return false
    return endRunWithoutTerminal(run, session, 'terminal no longer running (exit not observed)')
  }

  /** Records the `disconnected` end of a run whose terminal is known to be gone. */
  function endRunWithoutTerminal(
    run: HarnessRun,
    session: RuntimeSession | undefined,
    detail: string
  ): boolean {
    if (run.terminalId === undefined) return false
    // What it asked can no longer be answered, whether this app process or an earlier one held it.
    approvals.expireRun(run.id)
    try {
      runs.observe({
        runId: run.id,
        to: 'disconnected',
        source: 'host',
        observedAt: iso(),
        detail,
      })
    } catch {
      return false
    }
    const live = input.resolveSession(run.runtimeSessionId) ?? session
    if (live) {
      approvals.expireRecorded({ session: live, harnessRunId: run.id })
      appendEventFact({
        session: live,
        harnessRunId: run.id,
        kind: 'run.disconnected',
        payload: {
          harnessRunId: run.id,
          terminalId: run.terminalId,
          ...(run.terminalGeneration !== undefined
            ? { terminalGeneration: run.terminalGeneration }
            : {}),
          exitCode: null,
          detail,
        },
        sourceEventId: `host:run-exit:${run.id}:unobserved`,
      })
      // The session's stream says it ended too, as an observed exit does (not for a run alongside
      // the session's own, which says nothing about the session).
      if (run.alongside !== true)
        appendEventFact({
          session: live,
          harnessRunId: run.id,
          kind: 'session.disconnected',
          payload: { harnessRunId: run.id },
          sourceEventId: `host:session-exit:${run.id}:unobserved`,
        })
    }
    publish('run.status', {
      harnessRunId: run.id,
      runtimeSessionId: run.runtimeSessionId,
      from: run.state,
      to: 'disconnected',
    })
    return true
  }

  /**
   * On start, settles every run held as active whose bound terminal Core does not run: the app quit
   * (or the terminal ended while nothing listened), so its exit was never observed and the run
   * would read as running forever. A run whose terminal survived in Core (it outlives the app) stays
   * as it is and is observed again, so its later exit still ends it. Nothing changes when the
   * census cannot be taken.
   */
  async function reconcileTerminalRuns(): Promise<void> {
    if (!input.terminalCensus) return
    let live: readonly Readonly<{ terminalId: string; generation: number }>[]
    try {
      live = await input.terminalCensus()
    } catch {
      return // Core could not be asked; absence is not proven
    }
    const running = new Map(live.map((entry) => [entry.terminalId, entry.generation]))
    const watching: (Promise<void> | undefined)[] = []
    let connections: Map<string, RuntimeConnectionEntry> | undefined
    const connectionOf = (installationId: string): RuntimeConnectionEntry | undefined => {
      if (connections === undefined) {
        connections = new Map()
        for (const entry of inventory.read(input.scope).connections)
          connections.set(entry.id, entry)
      }
      return connections.get(installationId)
    }
    for (const run of runs.list()) {
      if (run.terminalId === undefined || !ACTIVE_RUN_STATES.has(run.state)) continue
      if (observedTerminalRuns.has(run.id)) continue
      const session = input.resolveSession(run.runtimeSessionId)
      const generation = running.get(run.terminalId)
      if (
        generation !== undefined &&
        (run.terminalGeneration === undefined || run.terminalGeneration === generation)
      ) {
        if (session) {
          observeBoundRunExit(run, session)
          observeBoundRunStatus(run, session)
          // Read again from the start: what was already recorded is the same events, dropped as
          // duplicates, and what the harness wrote while the app was away is caught up.
          observeNativeTranscript(run, session, { connectionOf })
          watching.push(input.rewatchHarness?.(run.terminalId, generation))
        }
        continue
      }
      try {
        endRunWithoutTerminal(
          runs.get(run.id) ?? run,
          session,
          'terminal not running when the app started (exit not observed)'
        )
      } catch {
        /* one run that cannot be settled never stops the others */
      }
    }
    await Promise.allSettled(watching)
  }

  /**
   * Ends, as `disconnected`, the active structured run a closed ACP connection served: its harness
   * process ended on its own (crashed, killed), or it was live when an earlier app process quit.
   * No exit status is claimed for the run beyond what `detail` says was seen. The run's transcript
   * stays as it is; the session's stream records the end as an observed PTY exit does.
   */
  function endAcpRuns(connection: AcpConnection, detail = ACP_HARNESS_ENDED): void {
    for (const run of runs.list()) {
      if (
        run.runtimeSessionId !== connection.runtimeSessionId ||
        run.terminalId !== undefined ||
        run.installationId !== connection.harnessInstallationId ||
        !ACTIVE_RUN_STATES.has(run.state)
      )
        continue
      // The harness is gone: what it asked can no longer be answered.
      approvals.expireRun(run.id)
      try {
        runs.observe({
          runId: run.id,
          to: 'disconnected',
          source: 'host',
          observedAt: iso(),
          detail,
        })
      } catch {
        continue // one run that cannot be settled never stops the others
      }
      const session = input.resolveSession(run.runtimeSessionId)
      if (session) {
        try {
          // After a restart nothing holds what an earlier app process recorded as waiting.
          approvals.expireRecorded({ session, harnessRunId: run.id })
          appendEventFact({
            session,
            harnessRunId: run.id,
            kind: 'run.disconnected',
            payload: {
              harnessRunId: run.id,
              transport: 'acp',
              acpConnectionId: connection.id,
              exitCode: null,
              detail,
            },
            sourceEventId: `host:run-exit:${run.id}:acp:${connection.id}`,
          })
          appendEventFact({
            session,
            harnessRunId: run.id,
            kind: 'session.disconnected',
            payload: { harnessRunId: run.id },
            sourceEventId: `host:session-exit:${run.id}:acp:${connection.id}`,
          })
        } catch {
          // A quarantined event log keeps the run's end in the run record alone.
        }
      }
      publish('run.status', {
        harnessRunId: run.id,
        runtimeSessionId: run.runtimeSessionId,
        from: run.state,
        to: 'disconnected',
      })
    }
    publish('acpConnection.closed', {
      acpConnectionId: connection.id,
      runtimeSessionId: connection.runtimeSessionId,
      reason: detail,
    })
  }

  /** The folder a harness starts in must exist and still be authorized; returns that folder. */
  function requireSessionWorkspace(worktreeId: string): string | undefined {
    const root = input.resolveWorktreeRoot?.(worktreeId)
    requireSessionFolder(root)
    input.assertSessionRoot?.(worktreeId)
    return root
  }

  /** Whether the host observed a terminal run's own harness exit; its shell may still be running. */
  function harnessEndedInTerminal(run: HarnessRun): boolean {
    if (endedInTerminal.has(run.id)) return true
    // An earlier app process saw it: only an observed exit status completes or fails such a run.
    return (
      (run.state === 'completed' || run.state === 'failed') &&
      runs.transitions(run.id).at(-1)?.source === 'host'
    )
  }

  /**
   * The conversation a launch reopens (`resumeFromHarnessRunId`): an ENDED run of this session, on
   * the same harness family, that recorded the harness's own conversation id, on a harness that can
   * reopen it over the transport this launch uses. Anything else refuses before anything starts.
   */
  function conversationToResume(
    session: RuntimeSession,
    installation: ResolvedHarnessInstallation,
    priorRunId: string,
    terminal: boolean,
    providerProfileId?: string
  ): { priorRunId: string; conversationId: string } {
    const prior = runs.get(priorRunId)
    if (!prior) throw devError('not_found', 'harness run not found')
    if (prior.runtimeSessionId !== session.id)
      throw devError('identity_mismatch', 'harness run belongs to another runtime session')
    // A conversation lives in the account (config home) it started under, and that account pays
    // for it: reopening it under another one would change the payer and lose the conversation.
    // Another account starts a new conversation, the safe native-session boundary (adea#403).
    if (prior.providerProfileId !== providerProfileId)
      throw devError(
        'invalid_state',
        'the earlier conversation ran under another account; start a new conversation to use this one'
      )
    if (ACTIVE_RUN_STATES.has(prior.state))
      throw devError(
        'invalid_state',
        'the earlier run is still active; end it before reopening its conversation'
      )
    // A stop that could not be confirmed leaves the harness running there. One the host saw end left
    // only its shell, so its conversation is free.
    if (
      prior.terminalId !== undefined &&
      !harnessEndedInTerminal(prior) &&
      input.terminalAlive?.(prior.terminalId, prior.terminalGeneration) === true
    )
      throw devError(
        'invalid_state',
        "the earlier run's terminal is still running; close it before reopening its conversation"
      )
    const priorFamily =
      prior.installationId === installation.id
        ? installation.family
        : resolveInstallation(prior.installationId)?.installation.family
    if (priorFamily === undefined || priorFamily !== installation.family)
      throw devError(
        'invalid_state',
        'the earlier run used another harness; its conversation reopens only in the same one'
      )
    const name = harnessFamilySpec(installation.family ?? '')?.displayName ?? 'this harness'
    if (!installation.capabilities.includes('resume') || !resumesHarnessConversation(priorFamily))
      throw devError('capability_unavailable', `${name} cannot reopen an earlier conversation`)
    if (!terminal && installation.acpAvailability !== 'available')
      throw devError(
        'capability_unavailable',
        `${name} has no structured connection here, so its conversation can reopen only in a terminal`
      )
    // A live connection holds its own conversation; two processes never share one.
    if (lane.readyFor(session.id))
      throw devError(
        'invalid_state',
        'close the structured connection before reopening a conversation'
      )
    const conversationId = prior.nativeConversationId
    if (conversationId === undefined || !isHarnessConversationId(conversationId))
      throw devError(
        'capability_unavailable',
        `the earlier ${name} run did not record its conversation, so it cannot be reopened`
      )
    return { priorRunId: prior.id, conversationId }
  }

  /** The shared launch transaction body for launchHarness/launchDefault:
   * idempotent on a live identical run, fenced to one active run, and
   * emitting the canonical created/starting facts. With the `attachTerminal`
   * intent the harness executable spawns into the session's terminal BEFORE
   * the run record exists (argv pre-`starting`): a failed spawn refuses the
   * launch typed without fabricating a run, and a successful spawn binds the
   * run to the terminal id/generation whose sidecar exit facts drive later
   * status. The optional initial prompt delivers exactly once per run, after
   * the run facts land. */
  async function launchRun(params: {
    session: RuntimeSession
    installationId: string
    agentProfileId: string
    agentProfileVersion: number
    modelId?: string
    /** The reasoning level, for a harness whose CLI takes one. */
    effort?: string
    initialPrompt?: string
    attachTerminal?: boolean
    /**
     * Start another terminal-bound run next to the session's own active run (a second agent in
     * another pane of the session), instead of handing that run back or refusing. Needs
     * `attachTerminal`. Without an active run the launch is the session's own run, as without it.
     */
    alongside?: boolean
    /** An ended run of this session whose conversation the new run reopens. */
    resumeFromHarnessRunId?: string
    /** The isolated provider account the harness runs under (adea#403); absent: system default. */
    providerProfileId?: string
  }): Promise<HarnessRun> {
    if (params.alongside === true && params.attachTerminal !== true)
      throw devError(
        'invalid_state',
        'a harness launched alongside the session’s own run starts in its own terminal'
      )
    let active = activeRunFor(params.session.id)
    // A run whose terminal is gone is not a live run to hand back: the caller would be told the
    // harness started and shown a pane on a terminal that no longer exists. End it and start fresh.
    if (active && retireRunWithoutTerminal(active, params.session)) active = undefined
    // A second agent next to the session's live run: its own terminal, its own conversation, and
    // the session (its generation, active run and connection) stays with the run it has.
    const alongside = params.alongside === true && active !== undefined
    if (alongside) active = undefined
    // Reopening a conversation is never answered with a live run that holds another one.
    if (active && params.resumeFromHarnessRunId !== undefined) {
      throw devError(
        'invalid_state',
        'a harness run is still active for this session; end it before reopening a conversation'
      )
    }
    if (
      active &&
      active.installationId === params.installationId &&
      active.agentProfile.id === params.agentProfileId &&
      active.agentProfile.version === params.agentProfileVersion
    ) {
      // Answered with the live run as it is: a model or level this launch asked for is not
      // applied to it. Said in the app log, since nothing else would show where the model went.
      if (
        (params.modelId !== undefined && params.modelId !== active.modelId) ||
        (params.effort !== undefined && params.effort !== active.effort)
      )
        log(
          `dev harness: launch session=${params.session.id.slice(0, 8)} answered with live run ${active.id.slice(0, 8)} (model=${active.modelId ?? '(harness default)'}); asked model=${params.modelId ?? '(harness default)'} was not applied`
        )
      return active
    }
    if (active) {
      throw devError(
        'invalid_state',
        'a harness run is already active for this session; cancel it before launching another installation'
      )
    }
    const installation = requireLaunchInstallation(params.installationId)
    requireSessionWorkspace(params.session.worktreeId)
    // The model and level are checked against this harness before anything starts, so a flag the
    // CLI would not take is a refusal, never a dropped or guessed argument.
    const options: { modelId?: string; effort?: string } = {
      ...(params.modelId !== undefined ? { modelId: params.modelId } : {}),
      ...(params.effort !== undefined ? { effort: params.effort } : {}),
    }
    const optionsVerdict = checkLaunchOptions(installation.family, options)
    if (!optionsVerdict.ok) throw devError('invalid_state', optionsVerdict.message)
    const attachTerminal = params.attachTerminal
    // Which lane runs it and with which model, as the request asked: a device run reads whether a
    // chosen model reached the host at all (adea#402: a Compare candidate's Claude started with no
    // --model and nothing said where the model went).
    log(
      `dev harness: launch session=${params.session.id.slice(0, 8)} family=${installation.family ?? 'unknown'} lane=${attachTerminal === true ? 'terminal' : installation.acpAvailability === 'available' ? 'structured' : 'none'} model=${params.modelId ?? '(harness default)'}${params.effort !== undefined ? ` effort=${params.effort}` : ''}${params.resumeFromHarnessRunId !== undefined ? ' resume' : ''}${params.alongside === true ? ' alongside' : ''}`
    )
    const resume =
      params.resumeFromHarnessRunId === undefined
        ? undefined
        : conversationToResume(
            params.session,
            installation,
            params.resumeFromHarnessRunId,
            attachTerminal === true,
            params.providerProfileId
          )
    const { account, injectAccount } = admitLaunch(installation, attachTerminal === true)
    // Placement and sign-in are settled for this host; the session's checkout was resolved above
    // (requireSessionWorkspace). A new worktree is provisioned by dev.session.create, before this.
    firstReply.describe(params.session.id, {
      harness: installation.family ?? 'unknown',
      ...(params.modelId !== undefined ? { model: params.modelId } : {}),
      start: attachTerminal !== true && lane.readyFor(params.session.id) ? 'warm' : 'cold',
    })
    firstReply.mark(params.session.id, 'placement_ready')
    firstReply.mark(params.session.id, 'worktree_ready')
    // The profile's config home reaches only the terminal child; the structured lane would run on
    // the machine's own sign-in, so it never stands in for a chosen account. One payer per launch:
    // a workspace-bound API key and a profile together are refused, never merged.
    let profileEnv: Readonly<Record<string, string>> = {}
    // Nor may another account's key or token in the person's environment stand in for it.
    let unsetEnv: readonly string[] = []
    if (params.providerProfileId !== undefined) {
      if (attachTerminal !== true)
        throw devError(
          'capability_unavailable',
          'a harness runs under a chosen account only in a terminal for now'
        )
      // A Sandbox session's harness runs on the sign-in made in its guest, which no host folder reaches.
      if (input.sandboxHarnessView?.(params.session.id) !== undefined)
        throw devError(
          'capability_unavailable',
          'A sandbox uses its own sign-in, not an account kept on this computer. Choose System sign-in.'
        )
      if (account?.connection === 'workspace')
        throw devError(
          'invalid_state',
          'this workspace binds an API key for this harness; remove it to launch under an account'
        )
      if (!input.providerProfileEnv)
        throw devError('capability_unavailable', 'provider accounts are unavailable on this host')
      try {
        profileEnv = await input.providerProfileEnv(params.providerProfileId, installation.family)
        unsetEnv = accountCredentialEnv(installation.family)
      } catch (error) {
        const code =
          typeof error === 'object' && error !== null && 'code' in error
            ? String((error as { code: unknown }).code)
            : 'unavailable'
        const message = error instanceof Error ? error.message : 'the account could not be resolved'
        throw devError(
          (['not_found', 'identity_mismatch', 'auth_required', 'invalid_state'].includes(code)
            ? code
            : 'unavailable') as Parameters<typeof devError>[0],
          message
        )
      }
    }
    if (injectAccount && lane.readyFor(params.session.id)) {
      throw devError(
        'invalid_state',
        'close the existing structured connection before launching with a workspace account'
      )
    }
    const existingLane = lane.readyFor(params.session.id)
    // A ready connection is reused as it is: it was started with its own model, never this one.
    if (attachTerminal !== true && existingLane && (params.modelId ?? params.effort) !== undefined)
      log(
        `dev harness: launch session=${params.session.id.slice(0, 8)} reuses connection ${existingLane.id.slice(0, 8)}; its process keeps the model it started with`
      )
    if (
      attachTerminal !== true &&
      existingLane &&
      existingLane.harnessInstallationId !== installation.id
    ) {
      throw devError(
        'invalid_state',
        'close the existing connection before launching another harness'
      )
    }
    // No terminal intent and no live lane: a harness that speaks ACP runs on the structured lane
    // (its own process, its replies in the transcript). Anything else keeps the terminal path.
    let connected: AcpConnection | undefined
    if (
      attachTerminal !== true &&
      !lane.readyFor(params.session.id) &&
      installation.acpAvailability === 'available'
    ) {
      const cwd = input.resolveWorktreeRoot?.(params.session.worktreeId)
      try {
        connected = await lane.connect({
          runtimeSessionId: params.session.id,
          installation,
          ...(cwd ? { cwd } : {}),
          ...options,
          ...(resume ? { resumeConversationId: resume.conversationId } : {}),
          ...nativeSettingsFor(installation.id),
          ...(launchDefaults.read().skipPermissions ? { skipPermissions: true } : {}),
          ...(await designMcpFor(cwd, params.session.id)),
        })
      } catch (error) {
        // The lane records why it refused. Nothing else would run this harness, so the launch is
        // refused with that reason: a run with no process must not read as ready (#256).
        const reason =
          typeof error === 'object' &&
          error !== null &&
          typeof (error as { message?: unknown }).message === 'string'
            ? (error as { message: string }).message
            : 'the harness did not start'
        throw devError('spawn_failed', `the harness did not start: ${reason}`)
      }
      try {
        revalidateLaunch(params.session, installation, false, account)
      } catch (error) {
        if (connected) {
          await lane.close({
            acpConnectionId: connected.id,
            expectedGeneration: connected.generation,
          })
        }
        throw error
      }
    }
    // A structured lane is ready to take the prompt; a terminal harness is marked once spawned.
    if (attachTerminal !== true) firstReply.mark(params.session.id, 'harness_ready')
    // ADR 0012: the session's OWN workspace memory, compiled before the run
    // record exists so a bounded overflow is recorded with the run from birth.
    // A reopened conversation was given the notes when it began: sending them again would start a
    // turn nobody asked for each time a session wakes or its agent starts again.
    const memory: ReturnType<typeof compileLaunchMemory> = resume
      ? { failed: false }
      : compileLaunchMemory(params.session)
    // What the run is first told: the memory preamble, the project's folders and the person's
    // prompt, in ONE delivery. Nothing at all when there is neither memory nor a prompt.
    const memoryText =
      memory.preamble && memory.preamble.includedEntries > 0 ? memory.preamble.text : undefined
    const prompt =
      params.initialPrompt !== undefined && params.initialPrompt.length > 0
        ? params.initialPrompt
        : undefined
    const delivery = (session: RuntimeSession): string | undefined => {
      if (memoryText === undefined && prompt === undefined) return undefined
      let projectText: string | undefined
      try {
        projectText = input.projectContext?.(session)
      } catch {
        // The project's folders are context, never a reason to fail the launch.
        projectText = undefined
      }
      return [memoryText, projectText, prompt]
        .filter((part) => part !== undefined && part.length > 0)
        .join('\n\n')
    }
    // A terminal harness is handed its first prompt on its own command line where its CLI takes
    // one (adea#399): typed into the terminal, the prompt reached the login shell the harness is
    // typed into before the harness had started, and the harness never got it.
    const deliveryText = attachTerminal === true ? delivery(params.session) : undefined
    const promptArgs =
      deliveryText !== undefined
        ? harnessInitialPromptArgs(installation.family, deliveryText)
        : undefined
    // #400 residue: harness-in-PTY spawn (pre-`starting`, pre-record). The
    // argv template is the host-resolved installation executable identity —
    // never renderer input. The terminal runtime owns the process: this
    // register only binds the terminal identity and OBSERVES its exit.
    let spawned: { terminalId: string; terminalGeneration: number } | undefined
    const launchedAt = Date.now()
    // The conversation a terminal harness holds: the one it reopens, or a new one under an id the
    // host assigns, for a CLI that takes one. Without either the run records no conversation.
    const terminalConversation =
      attachTerminal !== true
        ? undefined
        : resume
          ? { kind: 'resume' as const, id: resume.conversationId }
          : assignsHarnessConversationId(installation.family, installation.version)
            ? { kind: 'assign' as const, id: randomUUID() }
            : undefined
    // The terminal's own environment on top of the app's, for finding the harness's session log.
    let spawnedEnv: Readonly<Record<string, string>> | undefined
    // An OpenCode TUI serves its session on a port the host names, behind a password only the host
    // and that TUI know, so chat can follow the session (native-session.ts).
    let openCodeServer: Readonly<{ port: number; password: string }> | undefined
    let conversationReport: string | undefined
    if (attachTerminal) {
      if (!input.spawnHarnessTerminal) {
        throw devError(
          'capability_unavailable',
          'no terminal runtime is composed on this host; the harness cannot launch into a terminal'
        )
      }
      // Codex and OpenCode load the person's own hooks, plugins and MCP servers unless each is
      // turned off for this launch; a refusal to read them refuses the launch (A37).
      const isolationCwd = input.resolveWorktreeRoot?.(params.session.worktreeId)
      const isolation = await (input.isolateNativeConfig ?? nativeConfigIsolation)({
        family: installation.family,
        executable: installation.executableIdentity,
        cwd: isolationCwd ?? process.cwd(),
        env: { ...withoutEnv(process.env, unsetEnv), ...profileEnv },
        ...nativeSettingsFor(installation.id),
      })
      if (!isolation.ok)
        throw devError('spawn_failed', `the harness did not start: ${isolation.message}`)
      // The session's own folder (the project's, or a worktree ADEA made for it) is trusted for
      // this harness first, so its TUI opens on the session, not on a trust prompt. A Sandbox
      // session's harness runs in its guest, which trusts its folder as it is made.
      if (isolationCwd && input.sandboxHarnessView?.(params.session.id) === undefined)
        input.trustFolder?.({
          family: installation.family,
          folder: isolationCwd,
          env: { ...process.env, ...profileEnv, ...isolation.env },
        })
      // The person's launch defaults: fullscreen TUI, skipped permission prompts, extra flags.
      const fullscreen = harnessTerminalLaunchDefaults(
        installation.family,
        installation.version,
        launchDefaults.preferences()
      )
      if (installation.family === 'opencode' && openCodeServesOnPort(installation.version)) {
        try {
          openCodeServer = {
            port: await loopbackPort(),
            password: randomBytes(24).toString('base64url'),
          }
        } catch {
          // No port: the TUI starts as it would, and chat reads its screen.
        }
      }
      const terminalEnv: Record<string, string> = {
        ...fullscreen.env,
        ...profileEnv,
        ...isolation.env,
        ...(openCodeServer ? { OPENCODE_SERVER_PASSWORD: openCodeServer.password } : {}),
      }
      spawnedEnv = terminalEnv
      const reporting =
        installation.family === 'antigravity' &&
        input.sandboxHarnessView?.(params.session.id) === undefined
          ? prepareAntigravityReport({
              dataDir: input.dataDir,
              runtimeSessionId: params.session.id,
              args: fullscreen.args,
              env: { ...process.env, ...terminalEnv },
            })
          : undefined
      conversationReport = reporting?.report
      const spawn = await input.spawnHarnessTerminal({
        runtimeSessionId: params.session.id,
        worktreeId: params.session.worktreeId,
        shell: installation.executableIdentity,
        ...(installation.family ? { family: installation.family } : {}),
        args: [
          ...mergeCodexMcpOverrides([
            ...isolation.args,
            ...(reporting?.args ?? fullscreen.args),
            ...harnessLaunchArgs(installation.family, options),
            // The design and app MCP servers are programs on this host: a sandbox has none of them.
            ...(input.sandboxHarnessView?.(params.session.id) === undefined
              ? terminalMcpArgs(
                  installation.family,
                  (await designMcpFor(isolationCwd, alongside ? undefined : params.session.id))
                    .mcpServers ?? [],
                  (json) =>
                    writeSessionLaunchFile(input.dataDir, params.session.id, '.mcp.json', json)
                )
              : []),
            ...(openCodeServer ? ['--port', String(openCodeServer.port)] : []),
            ...(terminalConversation
              ? harnessConversationArgs(installation.family, terminalConversation)
              : []),
          ]),
          // The first prompt is the last argument, after every flag.
          ...(promptArgs ?? []),
        ],
        ...(Object.keys(terminalEnv).length > 0 ? { env: terminalEnv } : {}),
        ...(unsetEnv.length > 0 ? { unsetEnv } : {}),
        ...(account?.connection === 'workspace'
          ? { launchCredential: { envKey: account.envKey, secret: account.readSecret() } }
          : {}),
      })
      if (!spawn.ok) {
        throw devError('spawn_failed', `harness terminal spawn failed: ${spawn.message}`)
      }
      firstReply.mark(params.session.id, 'harness_ready')
      spawned = { terminalId: spawn.terminalId, terminalGeneration: spawn.terminalGeneration }
      revalidateLaunch(params.session, installation, true, account)
      if (injectAccount && lane.readyFor(params.session.id)) {
        throw devError(
          'invalid_state',
          'a structured connection became ready while the workspace-account terminal was starting'
        )
      }
    }
    const deliveryConnection = attachTerminal === true ? undefined : (connected ?? existingLane)
    if (deliveryConnection && deliveryConnection.harnessInstallationId !== installation.id) {
      if (connected) {
        await lane.close({
          acpConnectionId: connected.id,
          expectedGeneration: connected.generation,
        })
      }
      throw devError(
        'invalid_state',
        'the structured transport changed while the harness was starting'
      )
    }
    const nativeConversationId = deliveryConnection
      ? lane.conversationIdFor(deliveryConnection.id)
      : terminalConversation?.id
    const run = createRun({
      session: params.session,
      installationId: params.installationId,
      agentProfileId: params.agentProfileId,
      agentProfileVersion: params.agentProfileVersion,
      ...harnessNameOf(installation.family),
      ...(params.modelId !== undefined ? { modelId: params.modelId } : {}),
      ...(params.effort !== undefined ? { effort: params.effort } : {}),
      ...(spawned
        ? { terminalId: spawned.terminalId, terminalGeneration: spawned.terminalGeneration }
        : {}),
      ...(nativeConversationId !== undefined && isHarnessConversationId(nativeConversationId)
        ? { nativeConversationId }
        : {}),
      ...(resume ? { resumedFrom: resume.priorRunId } : {}),
      ...(params.providerProfileId !== undefined
        ? { providerProfileId: params.providerProfileId }
        : {}),
      ...(alongside ? { alongside: true as const } : {}),
      ...(memory.preamble?.diagnostic ? { diagnostics: [memory.preamble.diagnostic] } : {}),
      state: 'starting',
      generation: 1,
    })
    runs.append(run)
    if (spawned) {
      observeBoundRunExit(run, params.session)
      observeBoundRunStatus(run, params.session)
    }
    // A run alongside the session's own leaves the session as it is: no new generation (the
    // session's own run, its connection and its queued messages keep theirs) and no new active run.
    const nextSession = alongside
      ? params.session
      : applySession(params.session, {
          activeHarnessRunId: run.id,
          lifecycle: 'active',
        })
    appendEventFact({
      session: nextSession,
      harnessRunId: run.id,
      kind: 'run.created',
      payload: {
        harnessRunId: run.id,
        installationId: run.installationId,
        harnessFamily: installation.family ?? 'unknown',
        agentProfileId: run.agentProfile.id,
        agentProfileVersion: run.agentProfile.version,
        ...(run.modelId !== undefined ? { modelId: run.modelId } : {}),
        ...(run.effort !== undefined ? { effort: run.effort } : {}),
        ...(spawned
          ? { terminalId: run.terminalId, terminalGeneration: run.terminalGeneration }
          : {}),
        ...(run.resumedFrom !== undefined ? { resumedFrom: run.resumedFrom } : {}),
        ...(run.alongside === true ? { alongside: true } : {}),
        // The isolated account the harness runs under: its id, never its folder or sign-in.
        ...(run.providerProfileId !== undefined
          ? { providerProfileId: run.providerProfileId }
          : {}),
        // Account provenance: which binding the launch resolved — the
        // profile id, never the secret.
        ...(account
          ? {
              accountConnection: account.connection,
              ...(account.connection === 'workspace'
                ? {
                    accountProfileId: account.profileId,
                    accountProfileVersion: account.profileVersion,
                    accountInjected: injectAccount,
                  }
                : {}),
            }
          : {}),
      },
      sourceEventId: `host:run-created:${run.id}`,
    })
    if (spawned) {
      if (openCodeServer) saveNativeSession({ runId: run.id, ...openCodeServer })
      if (conversationReport) saveNativeSession({ runId: run.id, report: conversationReport })
      observeNativeTranscript(run, nextSession, {
        ...(resume ? { fromEnd: true } : {}),
        ...(spawnedEnv ? { env: spawnedEnv } : {}),
        since: launchedAt,
        family: installation.family ?? null,
      })
    }
    appendEventFact({
      session: nextSession,
      harnessRunId: run.id,
      kind: 'run.starting',
      payload: {
        harnessRunId: run.id,
        executableLabel: installation.executableLabel,
        ...(spawned
          ? {
              transport: 'pty_process',
              terminalId: run.terminalId,
              terminalGeneration: run.terminalGeneration,
            }
          : {}),
      },
      sourceEventId: `host:run-starting:${run.id}`,
    })
    if (!alongside)
      appendEventFact({
        session: nextSession,
        harnessRunId: run.id,
        kind: 'session.starting',
        payload: { harnessRunId: run.id },
        sourceEventId: `host:session-starting:${run.id}`,
      })
    // A bounded memory overflow (or an unreadable store) is a typed host
    // fact on the run's own stream — never a silent truncation.
    if (memory.preamble?.diagnostic) {
      appendEventFact({
        session: nextSession,
        harnessRunId: run.id,
        kind: 'capability.degraded',
        payload: { harnessRunId: run.id, ...memory.preamble.diagnostic },
        sourceEventId: `host:memory:${run.id}`,
      })
    } else if (memory.failed) {
      appendEventFact({
        session: nextSession,
        harnessRunId: run.id,
        kind: 'capability.degraded',
        payload: {
          harnessRunId: run.id,
          code: 'memory_unavailable',
          reason: 'workspace memory could not be read; nothing was injected',
        },
        sourceEventId: `host:memory:${run.id}`,
      })
    }
    // Delivery runs after the run facts land and before the publish, so the
    // stream reads created → starting → (user_input | degraded) as one
    // transaction and Dev/Chat observe the delivery through the same channel.
    // The memory preamble leads the initial prompt in ONE delivery over the
    // same ordered channel (native/ACP, then guarded PTY); with no preamble
    // and no prompt nothing is sent at all.
    if (promptArgs !== undefined && deliveryText !== undefined && spawned) {
      // Already on the harness's command line: recorded, never typed again.
      recordLaunchArgvPrompt({
        session: nextSession,
        run,
        terminalId: spawned.terminalId,
        terminalGeneration: spawned.terminalGeneration,
        bytes: new TextEncoder().encode(deliveryText).byteLength,
        ...(prompt !== undefined ? { userPrompt: prompt } : {}),
        ...(memoryText !== undefined && memory.preamble
          ? { memory: { entries: memory.preamble.includedEntries, bytes: memory.preamble.bytes } }
          : {}),
      })
    } else if (memoryText !== undefined || prompt !== undefined) {
      await deliverInitialPrompt({
        session: nextSession,
        run,
        ...(deliveryConnection ? { connection: deliveryConnection } : {}),
        ...(spawned ? { startingInTerminal: true } : {}),
        prompt: delivery(nextSession) ?? '',
        ...(prompt !== undefined ? { userPrompt: prompt } : {}),
        ...(memoryText !== undefined && memory.preamble
          ? { memory: { entries: memory.preamble.includedEntries, bytes: memory.preamble.bytes } }
          : {}),
      })
    } else if (deliveryConnection) {
      // Nothing to send (Start again, or a launch with no first message): the connection's
      // handshake is done and no prompt is pending, so the harness is waiting for the person's
      // first message. Its replies to that message are recorded as any prompt's are.
      observeAcpRun({ session: nextSession, run, connection: deliveryConnection, hold: false })
      try {
        applyRunTransition(nextSession, run, 'awaiting_input', 'host')
      } catch {
        // The run may have moved on already (its harness ended meanwhile); that state stands.
      }
    }
    publish('run.created', {
      harnessRunId: run.id,
      runtimeSessionId: nextSession.id,
      generation: nextSession.generation,
    })
    return run
  }

  // ── dev.session.events: the runtime-events-v1 stream ────────────────────
  //
  // The grant is minted through the channel authority against the CALLER'S
  // authenticated identity — bound to channel, scope, resource generation,
  // single-use at attach, and expiring (the browser-frames pattern). The
  // gateway handler replays the bounded window then streams live events;
  // a newer session generation closes the stream `stale_generation`.

  const serveRuntimeEvents: StreamProvider = (stream) => {
    const grant = stream.grant
    if (grant.resource.kind !== 'runtime_session') {
      stream.close('incompatible', 'runtime-events-v1 binds runtime_session resources')
      return
    }
    if (grant.direction !== 'read') {
      stream.close('incompatible', 'runtime-events-v1 is a read-only stream')
      return
    }
    const runtimeSessionId = grant.resource.id
    const generation = grant.resource.generation
    const sendEvent = (event: RuntimeEvent): void => {
      stream.send({
        type: 'data',
        sequence: event.seq,
        bytes: encodeCbor(transcriptEvent(event)),
      })
    }
    // Bounded newest-frame replay: at most the newest 500 events of the
    // granted generation, never older than the requested fromSequence.
    const REPLAY_LIMIT = BigInt(input.streamReplayLimit ?? 500)
    const requested = BigInt(grant.fromSequence)
    let latest: bigint
    let from: string
    let replay: RuntimeEvent[]
    try {
      latest = BigInt(events.latestSequence(runtimeSessionId, generation))
      const windowStart = latest >= REPLAY_LIMIT ? (latest - REPLAY_LIMIT + 1n).toString() : '0'
      const start = (requested > BigInt(windowStart) ? requested : BigInt(windowStart)).toString()
      replay = events.read(runtimeSessionId, {
        fromSequence: start,
        generation,
        limit: Number(REPLAY_LIMIT),
      })
      // Retention drops a generation's oldest prefix: when the first retained event
      // is past the requested floor, it is the retention boundary the old separate
      // limit-1 read reported (sequence 1 is the generation start, not a boundary).
      const retainedSequence = replay.length > 0 ? BigInt(replay[0]!.seq) : 0n
      const retainedFloor = retainedSequence > 1n ? retainedSequence : 0n
      from = (BigInt(start) > retainedFloor ? BigInt(start) : retainedFloor).toString()
    } catch (error) {
      if (!(error instanceof RuntimeEventRecoveryRequiredError)) throw error
      stream.close('incompatible', 'runtime event history requires recovery')
      return
    }
    if (BigInt(from) > requested)
      stream.send({
        type: 'resync',
        reason: 'checkpoint_required',
        checkpointSequence: from,
      })
    for (const event of replay) {
      sendEvent(event)
    }
    // The replay's end marker: the log has no other way to tell a reader that
    // nothing more is coming from the past. `throughSequence` is the newest
    // sequence at attach ('0' for an empty log); everything after it is live.
    stream.send({ type: 'heartbeat', observedAt: iso(), throughSequence: latest.toString() })
    const unsubscribe = events.subscribe(runtimeSessionId, (event) => {
      if (event.generation > generation) {
        // The session moved on (transfer/resume bumped the generation):
        // grants minted under the old generation are inert, never ambiguous.
        stream.close('stale_generation', 'the runtime session moved to a newer generation')
        return
      }
      if (event.generation < generation) return
      sendEvent(event)
    })
    stream.onClose = unsubscribe
    stream.onFrame = (frame) => {
      if (frame.type !== 'ack') {
        stream.close('incompatible', 'read streams accept only ack frames')
      }
    }
  }

  /** The wire snapshot: entries without the per-read freshness, which the
   *  snapshot carries as a parallel list (decoder invariant). */
  function inventorySnapshot(
    snapshot: RuntimeConnectionSnapshot
  ): RuntimeConnectionInventorySnapshot {
    const items: RuntimeConnectionInventorySnapshot['items'][number][] = []
    const freshness: RuntimeConnectionInventorySnapshot['freshness'][number][] = []
    for (const connection of snapshot.connections) {
      const { freshness: entryFreshness, ...entry } = connection
      items.push({ ...entry, scope: input.scope })
      freshness.push(entryFreshness)
    }
    return {
      scope: input.scope,
      items,
      freshness,
      observedAt: snapshot.observedAt,
    }
  }

  // Scans run one after another: each reads and writes the same stored observation, and a scan
  // that asks to probe a family must not be answered by a detection-only pass already in flight.
  let scansInFlight = 0
  let lastScanAt = 0
  let scanTail: Promise<unknown> = Promise.resolve()
  function runRescan(probe?: HarnessProbeSelection): Promise<RuntimeConnectionSnapshot> {
    scansInFlight += 1
    const next = scanTail.then(() => inventory.discover(input.scope, probe))
    scanTail = next
      .catch(() => undefined)
      .finally(() => {
        scansInFlight -= 1
        lastScanAt = now()
      })
    return next
  }
  /** Detection only: an automatic pass must never execute a harness nobody asked about. */
  const detectOnly: HarnessProbeSelection = () => false
  /** Probes one family: the one a person is launching, signing in to, or updating. */
  const probeOnly =
    (family: string): HarnessProbeSelection =>
    (candidate) =>
      candidate === family

  const keepsFresh = input.keepInventoryFresh === true && (input.discoverySources?.length ?? 0) > 0
  /** One detection pass; a failed one leaves the stored observation as it was. */
  const redetect = (): Promise<void> =>
    runRescan(detectOnly)
      .then((snapshot) =>
        publish('inventory.refreshed', { connections: snapshot.connections.length })
      )
      .catch(() => undefined)
  /** One scan nobody waits for. */
  function refreshInBackground(): void {
    if (keepsFresh && scansInFlight === 0) void redetect()
  }
  async function renewInventory(): Promise<void> {
    if (keepsFresh && now() - lastScanAt > RESCAN_EMPTY_AFTER_MS) await redetect()
  }
  refreshInBackground()

  /** The launch-eligible installation of `family` in this scope. Eligibility is the
   * launch gate itself: an installation the user disabled never qualifies, and
   * a missing native login counts as satisfied when the workspace's own
   * account for the family will be delivered into this launch
   * (`accountInjected`), the same rule `launchRun` applies. A scope that was
   * never scanned has an empty inventory, so one scan runs before giving up. */
  async function installationForFamily(
    family: string,
    options: { accountInjected: boolean; projectId: string | undefined }
  ): Promise<string | undefined> {
    const launchable = (entry: RuntimeConnectionEntry): boolean => {
      if (preferences.isDisabled(entry.id, options.projectId)) return false
      const satisfiedByAccount =
        options.accountInjected && (entry.auth === 'required' || entry.auth === 'unknown')
      return entry.eligibility.blockers.every(
        (blocker) => blocker.code === 'auth_required' && satisfiedByAccount
      )
    }
    const find = (): string | undefined => {
      return inventory
        .read(input.scope)
        .connections.find((entry) => entry.family === family && launchable(entry))?.id
    }
    const known = find()
    if (known !== undefined || (input.discoverySources?.length ?? 0) === 0) return known
    // Launching this family is what makes it worth executing; the others stay detection-only.
    await runRescan(probeOnly(family))
    return find()
  }

  /** Launching an install is what makes it worth running (probe on use): one found on disk but
   * never run has no version and reads as unchecked, so it is probed before the launch reads it,
   * and the harness the person chose starts instead of being refused. A probe that fails leaves
   * the observation as it was, and the launch reports that install's own state. */
  async function probeBeforeLaunch(installationId: string): Promise<void> {
    if ((input.discoverySources?.length ?? 0) === 0) return
    let entry: RuntimeConnectionEntry | undefined
    try {
      entry = inventory.read(input.scope).connections.find((each) => each.id === installationId)
    } catch {
      return
    }
    if (!entry || entry.health === 'unhealthy') return
    if (entry.version !== undefined && entry.health !== 'unknown') return
    await runRescan(probeOnly(entry.family)).catch(() => undefined)
  }

  async function launchHarnessCommand(
    command: DevCommand,
    accepted: (runtimeSessionId: string) => void
  ): Promise<HarnessRun> {
    requireScope(command)
    const body = devOperationDecoders['dev.session.launchHarness'].request(command.body)
    accepted(body.runtimeSessionId as string)
    // Before the session is read: everything below sees the session as it is after the probe.
    await probeBeforeLaunch(body.harnessInstallationId as string)
    const session = resolveSessionOrThrow(body.runtimeSessionId as string)
    requireSessionResource(command, session)
    requireGeneration(body, session)
    requireLaunchableSession(session)
    return launchRun({
      session,
      installationId: body.harnessInstallationId as string,
      agentProfileId: body.agentProfileId as string,
      agentProfileVersion: body.agentProfileVersion as number,
      ...(typeof body.modelId === 'string' ? { modelId: body.modelId } : {}),
      ...(typeof body.effort === 'string' ? { effort: body.effort } : {}),
      ...(typeof body.initialPrompt === 'string' ? { initialPrompt: body.initialPrompt } : {}),
      ...(body.attachTerminal === true ? { attachTerminal: true } : {}),
      ...(body.alongside === true ? { alongside: true } : {}),
      ...(typeof body.resumeFromHarnessRunId === 'string'
        ? { resumeFromHarnessRunId: body.resumeFromHarnessRunId }
        : {}),
      ...(typeof body.providerProfileId === 'string'
        ? { providerProfileId: body.providerProfileId }
        : {}),
    })
  }

  async function launchDefaultCommand(
    command: DevCommand,
    accepted: (runtimeSessionId: string) => void
  ): Promise<HarnessRun> {
    requireScope(command)
    const body = devOperationDecoders['dev.session.launchDefault'].request(command.body)
    accepted(body.runtimeSessionId as string)
    let session = resolveSessionOrThrow(body.runtimeSessionId as string)
    requireSessionResource(command, session)
    requireGeneration(body, session)
    requireLaunchableSession(session)
    // Launch orchestration: project default → global default → the person's
    // own Pi as root default. An explicit default that names an unlaunchable
    // installation refuses with its typed reason (never silently launches
    // something else); with NO explicit default and no Pi installed the
    // typed gap carries the install remediation.
    resolvedRootInstallationId = undefined
    const resolution = preferences.resolveDefault(session.projectId)
    // Neither a project nor a workspace default: the device-wide family
    // default decides. A family that is not installed or not eligible here
    // refuses typed; it never launches a different harness.
    const deviceFamily = resolution ? undefined : deviceDefault.read().family
    if (!resolution && deviceFamily === undefined) {
      throw {
        code: 'capability_unavailable',
        retryable: true,
        message: 'no launchable harness default exists on this runtime node',
        remediation: { action: 'dev.harness.install', parameters: { harnessId: 'pi' } },
        observedAt: iso(),
      } satisfies DevError
    }
    let installationId: string | undefined
    if (deviceFamily !== undefined) {
      // The workspace's own account for the family is resolved before any
      // installation is judged ineligible: a delivered credential satisfies
      // a missing native login, so eligibility depends on it. A broken
      // binding refuses typed here, as it would at launch.
      const account = input.resolveHarnessAccount?.({
        harnessId: deviceFamily,
        operation: 'dev.session.launchHarness',
      })
      installationId = await installationForFamily(deviceFamily, {
        accountInjected: account?.connection === 'workspace' && body.attachTerminal === true,
        projectId: session.projectId,
      })
      // The lookup may have waited on a discovery scan. The session can have
      // been archived or transferred (a new generation) meanwhile, and the
      // defaults can have moved; none of that may launch on the old read.
      session = resolveSessionOrThrow(body.runtimeSessionId as string)
      requireSessionResource(command, session)
      requireGeneration(body, session)
      requireLaunchableSession(session)
      if (
        deviceDefault.read().family !== deviceFamily ||
        preferences.resolveDefault(session.projectId) !== undefined
      ) {
        throw {
          code: 'invalid_state',
          retryable: true,
          message: 'the default harness changed while discovery ran; launch again',
          observedAt: iso(),
        } satisfies DevError
      }
    } else if (resolution?.kind === 'root_default') {
      // Resolved synchronously just above from the same inventory read.
      installationId = resolvedRootInstallationId
    } else if (resolution?.kind === 'preference') {
      installationId = resolution.preference.harnessInstallationId
    }
    if (!installationId) {
      if (deviceFamily !== undefined) {
        throw {
          code: 'capability_unavailable',
          retryable: true,
          message: `the device default (${harnessFamilySpec(deviceFamily)?.displayName ?? deviceFamily}) is not installed and ready on this device`,
          remediation: { action: 'dev.harness.inventoryRefresh' },
          observedAt: iso(),
        } satisfies DevError
      }
      throw {
        code: 'capability_unavailable',
        retryable: true,
        message: 'no harness is installed on this device',
        remediation: { action: 'dev.harness.install', parameters: { harnessId: 'pi' } },
        observedAt: iso(),
      } satisfies DevError
    }
    return launchRun({
      session,
      installationId,
      agentProfileId: body.agentProfileId as string,
      agentProfileVersion: body.agentProfileVersion as number,
      // Model precedence: explicit body → preference default → harness's
      // own default (no modelId at all).
      ...((typeof body.modelId === 'string'
        ? { modelId: body.modelId as string }
        : resolution?.kind === 'preference' && resolution.preference.modelId !== undefined
          ? { modelId: resolution.preference.modelId }
          : {}) as { modelId?: string }),
      ...(typeof body.effort === 'string' ? { effort: body.effort } : {}),
      ...(typeof body.initialPrompt === 'string' ? { initialPrompt: body.initialPrompt } : {}),
      ...(body.attachTerminal === true ? { attachTerminal: true } : {}),
    })
  }

  /**
   * Times a launch's turn from the host's receipt of the command (adea#449). The trace is keyed by
   * the session, opened once the body names it, and dropped when the launch carries no prompt. A
   * refused launch ends it as failed with the refusal's typed code at the phase it stopped in.
   */
  async function tracedLaunch(
    command: DevCommand,
    run: (command: DevCommand, accepted: (runtimeSessionId: string) => void) => Promise<HarnessRun>
  ): Promise<HarnessRun> {
    let key: string | undefined
    const begin = (runtimeSessionId: string): void => {
      key = runtimeSessionId
      firstReply.begin(key, {
        start: 'cold',
        checkout: 'existing',
        host: 'local',
        route: 'unknown',
        harness: 'unknown',
      })
      firstReply.mark(key, 'accepted')
    }
    try {
      const result = await run(command, begin)
      const body = command.body as { initialPrompt?: unknown }
      if (key !== undefined && !(typeof body.initialPrompt === 'string' && body.initialPrompt))
        firstReply.discard(key)
      return result
    } catch (error) {
      if (key !== undefined) firstReply.fail(key, errorCodeOf(error))
      throw error
    }
  }

  const providers: Partial<Record<DevOperation, ProviderHandler>> = {
    'dev.session.restoreCheckpoint': (command) => checkpoints.restore(command),
    // ── Device-wide default harness (a family, shared by every workspace) ──
    'dev.harness.deviceDefault': (command) => {
      requireScope(command)
      devOperationDecoders['dev.harness.deviceDefault'].request(command.body)
      return { ...deviceDefault.read(), observedAt: iso() }
    },
    'dev.harness.deviceDefaultUpdate': (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.harness.deviceDefaultUpdate'].request(command.body)
      const family = typeof body.family === 'string' ? (body.family as string) : undefined
      if (family !== undefined && !harnessFamilySpec(family)) {
        throw devError('invalid_state', `unknown harness family: ${family}`)
      }
      const current = deviceDefault.read()
      if (current.version !== (body.expectedVersion as number)) {
        throw {
          code: 'stale_version',
          retryable: false,
          message: `device default moved on: version ${current.version}`,
          currentVersion: current.version,
        } satisfies DevError
      }
      const next = deviceDefault.write(family)
      publish('deviceDefault.updated', family !== undefined ? { family } : {})
      return { ...next, observedAt: iso() }
    },

    // ── Device-wide launch defaults (flags every agent launch adds) ─────────
    'dev.harness.launchDefaults': (command) => {
      requireScope(command)
      devOperationDecoders['dev.harness.launchDefaults'].request(command.body)
      return launchDefaultsReply()
    },
    'dev.harness.launchDefaultsUpdate': (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.harness.launchDefaultsUpdate'].request(command.body)
      const family = typeof body.family === 'string' ? (body.family as string) : undefined
      const extraFlags =
        typeof body.extraFlags === 'string' ? (body.extraFlags as string) : undefined
      if ((family === undefined) !== (extraFlags === undefined))
        throw devError('invalid_state', 'extra flags name one harness family and its flags')
      if (family !== undefined && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(family))
        throw devError('invalid_state', `unknown harness family: ${family}`)
      if (extraFlags !== undefined && parseHarnessExtraFlags(extraFlags) === undefined)
        throw devError(
          'invalid_state',
          'these flags cannot be passed to a harness: close every quote and leave out ; | & < > ` $ ( )'
        )
      const current = launchDefaults.read()
      if (current.version !== (body.expectedVersion as number)) {
        throw {
          code: 'stale_version',
          retryable: false,
          message: `launch defaults moved on: version ${current.version}`,
          currentVersion: current.version,
        } satisfies DevError
      }
      launchDefaults.write({
        ...(typeof body.skipPermissions === 'boolean'
          ? { skipPermissions: body.skipPermissions as boolean }
          : {}),
        ...(typeof body.fullscreen === 'boolean' ? { fullscreen: body.fullscreen as boolean } : {}),
        ...(family !== undefined && extraFlags !== undefined
          ? { extraFlags: { family, flags: extraFlags } }
          : {}),
      })
      publish('launchDefaults.updated', {})
      return launchDefaultsReply()
    },

    // ── M10 #30: machine-wide harness inventory ───────────────────────────
    'dev.harness.inventory': (command) => {
      requireScope(command)
      devOperationDecoders['dev.harness.inventory'].request(command.body)
      const snapshot = inventory.read(input.scope)
      // Opening a session reads this; a stale observation is renewed behind the reply, so the
      // next read is fresh and nobody waits on a probe to see their harnesses. Finding none, or a
      // scan that is not recent, is looked at again too: a person installs one in a terminal.
      const sinceScan = now() - lastScanAt
      if (
        sinceScan > RESCAN_AFTER_MS ||
        (snapshot.connections.length === 0 && sinceScan > RESCAN_EMPTY_AFTER_MS) ||
        snapshot.connections.some((entry) => entry.freshness === 'stale')
      )
        refreshInBackground()
      return inventorySnapshot(snapshot)
    },
    'dev.harness.inventoryRefresh': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.harness.inventoryRefresh'].request(command.body)
      // Without sources there is nothing to probe, and a pass would replace
      // the stored observation with an empty one: report what is stored.
      if ((input.discoverySources?.length ?? 0) === 0) {
        return inventorySnapshot(inventory.read(input.scope))
      }
      // An explicit rescan probes every family; a caller that only needs the stored installs
      // (no person asked for a scan) sends `probe: 'none'` and nothing is executed.
      // A refresh the person asked for reads model listings afresh.
      if (body.probe !== 'none') forgetAcpModelListings()
      const snapshot = await runRescan(body.probe === 'none' ? detectOnly : undefined)
      publish('inventory.refreshed', { connections: snapshot.connections.length })
      return inventorySnapshot(snapshot)
    },

    // ── One-click harness install (Pi, via its official installer) ─────────
    'dev.harness.installStatus': (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.harness.installStatus'].request(command.body)
      return installer.status(body.harnessId as InstallableHarnessId)
    },
    'dev.harness.install': (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.harness.install'].request(command.body)
      return installer.install(body.harnessId as InstallableHarnessId)
    },

    // ── #32: ACP lane connections ─────────────────────────────────────────
    'dev.harness.acpConnect': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.harness.acpConnect'].request(command.body)
      const session = resolveSessionOrThrow(body.runtimeSessionId as string)
      requireSessionResource(command, session)
      requireGeneration(body, session)
      requireLaunchableSession(session)
      const installation = requireLaunchInstallation(body.harnessInstallationId as string)
      const { account } = admitLaunch(installation, false, 'dev.harness.acpConnect')
      const cwd = requireSessionWorkspace(session.worktreeId)
      const connection = await lane.connect({
        runtimeSessionId: session.id,
        installation,
        ...(cwd ? { cwd } : {}),
        ...nativeSettingsFor(installation.id),
        ...(launchDefaults.read().skipPermissions ? { skipPermissions: true } : {}),
        ...(await designMcpFor(cwd ?? undefined, session.id)),
        ...(typeof body.protocolVersion === 'string'
          ? { protocolVersion: body.protocolVersion }
          : {}),
      })
      try {
        revalidateLaunch(session, installation, false, account, 'dev.harness.acpConnect')
      } catch (error) {
        await lane.close({
          acpConnectionId: connection.id,
          expectedGeneration: connection.generation,
        })
        throw error
      }
      publish('acpConnection.ready', {
        acpConnectionId: connection.id,
        runtimeSessionId: session.id,
        history: connection.history,
      })
      return connection
    },
    'dev.harness.acpConnections': (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.harness.acpConnections'].request(command.body)
      const items = lane.list({
        ...(typeof body.runtimeSessionId === 'string'
          ? { runtimeSessionId: body.runtimeSessionId }
          : {}),
        ...(typeof body.state === 'string' ? { state: body.state as AcpConnectionState } : {}),
      })
      return { items, observedAt: iso() }
    },
    'dev.harness.acpClose': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.harness.acpClose'].request(command.body)
      const resource = command.resource
      if (resource === undefined || resource.kind !== 'acp_connection') {
        throw devError('identity_mismatch', 'operation requires an acp_connection resource binding')
      }
      if (resource.id !== (body.acpConnectionId as string)) {
        throw devError('identity_mismatch', 'resource id does not match the request body')
      }
      if (resource.generation !== (body.expectedGeneration as number)) {
        throw devError('stale_generation', 'resource generation does not match the request body')
      }
      const connection = await lane.close({
        acpConnectionId: body.acpConnectionId as string,
        expectedGeneration: body.expectedGeneration as number,
      })
      publish('acpConnection.closed', {
        acpConnectionId: connection.id,
        runtimeSessionId: connection.runtimeSessionId,
      })
      return connection
    },

    // ── #400: harness preferences (root-default policy) ───────────────────
    'dev.harness.preferences': (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.harness.preferences'].request(command.body)
      const items = preferences.effective(
        typeof body.projectId === 'string' ? (body.projectId as string) : undefined
      )
      return { items, observedAt: iso() }
    },
    'dev.harness.preferenceUpdate': (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.harness.preferenceUpdate'].request(command.body)
      const installationId = body.installationId as string
      const projectId = typeof body.projectId === 'string' ? (body.projectId as string) : undefined
      const expectedVersion = body.expectedVersion as number
      const patch = body.patch as HarnessPreferenceMutableFields
      // The installation must exist on this node: a discovered inventory entry. Credential values do not
      // exist in the model, so nothing secret can be persisted here.
      const resolution = resolveInstallation(installationId)
      const storedPreferences = preferences.stored()
      const stored = storedPreferences.find(
        (record) =>
          record.harnessInstallationId === installationId &&
          (record.projectId ?? undefined) === projectId
      )
      // A stored preference outlives its installation (uninstalled, or lost in
      // a rescan). It stays addressable so the user can clear or disable it;
      // only making a missing installation the default is refused.
      if (!resolution && !(stored && patch.default !== true)) {
        throw devError('not_found', 'harness installation is not registered on this runtime node')
      }
      if (stored && stored.version !== expectedVersion) {
        throw {
          code: 'stale_version',
          retryable: false,
          message: `harness preference moved on: version ${stored.version}`,
          currentVersion: stored.version,
        } satisfies DevError
      }
      if (!stored && expectedVersion !== 0) {
        throw {
          code: 'stale_version',
          retryable: false,
          message: 'harness preference does not exist yet; address it as version 0',
          currentVersion: 0,
        } satisfies DevError
      }
      const record: HarnessPreference = {
        scope: input.scope,
        harnessInstallationId: installationId,
        enabled: patch.enabled ?? stored?.enabled ?? true,
        // New records append to the ordering; updates keep their position
        // unless the patch moves them.
        sortKey:
          patch.sortKey ?? stored?.sortKey ?? String(storedPreferences.length).padStart(10, '0'),
        ...(projectId !== undefined ? { projectId } : {}),
        default: patch.default ?? stored?.default ?? false,
        ...(patch.agentProfileId !== undefined
          ? { agentProfileId: patch.agentProfileId }
          : stored?.agentProfileId !== undefined
            ? { agentProfileId: stored.agentProfileId }
            : {}),
        ...(patch.modelId !== undefined
          ? { modelId: patch.modelId }
          : stored?.modelId !== undefined
            ? { modelId: stored.modelId }
            : {}),
        // Only an explicit opt-in is stored; turning it off drops the field.
        ...((patch.nativeSettings ?? stored?.nativeSettings) === true
          ? { nativeSettings: true }
          : {}),
        version: (stored?.version ?? 0) + 1,
      }
      preferences.upsert(record)
      publish('preference.updated', {
        harnessInstallationId: installationId,
        ...(projectId !== undefined ? { projectId } : {}),
      })
      return record
    },
    'dev.harness.preferenceReset': (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.harness.preferenceReset'].request(command.body)
      preferences.clear(typeof body.projectId === 'string' ? (body.projectId as string) : undefined)
      // Reset-to-discovered: the stored overlay is gone, so the effective
      // projection returns to the person's own Pi first.
      return { items: preferences.effective(), observedAt: iso() }
    },

    // ── Run status/history read model ─────────────────────────────────────
    'dev.harness.runs': (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.harness.runs'].request(command.body)
      const limit = Math.min(typeof body.limit === 'number' ? (body.limit as number) : 100, 500)
      const runtimeSessionId =
        typeof body.runtimeSessionId === 'string' ? body.runtimeSessionId : undefined
      const installationId =
        typeof body.installationId === 'string' ? body.installationId : undefined
      const state = typeof body.state === 'string' ? body.state : undefined
      const cursor = typeof body.cursor === 'string' ? body.cursor : undefined
      const seeked: HarnessRun[] = []
      for (const run of runs.list()) {
        if (runtimeSessionId !== undefined && run.runtimeSessionId !== runtimeSessionId) continue
        if (installationId !== undefined && run.installationId !== installationId) continue
        if (state !== undefined && run.state !== state) continue
        if (cursor && (run.startedAt ?? '') >= cursor) continue
        seeked.push(run)
      }
      seeked.sort((left, right) => (right.startedAt ?? '').localeCompare(left.startedAt ?? ''))
      // Held permission requests ride along as a host projection; they are never stored. So does
      // whether the run's conversation reopens in a terminal: the rule `dev.session.sleep` checks,
      // so a client offers Sleep only where the host would take it. The inventory is read once for
      // the whole page, on the first active run that needs the reopen rule.
      let connections: Map<string, RuntimeConnectionEntry> | undefined
      const connectionFor = (id: string): RuntimeConnectionEntry | undefined => {
        if (connections === undefined) {
          connections = new Map()
          for (const entry of inventory.read(input.scope).connections)
            connections.set(entry.id, entry)
        }
        return connections.get(id)
      }
      const count = Math.min(seeked.length, limit)
      const items: HarnessRun[] = []
      for (let index = 0; index < count; index += 1) {
        const run = seeked[index]!
        const pendingApprovals = approvals.pendingFor(run.id)
        const reopens =
          ACTIVE_RUN_STATES.has(run.state) && canReopenInTerminal(run, (id) => connectionFor(id))
        const pendingQuestion = approvals.questionFor(run.id)
        items.push(
          pendingApprovals.length > 0 || pendingQuestion || reopens
            ? {
                ...run,
                ...(pendingApprovals.length > 0 ? { pendingApprovals } : {}),
                ...(pendingQuestion ? { pendingQuestion } : {}),
                ...(reopens ? { reopensInTerminal: true as const } : {}),
              }
            : run
        )
      }
      return {
        items,
        observedAt: iso(),
        ...(seeked.length > items.length && items.length > 0
          ? { nextCursor: items[items.length - 1]!.startedAt ?? '' }
          : {}),
      }
    },
    // ── ADR 0011: counts-only cross-workspace run summary ─────────────────
    // Reads only the shared run registry; never opens another scope's
    // project/session partition. The active scope's archived sessions are
    // excluded through its own (already open) authority.
    'dev.summary.workspaces': (command) => {
      requireScope(command)
      devOperationDecoders['dev.summary.workspaces'].request(command.body)
      if (command.resource !== undefined) {
        throw devError('identity_mismatch', 'dev.summary.workspaces carries no resource binding')
      }
      return summarizeWorkspaceRuns({
        runs: runs.sameAccountAndNodeRuns(),
        activeScope: input.scope,
        isActiveSessionLive: (runtimeSessionId) => {
          const session = input.resolveSession(runtimeSessionId)
          return session !== undefined && sameScope(session.scope, input.scope) && !session.archived
        },
        observedAt: iso(),
      })
    },
    'dev.harness.runStatus': (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.harness.runStatus'].request(command.body)
      const session = resolveSessionOrThrow(body.runtimeSessionId as string)
      requireSessionResource(command, session)
      requireGeneration(body, session)
      const run = runs.get(body.harnessRunId as string)
      if (!run) throw devError('not_found', 'harness run not found')
      if (run.runtimeSessionId !== session.id) {
        throw devError('identity_mismatch', 'harness run belongs to another runtime session')
      }
      if (TERMINAL_RUN_STATES.has(run.state)) {
        throw devError('already_completed', `harness run is already ${run.state}`)
      }
      const next = applyRunTransition(
        session,
        run,
        body.state as HarnessRunState,
        body.source as RuntimeEvent['source'],
        typeof body.detail === 'string' ? (body.detail as string) : undefined
      )
      return next
    },

    // ── Canonical-session run operations (launch surface) ─────────────────
    'dev.session.launchHarness': (command) => tracedLaunch(command, launchHarnessCommand),
    'dev.session.launchDefault': (command) => tracedLaunch(command, launchDefaultCommand),
    'dev.session.resumeHarness': (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.session.resumeHarness'].request(command.body)
      const session = resolveSessionOrThrow(body.runtimeSessionId as string)
      requireSessionResource(command, session)
      requireGeneration(body, session)
      requireLaunchableSession(session)
      const prior = runs.get(body.harnessRunId as string)
      if (!prior) throw devError('not_found', 'harness run not found')
      if (prior.runtimeSessionId !== session.id) {
        throw devError('identity_mismatch', 'harness run belongs to another runtime session')
      }
      const installation = requireLaunchInstallation(prior.installationId)
      // Only a harness that declares `resume` is resumed; nothing about the old run changes first.
      if (!installation.capabilities.includes('resume')) {
        throw devError('capability_unavailable', 'this harness cannot resume a run')
      }
      if (installation.family === 'antigravity' && prior.nativeConversationId === undefined)
        throw devError(
          'capability_unavailable',
          'the earlier Antigravity run did not record its conversation, so it cannot be resumed'
        )
      requireSessionWorkspace(session.worktreeId)
      // Explicit resume is a recovery path for incompatible retained usage.
      // Decide before changing the old run; its quarantined log stays intact.
      let priorGenerationRequiresRecovery = false
      try {
        events.latestSequence(session.id, session.generation)
      } catch (error) {
        if (!(error instanceof RuntimeEventRecoveryRequiredError)) throw error
        priorGenerationRequiresRecovery = true
      }
      // Resume creates a new run generation under the SAME session; it never
      // reuses the stale run's write authority.
      const disconnectPrior = ACTIVE_RUN_STATES.has(prior.state)
      const recordDisconnection = (target: RuntimeSession) =>
        appendEventFact({
          session: target,
          harnessRunId: prior.id,
          kind: 'run.disconnected',
          payload: { harnessRunId: prior.id, reason: 'superseded by resume' },
          sourceEventId: `host:run-resume-disconnect:${prior.id}`,
        })
      if (disconnectPrior) {
        approvals.expireRun(prior.id)
        runs.observe({
          runId: prior.id,
          to: 'disconnected',
          source: 'host',
          observedAt: iso(),
          detail: 'superseded by resume',
        })
        if (!priorGenerationRequiresRecovery) recordDisconnection(session)
      }
      const run = createRun({
        session,
        installationId: prior.installationId,
        agentProfileId: prior.agentProfile.id,
        agentProfileVersion: prior.agentProfile.version,
        ...harnessNameOf(installation.family),
        ...(prior.modelId !== undefined ? { modelId: prior.modelId } : {}),
        ...(prior.effort !== undefined ? { effort: prior.effort } : {}),
        ...(prior.nativeConversationId !== undefined
          ? { nativeConversationId: prior.nativeConversationId }
          : {}),
        // A resumed run keeps the account it launched under: never a quiet change of payer.
        ...(prior.providerProfileId !== undefined
          ? { providerProfileId: prior.providerProfileId }
          : {}),
        state: 'working',
        generation: prior.generation + 1,
      })
      runs.append(run)
      const nextSession = applySession(session, {
        activeHarnessRunId: run.id,
        lifecycle: 'active',
      })
      // Reconcile the superseded run in the new generation instead of trying
      // to append into an intentionally quarantined generation mid-resume.
      if (disconnectPrior && priorGenerationRequiresRecovery) recordDisconnection(nextSession)
      appendEventFact({
        session: nextSession,
        harnessRunId: run.id,
        kind: 'run.resumed',
        payload: { harnessRunId: run.id, resumedFrom: prior.id },
        sourceEventId: `host:run-resumed:${run.id}`,
      })
      appendEventFact({
        session: nextSession,
        harnessRunId: run.id,
        kind: 'session.resumed',
        payload: { harnessRunId: run.id },
        sourceEventId: `host:session-resumed:${run.id}`,
      })
      publish('run.resumed', {
        harnessRunId: run.id,
        resumedFrom: prior.id,
        runtimeSessionId: nextSession.id,
        generation: nextSession.generation,
      })
      return run
    },
    // Session sleep (adea#394): recheck on the host's own records, then commit in the same tick.
    'dev.session.sleep': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.session.sleep'].request(command.body)
      const session = resolveSessionOrThrow(body.runtimeSessionId as string)
      requireSessionResource(command, session)
      if (!input.endHarnessTerminals)
        throw devError('capability_unavailable', 'sessions cannot sleep on this host')
      const run = runs.get(body.harnessRunId as string)
      const refusal = sessionSleepRefusal({
        session,
        run,
        expected: {
          generation: body.expectedGeneration as number,
          harnessRunId: body.harnessRunId as string,
          runVersion: body.expectedRunVersion as number,
        },
        reason: body.reason as 'idle' | 'manual',
        ...(typeof body.idleAfterMs === 'number' ? { idleAfterMs: body.idleAfterMs } : {}),
        now: now(),
        lastActivityAt: run ? lastRunActivity(run, session.id) : undefined,
        otherActiveRuns: countOtherActiveRuns(session.id, run?.id),
        terminalAlive:
          run?.terminalId === undefined
            ? undefined
            : input.terminalAlive?.(run.terminalId, run.terminalGeneration),
        terminalStatus:
          run?.terminalId === undefined
            ? undefined
            : input.readTerminalStatus?.(run.terminalId)?.status.state,
        externalViewers: input.externalSessionViewers?.(session.id) ?? 0,
        structuredLaneOpen: lane.readyFor(session.id) !== undefined,
        resumable: run !== undefined && canReopenInTerminal(run),
      })
      if (refusal || !run?.terminalId) {
        throw devError(
          refusal?.code ?? 'invalid_state',
          refusal?.message ?? 'the session cannot sleep'
        )
      }
      // Commit with no await since the recheck: the run ends as cancelled with the sleep as its
      // reason (so neither the kill's exit nor the start-up reconcile calls it disconnected), the
      // session records what to reopen, and only then is the agent's own terminal ended.
      const terminalId = run.terminalId
      endTerminalRuns(new Set([terminalId]), SESSION_SLEEPING)
      const current = input.resolveSession(session.id) ?? session
      const asleep: RuntimeSession = {
        ...current,
        sleep: {
          harnessRunId: run.id,
          sleptAt: iso(),
          reason: body.reason as 'idle' | 'manual',
        },
        version: current.version + 1,
      }
      input.persistSession(asleep)
      publish('session.sleep', { runtimeSessionId: session.id, harnessRunId: run.id })
      await input.endHarnessTerminals([terminalId], SESSION_SLEEPING)
      return asleep
    },
    // Wake (adea#394): the slept run's conversation reopens in a new terminal, with the same
    // harness, profile, model and level. A refusal keeps the session asleep and records why, so
    // the person is offered a fresh conversation or the history instead of an empty thread.
    'dev.session.wake': (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.session.wake'].request(command.body)
      const session = resolveSessionOrThrow(body.runtimeSessionId as string)
      requireSessionResource(command, session)
      requireGeneration(body, session)
      // Two windows opening the same sleeping session wake it once.
      const inFlight = waking.get(session.id)
      if (inFlight) return inFlight
      const waked = wakeSession(session, body.fresh === true).finally(() =>
        waking.delete(session.id)
      )
      waking.set(session.id, waked)
      return waked
    },
    'dev.session.answerHarnessApproval': (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.session.answerHarnessApproval'].request(command.body)
      const session = resolveSessionOrThrow(body.runtimeSessionId as string)
      requireSessionResource(command, session)
      requireGeneration(body, session)
      const run = runs.get(body.harnessRunId as string)
      if (!run) throw devError('not_found', 'harness run not found')
      if (run.runtimeSessionId !== session.id)
        throw devError('identity_mismatch', 'harness run belongs to another runtime session')
      approvals.answer({
        runtimeSessionId: session.id,
        expectedGeneration: body.expectedGeneration as number,
        harnessRunId: run.id,
        requestId: body.approvalRequestId as string,
        effectDigest: body.effectDigest as string,
        decision: body.decision as 'approved' | 'denied',
        // The person signed in to this workspace answered it, on this machine.
        actorId: command.scope.accountId,
      })
      publish('run.approval', { harnessRunId: run.id, runtimeSessionId: session.id })
      return runs.get(run.id) ?? run
    },
    'dev.session.answerHarnessQuestion': (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.session.answerHarnessQuestion'].request(command.body)
      const session = resolveSessionOrThrow(body.runtimeSessionId as string)
      requireSessionResource(command, session)
      requireGeneration(body, session)
      const run = runs.get(body.harnessRunId as string)
      if (!run) throw devError('not_found', 'harness run not found')
      if (run.runtimeSessionId !== session.id)
        throw devError('identity_mismatch', 'harness run belongs to another runtime session')
      approvals.answerQuestion({
        runtimeSessionId: session.id,
        expectedGeneration: body.expectedGeneration as number,
        harnessRunId: run.id,
        requestId: body.questionRequestId as string,
        answers: body.answers as readonly RuntimeQuestionAnswer[],
        // The person signed in to this workspace answered it, on this machine.
        actorId: command.scope.accountId,
      })
      publish('run.approval', { harnessRunId: run.id, runtimeSessionId: session.id })
      return runs.get(run.id) ?? run
    },
    'dev.session.cancelHarness': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.session.cancelHarness'].request(command.body)
      const session = resolveSessionOrThrow(body.runtimeSessionId as string)
      requireSessionResource(command, session)
      requireGeneration(body, session)
      const run = runs.get(body.harnessRunId as string)
      if (!run) throw devError('not_found', 'harness run not found')
      if (run.runtimeSessionId !== session.id) {
        throw devError('identity_mismatch', 'harness run belongs to another runtime session')
      }
      if (TERMINAL_RUN_STATES.has(run.state)) {
        throw devError('already_completed', `harness run is already ${run.state}`)
      }
      if (stopping.has(run.id)) {
        throw devError('invalid_state', 'a stop of this harness run is already in progress')
      }
      stopping.add(run.id)
      try {
        return await stopRun(session, run, body)
      } finally {
        stopping.delete(run.id)
      }
    },

    // ── dev.session.events: grant minting (the stream attach path) ────────
    'dev.session.history': (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.session.history'].request(command.body)
      if (isPiRuntimeSessionId(body.runtimeSessionId as string)) {
        if ((body.generation ?? 1) !== 1)
          throw devError('invalid_state', 'a Pi session has one generation')
        return readPiSessionHistory(command, body)
      }
      const session = resolveSessionOrThrow(body.runtimeSessionId as string)
      requireSessionResource(command, session)
      requireGeneration(body, session)
      // Authority stays with the current generation; `generation` only picks which of this same
      // session's retained records to read. A stop or a launch starts a new generation, and the
      // prompts before it are still the session's own.
      const generation = (body.generation as number | undefined) ?? session.generation
      if (generation > session.generation)
        throw devError('invalid_state', 'the session has not reached that generation')
      return events.history(session.id, {
        generation,
        ...(body.beforeSequence !== undefined
          ? { beforeSequence: body.beforeSequence as string }
          : {}),
        ...(body.cursor !== undefined ? { cursor: body.cursor as string } : {}),
        ...(body.limit !== undefined ? { limit: body.limit as number } : {}),
      })
    },
    'dev.session.events': (command, identity) => {
      requireScope(command)
      const body = devOperationDecoders['dev.session.events'].request(command.body)
      const session = resolveSessionOrThrow(body.runtimeSessionId as string)
      requireSessionResource(command, session)
      // Archived sessions keep their history readable: events are records,
      // not live authority. Only the generation binding must hold.
      if (!identity) {
        throw devError('capability_unavailable', 'channel stream grant unavailable', true)
      }
      return input.authority.mintStreamGrant({
        identity,
        protocol: 'runtime-events-v1',
        scope: command.scope,
        resource: {
          kind: 'runtime_session',
          id: session.id,
          generation: session.generation,
        },
        direction: 'read',
        fromSequence:
          typeof body.fromSequence === 'string' ? (body.fromSequence as string) : undefined,
      })
    },

    // ── dev.memory.propose: agent memory proposals (ADR 0012) ─────────────
    //
    // Bound to the session's runtime_session resource at its current
    // generation, admitted only while a harness run is active for it, and
    // written into the SESSION'S workspace — the body carries no workspace
    // and cannot name one. The entry lands `pending`; it becomes memory only
    // when the user accepts it in Workspace settings › Memory. The reply and
    // every fact carry the entry id, never the proposed text. The store records
    // the proposing run (harness family, agent profile, session and run ids)
    // as the entry's origin so Workspace settings can say where it came from.
    'dev.memory.propose': (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.memory.propose'].request(command.body)
      const session = resolveSessionOrThrow(body.runtimeSessionId as string)
      requireSessionResource(command, session)
      requireGeneration(body, session)
      requireLaunchableSession(session)
      const run = activeRunFor(session.id)
      if (!run) {
        throw devError('invalid_state', 'memory proposals require an active harness run')
      }
      if (!input.proposeMemory) {
        throw devError(
          'capability_unavailable',
          'workspace memory is not available on this host',
          true
        )
      }
      let proposal: ReturnType<NonNullable<HarnessRuntimeInput['proposeMemory']>>
      try {
        // The origin is what the host resolved for THIS session and run, never
        // anything the request body carried: the body names neither.
        const resolution = resolveInstallation(run.installationId)
        proposal = input.proposeMemory(session.scope.workspaceId, body.text as string, {
          harnessId:
            resolution?.kind === 'connection' ? (resolution.installation.family ?? null) : null,
          agentProfileId: run.agentProfile.id,
          runtimeSessionId: session.id,
          runId: run.id,
        })
      } catch (error) {
        const code = (error as { code?: unknown } | undefined)?.code
        input.audit?.append({
          action: 'dev.memory.propose',
          subjectId: session.id,
          outcome: 'denied',
          detail: { reason: typeof code === 'string' ? code : 'memory_unavailable' },
        })
        if (code === 'memory_limit_exceeded') {
          throw devError('limit_exceeded', 'the workspace holds the maximum memory entries')
        }
        if (code === 'memory_invalid_input') {
          throw devError('invalid_state', 'the proposed memory text is empty or malformed')
        }
        throw devError('unavailable', 'workspace memory could not store the proposal', true)
      }
      input.audit?.append({
        action: 'dev.memory.propose',
        subjectId: proposal.id,
        outcome: 'granted',
        detail: { runtimeSessionId: session.id },
      })
      publish('memory.proposed', { runtimeSessionId: session.id, memoryEntryId: proposal.id })
      return {
        memoryEntryId: proposal.id,
        status: 'pending',
        createdAt: proposal.createdAt,
      } satisfies MemoryProposalReceipt
    },
  }

  for (const [operation, provider] of Object.entries(providers)) {
    input.authority.registerCommandProvider(operation as DevOperation, provider!)
  }

  // The stream is registered only when a gateway can actually serve it:
  // grants are never minted for a stream no handler can attach.
  input.authority.registerStreamProvider('runtime-events-v1')
  input.gateway?.registerStreamHandler('runtime-events-v1', serveRuntimeEvents)

  function ingestSessionPublish(event: string, payload: unknown): void {
    if (event !== 'dev.session.updated') return
    const detail = payload as {
      kind?: string
      runtimeSessionId?: string
      generation?: number
      archived?: boolean
      observedAt?: string
    }
    if (!detail || typeof detail.runtimeSessionId !== 'string') return
    if (detail.kind !== 'session.created') return
    const session = input.resolveSession(detail.runtimeSessionId)
    if (!session || session.archived) return
    appendEventFact({
      session: { ...session, generation: detail.generation ?? session.generation },
      kind: 'session.created',
      payload: { runtimeSessionId: session.id, projectId: session.projectId },
      sourceEventId: `host:session-created:${session.id}`,
      ...(detail.observedAt !== undefined ? { occurredAt: detail.observedAt } : {}),
    })
  }

  // ACP connections an earlier app process left live have no harness here: each closes, and the
  // run it served ends, before anything reads them (mirrors the terminal census below).
  for (const connection of lane.retireStale()) {
    try {
      endAcpRuns(connection, ACP_HARNESS_NOT_RUNNING_AT_START)
    } catch {
      /* one connection that cannot be settled never stops the others */
    }
  }
  const reconciled = reconcileTerminalRuns()

  /** The newest of a run's last status change and the last line typed into its session. */
  function lastRunActivity(run: HarnessRun, runtimeSessionId: string): number | undefined {
    const changed = runs.transitions(run.id).at(-1)?.observedAt ?? run.startedAt
    const times = [
      changed === undefined ? undefined : Date.parse(changed),
      input.lastSessionInputAt?.(runtimeSessionId),
    ].filter((time): time is number => time !== undefined && Number.isFinite(time))
    return times.length === 0 ? undefined : Math.max(...times)
  }

  /** Whether the run's harness can reopen its conversation in a new terminal. */
  function canReopenInTerminal(
    run: HarnessRun,
    connectionOf?: (installationId: string) => RuntimeConnectionEntry | undefined
  ): boolean {
    const connection = connectionOf
      ? connectionOf(run.installationId)
      : inventory
          .read(input.scope)
          .connections.find((candidate) => candidate.id === run.installationId)
    if (!connection?.family) return false
    return (
      connection.capabilities.includes('resume') &&
      resumesHarnessConversation(connection.family) &&
      run.nativeConversationId !== undefined &&
      isHarnessConversationId(run.nativeConversationId)
    )
  }

  const waking = new Map<string, Promise<HarnessRun>>()

  async function wakeSession(session: RuntimeSession, fresh: boolean): Promise<HarnessRun> {
    const sleep = session.sleep
    if (!sleep) throw devError('invalid_state', 'the session is not asleep')
    const prior = runs.get(sleep.harnessRunId)
    const settle = (patch: Pick<RuntimeSession, 'sleep'>) => {
      const current = input.resolveSession(session.id)
      if (!current?.sleep) return
      const { sleep: _asleep, ...awake } = current
      input.persistSession({
        ...awake,
        ...(patch.sleep ? { sleep: patch.sleep } : {}),
        version: current.version + 1,
      })
    }
    try {
      if (!prior) throw devError('not_found', 'the agent run the session slept on is gone')
      requireLaunchableSession(session)
      const run = await launchRun({
        session,
        installationId: prior.installationId,
        agentProfileId: prior.agentProfile.id,
        agentProfileVersion: prior.agentProfile.version,
        ...(prior.modelId !== undefined ? { modelId: prior.modelId } : {}),
        ...(prior.effort !== undefined ? { effort: prior.effort } : {}),
        attachTerminal: true,
        ...(fresh ? {} : { resumeFromHarnessRunId: prior.id }),
      })
      settle({})
      publish('session.wake', { runtimeSessionId: session.id, harnessRunId: run.id, fresh })
      return run
    } catch (error) {
      const failure = error as Partial<DevError>
      settle({
        sleep: {
          ...sleep,
          wakeFailure: {
            at: iso(),
            code: typeof failure.code === 'string' ? failure.code : 'unavailable',
            message: (typeof failure.message === 'string' && failure.message
              ? failure.message
              : 'the agent did not start'
            ).slice(0, 1024),
          },
        },
      })
      throw error
    }
  }

  function interruptTerminalAgent(terminalId: string, generation: number) {
    for (const [runId, follower] of openCodeFollowers) {
      const run = runs.get(runId)
      if (run?.terminalId === terminalId && run.terminalGeneration === generation)
        return follower.interrupt()
    }
    return undefined
  }

  function endTerminalRuns(terminalIds: ReadonlySet<string>, detail: string): void {
    if (terminalIds.size === 0) return
    for (const run of runs.list()) {
      if (run.terminalId === undefined || !terminalIds.has(run.terminalId)) continue
      if (TERMINAL_RUN_STATES.has(run.state)) continue
      try {
        runs.observe({ runId: run.id, to: 'cancelled', source: 'host', observedAt: iso(), detail })
      } catch {
        continue // one run that cannot be settled never stops the others
      }
      const session = input.resolveSession(run.runtimeSessionId)
      if (session) {
        appendEventFact({
          session,
          harnessRunId: run.id,
          kind: 'run.cancelled',
          payload: {
            harnessRunId: run.id,
            terminalId: run.terminalId,
            ...(run.terminalGeneration !== undefined
              ? { terminalGeneration: run.terminalGeneration }
              : {}),
            detail,
          },
          sourceEventId: `host:run-ended:${run.id}`,
        })
        appendEventFact({
          session,
          harnessRunId: run.id,
          kind: 'session.cancelled',
          payload: { harnessRunId: run.id },
          sourceEventId: `host:session-ended:${run.id}`,
        })
      }
      publish('run.status', {
        harnessRunId: run.id,
        runtimeSessionId: run.runtimeSessionId,
        from: run.state,
        to: 'cancelled',
      })
    }
  }

  /**
   * Ends a session's structured harness (Claude stream-json or an ACP agent) when the session is
   * archived. Its runs end as cancelled first, so the close's exit does not call them
   * disconnected. Before this an archived session's harness process stayed alive, idle, until the
   * app quit: a whole agent runtime (often 150-400 MB) per closed session tab.
   */
  async function endSessionLanes(runtimeSessionId: string, detail: string): Promise<void> {
    removeSessionLaunchFiles(input.dataDir, runtimeSessionId)
    const live = lane
      .list({ runtimeSessionId })
      .filter((connection) => connection.state === 'ready' || connection.state === 'connecting')
    if (live.length === 0) return
    for (const run of runs.list()) {
      if (
        run.runtimeSessionId !== runtimeSessionId ||
        run.terminalId !== undefined ||
        !ACTIVE_RUN_STATES.has(run.state)
      )
        continue
      approvals.expireRun(run.id)
      try {
        runs.observe({ runId: run.id, to: 'cancelled', source: 'host', observedAt: iso(), detail })
      } catch {
        continue // one run that cannot be settled never stops the others
      }
      const session = input.resolveSession(run.runtimeSessionId)
      if (session) {
        appendEventFact({
          session,
          harnessRunId: run.id,
          kind: 'run.cancelled',
          payload: { harnessRunId: run.id, detail },
          sourceEventId: `host:run-ended:${run.id}`,
        })
        appendEventFact({
          session,
          harnessRunId: run.id,
          kind: 'session.cancelled',
          payload: { harnessRunId: run.id },
          sourceEventId: `host:session-ended:${run.id}`,
        })
      }
      publish('run.status', {
        harnessRunId: run.id,
        runtimeSessionId: run.runtimeSessionId,
        from: run.state,
        to: 'cancelled',
      })
    }
    await Promise.all(
      live.map((connection) =>
        lane
          .close({ acpConnectionId: connection.id, expectedGeneration: connection.generation })
          .then(
            (closed) =>
              publish('acpConnection.closed', {
                acpConnectionId: closed.id,
                runtimeSessionId: closed.runtimeSessionId,
              }),
            () => undefined // a connection that will not close is retired at the next start
          )
      )
    )
  }

  return {
    reconciled,
    endTerminalRuns,
    interruptTerminalAgent,
    endSessionLanes,
    commands: [
      ...Object.keys(providers),
      'dev.session.followUps',
      'dev.session.steer',
    ] as DevOperation[],
    checkpoints,
    installer,
    lane,
    events,
    preferences,
    history: runs,
    presentedRuns,
    turnStopped: (harnessRunId) => stoppedTurns.has(harnessRunId),
    firstPromptUnsent: (harnessRunId) => unsentFirstPrompts.has(harnessRunId),
    ...(limitRecoveryHost ? { limitRecovery: limitRecoveryHost } : {}),
    ingestSessionPublish,
    discoveredFamilies,
    renewInventory,
    signIn,
    signedIn,
    rescan: async (harnessId) => {
      if ((input.discoverySources?.length ?? 0) === 0) return
      const snapshot = await runRescan(harnessId ? probeOnly(harnessId) : undefined)
      publish('inventory.refreshed', { connections: snapshot.connections.length })
    },
  }
}

function sessionKindFor(state: HarnessRunState): RuntimeEvent['kind'] | undefined {
  switch (state) {
    case 'working':
      return 'session.ready'
    case 'completed':
      return 'session.completed'
    case 'failed':
      return 'session.failed'
    case 'cancelled':
      return 'session.cancelled'
    case 'disconnected':
      return 'session.disconnected'
    default:
      return undefined
  }
}

/** Scripted failure used when no ACP driver seam was provided. */
function fallbackAcpDriver(): AcpLaneDriver {
  return {
    driverId: 'acp-unavailable',
    driverVersion: '0',
    async spawn() {
      return {
        ok: false as const,
        code: 'capability_unavailable' as const,
        message: 'no ACP harness driver is installed on this host',
      }
    },
    async close() {
      return
    },
  }
}
