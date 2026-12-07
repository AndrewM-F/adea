/*
 * How a Dev session runs on its machine (adea#325). The model is machine → project → session →
 * pane: a project lives on one machine, a session is one execution context in it, and every pane
 * (terminal, harness, editor) of the session shares that context.
 *
 * There are three modes and only three. Local works in the project's own checkout (with GitButler
 * branches where the machine has GitButler), Worktree gives the session its own git worktree, and
 * Sandbox runs it in an isolated guest. Remote is where a machine is, not a fourth mode.
 *
 * The mode a new session gets is resolved session > project > machine: a one-shot choice from the
 * New session menu, else the project's override, else the machine's default. Once a session
 * exists its host and mode never change; a new default affects future sessions only.
 *
 * Pure and small, like `machine-host`: no Dev Runtime registry, so a sidebar and the desktop shell
 * share one rule.
 */
import { parseFolderHostId, type FolderHostId } from './machine-host'

export const EXECUTION_MODES = ['local', 'worktree', 'sandbox'] as const
export type ExecutionMode = (typeof EXECUTION_MODES)[number]

export function isExecutionMode(value: unknown): value is ExecutionMode {
  return (EXECUTION_MODES as readonly unknown[]).includes(value)
}

/** The mode a machine uses when nothing else chose one: the existing worktree behaviour. */
export const FALLBACK_EXECUTION_MODE: ExecutionMode = 'worktree'

// ─── Resolution ──────────────────────────────────────────────────────────────

/** Which level chose a session's mode. */
export type ExecutionModeSource = 'session' | 'project' | 'machine'

export type ExecutionModeChoice = Readonly<{
  /** The one-shot choice from the New session menu; never stored as a default. */
  sessionOverride?: ExecutionMode | undefined
  /** The project's own override; absent means "Use machine default". */
  projectOverride?: ExecutionMode | undefined
  /** The machine's default, already migrated from any legacy preference. */
  machineDefault: ExecutionMode
}>

export type ResolvedExecutionMode = Readonly<{ mode: ExecutionMode; source: ExecutionModeSource }>

/** session > project > machine. */
export function resolveExecutionMode(choice: ExecutionModeChoice): ResolvedExecutionMode {
  if (choice.sessionOverride !== undefined)
    return { mode: choice.sessionOverride, source: 'session' }
  if (choice.projectOverride !== undefined)
    return { mode: choice.projectOverride, source: 'project' }
  return { mode: choice.machineDefault, source: 'machine' }
}

/**
 * The mode of a session recorded before modes were: a session in the project's own (primary)
 * checkout is Local, one in a worktree Adea made or adopted is Worktree. Sandbox sessions always
 * record their mode.
 */
export function executionModeOfWorktreeKind(
  kind: 'primary' | 'managed' | 'external'
): ExecutionMode {
  return kind === 'primary' ? 'local' : 'worktree'
}

/** A session's mode: the recorded one, else what its checkout says. */
export function sessionExecutionMode(
  session: Readonly<{ executionMode?: ExecutionMode | undefined }>,
  worktreeKind?: 'primary' | 'managed' | 'external'
): ExecutionMode | undefined {
  if (session.executionMode !== undefined) return session.executionMode
  return worktreeKind ? executionModeOfWorktreeKind(worktreeKind) : undefined
}

/** What a session is bound to for its whole life. */
export type SessionExecutionBinding = Readonly<{ hostId: FolderHostId; mode: ExecutionMode }>

export class ExecutionImmutableError extends Error {
  readonly code = 'immutable_execution'
  constructor(readonly field: 'hostId' | 'mode') {
    super(`a session's ${field === 'hostId' ? 'machine' : 'execution mode'} cannot change`)
    this.name = 'ExecutionImmutableError'
  }
}

/**
 * Refuses any change to an existing session's host or mode. A rename, a reconnect or a new
 * default never reaches here with a different binding; anything that does is a bug.
 */
export function assertExecutionUnchanged(
  before: SessionExecutionBinding,
  after: SessionExecutionBinding
): void {
  if (before.hostId !== after.hostId) throw new ExecutionImmutableError('hostId')
  if (before.mode !== after.mode) throw new ExecutionImmutableError('mode')
}

// ─── Legacy Worktrees preference ─────────────────────────────────────────────

/** Settings › Source control › Worktrees before execution modes: 'auto' followed GitButler. */
export type LegacyWorktreesPreference = 'auto' | 'on' | 'off'

export function isLegacyWorktreesPreference(value: unknown): value is LegacyWorktreesPreference {
  return value === 'auto' || value === 'on' || value === 'off'
}

