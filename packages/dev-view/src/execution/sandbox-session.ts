/*
 * Sandbox sessions in Dev view (adea#329): the session's context read from its host
 * (`dev.sandbox.status`), its restart, and the guest bridge (adea#338) Files, search and Source
 * control read through.
 *
 * The bridge serves the session's terminals (the host runs them as panes in the guest) and the
 * guest reads in `SANDBOX_GUEST_OPERATIONS`. Writes, staging, commits, opening a file's bytes,
 * watchers, harnesses, dev-server previews and port forwarding stay "Unavailable in Sandbox": none
 * of them is ever served from the host instead.
 */
import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'
import {
  devOperationMetadataFor_dev_sandbox_guest,
  devOperationMetadataFor_dev_sandbox_restart,
  devOperationMetadataFor_dev_sandbox_status,
} from '@adea-ai/types/dev-runtime-operation-metadata'
import type { SessionExecutionContext } from '@adea-ai/types/execution-mode'
import type { FolderHostId } from '@adea-ai/types/machine-host'
import {
  isSandboxGuestOperation,
  type SandboxGuestOperation,
} from '@adea-ai/types/sandbox-guest-operations'
import type { SandboxSessionReport } from '@adea-ai/types/sandbox-session'
import type {
  SandboxGuestBridge,
  SandboxResource,
  SessionTool,
} from '@adea-ai/types/session-execution-routing'
import { SANDBOX_UNAVAILABLE_LABEL } from '@adea-ai/types/session-execution-routing'

import { buildDevCommandFromMetadata } from '../browser/command-core'
import type { DevRuntimeService } from '../platform'

type Execute = Pick<DevRuntimeService, 'execute'>

/** The tools a sandbox session runs through its guest. */
const GUEST_TOOLS: ReadonlySet<SessionTool> = new Set([
  'terminal',
  'dev_server',
  'files_read',
  'search',
  'source_control',
])

async function reportOf(
  runtime: Execute,
  metadata:
    | typeof devOperationMetadataFor_dev_sandbox_status
    | typeof devOperationMetadataFor_dev_sandbox_restart,
  scope: Scope,
  sessionId: string
): Promise<SandboxSessionReport> {
  const reply = await runtime.execute(
    buildDevCommandFromMetadata(metadata, { scope, body: { runtimeSessionId: sessionId } })
  )
  if (!reply.ok) throw reply
  // Strict: a report that does not decode is no context at all, never a ready one.
  const { decodeSandboxSessionReport } = await import('@adea-ai/types/sandbox-session')
  return decodeSandboxSessionReport(reply.value)
}

/** The session's sandbox as its host reports it now. */
export function readSandboxReport(
  runtime: Execute,
  scope: Scope,
  sessionId: string
): Promise<SandboxSessionReport> {
  return reportOf(runtime, devOperationMetadataFor_dev_sandbox_status, scope, sessionId)
}

/**
 * Whether a Sandbox session's ended terminal ended on its own (`exit`) rather than with its
 * sandbox: true only while the host reads the sandbox ready. A stopped, missing or unreadable
 * sandbox keeps the pane, so Restart brings every pane back.
 */
export function sandboxTerminalEndedOnItsOwn(
  runtime: Execute,
  scope: Scope,
  sessionId: string
): Promise<boolean> {
  return readSandboxReport(runtime, scope, sessionId).then(
    (report) => report.state === 'ready',
    () => false
  )
}

/** Starts the session's stopped sandbox again; its files are kept, its panes start fresh. */
export function restartSandbox(
  runtime: Execute,
  scope: Scope,
  sessionId: string
): Promise<SandboxSessionReport> {
  return reportOf(runtime, devOperationMetadataFor_dev_sandbox_restart, scope, sessionId)
}

/** The context a report stands for: the exact sandbox and guest folder, or a non-ready state. */
export function sandboxContextOf(
  report: SandboxSessionReport,
  session: Readonly<{ id: string; projectId: string; hostId: FolderHostId }>
): SessionExecutionContext {
  return {
    sessionId: session.id,
    projectId: session.projectId,
    hostId: session.hostId,
    mode: 'sandbox',
    resource: {
      kind: 'sandbox',
      sandboxId: report.sandboxId,
      name: report.sandboxId,
      guestPath: report.guestPath,
      ...(report.guestShell ? { shell: report.guestShell } : {}),
    },
    // Ready only with a guest folder the guest itself named.
    state: report.state === 'ready' && !report.guestPath ? 'unknown' : report.state,
    generation: report.generation,
  }
}

