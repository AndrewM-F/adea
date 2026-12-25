// Sandbox sessions in the Dev view (adea#329): what `dev.session.create`, the terminal runtime and
// `dev.sandbox.*` ask of the Sandbox provider, in one place.
//
// - Create checks the provider's capability first and refuses with its state (never a Local
//   session instead). The sandbox is made in the background; until it is ready the session reads
//   as starting, and a failure reads as failed with the provider's code and line.
// - A terminal in a Sandbox session is a host PTY running the provider's pane launch
//   (`sbx exec -it <name> bash ...`), the guest's bash running ADEA's shell wrapper when the
//   terminal host has one, so the pane is the normal terminal view.
// - A sandbox stopped under the session (a Docker Sandboxes restart) reads as stopped with a
//   `restart` action; restart starts the same sandbox again.
// - Files, search and Source control reads go to the guest through the guest bridge.
import type {
  DevError,
  FileWriteResult,
  GitStatus,
} from '../../../../../../../packages/types/src/dev-runtime'
import {
  ExecutionError,
  type SessionAccess,
  type SessionExecutionContext,
} from '../../../../../../../packages/types/src/execution-mode'
import { LOCKED_REVIEW_KIT } from '../../../../../../../packages/types/src/locked-review'
import type { FolderHostId } from '../../../../../../../packages/types/src/machine-host'
import type {
  SandboxSessionReport,
  SandboxSource,
} from '../../../../../../../packages/types/src/sandbox-session'
import { withTelemetryOptOut } from '../../../telemetry-opt-out'
import { ProviderExecutionError } from '../common'
import { sandboxPreviewId, type GuestPreviewListener } from './guest-preview'
import type { SandboxGitIndexRequest } from './guest-git-index'
import type { SandboxFileSave } from './guest-file-write'
import { answerGuestRead, SandboxGuestError, type SandboxGuestRequest } from './guest-bridge'
import {
  sandboxName,
  type GuestShellWrapper,
  type SandboxCapabilityState,
  type SandboxExecutionProvider,
} from './provider'

/** What the session register knows about a session this service is asked about. */
type SandboxSessionRecord = Readonly<{
  id: string
  projectId: string
  worktreeId: string
  executionMode?: string
  hostId?: string
  /** `locked_read_only`: a locked review (adea#452). */
  access?: SessionAccess
  archived?: boolean
}>

export type SandboxSessionsInput = Readonly<{
  provider: SandboxExecutionProvider
  hostId: FolderHostId
  /** The session as the register holds it now. */
  session: (id: string) => SandboxSessionRecord | undefined
  /** The project's main checkout for the session's worktree id (the clone source). */
  basePath: (worktreeId: string) => string | undefined
  /** The `sbx` executable on this machine, found on each call. */
  sbxExecutable: () => string | undefined
  /** How a new sandbox gets the code (Settings › Machines › Execution), read at each start. */
  source?: () => SandboxSource
  /** The agent kits a new sandbox gets (Settings › Machines › Execution), read at each start. */
  kits?: () => readonly string[]
  /**
   * The project a warm sandbox is made for ahead of its first Sandbox session: `projectId` (or,
   * without one, the project of the newest session) when Sandbox is its default, else undefined.
   */
  sandboxDefaultProject?: (projectId?: string) => string | undefined
  /** Whether this computer still has the project. */
  hasProject?: (projectId: string) => boolean
  platform?: NodeJS.Platform
  /** Milliseconds now (tests). */
  now?: () => number
}>

type SandboxTerminalLaunch = Readonly<{
  argv: readonly string[]
  env: Readonly<Record<string, string>>
  pane: string
  /** Whether the guest shell runs ADEA's wrapper. */
  wrapped: boolean
  /** The pane's folder in the guest. */
  cwd?: string
}>