/** What the host knew about GitButler when 'auto' was read. */
export type LegacyGitButlerState = 'supported' | 'outdated' | 'missing' | 'unavailable'

export type LegacyHost = Readonly<{
  /** `process.platform` of the machine the preference applied to. */
  platform: string
  gitbutler: LegacyGitButlerState
}>

/**
 * The mode the legacy preference meant on its host: 'on' is Worktree, 'off' is Local; 'auto' was
 * Local with a GitButler Adea can drive and Worktree without one. Windows has no GitButler
 * integration, so 'auto' there was Worktree and stays Worktree (what Windows users have today);
 * Local itself is still available on Windows. Never Sandbox.
 */
export function legacyWorktreesExecutionMode(
  preference: LegacyWorktreesPreference,
  host: LegacyHost
): 'local' | 'worktree' {
  if (preference === 'on') return 'worktree'
  if (preference === 'off') return 'local'
  if (host.platform === 'win32') return 'worktree'
  return host.gitbutler === 'supported' ? 'local' : 'worktree'
}

/** The legacy switch that keeps an older host behaving as a chosen mode does. */
export function legacyWorktreesFor(mode: ExecutionMode): 'on' | 'off' | undefined {
  if (mode === 'local') return 'off'
  if (mode === 'worktree') return 'on'
  return undefined
}

/** A machine's stored execution settings. */
export type MachineExecutionPreference = Readonly<{
  /** The chosen default; null until the person (or a migration) chose one. */
  executionMode: ExecutionMode | null
  /** The legacy switch, read only while no default is stored. */
  worktrees?: LegacyWorktreesPreference
}>

/**
 * A machine's default as it stands: the stored one, else what the legacy switch meant on that
 * host. Reading it never writes, so it is the same on every read (idempotent) and nothing changes
 * for someone who never opens the new settings.
 */
export function machineDefaultExecutionMode(
  preference: MachineExecutionPreference,
  host: LegacyHost
): ResolvedMachineDefault {
  if (preference.executionMode !== null) return { mode: preference.executionMode, origin: 'stored' }
  return {
    mode: legacyWorktreesExecutionMode(preference.worktrees ?? 'auto', host),
    origin: 'legacy',
  }
}

export type ResolvedMachineDefault = Readonly<{
  mode: ExecutionMode
  /** `legacy`: derived from the old Worktrees switch, not stored yet. */
  origin: 'stored' | 'legacy'
}>

/** One workspace's legacy choice and the projects it covered on this machine. */
export type LegacyWorkspaceChoice = Readonly<{
  workspaceId: string
  preference: LegacyWorktreesPreference
  projectIds: readonly string[]
}>

export type ExecutionModeMigrationPlan = Readonly<{
  /** The machine default to store, or undefined when one is already stored. */
  machineDefault?: ExecutionMode
  /** Projects whose workspace chose differently: stored as project overrides. */
  projectOverrides: readonly Readonly<{ projectId: string; mode: ExecutionMode }>[]
}>

/**
 * Folds legacy Worktrees choices into a machine default plus project overrides. The machine
 * default is what the current workspace meant (else the most common meaning, Worktree on a tie);
 * each project of a workspace that meant something else keeps that behaviour as its own override,
 * unless it already has one. Running it again after it was applied plans nothing (idempotent).
 */
export function planExecutionModeMigration(input: {
  storedDefault: ExecutionMode | null
  host: LegacyHost
  currentWorkspaceId?: string
  choices: readonly LegacyWorkspaceChoice[]
  /** Projects that already have an override; never replaced. */
  existingOverrides: ReadonlySet<string>
}): ExecutionModeMigrationPlan {
  const meanings = input.choices.map((choice) => ({
    choice,
    mode: legacyWorktreesExecutionMode(choice.preference, input.host),
  }))
  let machineDefault: ExecutionMode
  if (input.storedDefault !== null) machineDefault = input.storedDefault
  else {
    const current = meanings.find(({ choice }) => choice.workspaceId === input.currentWorkspaceId)
    if (current) machineDefault = current.mode
    else {
      const local = meanings.filter(({ mode }) => mode === 'local').length
      machineDefault = local > meanings.length - local ? 'local' : FALLBACK_EXECUTION_MODE
    }
  }
  const projectOverrides: { projectId: string; mode: ExecutionMode }[] = []
  const planned = new Set<string>()
  for (const { choice, mode } of meanings) {
    if (mode === machineDefault) continue
    for (const projectId of choice.projectIds) {
      if (input.existingOverrides.has(projectId) || planned.has(projectId)) continue
      planned.add(projectId)
      projectOverrides.push({ projectId, mode })
    }
  }
  return {
    ...(input.storedDefault === null ? { machineDefault } : {}),
    projectOverrides,
  }
}

