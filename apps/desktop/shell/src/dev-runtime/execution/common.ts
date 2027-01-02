// What the Local (adea#327) and Worktree (adea#328) execution providers share on the project's
// host: which machine they serve, how a project's base folder maps to its registered repository,
// how a stored session becomes a context to resume, and how prerequisites gate a mode.
//
// Both providers run here, on the machine that holds the project's folder: every git and
// filesystem step is this host's own. A request for another machine is refused, never served from
// this one.
import { realpathSync } from 'node:fs'

import {
  ExecutionError,
  type ExecutionErrorCode,
  type ExecutionMode,
  type ExecutionModeCapability,
  type SessionExecutionContext,
} from '../../../../../../packages/types/src/execution-mode'
import {
  deviceFolderHostId,
  folderHostForViewer,
  LOCAL_FOLDER_HOST_ID,
  type FolderHostId,
} from '../../../../../../packages/types/src/machine-host'
import type {
  MachinePrerequisite,
  MachinePrerequisites,
} from '../../../../../../packages/types/src/machine-prerequisites'
import type { DevScope } from '../authority'
import type { RepoRecord } from '../worktrees/service'

/** The `MachinePrerequisites` id Local reads for GitButler (adea#330); `git` comes in through each
 *  item's `requiredFor`. */
export const GITBUTLER_PREREQUISITE = 'gitbutler'

/** An ExecutionError that keeps the worktree service's own code and blockers for the UI. */
export class ProviderExecutionError extends ExecutionError {
  constructor(
    code: ExecutionErrorCode,
    message: string,
    readonly providerCode: string,
    readonly blockers: readonly string[] = [],
    retryable = false
  ) {
    super(code, message, retryable)
    this.name = 'ProviderExecutionError'
  }
}

/** This host's id as sessions record it (`device:<runtimeNodeId>`). */
export function ownHostId(scope: DevScope): FolderHostId {
  return deviceFolderHostId(scope.runtimeNodeId)
}

/**
 * The host a request names, as this host: `local` (this computer, as its own UI says it) or this
 * runtime node's device id. Anything else is another machine, which this provider never serves.
 */
export function assertOwnHost(hostId: FolderHostId, scope: DevScope): FolderHostId {
  if (folderHostForViewer(hostId, scope.runtimeNodeId) === LOCAL_FOLDER_HOST_ID)
    return ownHostId(scope)
  throw new ExecutionError(
    'unsupported_mode',
    'this provider runs sessions on its own machine only; the session belongs to another machine'
  )
}

function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    throw new ExecutionError('context_unavailable', 'the project folder is missing on this machine')
  }
}

/** The registered repository whose checkout is `basePath` on this host. */
export function repoForBase(
  repos: readonly RepoRecord[],
  projectId: string,
  basePath: string
): RepoRecord {
  const path = canonical(basePath)
  let fallback: RepoRecord | undefined
  for (const repo of repos) {
    if (repo.canonicalRoot !== path || repo.lifecycle === 'unavailable') continue
    if (repo.projectIds.includes(projectId)) return repo
    fallback ??= repo
  }
  if (fallback) return fallback
  throw new ExecutionError(
    'context_unavailable',
    'the project folder is not registered on this machine'
  )
}

/**
 * A context rebuilt from a stored session (after a restart or reconnect), for `resume` to prove.
 * It is never routable as it is: its state is `unknown` until the provider answers.
 */
export function storedSessionContext(
  session: Readonly<{
    id: string
    projectId: string
    hostId?: FolderHostId | undefined
    executionMode?: ExecutionMode | undefined
    worktreeId?: string | undefined
    folderPath?: string | undefined
  }>,
  scope: DevScope,
  worktreeKind?: 'primary' | 'managed' | 'external'
): SessionExecutionContext | undefined {
  if (!session.worktreeId || !session.folderPath) return undefined
  const mode =
    session.executionMode ??
    (worktreeKind ? (worktreeKind === 'primary' ? 'local' : 'worktree') : undefined)
  if (mode !== 'local' && mode !== 'worktree') return undefined
  return {
    sessionId: session.id,
    projectId: session.projectId,
    hostId: session.hostId ?? ownHostId(scope),
    mode,
    resource: {
      kind: mode === 'local' ? 'checkout' : 'worktree',
      worktreeId: session.worktreeId,
      path: session.folderPath,
    },
    state: 'unknown',
    generation: 0,
  }
}

/** States that keep a mode from starting; `unknown` (not checked yet) does not. */
const BLOCKING: ReadonlySet<MachinePrerequisite['state']> = new Set([
  'missing',
  'outdated',
  'failed',
  'installing',
  'unsupported',
])

/**
 * A ready mode's capability with already-read prerequisites applied, in one
 * pass over the items: the first blocking item names the setup or platform
 * refusal while the hint keeps every missing prerequisite's label in order.
 */
export function withPrerequisiteItems(
  capability: ExecutionModeCapability,
  items: readonly MachinePrerequisite[]
): ExecutionModeCapability {
  if (capability.state !== 'ready') return capability
  let missing: MachinePrerequisite[] | undefined
  let unsupported = false
  for (const item of items) {
    if (!item.requiredFor.includes(capability.mode) || !BLOCKING.has(item.state)) continue
    ;(missing ??= []).push(item)
    if (item.state === 'unsupported') unsupported = true
  }
  if (!missing) return capability
  const labels = missing.map((item) => item.label).join(', ')
  if (unsupported)
    return {
      mode: capability.mode,
      state: 'unsupported',
      reason: 'platform',
      hint: `${labels} cannot run on this machine.`,
    }
  return {
    mode: capability.mode,
    state: 'needs_setup',
    prerequisites: missing.map((item) => item.id),
    hint: `${labels} is needed.`,
  }
}

/**
 * A mode's capability with the machine's prerequisites applied: a ready mode whose required
 * prerequisite is missing needs setup. A machine whose prerequisites cannot be read keeps the
 * capability the rules gave; the provider still proves git itself when it prepares.
 */
export async function withPrerequisites(
  capability: ExecutionModeCapability,
  prerequisites: MachinePrerequisites | undefined,
  machineId: string
): Promise<ExecutionModeCapability> {
  if (capability.state !== 'ready' || !prerequisites) return capability
  let items: readonly MachinePrerequisite[]
  try {
    items = (await prerequisites.read(machineId)).items
  } catch {
    return capability
  }
  return withPrerequisiteItems(capability, items)
}

/** The GitButler prerequisite as the machine reports it, when it does. */
export async function readPrerequisite(
  prerequisites: MachinePrerequisites | undefined,
  machineId: string,
  id: string
): Promise<MachinePrerequisite | undefined> {
  if (!prerequisites) return undefined
  try {
    const items = (await prerequisites.read(machineId)).items
    for (const item of items) if (item.id === id) return item
    return undefined
  } catch {
    return undefined
  }
}