/**
 * Follows a new session's sandbox until it is made or failed. `onProgress` hears each report;
 * the returned report is the last one read (still `preparing` when `timeoutMs` passed).
 */
export async function waitForSandbox(
  runtime: Execute,
  scope: Scope,
  sessionId: string,
  options: Readonly<{
    timeoutMs?: number
    intervalMs?: number
    sleep?: (ms: number) => Promise<void>
    now?: () => number
    /** Hears each report still preparing, with how long the wait has run. */
    onProgress?: (report: SandboxSessionReport, elapsedMs: number) => void
  }> = {}
): Promise<SandboxSessionReport> {
  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const started = now()
  const deadline = started + (options.timeoutMs ?? 15 * 60_000)
  for (;;) {
    const report = await readSandboxReport(runtime, scope, sessionId)
    if (report.state !== 'preparing' || now() >= deadline) return report
    options.onProgress?.(report, now() - started)
    await sleep(options.intervalMs ?? 1_500)
  }
}

/** How long a sandbox may take before the wait says Docker Sandboxes is the hold-up. */
export const SANDBOX_SLOW_MS = 15_000

/**
 * The line the center shows while a new session's sandbox is made (#336 Q15). A Docker Sandboxes
 * restart in the middle holds the create for a minute or more: past `SANDBOX_SLOW_MS`, and only
 * while the host reports Docker Sandboxes not answering (`waitingOn`), the line says what it waits
 * on. A start that is merely slow stays "Preparing sandbox".
 */
export function sandboxProgressLine(
  elapsedMs: number,
  report?: Pick<SandboxSessionReport, 'waitingOn'>
): string {
  return elapsedMs >= SANDBOX_SLOW_MS && report?.waitingOn === 'docker_sandboxes'
    ? 'Waiting for Docker Sandboxes. A restart can take a minute.'
    : 'Preparing sandbox'
}

/**
 * Whether the selected session's Files and Source control wait on its guest (#336 Q08): a Sandbox
 * session (by its record, or a guest read for it before) whose own context has not been read yet.
 * Its worktree id names the host checkout it was cloned from, so reading meanwhile listed the host
 * folder, `.env` and all. Once its own context is read, that context decides.
 */
export function sandboxGuestPending(
  input: Readonly<{
    sessionId: string | undefined
    /** The session the context on hand was read for. */
    contextSessionId: string | undefined
    recordMode: string | undefined
    guestKnown: boolean
  }>
): boolean {
  if (!input.sessionId || input.contextSessionId === input.sessionId) return false
  return input.recordMode === 'sandbox' || input.guestKnown
}

/** One line for a report that is not ready, as the person reads it. */
export function sandboxReportLine(report: SandboxSessionReport): string {
  if (report.failure?.message) return report.failure.message
  if (report.state === 'stopped')
    return report.stoppedBy === 'outside'
      ? 'Docker Sandboxes stopped this sandbox. Restart it to continue.'
      : 'Session stopped'
  if (report.state === 'preparing') return 'Session starting'
  return 'Session unavailable'
}

/** `{ key: value }`, or nothing when the value is absent. */
function pick(key: string, value: unknown): Record<string, unknown> {
  return value === undefined ? {} : { [key]: value }
}

/** The guest read a session command stands for, as `dev.sandbox.guest` carries it. */
function guestBody(
  sessionId: string,
  operation: SandboxGuestOperation,
  body: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const pathValue = body.path as { relativePath?: unknown } | undefined
  const relativePath =
    typeof pathValue?.relativePath === 'string' ? pathValue.relativePath : undefined
  return {
    runtimeSessionId: sessionId,
    read: operation,
    worktreeId: body.worktreeId,
    ...pick('path', relativePath),
    ...pick('query', body.query),
    ...pick('mode', body.mode),
    ...pick('ref', body.ref),
    ...pick('includeHidden', body.includeHidden),
    ...pick('cursor', body.cursor),
    ...pick('limit', body.limit),
  }
}

/**
 * The guest bridge over the session's own runtime: guest reads go to `dev.sandbox.guest`, which
 * the host answers from inside the session's sandbox. `invoke` takes the Dev read's own body (with
 * `runtimeSessionId` for the session) and answers its reply value.
 */
