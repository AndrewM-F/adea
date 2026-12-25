// Settings › Sync › Folders (adea#317): the folder pairs this computer keeps in step with machines
// it paired directly, and the folders here other machines keep in step. Reads and changes go
// through this computer's Dev Runtime (`dev.sync.*`); the machines and their projects come from
// `dev.peer.list` and `dev.peer.projects`, so only machines this computer fully controls are
// offered.
import type {
  DevOperation,
  FolderSyncIssue,
  FolderSyncPair,
  FolderSyncState,
  PeerMachine,
  Project,
} from '@adea-ai/types/dev-runtime'

import { buildDevCommand } from '../browser/command'
import type { DevRuntimeService } from '../platform'
import { errorSentence } from './error-sentence'

export type FolderSyncChoice = Readonly<{ id: string; label: string }>

export class FolderSyncSettingsError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'FolderSyncSettingsError'
  }
}

async function execute<T>(
  runtime: DevRuntimeService,
  operation: DevOperation,
  body: Record<string, unknown>
): Promise<T> {
  const scope = runtime.preferenceScope?.()
  if (!scope || runtime.state().status !== 'ready')
    throw new FolderSyncSettingsError('unavailable', 'The local runtime is not ready.')
  const reply = await runtime.execute(buildDevCommand({ operation, scope, body }))
  if (!reply.ok)
    throw new FolderSyncSettingsError(reply.error.code, errorSentence(reply.error.message))
  return reply.value as T
}

/** A folder's name: the last segment of its path. */
export function folderName(path: string | undefined): string {
  if (!path) return 'Folder'
  const parts = path.split(/[\\/]+/).filter(Boolean)
  return parts.at(-1) ?? path
}

const projectChoices = (projects: readonly Project[]): FolderSyncChoice[] =>
  projects
    .filter((project) => project.lifecycle !== 'archived' && project.repos?.[0]?.canonicalRoot)
    .map((project) => ({ id: project.id, label: folderName(project.repos![0]!.canonicalRoot) }))
    .toSorted((left, right) => left.label.localeCompare(right.label))

export type FolderSyncClient = Readonly<{
  list(): Promise<readonly FolderSyncPair[]>
  /** This computer's project folders. */
  projects(): Promise<readonly FolderSyncChoice[]>
  /** Machines this computer fully controls over a direct link. */
  machines(): Promise<readonly FolderSyncChoice[]>
  /** One machine's project folders. */
  remoteProjects(machineId: string): Promise<readonly FolderSyncChoice[]>
  add(input: {
    projectId: string
    machineId: string
    remoteProjectId: string
    mode: 'git' | 'files'
  }): Promise<FolderSyncPair>
  setMode(pairId: string, mode: 'off' | 'git' | 'files'): Promise<FolderSyncPair>
  syncNow(pairId: string): Promise<FolderSyncPair>
}>

export function createFolderSyncClient(runtime: DevRuntimeService): FolderSyncClient {
  return {
    list: async () =>
      (await execute<{ items: readonly FolderSyncPair[] }>(runtime, 'dev.sync.list', {})).items,
    projects: async () =>
      projectChoices(
        (await execute<{ items: readonly Project[] }>(runtime, 'dev.project.list', { limit: 500 }))
          .items
      ),
    machines: async () =>
      (await execute<{ items: readonly PeerMachine[] }>(runtime, 'dev.peer.list', {})).items
        .filter(
          (machine) =>
            machine.via === 'direct' && machine.grant === 'live' && machine.access === 'full'
        )
        .map((machine) => ({ id: machine.machineId, label: machine.nickname ?? machine.name })),
    remoteProjects: async (machineId) =>
      projectChoices(
        (
          await execute<{ items: readonly Project[] }>(runtime, 'dev.peer.projects', {
            machineId,
            limit: 500,
          })
        ).items
      ),
    add: (input) => execute(runtime, 'dev.sync.set', { ...input }),
    setMode: (pairId, mode) => execute(runtime, 'dev.sync.set', { pairId, mode }),
    syncNow: (pairId) => execute(runtime, 'dev.sync.now', { pairId }),
  }
}

/** The word beside a pair: where it stands, never a count. */
export function folderSyncStateLabel(state: FolderSyncState): string {
  switch (state) {
    case 'waiting':
      return 'Waiting'
    case 'syncing':
      return 'Syncing'
    case 'synced':
      return 'Up to date'
    case 'needs_you':
      return 'Needs you'
    case 'offline':
      return 'Offline'
    case 'stopped':
      return 'Stopped'
    case 'failed':
      return 'Not synced'
  }
}

/** One line for an issue, as short as it can be. */
export function folderSyncIssueText(issue: FolderSyncIssue, machine: string): string {
  const where = issue.side === 'peer' ? `On ${machine}` : 'Here'
  switch (issue.kind) {
    case 'both_changed':
      return `${issue.path}: edited on both. Both copies kept.`
    case 'diverged':
      return 'Both have new commits. Merge or rebase on one, then sync.'
    case 'other_branch':
      return 'Different branches. Check out the same branch on both.'
    case 'unmerged':
      return `${where}: finish the merge first.`
    case 'kept_stash':
      return `${where}: work in progress kept in git stash.`
    case 'too_large':
      return `${issue.path}: too large to sync.`
    case 'not_git':
      return `${where}: not a git checkout. Use Files.`
  }
}