export type SandboxSessions = Readonly<{
  /** The provider's capability state on this machine, with its one-line hint. */
  readiness(): Promise<Readonly<{ state: SandboxCapabilityState; hint: string }>>
  /** Refuses with the capability's state when Sandbox cannot start here. */
  assertReady(access?: SessionAccess): Promise<void>
  /** Starts making the session's sandbox; `status` reports it while it runs. */
  start(session: SandboxSessionRecord): void
  /**
   * When Sandbox is the default of `projectId` (or of the newest session's project), makes the
   * warm sandbox for it now, so even its first Sandbox session starts at once. Background, best
   * effort: called at start, after a preferences save and when a project's mode changes.
   */
  prewarm(projectId?: string): void
  /** Removes a warm sandbox left for a project this computer no longer has. Never throws. */
  releaseWarm(): Promise<void>
  /** Resolves once the session's sandbox is made or failed (tests, and a terminal asked early). */
  settled(sessionId: string): Promise<void>
  status(sessionId: string): Promise<SandboxSessionReport>
  restart(sessionId: string, expectedGeneration?: number): Promise<SandboxSessionReport>
  /**
   * Archives or restores the session's sandbox as the session itself now is, after whatever is
   * running on it. A sandbox still being made follows once it is made, without a wait here.
   */
  followArchive(sessionId: string): Promise<void>
  /**
   * `followArchive` for each session, one after another, when Dev starts: a session closed while
   * Docker Sandboxes did not answer, or as the app quit, left its sandbox running.
   */
  followArchives(sessionIds: readonly string[]): Promise<void>
  /** The host PTY a new terminal of the session runs; refuses unless the sandbox is ready. */
  terminalLaunch(
    sessionId: string,
    terminalId: string,
    liveTerminalIds: readonly string[],
    wrapper?: GuestShellWrapper
  ): Promise<SandboxTerminalLaunch>
  /** Writes a harness line too long to type as a script in the guest; answers its path there. */
  writeLaunchScript(sessionId: string, terminalId: string, line: string): Promise<string>
  /** One guest read, answered as the read it stands for. */
  saveFile(sessionId: string, request: SandboxFileSave): Promise<FileWriteResult>
  gitIndex(
    sessionId: string,
    request: SandboxGitIndexRequest
  ): ReturnType<SandboxExecutionProvider['changeGuestIndex']>
  guest(sessionId: string, request: SandboxGuestRequest): Promise<unknown>
  listeningPorts(
    sessionId: string,
    worktreeId: string
  ): Promise<Readonly<{ sandboxId: string; generation: number; ports: readonly number[] }>>
  previewListeners(
    sessionId: string,
    worktreeId: string
  ): Promise<readonly Readonly<{ id: string; port: number; generation: number }>[]>
  /** The servers of a ready session's guest that a connection from this computer can reach. */
  previewServers(
    sessionId: string,
    worktreeId: string
  ): Promise<
    readonly Readonly<{
      id: string
      port: number
      current(): boolean
      connect(signal: AbortSignal): ReturnType<SandboxExecutionProvider['openPreview']>
    }>[]
  >
  resolvePreview(
    sessionId: string,
    worktreeId: string,
    id: string
  ): Promise<Awaited<ReturnType<SandboxSessions['previewServers']>>[number] | undefined>
  isSandboxSession(sessionId: string): boolean
  /**
   * Whether the session's sandbox has the harness of `family`, once the sandbox is made; undefined
   * when not known.
   */
  hasHarness(sessionId: string, family: string | undefined): Promise<boolean | undefined>
}>

function devError(code: DevError['code'], message: string, retryable = false): DevError {
  return { code, retryable, message }
}

/** A provider refusal as the runtime error the client shows. */
export function sandboxDevError(error: unknown): DevError {
  if (error instanceof SandboxGuestError)
    return devError(
      error.code === 'unavailable' ? 'unavailable' : error.code,
      error.message,
      error.code === 'unavailable'
    )
  if (error instanceof ProviderExecutionError)
    return devError(
      error.code === 'unsupported_mode'
        ? 'unsupported_capability'
        : error.code === 'prerequisite_missing'
          ? 'capability_unavailable'
          : 'spawn_failed',
      error.message,
      error.retryable
    )
  if (error instanceof ExecutionError)
    return devError(
      error.code === 'host_offline'
        ? 'runtime_node_unavailable'
        : error.code === 'stale_context'
          ? 'stale_generation'
          : 'invalid_state',
      error.message,
      error.retryable
    )
  if (typeof error === 'object' && error !== null && 'code' in error && 'message' in error)
    return error as DevError
  return devError(
    'unavailable',
    error instanceof Error ? error.message : 'the sandbox failed',
    true
  )
}