// ─── Capability and readiness ────────────────────────────────────────────────

/** Why a mode cannot run on a machine at all. */
export type ExecutionUnsupportedReason =
  /** The platform cannot run it. */
  | 'platform'
  /** This kind of machine connection cannot run it yet (an SSH machine's worktrees). */
  | 'host_kind'
  /** No provider for the mode is registered on the machine. */
  | 'provider_unavailable'
  /** The machine's default rules it out: GitButler manages the checkout, so no new worktrees. */
  | 'machine_mode'
  /** The machine cannot be asked right now; its last known state is shown as stale. */
  | 'host_offline'

export type ExecutionModeCapability =
  | Readonly<{ mode: ExecutionMode; state: 'ready'; note?: string }>
  | Readonly<{
      mode: ExecutionMode
      state: 'needs_setup'
      /** The prerequisites to install, by their `MachinePrerequisites` ids. */
      prerequisites: readonly string[]
      hint: string
    }>
  | Readonly<{
      mode: ExecutionMode
      state: 'unsupported'
      reason: ExecutionUnsupportedReason
      hint: string
    }>

/** What the capability rules need to know about a machine. */
export type ExecutionHostFacts = Readonly<{
  hostId: FolderHostId
  /** `process.platform`, when known. */
  platform?: string
  /** Whether the machine answers now; an unreachable one is never written to. */
  reachable: boolean
  /** GitButler manages the checkout (Local with GitButler is the default): no new worktrees. */
  gitButlerMode?: boolean
  /** Sandbox's provider readiness, when a provider is registered for the machine. */
  sandbox?: ExecutionModeCapability
}>

/**
 * Said wherever Local is offered (adea#327): its sessions and panes share one folder, so they see
 * each other's changes as they happen. GitButler branches keep commits apart, not files.
 */
export const LOCAL_SHARED_FOLDER_NOTE = "Sessions share this folder and see each other's changes."

/**
 * Each mode's capability on a machine, as far as the shipped providers go: this computer runs
 * Local and Worktree on every OS (GitButler only improves Local, and only where it runs); SSH and directly paired machines run Local in their
 * approved roots; Sandbox needs a registered provider. Unknown capability is never "ready".
 */
export function executionCapabilities(
  facts: ExecutionHostFacts
): Readonly<Record<ExecutionMode, ExecutionModeCapability>> {
  const parsed = parseFolderHostId(facts.hostId)
  const offline = (mode: ExecutionMode): ExecutionModeCapability => ({
    mode,
    state: 'unsupported',
    reason: 'host_offline',
    hint: 'This machine is offline.',
  })
  const sandbox: ExecutionModeCapability = facts.sandbox ?? {
    mode: 'sandbox',
    state: 'unsupported',
    reason: 'provider_unavailable',
    hint: 'Sandboxes are not available on this machine yet.',
  }
  if (!facts.reachable)
    return { local: offline('local'), worktree: offline('worktree'), sandbox: offline('sandbox') }
  if (parsed?.kind === 'local') {
    return {
      local: { mode: 'local', state: 'ready', note: LOCAL_SHARED_FOLDER_NOTE },
      worktree: facts.gitButlerMode
        ? {
            mode: 'worktree',
            state: 'unsupported',
            reason: 'machine_mode',
            hint: 'GitButler manages this checkout. Make Worktree the default to use worktrees.',
          }
        : { mode: 'worktree', state: 'ready' },
      sandbox,
    }
  }
  return {
    local: { mode: 'local', state: 'ready', note: LOCAL_SHARED_FOLDER_NOTE },
    worktree: {
      mode: 'worktree',
      state: 'unsupported',
      reason: 'host_kind',
      hint: 'Worktrees run on this computer only for now.',
    },
    sandbox,
  }
}

// ─── Provider contract (#327 Local, #328 Worktree, #329 Sandbox) ─────────────

/** Where a session's files and processes are. */
export type SessionExecutionResource =
  | Readonly<{ kind: 'checkout'; worktreeId: string; path: string; branch?: string }>
  | Readonly<{ kind: 'worktree'; worktreeId: string; path: string; branch?: string }>
  | Readonly<{
      kind: 'sandbox'
      sandboxId: string
      /** The sandbox's own name, shown in the tab tooltip. */
      name: string
      /** The working directory inside the guest; never a path on the host. */
      guestPath: string
    }>

export type ExecutionContextState =
  | 'preparing'
  | 'booting'
  | 'ready'
  | 'offline'
  /** Its processes ended (a stop, or a sandbox stopped under it); the resource is kept. */
  | 'stopped'
  | 'failed'
  | 'archived'
  | 'unknown'

