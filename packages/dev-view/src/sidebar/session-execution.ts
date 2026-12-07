/*
 * How New session decides where a session runs (adea#325), for the sidebar on This computer:
 * a one-shot choice from the New session menu, else the project's override, else the machine's
 * default. The machine's default is the stored Execution choice, else what the earlier Worktrees
 * switch meant (the host's effective `worktrees`). Whether each mode can start comes from the
 * shared capability rules, so the menu, the + and Settings agree.
 */
import type { GitButlerState } from '@adea-ai/types/dev-runtime'
import {
  executionCapabilities,
  resolveExecutionMode,
  sessionExecutionMode,
  type ExecutionMode,
  type ExecutionModeCapability,
  type ExecutionModeSource,
} from '@adea-ai/types/execution-mode'
import { LOCAL_FOLDER_HOST_ID } from '@adea-ai/types/machine-host'

import type { MachinePrerequisiteSnapshot } from '@adea-ai/types/machine-prerequisites'

import { legacyGitButler, localPlatform, withPrerequisites } from '../machines/machine-execution'

export type NewSessionExecution = Readonly<{
  mode: ExecutionMode
  source: ExecutionModeSource
  /** The machine's default, which the menu marks. */
  machineDefault: ExecutionMode
  /** The project's default (its override, else the machine's): what + starts. */
  projectDefault: ExecutionMode
  capabilities: Readonly<Record<ExecutionMode, ExecutionModeCapability>>
}>

/** This computer's default mode as the sidebar knows it. */
export function localMachineDefault(
  gitbutler: GitButlerState | undefined,
  worktreesOff: boolean
): ExecutionMode {
  return gitbutler?.executionMode ?? (worktreesOff ? 'local' : 'worktree')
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
      hint: item.detail ?? 'Docker Sandboxes cannot run on this machine.',
    }
  const hint =
    item.state === 'installing'
      ? 'Docker Sandboxes is installing.'
      : item.state === 'outdated'
        ? 'Update Docker Sandboxes.'
        : item.state === 'missing' && !item.detail
          ? 'Install Docker Sandboxes.'
          : (item.detail ?? 'Docker Sandboxes did not answer.')
  return { mode: 'sandbox', state: 'needs_setup', prerequisites: ['docker-sandboxes'], hint }
}

export function newSessionExecution(
  input: Readonly<{
    gitbutler: GitButlerState | undefined
    worktreesOff: boolean
    projectOverride?: ExecutionMode | undefined
    sessionOverride?: ExecutionMode | undefined
    browserPlatform?: string | undefined
    /** This computer's prerequisites (#330): a mode still missing one needs setup first. */
    prerequisites?: MachinePrerequisiteSnapshot | undefined
  }>
): NewSessionExecution {
  const machineDefault = localMachineDefault(input.gitbutler, input.worktreesOff)
  const resolved = resolveExecutionMode({
    sessionOverride: input.sessionOverride,
    projectOverride: input.projectOverride,
    machineDefault,
  })
  const projectDefault = resolveExecutionMode({
    projectOverride: input.projectOverride,
    machineDefault,
  }).mode
  const gitbutler = input.gitbutler
  const sandbox = sandboxCapabilityOf(input.prerequisites)
  return {
    ...resolved,
    machineDefault,
    projectDefault,
    capabilities: withPrerequisites(
      executionCapabilities({
        hostId: LOCAL_FOLDER_HOST_ID,
        platform: localPlatform(gitbutler, input.browserPlatform),
        reachable: true,
        gitButlerMode: input.worktreesOff && legacyGitButler(gitbutler) === 'supported',
        ...(sandbox ? { sandbox } : {}),
      }),
      input.prerequisites
    ),
  }
}

/**
 * The mode a session's tab shows: the one the host recorded at creation, else (a session made
 * before modes were recorded) what its checkout is: the project's own folder is Local, any other
 * worktree is Worktree.
 */
export function sessionTabMode(
  recorded: ExecutionMode | undefined,
  worktreeKind: 'primary' | 'managed' | 'external' | undefined
): ExecutionMode | undefined {
  return sessionExecutionMode({ executionMode: recorded }, worktreeKind)
}
