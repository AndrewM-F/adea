// ACP lane adapter (issue #32): the substrate that connects a supported
// local harness speaking ACP and maps that connection onto the canonical
// `RuntimeSession` identity.
//
// Boundaries this module enforces (spec "Harness registry and launch" and
// issue #32):
// - Adea product clients never speak ACP; only this host adapter does,
//   and only behind the M10 gate.
// - Connection setup negotiates protocol version, capabilities, session
//   operations, and limitations. A REQUIRED capability the harness does not
//   advertise makes the connection ineligible (typed `incompatible`); an
//   OPTIONAL capability's absence only degrades the record explicitly.
// - Native history/load/replay is a separately negotiated capability and is
//   never fabricated: absent negotiation reports `history: 'unavailable'`
//   and never implies session-history replay.
// - Native authentication, tools, and configuration stay with the external
//   harness; this adapter never mutates harness configuration.
// - Every connection is bound to one canonical RuntimeSession id and a
//   generation; close bumps the generation so stale bindings are inert.
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

import { nowIso, sameScope, type DevScope } from '../authority'
import type { RuntimeQuestionAnswer } from '../../../../../../packages/types/src/dev-runtime-interactions'
import type { AuthorityAudit } from '../audit'
import { createDurableJsonStore } from '../host-store'
import type {
  AcpConnection,
  AcpConnectionState,
  AcpHistoryCapability,
  DevErrorCode,
} from '../../../../../../packages/types/src/dev-runtime'
import type { HarnessMcpServer } from './mcp-servers'

/** The ACP protocol version this adapter negotiates. */
const ACP_PROTOCOL_VERSION = '1'
/**
 * Capabilities an ACP harness MUST advertise for the lane to serve #400 as
 * the structured-events authority. Anything else is optional and only
 * degrades explicitly.
 */
const ACP_REQUIRED_CAPABILITIES: readonly string[] = ['session']
/**
 * The harness takes image content with a prompt (ACP `promptCapabilities.image`). Without it a
 * message with images is refused before delivery, never sent with its images dropped.
 */
export const ACP_PROMPT_IMAGE = 'prompt.image'
/** Optional capability names the adapter understands but never requires. */
const ACP_OPTIONAL_CAPABILITIES: readonly string[] = [
  'history',
  'models',
  'tools',
  ACP_PROMPT_IMAGE,
]

/** One image handed with a prompt: inert raster bytes the harness declared it takes. */
type AcpPromptImage = Readonly<{
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp'
  contentBase64: string
}>

type AcpHandshake = Readonly<{
  protocolVersion: string
  capabilities: readonly string[]
  sessionOperations: readonly string[]
  history: AcpHistoryCapability
  processIdentity: string
  /** The harness's own id for the conversation this connection holds, when it has one. */
  conversationId?: string
}>

export type ResolvedHarnessInstallation = Readonly<{
  id: string
  executableIdentity: string
  executableLabel: string
  acpAvailability: 'available' | 'adapter_required' | 'unavailable'
  acpVersion?: string
  version?: string
  /** Harness family (`claude-code`, `codex`, `opencode`, `pi`) when known. */
  family?: string
  auth: 'ready' | 'required' | 'expired' | 'unknown'
  health: 'healthy' | 'degraded' | 'unhealthy' | 'unknown'
  capabilities: readonly string[]
}>

type AcpSpawnFailure = { ok: false; code: DevErrorCode; message: string }
type AcpSpawnSuccess = { ok: true; handshake: AcpHandshake }

/**
 * The lane's delivery verdict. `ok: true` carries the structured-transport
 * provenance (the driver's process identity and the delivered byte count);
 * `ok: false` is a TYPED refusal — the host records a degraded fact, never a
 * fabricated turn event and never a silent skip.
 */
export type AcpPromptDeliveryResult =
  | Readonly<{ ok: true; bytes: number; processIdentity: string }>
  | Readonly<{ ok: false; code: DevErrorCode; message: string }>

/**
 * The driver seam: one ACP-compatible harness connection. The production
 * driver spawns the harness executable (fixed argv) and performs the
 * initialize handshake; tests inject scripted drivers. The driver receives
 * only host-resolved installation facts — never renderer-supplied argv.
 *
 * `deliverPrompt` is the structured-transport prompt seam (#400). It is
 * optional: a driver that does not implement it makes every handoff refuse
 * typed (`capability_unavailable`) instead of pretending the prompt shipped.
 */
/** How long closing a connection waits for the harness process to exit. */
const HARNESS_STOP_TIMEOUT_MS = 5_000

/**
 * Waits for a stopped harness process to exit, so a close that resolves means the harness really
 * stopped. Rejects when it is still running after `timeoutMs`; the caller then records the stop as
 * requested, never as confirmed.
 */
