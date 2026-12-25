/*
 * Settings › Machines (adea#337): the machines a person can configure, and each one's execution
 * settings (adea#325). Pure reads and typed writes over the Dev Runtime and the device's own
 * preferences; the pages render what this returns.
 *
 * Every value has one owner. This computer's default mode is its own desktop preference (the
 * shell's `preferences.json`, which it applies to sessions). An SSH or directly paired machine's
 * default lives in this computer's record for that machine (`dev.machine.describe`), since this
 * computer is the one that starts sessions there. A project's override is its binding in this
 * computer's register (`dev.project.update`). Nothing here is a global preference.
 */
import { createSignal } from 'solid-js'
import type {
  DevCommand,
  DevError,
  DevOperation,
  DevReply,
  DirectMachine,
  GitButlerState,
  Machine,
  MachineHarness,
  MachineKind,
  MachineRoot,
  PeerMachine,
  Project,
  Scope,
} from '@adea-ai/types/dev-runtime'
import {
  executionCapabilities,
  legacyWorktreesFor,
  machineDefaultExecutionMode,
  type ExecutionMode,
  type ExecutionModeCapability,
  type LegacyGitButlerState,
  type LegacyWorktreesPreference,
} from '@adea-ai/types/execution-mode'
import { LOCAL_FOLDER_HOST_ID, type FolderHostId } from '@adea-ai/types/machine-host'
import {
  missingPrerequisites,
  type MachinePrerequisiteSnapshot,
} from '@adea-ai/types/machine-prerequisites'

import { buildDevCommand } from '../browser/command'
import type { DevRuntimeService } from '../platform'
import { localOsName, resolveHostDisplay, type HostReach } from './host-display'
import {
  buildMachineDirectory,
  hasMachinePages,
  routeSummary,
  type DirectoryInput,
  type DirectoryStatus,
} from './machine-directory'

/** One machine Settings › Machines can configure. */
export type MachineTarget = Readonly<{
  /** The stable machine id: the folder host id every record uses (the directory row's id). */
  id: FolderHostId
  /** Every route's own id, so a page opened for `ssh:devbox` finds a machine also paired. */
  aliases: readonly string[]
  title: string
  kind: MachineKind
  /** OS and the ways it is reached, as Your machines shows them. */
  descriptor: string | null
  reach: HostReach
  off: boolean
  /** The default stored for it here; this computer's comes from its preferences instead. */
  storedMode?: ExecutionMode
  ssh?: string
  directId?: string
}>

const DIRECTORY_REACH: Readonly<Record<DirectoryStatus, HostReach>> = {
  here: 'here',
  online: 'reachable',
  connecting: 'connecting',
  unknown: 'unknown',
  needs_login: 'needs_login',
  pending: 'unreachable',
  offline: 'unreachable',
  revoked: 'unreachable',
  nearby: 'unreachable',
}

/**
 * The machines the target selector offers, from the one machine directory (adea#331): This
 * computer first, then every added machine however it is reached (SSH, paired directly, on the
 * person's account), a machine reached two ways being one target. Machines only seen nearby, still
 * waiting for approval, or revoked have no pages and are left out.
 */
export function machineTargets(
  input: DirectoryInput & Readonly<{ localPlatform?: string }>
): readonly MachineTarget[] {
  const local = resolveHostDisplay({
    hostId: LOCAL_FOLDER_HOST_ID,
    os: localOsName(input.localPlatform),
  })
  const { localPlatform: _platform, ...directory } = input
  return buildMachineDirectory(directory)
    .filter((entry) => entry.status === 'here' || hasMachinePages(entry))
    .map((entry): MachineTarget => {
      if (entry.status === 'here')
        return {
          id: LOCAL_FOLDER_HOST_ID,
          aliases: entry.aliases,
          title: local.title,
          kind: local.kind,
          descriptor: local.descriptorLine,
          reach: 'here',
          off: false,
        }
      let ssh: Machine | undefined
      let direct: DirectMachine | undefined
      for (const route of entry.routes) {
        if (route.via === 'ssh') ssh ??= route.machine
        if (route.via === 'direct') direct ??= route.machine
      }
      const storedMode = direct?.executionMode ?? ssh?.executionMode
      const reach = DIRECTORY_REACH[entry.status]
      return {
        id: entry.id as FolderHostId,
        aliases: entry.aliases,
        title: entry.title,
        kind: entry.kind,
        descriptor: routeSummary(entry) || null,
        reach,
        off: reach === 'unreachable',
        ...(ssh ? { ssh: ssh.name } : {}),
        ...(direct ? { directId: direct.id } : {}),
        ...(storedMode !== undefined ? { storedMode } : {}),
      }
    })
}

