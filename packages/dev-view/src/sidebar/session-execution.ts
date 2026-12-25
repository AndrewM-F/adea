/*
 * How New session decides where a session runs (adea#325), for the sidebar:
 * a one-shot choice from the New session menu, else the project's override, else the machine's
 * default. The machine's default is the stored Execution choice, else what the earlier Worktrees
 * switch meant (the host's effective `worktrees`). Whether each mode can start comes from the
 * shared capability rules, so the menu, the + and Settings agree. A project whose folder is on
 * another machine (an SSH machine's approved folder) asks that machine's rules instead: Local there,
 * Worktree and Sandbox unavailable with their reasons, never This computer's (adea#347).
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
import { lockedReviewCapability, type LockedReviewCapability } from '@adea-ai/types/locked-review'
import { LOCAL_FOLDER_HOST_ID, type FolderHostId } from '@adea-ai/types/machine-host'

import type { MachinePrerequisiteSnapshot } from '@adea-ai/types/machine-prerequisites'

import {
  legacyGitButler,
  localPlatform,
  sandboxCapabilityOf,
  withPrerequisites,
} from '../machines/machine-execution'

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

export function newSessionExecution(
  input: Readonly<{
    gitbutler: GitButlerState | undefined
    worktreesOff: boolean
    projectOverride?: ExecutionMode | undefined
    sessionOverride?: ExecutionMode | undefined
    browserPlatform?: string | undefined
    /** This computer's prerequisites (#330): a mode still missing one needs setup first. */
    prerequisites?: MachinePrerequisiteSnapshot | undefined
    /**
     * The machine the session would start on, when it is not This computer: the machine of the
     * folder New session starts in, and whether it answers now.
     */
    host?: Readonly<{ hostId: FolderHostId; reachable: boolean }> | undefined
  }>
): NewSessionExecution {
  const host = input.host
  if (host && host.hostId !== LOCAL_FOLDER_HOST_ID) {
    // A machine's folder runs Local only (its terminals run there); the project's override still
    // shows as its default, and the menu says why it cannot start.
    const machineDefault: ExecutionMode = 'local'
    return {
      ...resolveExecutionMode({
        sessionOverride: input.sessionOverride,
        projectOverride: input.projectOverride,
        machineDefault,
      }),
      machineDefault,
      projectDefault: resolveExecutionMode({
        projectOverride: input.projectOverride,
        machineDefault,
      }).mode,
      capabilities: executionCapabilities({ hostId: host.hostId, reachable: host.reachable }),
    }
  }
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
 * Whether a locked review (adea#452) can start on This computer, by the rule its host applies
 * again when the session is created. Undefined until the prerequisites answer.
 */
export function newLockedReview(
  prerequisites: MachinePrerequisiteSnapshot | undefined
): LockedReviewCapability | undefined {
  if (!prerequisites) return undefined
  const runner = prerequisites.items.find((item) => item.id === 'docker-sandboxes')
  return lockedReviewCapability({
    hostId: LOCAL_FOLDER_HOST_ID,
    reachable: true,
    mode: 'sandbox',
    sandboxReady: runner?.state === 'ready',
    ...prerequisites.host,
    ...(runner?.version ? { runnerVersion: runner.version } : {}),
  })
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