export async function awaitHarnessExit(
  exited: Promise<unknown>,
  timeoutMs = HARNESS_STOP_TIMEOUT_MS
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const stopped = await Promise.race([
    exited.then(() => true),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs)
    }),
  ]).finally(() => clearTimeout(timer))
  if (!stopped) throw new Error('the harness did not stop')
}

/** The parts of a spawned harness process the end watch reads. */
type HarnessChild = Readonly<{
  exited: Promise<unknown>
  exitCode: number | null
  signalCode?: string | number | null
  kill(signal?: number | NodeJS.Signals): void
}>

/** How long a harness whose output closed gets to exit on its own before it is stopped. */
const OUTPUT_CLOSED_GRACE_MS = 250
/** How long a stopped harness whose output closed gets before it is killed outright. */
const OUTPUT_CLOSED_KILL_MS = 2_000

/** What was seen of a harness process that ended on its own, in the words a run's detail uses. */
function harnessEndedDetail(
  child: Readonly<{ exitCode: number | null; signalCode?: string | number | null }>
): string {
  if (child.signalCode !== undefined && child.signalCode !== null)
    return `the harness process ended (signal ${child.signalCode})`
  if (child.exitCode !== null) return `the harness process ended (exit ${child.exitCode})`
  return 'the harness process ended (its output closed)'
}

/**
 * Watches a spawned harness for an end nobody asked for: the process exiting, or its stdout
 * closing (then it is stopped after a short grace). `onEnded` runs first and at once, so a turn
 * still waiting is answered; `report` runs once, a tick later, after that answer was handed on.
 */
export function watchHarnessEnd(
  input: Readonly<{
    child: HarnessChild
    outputClosed: Promise<unknown>
    closing: () => boolean
    onEnded: () => void
    report?: (detail: string) => void
  }>
): void {
  let reported = false
  const report = () => {
    if (reported || input.closing()) return
    reported = true
    const detail = harnessEndedDetail(input.child)
    setTimeout(() => input.report?.(detail), 0)
  }
  void input.child.exited.then(() => {
    input.onEnded()
    report()
  })
  void input.outputClosed.then(async () => {
    if (input.closing()) return
    input.onEnded()
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      input.child.exited,
      new Promise((resolve) => {
        timer = setTimeout(resolve, OUTPUT_CLOSED_GRACE_MS)
      }),
    ]).finally(() => clearTimeout(timer))
    const running = () => input.child.exitCode === null && (input.child.signalCode ?? null) === null
    if (running()) {
      try {
        input.child.kill()
      } catch {
        // Already gone.
      }
      // Nothing reads it any more: one that will not stop is not left running.
      setTimeout(() => {
        if (!running()) return
        try {
          input.child.kill('SIGKILL')
        } catch {
          // Already gone.
        }
      }, OUTPUT_CLOSED_KILL_MS).unref?.()
    }
    report()
  })
}

export type AcpLaneDriver = Readonly<{
  driverId: string
  driverVersion: string
  spawn(input: {
    connectionId: string
    runtimeSessionId: string
    installation: ResolvedHarnessInstallation
    /** The session's worktree: where the harness runs. */
    cwd?: string
    /** The model and reasoning level to start the harness with, when the launch named them. */
    modelId?: string
    effort?: string
    /**
     * The person opted this workspace in to their own native harness settings (Claude Code: their
     * hooks, MCP servers and permission rules, and the project's only where Claude trusts the
     * folder; OpenCode: its plugins and MCP servers). Off unless set: Claude Code and OpenCode then
     * load none (native-config-isolation.ts). Pi through `pi-acp` loads its own MCP config either
     * way, since ADEA's `mcpServers: []` does not reach it (adea-ai/adea#293).
     */
    nativeSettings?: boolean
    /**
     * Settings › Harnesses › Skip permission prompts is on: the harness runs every tool without
     * asking (Claude Code in `bypassPermissions` mode; an ACP harness's requests are allowed once
     * each as they come, never turned into a lasting rule).
     */
    skipPermissions?: boolean
    /**
     * The Design app's MCP servers (Streamable HTTP), sent in `session/new` when the harness takes
     * HTTP servers, and as `--mcp-config` to Claude Code. Absent: Adea passes none.
     */
    mcpServers?: readonly HarnessMcpServer[]
    /** Reopen this earlier conversation (the harness's own id) instead of starting a new one. */
    resumeConversationId?: string
    /**
     * Called at most once, after a successful spawn, when the harness process exits or its stdio
     * closes without the host closing it (it crashed or was killed). `detail` says what was seen,
     * starting with "the harness process ended". A close the host asked for never calls it.
     */
    onExit?: (detail: string) => void
  }): Promise<AcpSpawnSuccess | AcpSpawnFailure>
  /** Resolves once the harness process has exited; rejects when it did not stop in time. */
  close(input: { connectionId: string; processIdentity: string }): Promise<void>
  deliverPrompt?(input: {
    connectionId: string
    processIdentity: string
    harnessRunId: string
    prompt: string
    /** Sent only to a connection that negotiated `prompt.image`. */
    images?: readonly AcpPromptImage[]
    signal?: AbortSignal
  }): Promise<AcpPromptDeliveryResult>
  /**
   * Structured-update seam: the `session/update` notifications this harness connection sends,
   * handed on unparsed for the host's event producer to validate. Optional; a driver without it
   * produces no tool, usage or other structured events, and none are inferred in its place.
   */
  subscribeUpdates?(input: {
    connectionId: string
    processIdentity: string
    harnessRunId: string
    onUpdate: (update: unknown) => void
  }): Readonly<{ close(): void }>
  /**
   * Answers a permission request the driver is holding open (handed on as a `permission_request`
   * update). The host passes a decision, never an option id: the driver picks the harness's own
   * one-time option. `ok: false` when nothing by that id is held (already answered, or the
   * process ended). Optional; a driver without it holds nothing.
   */
  answerPermission?(input: {
    connectionId: string
    requestId: string
    decision: AcpPermissionDecision
  }): AcpPermissionAnswer
  /**
   * Answers a question the driver is holding open (handed on as a `question_request` update), in
   * the ids that update gave its questions and options. Without `answers` the harness is told that
   * nobody answered. Optional; a driver without it asks nothing.
   */
  answerQuestion?(input: {
    connectionId: string
    requestId: string
    answers?: readonly RuntimeQuestionAnswer[]
  }): Readonly<{ ok: boolean }>
}>