/** The target a machine id names, by its own id or any of its routes' ids. */
export function findMachineTarget(
  targets: readonly MachineTarget[],
  id: string
): MachineTarget | undefined {
  return (
    targets.find((target) => target.id === id) ??
    targets.find((target) => target.aliases.includes(id))
  )
}

/**
 * Whether this computer stores the target's default mode: This computer, or a machine it starts
 * sessions on over SSH or a direct pairing. An account machine starts its own sessions, so its
 * default is set on that machine.
 */
export function executionAccess(target: MachineTarget, access: MachineAccess): MachineAccess {
  if (!access.writable || target.id === LOCAL_FOLDER_HOST_ID) return access
  if (target.ssh !== undefined || target.directId !== undefined) return access
  return {
    writable: false,
    why: `${target.title} keeps its own execution settings. Change them in ADEA on that machine.`,
  }
}

/** Whether the machine answers for its prerequisites: ADEA does not run on one added over SSH. */
export const hasPrerequisites = (target: Pick<MachineTarget, 'id'>): boolean =>
  !target.id.startsWith('ssh:')

/** Whether the target's settings can change now, and why not when they cannot. */
export type MachineAccess =
  | Readonly<{ writable: true }>
  | Readonly<{ writable: false; why: string }>

export function machineAccess(
  target: MachineTarget | undefined,
  runtimeReady: boolean
): MachineAccess {
  if (!target) return { writable: false, why: 'That machine is no longer listed.' }
  if (target.id === LOCAL_FOLDER_HOST_ID) return { writable: true }
  if (!runtimeReady)
    return { writable: false, why: 'Other machines need ADEA Desktop on this computer.' }
  if (target.off)
    return {
      writable: false,
      why: `${target.title} can't be reached. Reconnect it in Your machines to change its settings.`,
    }
  return { writable: true }
}

/**
 * Answers for a machine are applied only while it is still the selected one: switching machines
 * mid-request discards the old machine's answer instead of showing it under the new one.
 */
export function createMachineFence() {
  let generation = 0
  let machineId: string | undefined
  return Object.freeze({
    begin(id: string) {
      generation += 1
      machineId = id
      const mine = generation
      return { current: () => mine === generation && machineId === id }
    },
  })
}

/** This computer's execution preferences, as the device's settings provider holds them. */
export type LocalExecutionPreferences = Readonly<{
  read(): Promise<
    Readonly<{ executionMode: ExecutionMode | null; worktrees: LegacyWorktreesPreference }>
  >
  write(
    patch: Readonly<{ executionMode: ExecutionMode; worktrees?: 'on' | 'off' }>
  ): Promise<unknown>
}>

export type MachineExecutionSnapshot = Readonly<{
  machineId: FolderHostId
  defaultMode: ExecutionMode
  /** `legacy`: what the old Worktrees switch means here; nothing is stored until a choice. */
  origin: 'stored' | 'legacy'
  capabilities: Readonly<Record<ExecutionMode, ExecutionModeCapability>>
  /**
   * What a project's override can choose under the current default. Unlike the machine's own
   * default (choosing Worktree there takes GitButler off the checkout), an override leaves the
   * default as it is, so while GitButler manages the checkout Worktree is unavailable with its
   * reason, as New session would refuse it (#336 Q10). The same as `capabilities` otherwise.
   */
  projectCapabilities: Readonly<Record<ExecutionMode, ExecutionModeCapability>>
  /** This computer's GitButler state, when the runtime reported one. */
  gitbutler?: GitButlerState
}>