const REPORT_STATES = new Set(['preparing', 'ready', 'stopped', 'failed', 'archived', 'unknown'])

/**
 * How long a sandbox may be made before its report asks whether Docker Sandboxes answers at all
 * (#336 Q15): only a daemon that does not answer reads as the wait's cause.
 */
const SANDBOX_SLOW_MS = 15_000
/** How long one answer from Docker Sandboxes stands before it is asked again. */
const ANSWER_FRESH_MS = 4_000

export function createSandboxSessions(input: SandboxSessionsInput): SandboxSessions {
  const pending = new Map<string, Promise<void>>()
  const failures = new Map<string, Readonly<{ code: string; message: string }>>()
  const now = input.now ?? (() => Date.now())
  /** When each sandbox still being made started. */
  const startedAt = new Map<string, number>()
  /** The last answer from Docker Sandboxes, shared by every report that asks within a few seconds. */
  let answer: Readonly<{ at: number; answers: Promise<boolean> }> | undefined

  function dockerSandboxesAnswers(): Promise<boolean> {
    if (answer && now() - answer.at < ANSWER_FRESH_MS) return answer.answers
    const answers = input.provider.answers().catch(() => false)
    answer = { at: now(), answers }
    return answers
  }

  /** A sandbox still being made: past `SANDBOX_SLOW_MS`, says when Docker Sandboxes is the wait. */
  async function preparing(sessionId: string): Promise<SandboxSessionReport> {
    const since = startedAt.get(sessionId)
    const slow = since !== undefined && now() - since >= SANDBOX_SLOW_MS
    const waiting = slow && !(await dockerSandboxesAnswers())
    return report(sessionId, undefined, {
      state: 'preparing',
      ...(waiting ? { waitingOn: 'docker_sandboxes' as const } : {}),
    })
  }

  function sandboxSession(sessionId: string): SandboxSessionRecord {
    const session = input.session(sessionId)
    if (!session || session.executionMode !== 'sandbox')
      throw devError('not_found', 'the session is not a Sandbox session on this machine')
    return session
  }

  function guestMutationContext(sessionId: string, worktreeId: string) {
    if (sandboxSession(sessionId).worktreeId !== worktreeId)
      throw devError('identity_mismatch', 'The checkout does not belong to the Sandbox session.')
    if (pending.has(sessionId)) throw devError('invalid_state', 'Session starting', true)
    const context = input.provider.storedContext(sessionId)
    if (!context) throw devError('invalid_state', 'Session unavailable')
    return context
  }

  /** The archive or restore of each session's sandbox that is running now. */
  const following = new Map<string, Promise<void>>()

  function followArchive(sessionId: string): Promise<void> {
    // Its start looks again once the sandbox is made.
    if (pending.has(sessionId)) return Promise.resolve()
    // One already running looks at the session again before it ends.
    const running = following.get(sessionId)
    if (running) return running
    const run = (async () => {
      try {
        for (;;) {
          await input.provider.idle(sessionId)
          const session = input.session(sessionId)
          const context = input.provider.storedContext(sessionId)
          if (session?.executionMode !== 'sandbox' || !context) return
          const archived = session.archived === true
          if (input.provider.storedArchived(sessionId) === archived) return
          try {
            await (archived ? input.provider.archive(context) : input.provider.unarchive(context))
          } catch (error) {
            // Another step took the sandbox first: wait for it too.
            if (!(error instanceof ExecutionError && error.code === 'context_unavailable'))
              throw error
            if (!error.retryable) throw error
          }
        }
      } finally {
        following.delete(sessionId)
      }
    })()
    following.set(sessionId, run)
    return run
  }

  async function readiness() {
    return input.provider.readiness()
  }

  function report(
    sessionId: string,
    context: SessionExecutionContext | undefined,
    extra: Partial<SandboxSessionReport> = {}
  ): SandboxSessionReport {
    const resource = context?.resource.kind === 'sandbox' ? context.resource : undefined
    const state = context && REPORT_STATES.has(context.state) ? context.state : 'unknown'
    return {
      runtimeSessionId: sessionId,
      state: state as SandboxSessionReport['state'],
      sandboxId: resource?.sandboxId ?? sandboxName(sessionId),
      guestPath: resource?.guestPath ?? '',
      ...(resource?.shell ? { guestShell: resource.shell } : {}),
      generation: context?.generation ?? 0,
      ...extra,
    }
  }

  /** The session's context, resumed against `sbx`: the exact sandbox, or a non-ready state. */
  async function resumed(sessionId: string): Promise<SessionExecutionContext | undefined> {
    const stored = input.provider.storedContext(sessionId)
    return stored ? input.provider.resume(stored) : undefined
  }

  async function previewContext(sessionId: string, worktreeId: string) {
    guestMutationContext(sessionId, worktreeId)
    const context = await resumed(sessionId)
    if (context?.state !== 'ready' || context.resource.kind !== 'sandbox')
      throw devError('invalid_state', 'The sandbox must be running to inspect its ports.')
    return { context, name: context.resource.sandboxId }
  }

  function previewId(
    context: SessionExecutionContext,
    name: string,
    listener: GuestPreviewListener
  ) {
    return sandboxPreviewId(name, context.generation, listener)
  }

  async function status(sessionId: string): Promise<SandboxSessionReport> {
    sandboxSession(sessionId)
    if (pending.has(sessionId)) return preparing(sessionId)
    const failure = failures.get(sessionId)
    if (failure) return report(sessionId, undefined, { state: 'failed', failure })
    const context = await resumed(sessionId)
    if (!context)
      return report(sessionId, undefined, {
        state: 'failed',
        failure: { code: 'sandbox_missing', message: 'The session sandbox is gone.' },
      })
    if (context.state === 'failed') {
      const saved = input.provider.savedEdits(sessionId)
      const detail = saved ? await input.provider.status(context).catch(() => undefined) : undefined
      if (detail?.state === 'missing')
        return report(sessionId, context, {
          failure: {
            code: 'sandbox_missing',
            message: `The session's sandbox was removed outside ADEA. Its last saved uncommitted files are in the project: git show ${saved}`,
          },
        })
    }
    if (context.state !== 'stopped') return report(sessionId, context)
    const detail = await input.provider.status(context).catch(() => undefined)
    return report(sessionId, context, {
      ...(detail?.stoppedBy ? { stoppedBy: detail.stoppedBy } : {}),
      ...(detail && detail.lostPanes.length > 0 ? { lostPanes: [...detail.lostPanes] } : {}),
      action: 'restart',
    })
  }

  return {
    readiness,

    async assertReady(access) {
      const { state, hint } = await readiness()
      if (state !== 'ready')
        throw devError(
          state === 'unsupported' ? 'unsupported_capability' : 'capability_unavailable',
          hint,
          state === 'installing' || state === 'check_failed'
        )
      // A locked review starts only where the host can enforce it; never as an unlocked session.
      if (access !== 'locked_read_only') return
      const locked = await input.provider.lockedReadiness()
      if (locked.state !== 'ready') throw devError('unsupported_capability', locked.hint)
    },

    start(session) {
      if (pending.has(session.id)) return
      failures.delete(session.id)
      const basePath = input.basePath(session.worktreeId)
      const known = input.session(session.id) !== undefined
      // Deferred a turn, so a start that fails at once still finds itself pending and clears it.
      const run = Promise.resolve().then(async () => {
        try {
          if (!basePath) throw devError('not_found', "the project's main checkout is not listed")
          await input.provider.prepare({
            sessionId: session.id,
            projectId: session.projectId,
            hostId: input.hostId,
            basePath,
            // A locked review is always a read-only clone, whatever new sandboxes use.
            source: session.access === 'locked_read_only' ? 'clone' : (input.source?.() ?? 'clone'),
            // It has the one agent its lock was qualified with, whatever other sandboxes get.
            kits:
              session.access === 'locked_read_only' ? [LOCKED_REVIEW_KIT] : (input.kits?.() ?? []),
            ...(session.access === 'locked_read_only' ? { access: session.access } : {}),
          })
        } catch (error) {
          const refused = sandboxDevError(error)
          const code =
            error instanceof ProviderExecutionError && error.providerCode
              ? error.providerCode
              : refused.code
          failures.set(session.id, { code, message: refused.message })
        } finally {
          pending.delete(session.id)
          startedAt.delete(session.id)
        }
        const left = input.session(session.id)
        if (known && !left) {
          // Deleted before its sandbox was recorded: nobody could remove it later.
          const context = input.provider.storedContext(session.id)
          if (context) await input.provider.remove(context).catch(() => undefined)
        }
        // Closed while its sandbox was being made: it is stopped and archived now.
        if (left?.archived) await followArchive(session.id).catch(() => undefined)
      })
      startedAt.set(session.id, now())
      pending.set(session.id, run)
    },

    prewarm(projectId) {
      const target = input.sandboxDefaultProject?.(projectId)
      if (!target) return
      void input.provider
        .prewarmProject({
          projectId: target,
          source: input.source?.() ?? 'clone',
          kits: input.kits?.() ?? [],
        })
        .catch(() => undefined)
    },

    async releaseWarm() {
      const known = input.hasProject
      if (known) await input.provider.releaseWarm(known).catch(() => undefined)
    },

    followArchive,

    async followArchives(sessionIds) {
      for (const id of sessionIds) await followArchive(id).catch(() => undefined)
    },

    settled: async (sessionId) => pending.get(sessionId),

    status,

    async restart(sessionId, expectedGeneration) {
      sandboxSession(sessionId)
      const context = input.provider.storedContext(sessionId)
      if (!context) throw devError('not_found', 'the session sandbox is gone')
      try {
        await input.provider.restart(context, expectedGeneration)
      } catch (error) {
        throw sandboxDevError(error)
      }
      return status(sessionId)
    },

    async terminalLaunch(sessionId, terminalId, liveTerminalIds, wrapper) {
      sandboxSession(sessionId)
      await pending.get(sessionId)
      const failure = failures.get(sessionId)
      if (failure) throw devError('invalid_state', failure.message)
      const context = await resumed(sessionId)
      if (!context) throw devError('invalid_state', 'The session sandbox is gone.')
      if (context.state === 'stopped')
        throw devError('invalid_state', 'Session stopped. Restart it to open a terminal.')
      if (context.state === 'unknown')
        throw devError('invalid_state', 'The sandbox did not answer. Try again.', true)
      if (context.state !== 'ready')
        throw devError('invalid_state', `The session sandbox is ${context.state}.`, true)
      const executable = input.sbxExecutable()
      if (!executable) throw devError('capability_unavailable', 'Install Docker Sandboxes.')
      let launch
      try {
        launch = await input.provider.claimPane(context, terminalId, liveTerminalIds, wrapper)
      } catch (error) {
        throw sandboxDevError(error)
      }
      // The PTY's environment comes from the terminal host; the SSH agent is dropped on the way so
      // the guest never joins it, and the telemetry opt-outs are set for this child too.
      const dropAgent =
        (input.platform ?? process.platform) === 'win32'
          ? []
          : ['/usr/bin/env', '-u', 'SSH_AUTH_SOCK', '-u', 'SSH_AGENT_PID']
      return {
        argv: [...dropAgent, executable, ...launch.args],
        env: withTelemetryOptOut({}),
        pane: launch.pane,
        wrapped: launch.wrapped,
        ...(context.resource.kind === 'sandbox' && context.resource.guestPath
          ? { cwd: context.resource.guestPath }
          : {}),
      }
    },

    async writeLaunchScript(sessionId, terminalId, line) {
      sandboxSession(sessionId)
      await pending.get(sessionId)
      const context = await resumed(sessionId)
      if (context?.state !== 'ready')
        throw devError('invalid_state', 'Session stopped. Restart it to open a terminal.')
      try {
        return await input.provider.writeLaunchScript(context, terminalId, line)
      } catch (error) {
        throw sandboxDevError(error)
      }
    },

    async saveFile(sessionId, request) {
      return input.provider.saveGuestFile(
        guestMutationContext(sessionId, request.worktreeId),
        request
      )
    },

    async gitIndex(sessionId, request) {
      return input.provider.changeGuestIndex(
        guestMutationContext(sessionId, request.worktreeId),
        request
      )
    },

    async guest(sessionId, request) {
      const session = sandboxSession(sessionId)
      if (request.worktreeId !== session.worktreeId)
        throw devError('identity_mismatch', 'The checkout does not belong to the Sandbox session.')
      if (pending.has(sessionId)) throw devError('invalid_state', 'Session starting', true)
      const context = await resumed(sessionId)
      if (
        request.expectedGeneration !== undefined &&
        context !== undefined &&
        request.expectedGeneration !== context.generation
      )
        throw devError(
          'stale_generation',
          'The sandbox changed. Refresh the session before reading it.'
        )
      if (!context || context.state !== 'ready')
        throw devError(
          'invalid_state',
          context?.state === 'stopped' ? 'Session stopped' : 'Session unavailable'
        )
      try {
        const value = await answerGuestRead(
          (script, args, timeoutMs) => input.provider.guestRun(context, script, args, timeoutMs),
          request
        )
        if (input.provider.storedContext(sessionId)?.generation !== context.generation)
          throw devError(
            'stale_generation',
            'The sandbox changed during the read. Refresh the session.'
          )
        if (request.operation === 'dev.git.status') {
          const { headSha, entries } = value as GitStatus
          input.provider.noteHead(sessionId, headSha, entries.length > 0)
        }
        return { operation: request.operation, value }
      } catch (error) {
        throw sandboxDevError(error)
      }
    },

    async listeningPorts(sessionId, worktreeId) {
      const { context, name } = await previewContext(sessionId, worktreeId)
      try {
        const ports = await input.provider.listeningPorts(context)
        return { sandboxId: name, generation: context.generation, ports }
      } catch (error) {
        throw sandboxDevError(error)
      }
    },

    async previewListeners(sessionId, worktreeId) {
      const { context, name } = await previewContext(sessionId, worktreeId)
      try {
        const listeners = await input.provider.previewListeners(context)
        return listeners.map((listener) => ({
          id: previewId(context, name, listener),
          port: listener.port,
          generation: context.generation,
        }))
      } catch (error) {
        throw sandboxDevError(error)
      }
    },

    async previewServers(sessionId, worktreeId) {
      const { context, name } = await previewContext(sessionId, worktreeId)
      const current = () => {
        const stored = input.provider.storedContext(sessionId)
        return (
          stored?.generation === context.generation &&
          stored.resource.kind === 'sandbox' &&
          stored.resource.sandboxId === name &&
          input.session(sessionId)?.worktreeId === worktreeId &&
          input.session(sessionId)?.archived !== true
        )
      }
      const listeners = await input.provider.previewListeners(context)
      if (!current()) return []
      return listeners.map((listener) => ({
        id: previewId(context, name, listener),
        port: listener.port,
        current,
        connect: (signal) => input.provider.openPreview(context, listener, signal),
      }))
    },

    async resolvePreview(sessionId, worktreeId, id) {
      const servers = await this.previewServers(sessionId, worktreeId)
      return servers.find((server) => server.id === id)
    },

    isSandboxSession(sessionId) {
      return input.session(sessionId)?.executionMode === 'sandbox'
    },

    async hasHarness(sessionId, family) {
      if (input.session(sessionId)?.executionMode !== 'sandbox') return undefined
      // Its kits are known once the sandbox is made.
      await pending.get(sessionId)
      return input.provider.hasHarness(sessionId, family)
    },
  }
}