/** What a held permission request is answered with. The host decides; the driver maps. */
export type AcpPermissionDecision = 'allow' | 'reject'

/** The driver's answer: the ACP outcome it wrote, or that nothing by that id was held. */
export type AcpPermissionAnswer =
  | Readonly<{ ok: true; outcome: 'allow_once' | 'reject_once' | 'cancelled' }>
  | Readonly<{ ok: false }>

type StoredAcpConnection = Readonly<{
  id: string
  scope: DevScope
  runtimeSessionId: string
  harnessInstallationId: string
  driverId: string
  driverVersion: string
  negotiatedProtocolVersion: string
  requiredCapabilities: readonly string[]
  negotiatedCapabilities: readonly string[]
  missingRequiredCapabilities: readonly string[]
  sessionOperations: readonly string[]
  limitations: readonly string[]
  history: AcpHistoryCapability
  state: AcpConnectionState
  closeReason?: string
  processIdentity?: string
  /** The harness's own conversation id (handshake); host-side only, never on the wire. */
  conversationId?: string
  observedAt: string
  generation: number
}>

export type AcpLaneInput = {
  assertSessionInputAvailable?: (runtimeSessionId: string) => void
  /**
   * A ready connection's harness process ended on its own: the lane has already recorded the
   * connection `closed` (with the reason) and refuses it every prompt; the host ends the run.
   */
  onConnectionEnded?: (connection: AcpConnection) => void
  scope: DevScope
  dataDir: string
  driver: AcpLaneDriver
  audit?: AuthorityAudit
  now?: () => number
  /** Overrides the required-capability policy (tests only). */
  requiredCapabilities?: readonly string[]
}

type AcpLaneConnectInput = {
  runtimeSessionId: string
  installation: ResolvedHarnessInstallation
  /** Requested protocol version; defaults to the adapter's own. */
  protocolVersion?: string
  /** The session's worktree, handed to the driver as the harness's working directory. */
  cwd?: string
  /** The model and reasoning level this launch asked for, already checked against the family. */
  modelId?: string
  effort?: string
  /**
   * The person opted this workspace in to their own native harness settings (Claude Code: their
   * hooks, MCP servers and permission rules). Off unless set: Claude Code then loads none. See the
   * driver's `spawn` for what other harnesses load (adea-ai/adea#293).
   */
  nativeSettings?: boolean
  /** Settings › Harnesses › Skip permission prompts is on (see the driver's `spawn`). */
  skipPermissions?: boolean
  /** The Design app's MCP servers for this launch (see the driver's `spawn`). */
  mcpServers?: readonly HarnessMcpServer[]
  /** Reopen this earlier conversation (the harness's own id) instead of starting a new one. */
  resumeConversationId?: string
}