/** What GitButler's state says about 'auto' on this host. */
export function legacyGitButler(state: GitButlerState | undefined): LegacyGitButlerState {
  const installation = state?.gitbutler
  if (!installation || installation.state === 'missing') return 'missing'
  if (installation.state === 'unavailable') return 'unavailable'
  return installation.supported ? 'supported' : 'outdated'
}

/** This computer's platform: Windows when the runtime says GitButler can't run on it, else the browser's. */
export function localPlatform(state: GitButlerState | undefined, browserPlatform?: string): string {
  const installation = state?.gitbutler
  if (installation?.state === 'unavailable' && installation.reason === 'unsupported_platform')
    return 'win32'
  const os = localOsName(browserPlatform)
  return os === 'macOS' ? 'darwin' : os === 'Windows' ? 'win32' : os === 'Linux' ? 'linux' : ''
}

/** The selected machine's default and what each mode can do there. */
export async function readMachineExecution(
  target: MachineTarget,
  deps: Readonly<{
    local: LocalExecutionPreferences
    gitbutlerStatus?: () => Promise<GitButlerState>
    browserPlatform?: string
    /** A registered sandbox provider's readiness on the machine. */
    sandbox?: ExecutionModeCapability
  }>
): Promise<MachineExecutionSnapshot> {
  if (target.id !== LOCAL_FOLDER_HOST_ID) {
    const capabilities = executionCapabilities({
      hostId: target.id,
      reachable: !target.off,
      ...(deps.sandbox ? { sandbox: deps.sandbox } : {}),
    })
    return {
      machineId: target.id,
      defaultMode: target.storedMode ?? 'local',
      origin: target.storedMode ? 'stored' : 'legacy',
      capabilities,
      projectCapabilities: capabilities,
    }
  }
  const [preference, gitbutler] = await Promise.all([
    deps.local.read(),
    deps.gitbutlerStatus?.().catch(() => undefined),
  ])
  const platform = localPlatform(gitbutler, deps.browserPlatform)
  const resolved = machineDefaultExecutionMode(preference, {
    platform,
    gitbutler: legacyGitButler(gitbutler),
  })
  const facts = {
    hostId: target.id,
    platform,
    reachable: true,
    ...(deps.sandbox ? { sandbox: deps.sandbox } : {}),
  }
  return {
    machineId: target.id,
    defaultMode: resolved.mode,
    origin: resolved.origin,
    // Settings chooses the machine's next default. GitButler holds worktrees
    // off under the current Local default, but must not block changing it.
    capabilities: executionCapabilities(facts),
    // A project override keeps that default, so GitButler's hold applies to it: the host's own
    // answer, worktrees off with a GitButler ADEA drives (what New session checks).
    projectCapabilities: executionCapabilities({
      ...facts,
      gitButlerMode:
        resolved.mode === 'local' &&
        gitbutler?.worktrees === false &&
        legacyGitButler(gitbutler) === 'supported',
    }),
    ...(gitbutler ? { gitbutler } : {}),
  }
}

export class MachineSettingsError extends Error {
  constructor(
    readonly code: DevError['code'] | 'read_only' | 'unsupported',
    message: string
  ) {
    super(message)
    this.name = 'MachineSettingsError'
  }
}

async function execute<T>(
  runtime: DevRuntimeService | undefined,
  operation: DevOperation,
  body: Record<string, unknown>,
  resource?: { kind: string; id: string; generation: number }
): Promise<T> {
  const scope = runtime?.preferenceScope?.()
  if (!runtime || !scope || runtime.state().status !== 'ready')
    throw new MachineSettingsError('unavailable', 'The local runtime is not ready.')
  const reply = await runtime.execute(
    buildDevCommand({
      operation,
      scope,
      body,
      ...(resource ? { resource } : {}),
    })
  )
  if (!reply.ok) throw new MachineSettingsError(reply.error.code, reply.error.message)
  return reply.value as T
}