/**
 * The execution context every Dev tool routes through (#338): one per session, host-authoritative
 * and generation-fenced. Terminals, harnesses, files, search, git, watchers and previews read the
 * resource from here, never from a client path.
 */
export type SessionExecutionContext = Readonly<{
  sessionId: string
  projectId: string
  hostId: FolderHostId
  mode: ExecutionMode
  resource: SessionExecutionResource
  state: ExecutionContextState
  /** Bumped on every host-side change; a reply for an older generation is discarded. */
  generation: number
}>

export type ExecutionErrorCode =
  | 'unsupported_mode'
  | 'prerequisite_missing'
  | 'host_offline'
  | 'host_read_only'
  | 'context_unavailable'
  | 'stale_context'
  | 'immutable_execution'
  | 'provider_failed'

export class ExecutionError extends Error {
  constructor(
    readonly code: ExecutionErrorCode,
    message: string,
    readonly retryable = false
  ) {
    super(message)
    this.name = 'ExecutionError'
  }
}

/**
 * The context, when a tool may use it now. A context that is not ready is refused with a typed
 * error; there is no fallback to the base checkout, the controlling device or another host.
 */
export function routableExecutionContext(
  context: SessionExecutionContext | undefined,
  expectedGeneration?: number
): SessionExecutionContext {
  if (!context) throw new ExecutionError('context_unavailable', 'the session has no context')
  if (expectedGeneration !== undefined && context.generation !== expectedGeneration)
    throw new ExecutionError('stale_context', 'the session context changed', true)
  if (context.state === 'ready') return context
  if (context.state === 'offline')
    throw new ExecutionError('host_offline', 'the session machine is offline', true)
  if (context.state === 'preparing' || context.state === 'booting')
    throw new ExecutionError('context_unavailable', 'the session is still starting', true)
  throw new ExecutionError('context_unavailable', `the session is ${context.state}`)
}

/** What a provider is asked to make for a new session. */
export type ExecutionPrepareRequest = Readonly<{
  sessionId: string
  projectId: string
  hostId: FolderHostId
  /** The project's base folder on that host. */
  basePath: string
  /** A branch or worktree name the person chose, when they chose one. */
  name?: string
  signal?: AbortSignal
}>

/**
 * One mode's provider on one machine. Providers own their resources' lifecycle: closing a pane or
 * detaching a client is not stopping, stopping is not archiving, and archiving is not deleting.
 * A provider never moves a session to another mode or host, and never discards dirty or unpushed
 * work silently.
 */
export interface ExecutionProvider {
  readonly mode: ExecutionMode
  capability(facts: ExecutionHostFacts): Promise<ExecutionModeCapability>
  prepare(request: ExecutionPrepareRequest): Promise<SessionExecutionContext>
  /** The context after a reconnect: the exact resource, or a non-ready state. */
  resume(context: SessionExecutionContext): Promise<SessionExecutionContext>
  stop(context: SessionExecutionContext): Promise<SessionExecutionContext>
  archive(context: SessionExecutionContext): Promise<SessionExecutionContext>
  /** Removes the resource; refuses with `provider_failed` while it holds unsaved work. */
  remove(context: SessionExecutionContext): Promise<void>
}

/** One provider per mode; asking for a mode nobody provides is `unsupported_mode`. */
export function createExecutionProviderRegistry() {
  const providers = new Map<ExecutionMode, ExecutionProvider>()
  return Object.freeze({
    register(provider: ExecutionProvider): () => void {
      if (providers.has(provider.mode))
        throw new Error(`an execution provider for ${provider.mode} is already registered`)
      providers.set(provider.mode, provider)
      return () => {
        if (providers.get(provider.mode) === provider) providers.delete(provider.mode)
      }
    },
    has: (mode: ExecutionMode) => providers.has(mode),
    get(mode: ExecutionMode): ExecutionProvider {
      const provider = providers.get(mode)
      if (!provider)
        throw new ExecutionError('unsupported_mode', `no ${mode} provider on this machine`)
      return provider
    },
  })
}

export type ExecutionProviderRegistry = ReturnType<typeof createExecutionProviderRegistry>

// ─── Presentation ────────────────────────────────────────────────────────────

export const EXECUTION_MODE_LABELS: Readonly<Record<ExecutionMode, string>> = {
  local: 'Local',
  worktree: 'Worktree',
  sandbox: 'Sandbox',
}

export const EXECUTION_MODE_DESCRIPTIONS: Readonly<Record<ExecutionMode, string>> = {
  local: 'Works in the project folder. Best with GitButler.',
  worktree: 'Each session gets its own git worktree.',
  sandbox: 'Each session runs in an isolated sandbox.',
}
