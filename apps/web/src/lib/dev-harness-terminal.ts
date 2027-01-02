// A new Dev session (and ⌘⌥T) opens a terminal that is already running the person's default CLI
// harness: the top one in Settings › Providers. The model last chosen in the launch panel rides
// along only when it was chosen for that same harness; a pick of another harness in a chat never
// changes which harness the shortcut opens. The runtime spawns the harness into a fresh terminal
// of the session and binds the run to it, so Dev view only has to show that terminal.
import { buildDevCommand } from '@adea-ai/dev-view/browser'
import type { DevHarnessTerminalLaunch, DevSessionChatTarget } from '@adea-ai/dev-view'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { DevReply, Scope } from '@adea-ai/types/dev-runtime'
import { launchSelectionMemory } from '@adea-ai/workspace-ui/launch-selection-memory'

import {
  readLaunchFacts,
  readUnstartableHarness,
  rememberedLaunchFacts,
  type LaunchFacts,
  type LaunchSelection,
} from './dev-launch-decision'
import { resolveTerminalLaunchChoice } from './dev-harness-terminal-choice'

// Workspace navigation names the result type from here: a type import of the Dev View barrel there
// would break its lazy-boundary check.
export type { DevHarnessTerminalLaunch }

type Input = Readonly<{
  client: Pick<AgentHqApiClient, 'getWorkspace'>
  runtime: DevRuntimeService
  workspaceId: string
  target: DevSessionChatTarget
  /** The remembered pick; defaults to the shared launch-selection memory. */
  selection?: LaunchSelection
  /**
   * The caller's deadline. Aborted before the launch is dispatched, nothing is dispatched and the
   * answer is a refusal; after dispatch it is ignored, so the real answer is always reported.
   */
  signal?: AbortSignal
  /**
   * The harness family to start (the launch menu's pick for a new pane) instead of the person's
   * default. The remembered model rides along only when it was chosen for that same harness.
   */
  harness?: string
  /**
   * Start it next to the session's running agent, in its own terminal and conversation, rather
   * than being answered with the running one (`dev.session.launchHarness` `alongside`).
   */
  alongside?: true
}>

const TOO_LONG: DevHarnessTerminalLaunch = { ok: false, message: 'it took too long' }
const aborted = Symbol('aborted')