/**
 * Stores a machine's default. A mode the machine cannot run is refused before anything is
 * written, and an unreachable machine is never written to. This computer also gets the legacy
 * switch that keeps an older shell behaving the same.
 */
export async function writeMachineDefault(
  target: MachineTarget,
  mode: ExecutionMode,
  snapshot: MachineExecutionSnapshot,
  deps: Readonly<{ local: LocalExecutionPreferences; runtime?: DevRuntimeService }>,
  access: MachineAccess
): Promise<void> {
  if (!access.writable) throw new MachineSettingsError('read_only', access.why)
  const capability = snapshot.capabilities[mode]
  if (capability.state === 'unsupported')
    throw new MachineSettingsError('unsupported', capability.hint)
  if (target.id === LOCAL_FOLDER_HOST_ID) {
    const worktrees = legacyWorktreesFor(mode)
    await deps.local.write({ executionMode: mode, ...(worktrees ? { worktrees } : {}) })
    return
  }
  await execute(deps.runtime, 'dev.machine.describe', {
    ...(target.ssh !== undefined ? { name: target.ssh } : { directId: target.directId }),
    executionMode: mode,
  })
}

/** The projects bound on this computer, with their overrides. */
export async function listProjectOverrides(
  runtime: DevRuntimeService | undefined
): Promise<readonly Project[]> {
  const page = await execute<{ items: readonly Project[] }>(runtime, 'dev.project.list', {})
  return (page?.items ?? []).filter((project) => project.lifecycle !== 'archived')
}

// Settings and the Dev view share one runtime, but the sidebar reads a project's override from
// its projection: without a reload, New session kept the mode it read before the change (#336 Q10).
const [overrideRevision, setOverrideRevision] = createSignal(0)

/** Bumps whenever a project's override changes, so Dev reloads its projection. */
export const projectOverridesRevision = overrideRevision

/** Sets a project's override, or with null goes back to the machine default. */
export async function setProjectOverride(
  runtime: DevRuntimeService | undefined,
  project: Pick<Project, 'id' | 'version'>,
  mode: ExecutionMode | null
): Promise<Project> {
  const scope = runtime?.preferenceScope?.()
  if (!runtime || !scope || runtime.state().status !== 'ready')
    throw new MachineSettingsError('unavailable', 'The local runtime is not ready.')
  return saveProjectExecutionMode((command) => runtime.execute(command), scope, project, mode)
}

/**
 * The same write over a bare command channel (the project settings dialog has one): the project's
 * override, or with null its machine default. Dev reloads its projection after it.
 */
export async function saveProjectExecutionMode(
  run: (command: DevCommand) => Promise<DevReply>,
  scope: Scope,
  project: Pick<Project, 'id' | 'version'>,
  mode: ExecutionMode | null
): Promise<Project> {
  const reply = await run(
    buildDevCommand({
      operation: 'dev.project.update',
      scope,
      body: {
        projectId: project.id,
        expectedVersion: project.version,
        patch: { executionMode: mode },
      },
      resource: { kind: 'project', id: project.id, generation: project.version },
    })
  )
  if (!reply.ok) throw new MachineSettingsError(reply.error.code, reply.error.message)
  setOverrideRevision((count) => count + 1)
  return reply.value as Project
}

/** The machines this computer lists (SSH, paired and account machines), for the target selector. */
export async function listMachines(runtime: DevRuntimeService | undefined): Promise<{
  ssh: readonly Machine[]
  direct: readonly DirectMachine[]
  peers: readonly PeerMachine[]
  /** A list could not be read, so a machine missing here may still be there. */
  incomplete: boolean
}> {
  let incomplete = false
  const list = async <T>(operation: DevOperation): Promise<readonly T[]> => {
    try {
      return (await execute<{ items: readonly T[] }>(runtime, operation, {}))?.items ?? []
    } catch (error) {
      // A runtime without that kind of machine (client-only, no Core) has none to list.
      if (!(error instanceof MachineSettingsError && error.code === 'capability_unavailable'))
        incomplete = true
      return []
    }
  }
  const [ssh, direct, peers] = await Promise.all([
    list<Machine>('dev.machine.list'),
    list<DirectMachine>('dev.machine.directList'),
    list<PeerMachine>('dev.peer.list'),
  ])
  return { ssh, direct, peers, incomplete }
}