export type AcpLane = Readonly<{
  list(filter?: { runtimeSessionId?: string; state?: AcpConnectionState }): readonly AcpConnection[]
  readyFor(runtimeSessionId: string): AcpConnection | undefined
  connect(input: AcpLaneConnectInput): Promise<AcpConnection>
  /** The harness's own id for the conversation a connection holds, when its handshake named one. */
  conversationIdFor(acpConnectionId: string): string | undefined
  close(input: { acpConnectionId: string; expectedGeneration: number }): Promise<AcpConnection>
  /**
   * Closes every connection the store still holds as live from an earlier app process: this
   * process never spawned them, so their harness is not running here (it ended with the app, or
   * nothing is left to observe it). Returns what it closed. Called once, at start.
   */
  retireStale(): readonly AcpConnection[]
  /**
   * #400: the typed prompt-delivery handoff. The host hands the prompt to
   * the lane adapter, which delivers through its structured transport or
   * refuses with the contract code. Generation-fenced like every lane
   * mutation; never touches the PTY input stream and never fabricates a
   * harness turn event — the harness's own tier owns those.
   */
  deliverPrompt(input: {
    acpConnectionId: string
    expectedGeneration: number
    runtimeSessionId: string
    harnessRunId: string
    prompt: string
    /** Sent only to a connection that negotiated `prompt.image`. */
    images?: readonly AcpPromptImage[]
    signal?: AbortSignal
  }): Promise<AcpPromptDeliveryResult>
  /**
   * Hands a ready connection's structured updates to `onUpdate` until the connection closes or the
   * handle is closed. Refused with `capability_unavailable` when the driver has no update seam.
   */
  subscribeUpdates(input: {
    acpConnectionId: string
    expectedGeneration: number
    runtimeSessionId: string
    harnessRunId: string
    onUpdate: (update: unknown) => void
  }): Readonly<{ ok: true; close(): void }> | Readonly<{ ok: false; code: DevErrorCode }>
  /**
   * Answers a permission request the connection's driver holds, generation-fenced like every lane
   * mutation. Refused with a code when the connection is not this session's live one at that
   * generation, the driver has no permission seam, or nothing by that id is held.
   */
  answerPermission(input: {
    acpConnectionId: string
    expectedGeneration: number
    runtimeSessionId: string
    requestId: string
    decision: AcpPermissionDecision
  }): AcpPermissionAnswer | Readonly<{ ok: false; code: DevErrorCode }>
  /** Answers a held question on the same terms; without `answers`, nobody answered it. */
  answerQuestion(input: {
    acpConnectionId: string
    expectedGeneration: number
    runtimeSessionId: string
    requestId: string
    answers?: readonly RuntimeQuestionAnswer[]
  }): Readonly<{ ok: true }> | Readonly<{ ok: false; code: DevErrorCode }>
}>

function projectConnection(record: StoredAcpConnection): AcpConnection {
  return {
    id: record.id,
    scope: record.scope,
    runtimeSessionId: record.runtimeSessionId,
    harnessInstallationId: record.harnessInstallationId,
    driverId: record.driverId,
    driverVersion: record.driverVersion,
    negotiatedProtocolVersion: record.negotiatedProtocolVersion,
    requiredCapabilities: record.requiredCapabilities,
    negotiatedCapabilities: record.negotiatedCapabilities,
    missingRequiredCapabilities: record.missingRequiredCapabilities,
    sessionOperations: record.sessionOperations,
    limitations: record.limitations,
    history: record.history,
    state: record.state,
    ...(record.closeReason !== undefined ? { closeReason: record.closeReason } : {}),
    observedAt: record.observedAt,
    generation: record.generation,
  }
}

function isLive(record: StoredAcpConnection): boolean {
  return record.state === 'connecting' || record.state === 'ready'
}

/** The close reason of a connection whose harness process ended without being closed. */
export const ACP_HARNESS_ENDED = 'the harness process ended'
/** The close reason of a live connection a restarted app found in its store. */
export const ACP_HARNESS_NOT_RUNNING_AT_START =
  'the harness process was not running when the app started (exit not observed)'