/** The read's value, or `aborted` as soon as the signal fires: a slow read does not hold the caller. */
function beforeAbort<T>(
  read: Promise<T>,
  signal: AbortSignal | undefined
): Promise<T | typeof aborted> {
  if (!signal) return read
  if (signal.aborted) return Promise.resolve(aborted)
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(aborted)
    signal.addEventListener('abort', onAbort, { once: true })
    read.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

function refusal(reply: DevReply, fallback: string): string {
  return !reply.ok && reply.error.message ? reply.error.message : fallback
}

/** The session's folder itself was refused (replaced, access removed, or missing on disk): no
 *  terminal may open in it, so a shell is not offered in the harness's place. */
function folderRefusal(reply: DevReply): boolean {
  if (reply.ok) return false
  if (reply.error.code === 'unauthorized_root') return true
  return (
    reply.error.code === 'not_found' && reply.error.message.startsWith('Project folder is missing')
  )
}

type PrepareInput = Readonly<{
  client: Pick<AgentHqApiClient, 'getWorkspace'>
  runtime: DevRuntimeService
  workspaceId: string
  scope: Scope
}>

const factReadKey = (scope: Scope, workspaceId: string) =>
  `${scope.accountId}\u0000${scope.workspaceId}\u0000${scope.runtimeNodeId}\u0000${workspaceId}`

/** The facts read in flight per machine and workspace, so overlapping prepares read once. */
const factReads = new Map<string, Promise<unknown>>()
/** The facts read in flight per machine and workspace, so overlapping cold launches read once. */
const launchReads = new Map<string, Promise<LaunchFacts>>()

const HARNESS_DEFAULT = { kind: 'harness_default' } as const
const readDefaultModel = () => Promise.resolve(HARNESS_DEFAULT)

const readFacts = (input: PrepareInput) =>
  readLaunchFacts({
    client: input.client,
    runtime: input.runtime,
    scope: input.scope,
    workspaceId: input.workspaceId,
    readDefaultModel,
  })

function launchFactRead(input: PrepareInput, key: string): Promise<LaunchFacts> {
  const inFlight = launchReads.get(key)
  if (inFlight) return inFlight
  const read = readFacts(input)
  const settled = () => {
    if (launchReads.get(key) === read) launchReads.delete(key)
  }
  read.then(settled, settled)
  launchReads.set(key, read)
  return read
}

function prepareFacts(input: PrepareInput, key: string): Promise<unknown> {
  const inFlight = factReads.get(key)
  if (inFlight) return inFlight
  const read = readFacts(input)
    .catch(() => undefined)
    .finally(() => factReads.delete(key))
  factReads.set(key, read)
  return read
}

/**
 * Reads what a launch needs (the installed harnesses, the workspace's agent) ahead of it, so a
 * new session's harness starts on the runtime call alone. The default harness itself is chosen at
 * launch from Settings' order, never from this read.
 */
export function prepareDefaultHarnessTerminal(input: PrepareInput): Promise<unknown> {
  return prepareFacts(input, factReadKey(input.scope, input.workspaceId))
}

export async function launchDefaultHarnessTerminal(
  input: Input
): Promise<DevHarnessTerminalLaunch> {
  const { runtime, target, signal } = input
  if (signal?.aborted) return TOO_LONG
  // Facts read moments ago (a prepare as the session started, or the last launch) are used as
  // they are and read again behind the launch; only a first launch waits for them, or one after a
  // read that found no harness to start: the person may have just installed or signed in to one.
  const prepared = {
    client: input.client,
    runtime,
    workspaceId: input.workspaceId,
    scope: target.scope,
  }
  const key = factReadKey(target.scope, input.workspaceId)
  const remembered = rememberedLaunchFacts(target.scope, input.workspaceId)
  const known = remembered && remembered.installations.length > 0 ? remembered : undefined
  const selection = input.selection ?? launchSelectionMemory().last
  const choose = (from: LaunchFacts) =>
    resolveTerminalLaunchChoice(from.installations, selection, input.harness)
  const startable = (from: LaunchFacts) => {
    const family = choose(from)?.installation.family
    return family !== undefined && (input.harness === undefined || family === input.harness)
  }
  let facts: LaunchFacts
  if (known) {
    void prepareFacts(prepared, key)
    facts = known
  } else {
    const joined = launchReads.has(key)
    let read = launchFactRead(prepared, key)
    let awaited = await beforeAbort(read, signal)
    // A read joined under way may be from before an install finished: one that finds nothing to
    // start is read again before the launch is refused.
    if (joined && awaited !== aborted && !startable(awaited)) {
      if (launchReads.get(key) === read) launchReads.delete(key)
      read = launchFactRead(prepared, key)
      awaited = await beforeAbort(read, signal)
    }
    if (awaited === aborted) {
      if (launchReads.get(key) === read) launchReads.delete(key)
      return TOO_LONG
    }
    facts = awaited
  }
  const choice = choose(facts)
  if (!choice && input.harness !== undefined)
    return {
      ok: false,
      message: `${input.harness} cannot start on this machine`,
      notLaunchable: true,
    }
  if (!choice) {
    const unstarted = await beforeAbort(
      readUnstartableHarness(runtime, target.scope).catch(() => undefined),
      signal
    )
    if (unstarted === aborted) return TOO_LONG
    return unstarted
      ? { ok: false, message: `${unstarted.name} cannot start on this machine`, unstarted }
      : { ok: false, message: 'no harness is installed on this machine', noHarness: true }
  }
  // A harness asked for by name starts as itself or not at all, never as another one.
  if (input.harness !== undefined && choice.installation.family !== input.harness)
    return {
      ok: false,
      message: `${input.harness} is not installed on this machine`,
      notLaunchable: true,
    }

  // The launch is fenced on the session's generation, read fresh: it was just created.
  const listed = await beforeAbort(
    runtime.execute(
      buildDevCommand({
        operation: 'dev.session.list',
        scope: target.scope,
        body: { runtimeSessionId: target.runtimeSessionId, limit: 1 },
      })
    ),
    signal
  )
  if (listed === aborted) return TOO_LONG
  if (!listed.ok) return { ok: false, message: refusal(listed, 'the session could not be read') }
  const session = (listed.value as { items?: readonly { id?: unknown; generation?: unknown }[] })
    .items?.[0]
  if (session?.id !== target.runtimeSessionId || typeof session.generation !== 'number')
    return { ok: false, message: 'the session is not listed yet' }

  // The fence: nothing below awaits before the dispatch, and past it the signal is not read.
  if (signal?.aborted) return TOO_LONG
  const launched = await runtime.execute(
    buildDevCommand({
      operation: 'dev.session.launchHarness',
      scope: target.scope,
      body: {
        runtimeSessionId: target.runtimeSessionId,
        expectedGeneration: session.generation,
        harnessInstallationId: choice.installation.id,
        agentProfileId: facts.agent.profileId,
        agentProfileVersion: facts.agent.profileVersion,
        ...(choice.modelId ? { modelId: choice.modelId } : {}),
        // Always the terminal: this is the CLI, even for a harness that also speaks ACP.
        attachTerminal: true,
        ...(input.alongside ? { alongside: true } : {}),
      },
      resource: {
        kind: 'runtime_session',
        id: target.runtimeSessionId,
        generation: session.generation,
      },
      idempotencyKey: crypto.randomUUID(),
    })
  )
  if (!launched.ok) {
    const message = refusal(launched, `${choice.installation.name} did not start`)
    if (folderRefusal(launched)) return { ok: false, message, folderRefused: true }
    // The runtime runs an unchecked install to launch it; one that failed that check is broken.
    const unstarted = await readUnstartableHarness(
      runtime,
      target.scope,
      choice.installation.id
    ).catch(() => undefined)
    if (!unstarted) return { ok: false, message }
    return {
      ok: false,
      message: `${unstarted.name} cannot start on this machine`,
      ...(input.harness !== undefined ? { notLaunchable: true as const } : { unstarted }),
    }
  }
  const terminalId = (launched.value as { terminalId?: unknown }).terminalId
  return typeof terminalId === 'string' && terminalId !== ''
    ? { ok: true, terminalId }
    : { ok: false, message: `${choice.installation.name} started without a terminal` }
}