/** An SSH machine's harnesses, as `dev.machine.harnesses` finds them there. */
export async function listMachineHarnesses(
  runtime: DevRuntimeService | undefined,
  machine: string
): Promise<readonly MachineHarness[]> {
  const page = await execute<{ items: readonly MachineHarness[] }>(
    runtime,
    'dev.machine.harnesses',
    { machine }
  )
  return page?.items ?? []
}

/** The folders a person approved on an SSH machine. */
export async function listMachineRoots(
  runtime: DevRuntimeService | undefined,
  machine: string
): Promise<readonly MachineRoot[]> {
  const page = await execute<{ items: readonly MachineRoot[] }>(runtime, 'dev.machine.roots', {
    machine,
  })
  return page?.items ?? []
}

/**
 * Sandbox on This computer from its Docker Sandboxes prerequisite (#330), as the host's Sandbox
 * provider reads the same check (adea#329): ready starts; anything else needs setup with its one
 * line, or cannot run here at all. No answer leaves Sandbox off rather than guessing.
 */
export function sandboxCapabilityOf(
  snapshot: MachinePrerequisiteSnapshot | undefined
): ExecutionModeCapability | undefined {
  const item = snapshot?.items.find((entry) => entry.id === 'docker-sandboxes')
  if (!item) return undefined
  if (item.state === 'ready') return { mode: 'sandbox', state: 'ready' }
  if (item.state === 'unsupported')
    return {
      mode: 'sandbox',
      state: 'unsupported',
      reason: 'platform',
      hint: item.detail ?? 'Docker Sandboxes cannot run on this computer.',
    }
  const hint =
    item.state === 'installing'
      ? 'Docker Sandboxes is installing.'
      : item.state === 'outdated'
        ? 'Update Docker Sandboxes.'
        : item.state === 'missing' && !item.detail
          ? 'Install Docker Sandboxes.'
          : (item.detail ?? 'Docker Sandboxes did not answer.')
  return {
    mode: 'sandbox',
    state: 'needs_setup',
    prerequisites: ['docker-sandboxes'],
    hint,
  }
}

/**
 * Capabilities with what the machine still lacks (#330): a mode the host can run but whose
 * required prerequisites are not ready needs setup first. An unsupported mode stays unsupported,
 * and a missing snapshot changes nothing (no answer is not a refusal). On This computer, Sandbox
 * with no provider answer reads its Docker Sandboxes check, as New session does: Setup and
 * Settings › Machines read "Not available" with sbx ready otherwise (adea#336).
 */
export function withPrerequisites(
  capabilities: Readonly<Record<ExecutionMode, ExecutionModeCapability>>,
  snapshot: MachinePrerequisiteSnapshot | undefined
): Readonly<Record<ExecutionMode, ExecutionModeCapability>> {
  if (!snapshot) return capabilities
  const unanswered =
    capabilities.sandbox.state === 'unsupported' &&
    capabilities.sandbox.reason === 'provider_unavailable'
  const sandbox =
    unanswered && snapshot.machineId === LOCAL_FOLDER_HOST_ID
      ? (sandboxCapabilityOf(snapshot) ?? capabilities.sandbox)
      : capabilities.sandbox
  const apply = (capability: ExecutionModeCapability): ExecutionModeCapability => {
    if (capability.state !== 'ready') return capability
    const missing = missingPrerequisites(snapshot, capability.mode)
    if (missing.length === 0) return capability
    return {
      mode: capability.mode,
      state: 'needs_setup',
      prerequisites: missing.map((item) => item.id),
      hint: `Needs ${missing.map((item) => item.label).join(' and ')}.`,
    }
  }
  return {
    local: apply(capabilities.local),
    worktree: apply(capabilities.worktree),
    sandbox: apply(sandbox),
  }
}