export function createAcpLane(input: AcpLaneInput): AcpLane {
  const now = input.now ?? Date.now
  const required = input.requiredCapabilities ?? ACP_REQUIRED_CAPABILITIES
  const store = createDurableJsonStore<StoredAcpConnection>({
    file: join(input.dataDir, 'dev-runtime', 'harness', 'acp-connections.json'),
    schemaVersion: 1,
    label: 'ACP lane connections',
    onNewer: 'empty',
  })
  const limit = 500
  /** Connections whose harness ended before the lane recorded them ready. */
  const endedBeforeReady = new Set<string>()
  /** Connections this process spawned; the store's other live records are from an earlier one. */
  const spawnedHere = new Set<string>()

  function load(): StoredAcpConnection[] {
    const records = store.load().records
    return records.filter((record) => sameScope(record.scope, input.scope))
  }

  function upsert(record: StoredAcpConnection): void {
    // The file holds every workspace's connections: the others' stay as they are.
    const others = store.load().records.filter((entry) => entry.id !== record.id)
    const mine = (entry: StoredAcpConnection) => sameScope(entry.scope, input.scope)
    // Oldest first: past the limit the ended ones go, a live one never does.
    let surplus = others.filter(mine).length + 1 - limit
    store.save([
      ...others.filter((entry) => !mine(entry) || isLive(entry) || surplus-- <= 0),
      record,
    ])
  }

  async function connect(connectInput: AcpLaneConnectInput): Promise<AcpConnection> {
    const installation = connectInput.installation
    if (installation.acpAvailability === 'unavailable') {
      throw {
        code: 'unsupported_capability',
        retryable: false,
        message: 'this installation does not advertise an ACP-compatible connection',
      }
    }
    const connectionId = randomUUID()
    const observedAt = nowIso(() => new Date(now()))
    spawnedHere.add(connectionId)
    const spawned = await input.driver.spawn({
      connectionId,
      runtimeSessionId: connectInput.runtimeSessionId,
      installation,
      ...(connectInput.cwd ? { cwd: connectInput.cwd } : {}),
      ...(connectInput.modelId !== undefined ? { modelId: connectInput.modelId } : {}),
      ...(connectInput.effort !== undefined ? { effort: connectInput.effort } : {}),
      ...(connectInput.nativeSettings === true ? { nativeSettings: true } : {}),
      ...(connectInput.skipPermissions === true ? { skipPermissions: true } : {}),
      ...(connectInput.mcpServers?.length ? { mcpServers: connectInput.mcpServers } : {}),
      ...(connectInput.resumeConversationId !== undefined
        ? { resumeConversationId: connectInput.resumeConversationId }
        : {}),
      onExit: (detail) => harnessEnded(connectionId, detail),
    })
    if (!spawned.ok) {
      const failed: StoredAcpConnection = {
        id: connectionId,
        scope: input.scope,
        runtimeSessionId: connectInput.runtimeSessionId,
        harnessInstallationId: installation.id,
        driverId: input.driver.driverId,
        driverVersion: input.driver.driverVersion,
        negotiatedProtocolVersion: connectInput.protocolVersion ?? ACP_PROTOCOL_VERSION,
        requiredCapabilities: [...required],
        negotiatedCapabilities: [],
        missingRequiredCapabilities: [...required],
        sessionOperations: [],
        limitations: ['connection_failed'],
        history: 'unavailable',
        state: 'failed',
        closeReason: spawned.message.slice(0, 512),
        observedAt,
        generation: 1,
      }
      upsert(failed)
      input.audit?.append({
        action: 'harness.acp.connect_failed',
        subjectId: connectionId,
        outcome: 'failed',
        detail: { code: spawned.code },
      })
      throw { code: spawned.code, retryable: true, message: spawned.message }
    }
    const handshake = spawned.handshake
    const missing = [...required].filter(
      (capability) => !handshake.capabilities.includes(capability)
    )
    if (missing.length > 0) {
      // A required unsupported capability makes the connection ineligible:
      // record the evidence truthfully, then refuse with the contract code.
      const ineligible: StoredAcpConnection = {
        id: connectionId,
        scope: input.scope,
        runtimeSessionId: connectInput.runtimeSessionId,
        harnessInstallationId: installation.id,
        driverId: input.driver.driverId,
        driverVersion: input.driver.driverVersion,
        negotiatedProtocolVersion: handshake.protocolVersion,
        requiredCapabilities: [...required],
        negotiatedCapabilities: [...handshake.capabilities],
        missingRequiredCapabilities: missing,
        sessionOperations: [...handshake.sessionOperations],
        limitations: ['required_capabilities_unsupported'],
        history: handshake.history,
        state: 'failed',
        closeReason: 'required capabilities were not negotiated',
        processIdentity: handshake.processIdentity,
        observedAt,
        generation: 1,
      }
      upsert(ineligible)
      input.audit?.append({
        action: 'harness.acp.connect_ineligible',
        subjectId: connectionId,
        outcome: 'denied',
        detail: { missing: String(missing.length) },
      })
      throw {
        code: 'incompatible',
        retryable: false,
        message: `the harness did not negotiate required ACP capabilities: ${missing.join(', ')}`,
      }
    }
    if (
      connectInput.protocolVersion !== undefined &&
      !handshake.protocolVersion.startsWith(connectInput.protocolVersion)
    ) {
      throw {
        code: 'unsupported_version',
        retryable: false,
        message: `the harness negotiated protocol ${handshake.protocolVersion}, not the requested ${connectInput.protocolVersion}`,
      }
    }
    const limitations = [...handshake.capabilities]
      .filter((capability) => !ACP_OPTIONAL_CAPABILITIES.includes(capability))
      .map((capability) => `unmodeled_capability:${capability}`)
    const ready: StoredAcpConnection = {
      id: connectionId,
      scope: input.scope,
      runtimeSessionId: connectInput.runtimeSessionId,
      harnessInstallationId: installation.id,
      driverId: input.driver.driverId,
      driverVersion: input.driver.driverVersion,
      negotiatedProtocolVersion: handshake.protocolVersion,
      requiredCapabilities: [...required],
      negotiatedCapabilities: [...handshake.capabilities],
      missingRequiredCapabilities: [],
      sessionOperations: [...handshake.sessionOperations],
      limitations,
      history: handshake.history,
      state: 'ready',
      processIdentity: handshake.processIdentity,
      ...(handshake.conversationId !== undefined
        ? { conversationId: handshake.conversationId }
        : {}),
      observedAt,
      generation: 1,
    }
    upsert(ready)
    input.audit?.append({
      action: 'harness.acp.connected',
      subjectId: connectionId,
      outcome: 'granted',
      detail: { runtimeSessionId: connectInput.runtimeSessionId },
    })
    // The harness may already have gone in the moment between its handshake and this record.
    const endedEarly = endedBeforeReady.has(connectionId)
    endedBeforeReady.delete(connectionId)
    if (endedEarly) {
      const closed = closeEnded(ready, ACP_HARNESS_ENDED)
      throw {
        code: 'spawn_failed',
        retryable: true,
        message: closed.closeReason ?? ACP_HARNESS_ENDED,
      }
    }
    return projectConnection(ready)
  }

  /** Records a live connection whose harness is gone as `closed`, ending its update subscriptions. */
  function closeEnded(record: StoredAcpConnection, reason: string): StoredAcpConnection {
    for (const subscription of updateSubscriptions.get(record.id) ?? []) subscription.close()
    const closed: StoredAcpConnection = {
      ...record,
      state: 'closed',
      closeReason: reason.slice(0, 512),
      generation: record.generation + 1,
      observedAt: nowIso(() => new Date(now())),
    }
    upsert(closed)
    input.audit?.append({
      action: 'harness.acp.ended',
      subjectId: record.id,
      outcome: 'failed',
      detail: { runtimeSessionId: record.runtimeSessionId },
    })
    return closed
  }

  /**
   * The driver saw the harness process end (or its stdio close) without a close being asked for.
   * The connection stops being ready at once, so no prompt is handed to it again, and the host is
   * told so it can end the run.
   */
  function harnessEnded(connectionId: string, detail: string): void {
    const record = load().find((entry) => entry.id === connectionId)
    if (!record) {
      // Still starting: connect records it, then sees this and refuses the start.
      endedBeforeReady.add(connectionId)
      return
    }
    if (!isLive(record)) return
    const closed = closeEnded(record, detail)
    try {
      input.onConnectionEnded?.(projectConnection(closed))
    } catch {
      // The connection is closed either way; the host's own record is its concern.
    }
  }

  function retireStale(): AcpConnection[] {
    const retired: AcpConnection[] = []
    for (const record of load()) {
      if (!isLive(record) || spawnedHere.has(record.id)) continue
      retired.push(projectConnection(closeEnded(record, ACP_HARNESS_NOT_RUNNING_AT_START)))
    }
    return retired
  }

  /** Live structured-update subscriptions by connection; all end when it closes. */
  const updateSubscriptions = new Map<string, Set<{ close(): void }>>()

  async function close(closeInput: {
    acpConnectionId: string
    expectedGeneration: number
  }): Promise<AcpConnection> {
    const record = load().find((entry) => entry.id === closeInput.acpConnectionId)
    if (!record) {
      throw {
        code: 'not_found',
        retryable: false,
        message: 'ACP connection is not registered on this runtime node',
      }
    }
    if (record.generation !== closeInput.expectedGeneration) {
      throw {
        code: 'stale_generation',
        retryable: false,
        message: 'ACP connection generation conflict',
      }
    }
    if (!isLive(record)) {
      throw {
        code: 'invalid_state',
        retryable: false,
        message: `ACP connection is already ${record.state}`,
      }
    }
    for (const subscription of updateSubscriptions.get(record.id) ?? []) subscription.close()
    await input.driver.close({
      connectionId: record.id,
      processIdentity: record.processIdentity ?? record.id,
    })
    const closed: StoredAcpConnection = {
      ...record,
      state: 'closed',
      closeReason: 'closed by owner',
      generation: record.generation + 1,
      observedAt: nowIso(() => new Date(now())),
    }
    upsert(closed)
    input.audit?.append({
      action: 'harness.acp.closed',
      subjectId: record.id,
      outcome: 'granted',
    })
    return projectConnection(closed)
  }

  function list(filter?: {
    runtimeSessionId?: string
    state?: AcpConnectionState
  }): AcpConnection[] {
    return load()
      .filter((record) =>
        filter?.runtimeSessionId ? record.runtimeSessionId === filter.runtimeSessionId : true
      )
      .filter((record) => (filter?.state ? record.state === filter.state : true))
      .toSorted((left, right) => left.observedAt.localeCompare(right.observedAt))
      .slice(0, limit)
      .map(projectConnection)
  }

  function readyFor(runtimeSessionId: string): AcpConnection | undefined {
    const found = load()
      .filter((record) => record.runtimeSessionId === runtimeSessionId && record.state === 'ready')
      .toSorted((left, right) => right.observedAt.localeCompare(left.observedAt))[0]
    return found ? projectConnection(found) : undefined
  }

  async function deliverPrompt(deliverInput: {
    acpConnectionId: string
    expectedGeneration: number
    runtimeSessionId: string
    harnessRunId: string
    prompt: string
    /** Sent only to a connection that negotiated `prompt.image`. */
    images?: readonly AcpPromptImage[]
    signal?: AbortSignal
  }): Promise<AcpPromptDeliveryResult> {
    const record = load().find((entry) => entry.id === deliverInput.acpConnectionId)
    if (!record) {
      return {
        ok: false,
        code: 'not_found',
        message: 'ACP connection is not registered on this runtime node',
      }
    }
    if (record.runtimeSessionId !== deliverInput.runtimeSessionId) {
      return {
        ok: false,
        code: 'identity_mismatch',
        message: 'ACP connection belongs to another runtime session',
      }
    }
    if (record.state !== 'ready') {
      return {
        ok: false,
        code: 'invalid_state',
        message: `ACP connection is ${record.state}${
          record.closeReason ? ` (${record.closeReason})` : ''
        }; only a ready lane delivers prompts`,
      }
    }
    if (record.generation !== deliverInput.expectedGeneration) {
      return {
        ok: false,
        code: 'stale_generation',
        message: 'ACP connection generation conflict',
      }
    }
    if (!input.driver.deliverPrompt) {
      return {
        ok: false,
        code: 'capability_unavailable',
        message: `ACP driver ${input.driver.driverId} does not implement structured prompt delivery`,
      }
    }
    const images = deliverInput.images ?? []
    if (images.length > 0 && !record.negotiatedCapabilities.includes(ACP_PROMPT_IMAGE)) {
      return {
        ok: false,
        code: 'capability_unavailable',
        message: 'this harness did not declare that it takes images with a prompt',
      }
    }
    try {
      if (deliverInput.signal?.aborted)
        return {
          ok: false,
          code: 'delivery_ambiguous',
          message: 'prompt delivery was cancelled before handoff',
        }
      input.assertSessionInputAvailable?.(deliverInput.runtimeSessionId)
      const result = await input.driver.deliverPrompt({
        connectionId: record.id,
        processIdentity: record.processIdentity ?? record.id,
        harnessRunId: deliverInput.harnessRunId,
        prompt: deliverInput.prompt,
        ...(images.length > 0
          ? {
              images: images.map((image) => ({
                mediaType: image.mediaType,
                contentBase64: image.contentBase64,
              })),
            }
          : {}),
        ...(deliverInput.signal ? { signal: deliverInput.signal } : {}),
      })
      input.audit?.append(
        result.ok
          ? {
              action: 'harness.acp.prompt_delivered',
              subjectId: record.id,
              outcome: 'granted',
              detail: { harnessRunId: deliverInput.harnessRunId, bytes: String(result.bytes) },
            }
          : {
              action: 'harness.acp.prompt_refused',
              subjectId: record.id,
              outcome: 'denied',
              detail: { harnessRunId: deliverInput.harnessRunId, code: result.code },
            }
      )
      return result
    } catch (error) {
      return {
        ok: false,
        code: 'unavailable',
        message: error instanceof Error ? error.message : 'ACP prompt delivery failed',
      }
    }
  }

  /**
   * Hands a ready connection's structured updates to `onUpdate` until the connection closes or the
   * returned handle is closed. Refused, with nothing subscribed, when the driver has no update seam.
   */
  function subscribeUpdates(subscribeInput: {
    acpConnectionId: string
    expectedGeneration: number
    runtimeSessionId: string
    harnessRunId: string
    onUpdate: (update: unknown) => void
  }): Readonly<{ ok: true; close(): void }> | Readonly<{ ok: false; code: DevErrorCode }> {
    const record = load().find((entry) => entry.id === subscribeInput.acpConnectionId)
    if (!record) return { ok: false, code: 'not_found' }
    if (record.runtimeSessionId !== subscribeInput.runtimeSessionId)
      return { ok: false, code: 'identity_mismatch' }
    if (record.state !== 'ready') return { ok: false, code: 'invalid_state' }
    if (record.generation !== subscribeInput.expectedGeneration)
      return { ok: false, code: 'stale_generation' }
    if (!input.driver.subscribeUpdates) return { ok: false, code: 'capability_unavailable' }
    try {
      const handle = input.driver.subscribeUpdates({
        connectionId: record.id,
        processIdentity: record.processIdentity ?? record.id,
        harnessRunId: subscribeInput.harnessRunId,
        onUpdate: subscribeInput.onUpdate,
      })
      let open = true
      const entry = {
        close() {
          if (!open) return
          open = false
          updateSubscriptions.get(record.id)?.delete(entry)
          handle.close()
        },
      }
      const set = updateSubscriptions.get(record.id) ?? new Set<{ close(): void }>()
      set.add(entry)
      updateSubscriptions.set(record.id, set)
      return { ok: true, close: entry.close }
    } catch {
      return { ok: false, code: 'unavailable' }
    }
  }

  /** Why a held request of this connection cannot be answered, or nothing when it can. */
  function answerRefusal(answerInput: {
    acpConnectionId: string
    expectedGeneration: number
    runtimeSessionId: string
  }): Readonly<{ ok: false; code: DevErrorCode }> | undefined {
    const record = load().find((entry) => entry.id === answerInput.acpConnectionId)
    if (!record) return { ok: false, code: 'not_found' }
    if (record.runtimeSessionId !== answerInput.runtimeSessionId)
      return { ok: false, code: 'identity_mismatch' }
    if (record.state !== 'ready') return { ok: false, code: 'invalid_state' }
    if (record.generation !== answerInput.expectedGeneration)
      return { ok: false, code: 'stale_generation' }
    return undefined
  }

  function answerQuestion(
    answerInput: Parameters<AcpLane['answerQuestion']>[0]
  ): ReturnType<AcpLane['answerQuestion']> {
    const refusal = answerRefusal(answerInput)
    if (refusal) return refusal
    if (!input.driver.answerQuestion) return { ok: false, code: 'capability_unavailable' }
    try {
      const told = input.driver.answerQuestion({
        connectionId: answerInput.acpConnectionId,
        requestId: answerInput.requestId,
        ...(answerInput.answers ? { answers: answerInput.answers } : {}),
      })
      if (!told.ok) return { ok: false, code: 'already_completed' }
    } catch {
      return { ok: false, code: 'unavailable' }
    }
    try {
      // Neither the question nor its answer belongs in the audit.
      const outcome = answerInput.answers ? 'answered' : 'unanswered'
      input.audit?.append({
        action: 'harness.acp.question_answered',
        subjectId: answerInput.acpConnectionId,
        outcome: outcome === 'answered' ? 'granted' : 'denied',
        detail: { requestId: answerInput.requestId, outcome },
      })
    } catch {
      // The answer is already written; an audit that cannot append does not undo it.
    }
    return { ok: true }
  }

  function answerPermission(answerInput: {
    acpConnectionId: string
    expectedGeneration: number
    runtimeSessionId: string
    requestId: string
    decision: AcpPermissionDecision
  }): AcpPermissionAnswer | Readonly<{ ok: false; code: DevErrorCode }> {
    const refusal = answerRefusal(answerInput)
    if (refusal) return refusal
    if (!input.driver.answerPermission) return { ok: false, code: 'capability_unavailable' }
    let answer: AcpPermissionAnswer
    try {
      answer = input.driver.answerPermission({
        connectionId: answerInput.acpConnectionId,
        requestId: answerInput.requestId,
        decision: answerInput.decision,
      })
    } catch {
      return { ok: false, code: 'unavailable' }
    }
    if (!answer.ok) return { ok: false, code: 'already_completed' }
    try {
      input.audit?.append({
        action: 'harness.acp.permission_answered',
        subjectId: answerInput.acpConnectionId,
        outcome: answer.outcome === 'allow_once' ? 'granted' : 'denied',
        detail: { requestId: answerInput.requestId, outcome: answer.outcome },
      })
    } catch {
      // The answer is already written; an audit that cannot append does not undo it.
    }
    return answer
  }

  return Object.freeze({
    list,
    readyFor,
    connect,
    conversationIdFor: (acpConnectionId: string) =>
      load().find((record) => record.id === acpConnectionId)?.conversationId,
    close,
    retireStale,
    deliverPrompt,
    subscribeUpdates,
    answerPermission,
    answerQuestion,
  })
}