export function createRuntimeGuestBridge(
  runtime: Execute,
  scope: () => Scope | undefined
): SandboxGuestBridge &
  Readonly<{ reply(command: DevCommand, sessionId: string): Promise<DevReply> }> {
  function send(
    activeScope: Scope,
    sessionId: string,
    operation: SandboxGuestOperation,
    body: Readonly<Record<string, unknown>>
  ): Promise<DevReply> {
    return runtime.execute(
      buildDevCommandFromMetadata(devOperationMetadataFor_dev_sandbox_guest, {
        scope: activeScope,
        body: guestBody(sessionId, operation, body),
      })
    )
  }
  return {
    available: true,
    supports: (tool: SessionTool, resource: SandboxResource) =>
      GUEST_TOOLS.has(tool) && resource.guestPath.startsWith('/'),
    async invoke<T>(
      operation: string,
      _resource: SandboxResource,
      body: Readonly<Record<string, unknown>>
    ): Promise<T> {
      const sessionId = body.runtimeSessionId
      const activeScope = scope()
      if (!isSandboxGuestOperation(operation) || typeof sessionId !== 'string' || !activeScope)
        throw new Error('Unavailable in Sandbox')
      const answer = await send(activeScope, sessionId, operation, body)
      if (!answer.ok) throw answer
      return (answer.value as { value: T }).value
    },
    /** A Dev read for the session, answered from the guest as that read's own reply. */
    async reply(command, sessionId) {
      const operation = command.operation
      if (!isSandboxGuestOperation(operation)) throw new Error('Unavailable in Sandbox')
      const answer = await send(
        scope() ?? command.scope,
        sessionId,
        operation,
        command.body as Record<string, unknown>
      )
      if (!answer.ok) return { ...answer, operation, requestId: command.requestId }
      return {
        schemaVersion: 1,
        operation,
        requestId: command.requestId,
        ok: true,
        value: (answer.value as { value: unknown }).value,
        observedAt: answer.observedAt,
      }
    },
    // Port forwarding to the guest is not offered from Dev view yet.
    forwardPort: async () => {
      throw new Error('Unavailable in Sandbox')
    },
    closePort: async () => undefined,
    closeSession: async () => undefined,
  }
}

const sandboxPaneRuntimes = new WeakMap<DevRuntimeService, DevRuntimeService>()

/**
 * The runtime a Sandbox session's terminal pane uses. A harness never runs in the guest
 * (Unavailable in Sandbox), so the pane's agent menu reads that label instead of the host's
 * harnesses, and nothing types a harness command into the guest's shell (#344 Q08). Every other
 * operation passes through unchanged.
 */
export function sandboxPaneRuntime(runtime: DevRuntimeService): DevRuntimeService {
  const known = sandboxPaneRuntimes.get(runtime)
  if (known) return known
  const execute = async (command: DevCommand): Promise<DevReply> =>
    command.operation.startsWith('dev.harness.')
      ? {
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: false,
          error: {
            code: 'capability_unavailable',
            retryable: false,
            message: SANDBOX_UNAVAILABLE_LABEL,
            observedAt: new Date().toISOString(),
          },
        }
      : runtime.execute(command)
  const wrapped = new Proxy(runtime, {
    get(target, property, receiver) {
      if (property === 'execute') return execute
      const value = Reflect.get(target, property, receiver) as unknown
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value
    },
  })
  sandboxPaneRuntimes.set(runtime, wrapped)
  return wrapped
}

/**
 * Watches the selected session's context for a sandbox that comes back after it was read stopped
 * (a Docker Sandboxes restart, then Restart): its guest tmux sessions are gone, so every terminal
 * pane must launch its pane again (#336 Q21). Answers true once, for the ready context that
 * follows a stopped one of the same session; any other context answers false.
 */
export function createSandboxRestartWatch(): (
  context: SessionExecutionContext | undefined
) => boolean {
  let stoppedSession: string | undefined
  return (context) => {
    if (context?.mode !== 'sandbox') return false
    if (context.state === 'stopped') {
      stoppedSession = context.sessionId
      return false
    }
    if (stoppedSession !== context.sessionId) {
      // Another session's context: what was stopped earlier is no longer on show.
      if (context.state === 'ready') stoppedSession = undefined
      return false
    }
    if (context.state !== 'ready') return false
    stoppedSession = undefined
    return true
  }
}
