/*
 * The Dev sidebar's runtime mutations (ADR 0011). Loaded on first use, so the
 * eager Dev shell carries only the reads. Each action issues exactly one
 * registry operation with the worktree's resource binding where the registry
 * requires one, and reports a refusal as a message instead of throwing.
 */
import type { Repo, RepoInspection, Scope } from '@adea-ai/types/dev-runtime'
import {
  devOperationMetadataFor_dev_files_openExternal,
  devOperationMetadataFor_dev_git_status,
  devOperationMetadataFor_dev_machine_fileList,
  devOperationMetadataFor_dev_machine_rootAdd,
  devOperationMetadataFor_dev_project_folderAdd,
  devOperationMetadataFor_dev_project_folderRemove,
  devOperationMetadataFor_dev_project_authorizeRoot,
  devOperationMetadataFor_dev_project_list,
  devOperationMetadataFor_dev_project_unbind,
  devOperationMetadataFor_dev_repo_initialize,
  devOperationMetadataFor_dev_repo_inspect,
  devOperationMetadataFor_dev_repo_list,
  devOperationMetadataFor_dev_session_create,
  devOperationMetadataFor_dev_session_delete,
  devOperationMetadataFor_dev_session_get,
  devOperationMetadataFor_dev_session_list,
  devOperationMetadataFor_dev_session_rename,
  devOperationMetadataFor_dev_terminal_list,
  devOperationMetadataFor_dev_terminal_terminate,
  devOperationMetadataFor_dev_worktree_archive,
  devOperationMetadataFor_dev_worktree_cleanupCommit,
  devOperationMetadataFor_dev_worktree_cleanupPlan,
  devOperationMetadataFor_dev_worktree_create,
  devOperationMetadataFor_dev_worktree_list,
  devOperationMetadataFor_dev_worktree_prepare,
  devOperationMetadataFor_dev_worktree_rename,
  devOperationMetadataFor_dev_worktree_unarchive,
} from '@adea-ai/types/dev-runtime-operation-metadata'

import type { DevNavWorktreeRecord } from './dev-nav-model'
import {
  archiveSession,
  run,
  sessionResource,
  type DevNavActionResult,
  type Execute,
  type SessionRef,
} from './runtime-actions'

export { archiveSession, discardFailedSession } from './runtime-actions'
export type { DevNavActionResult } from './runtime-actions'

/**
 * Every cleanup step a sidebar delete may plan. No `run_teardown`: a project has no teardown to
 * approve, so the host refuses it, or after a create in this run it repeats the project's setup.
 */
const CLEANUP_STEPS = [
  'stop_owned_resource',
  'quarantine_worktree',
  'unregister_worktree',
  'delete_quarantine',
  'delete_branch',
  'prune_retained_data',
] as const

const cleanupStepLabels: Readonly<Record<string, string>> = {
  stop_owned_resource: 'Stop the processes this worktree owns',
  run_teardown: 'Run the project teardown',
  quarantine_worktree: 'Move the worktree folder to quarantine',
  unregister_worktree: 'Unregister the worktree from git',
  delete_quarantine: 'Delete the quarantined folder',
  delete_branch: 'Delete the worktree branch',
  prune_retained_data: 'Prune retained local data',
}

function worktreeResource(record: DevNavWorktreeRecord, kind = 'worktree') {
  return { kind, id: record.id, generation: record.generation ?? 1 }
}

/** Authorizes a folder the owner chose; the runtime proves owner consent host-side. */
export function authorizeRoot(
  runtime: Execute,
  scope: Scope,
  absolutePath: string
): Promise<DevNavActionResult<unknown>> {
  return run(runtime, devOperationMetadataFor_dev_project_authorizeRoot, {
    scope,
    body: { absolutePath },
    idempotencyKey: crypto.randomUUID(),
  })
}

export function createWorktree(
  runtime: Execute,
  scope: Scope,
  input: Readonly<{
    projectId: string
    repoId: string
    baseRef: string
    branchName: string
    /** The secret-like files the person ticked; absent until they were asked. */
    includeApprovals?: readonly string[]
  }>
): Promise<DevNavActionResult<unknown>> {
  return run(runtime, devOperationMetadataFor_dev_worktree_create, {
    scope,
    body: { ...input },
    idempotencyKey: crypto.randomUUID(),
  })
}

/**
 * The one-line note for a worktree whose base could not be updated from its remote (offline, or a
 * dead or unreachable forge): it started from the local base, which may be behind (adea#343).
 */
export function baseNotUpdatedNote(created: unknown): string | undefined {
  const remote = (created as { baseNotUpdatedFrom?: unknown } | undefined)?.baseNotUpdatedFrom
  return typeof remote === 'string' && remote !== ''
    ? `Started from the local base. It may be behind ${remote}.`
    : undefined
}

/** The secret-like files a refused create asks about: nothing was made, and the person chooses. */
export function secretFilesToChoose(
  result: DevNavActionResult<unknown>
): readonly string[] | undefined {
  if (result.ok || result.remediation?.action !== 'choose_secret_files') return undefined
  const paths = Object.values(result.remediation.parameters ?? {})
  return paths.length > 0 ? paths : undefined
}

/** The one-line note naming the secret-like files a new worktree was made without. */
export function secretFilesLeftOutNote(created: unknown): string | undefined {
  const paths = (created as { secretFilesLeftOut?: unknown } | undefined)?.secretFilesLeftOut
  if (!Array.isArray(paths) || paths.length === 0) return undefined
  const more = paths.length > 5 ? ` and ${paths.length - 5} more` : ''
  return `Not copied into the worktree: ${paths.slice(0, 5).join(', ')}${more}.`
}

/** The one-line note for a worktree kept out of a project whose `.adea` folder is a link. */
export function projectFolderLinkedNote(created: unknown): string | undefined {
  return (created as { projectFolderLinked?: unknown } | undefined)?.projectFolderLinked === true
    ? "This project's .adea folder is a link, so the worktree is in ADEA's own folder."
    : undefined
}

/** Best effort: the runtime readies a checkout for this repository's next New session. */
export function prepareWorktree(
  runtime: Execute,
  scope: Scope,
  repoId: string
): Promise<DevNavActionResult<unknown>> {
  return run(runtime, devOperationMetadataFor_dev_worktree_prepare, {
    scope,
    body: { repoId },
  })
}

export function renameWorktree(
  runtime: Execute,
  scope: Scope,
  record: DevNavWorktreeRecord,
  title: string
): Promise<DevNavActionResult<unknown>> {
  return run(runtime, devOperationMetadataFor_dev_worktree_rename, {
    scope,
    body: { worktreeId: record.id, expectedVersion: record.version ?? 1, title },
    resource: worktreeResource(record),
  })
}

export function archiveWorktree(
  runtime: Execute,
  scope: Scope,
  record: DevNavWorktreeRecord
): Promise<DevNavActionResult<unknown>> {
  return run(runtime, devOperationMetadataFor_dev_worktree_archive, {
    scope,
    body: { worktreeId: record.id, expectedGeneration: record.generation ?? 1 },
    resource: worktreeResource(record),
  })
}

/**
 * Lists a worktree again after its session was closed (`dev.worktree.unarchive`): the host archives
 * a Worktree session's own worktree with the session, and a closed session tab keeps it. The
 * archived record is read first for its generation; a worktree that is not archived is left as it
 * is.
 */
export async function keepWorktreeListed(
  runtime: Execute,
  scope: Scope,
  record: Pick<DevNavWorktreeRecord, 'id' | 'projectId'>
): Promise<DevNavActionResult<undefined>> {
  let archived: { id: string; generation?: unknown } | undefined
  let cursor: string | undefined
  // The host lists the worktree archived last at the end, so every page is read until it is found.
  do {
    const listed = await run<{ items?: unknown; nextCursor?: string }>(
      runtime,
      devOperationMetadataFor_dev_worktree_list,
      {
        scope,
        body: {
          projectId: record.projectId,
          archived: true,
          limit: 500,
          ...(cursor === undefined ? {} : { cursor }),
        },
      }
    )
    if (!listed.ok) return listed
    const items = Array.isArray(listed.value?.items) ? (listed.value.items as unknown[]) : []
    archived = items.find(
      (item): item is { id: string; generation?: unknown } =>
        typeof item === 'object' && item !== null && (item as { id?: unknown }).id === record.id
    )
    const next = listed.value?.nextCursor
    cursor = next === cursor ? undefined : next
  } while (!archived && cursor !== undefined)
  if (!archived) return { ok: true, value: undefined }
  const generation = typeof archived.generation === 'number' ? archived.generation : 1
  const restored = await run(runtime, devOperationMetadataFor_dev_worktree_unarchive, {
    scope,
    body: { worktreeId: record.id, expectedGeneration: generation },
    resource: { kind: 'worktree', id: record.id, generation },
  })
  return restored.ok ? { ok: true, value: undefined } : restored
}

/**
 * Whether a worktree has uncommitted or untracked files (`dev.git.status`); undefined when its
 * status cannot be read.
 */
export async function worktreeHasChanges(
  runtime: Execute,
  scope: Scope,
  record: DevNavWorktreeRecord
): Promise<boolean | undefined> {
  const status = await run<{ entries?: unknown }>(runtime, devOperationMetadataFor_dev_git_status, {
    scope,
    body: { worktreeId: record.id, limit: 1 },
    resource: worktreeResource(record),
  })
  if (!status.ok || !Array.isArray(status.value?.entries)) return undefined
  return status.value.entries.length > 0
}

/** The archived sessions that worked in a worktree, each at its current generation. */
export async function archivedSessionsOn(
  runtime: Execute,
  scope: Scope,
  worktreeId: string
): Promise<DevNavActionResult<readonly Readonly<{ id: string; generation: number }>[]>> {
  const listed = await run<{ items?: unknown }>(runtime, devOperationMetadataFor_dev_session_list, {
    scope,
    body: { worktreeId, archived: true, limit: 500 },
  })
  if (!listed.ok) return listed
  const items = Array.isArray(listed.value?.items) ? (listed.value.items as unknown[]) : []
  return {
    ok: true,
    value: items.flatMap((item) => {
      const entry = item as { id?: unknown; generation?: unknown; worktreeId?: unknown }
      if (typeof entry?.id !== 'string') return []
      if (entry.worktreeId !== undefined && entry.worktreeId !== worktreeId) return []
      return [
        { id: entry.id, generation: typeof entry.generation === 'number' ? entry.generation : 1 },
      ]
    }),
  }
}

/**
 * Deletes a closed tab's worktree by deleting the archived sessions that worked in it
 * (`dev.session.delete`): the host saves the worktree's uncommitted and untracked files to its
 * handoff folder, then removes the worktree folder with the last of them; the branch stays.
 */
export async function deleteWorktreeSessions(
  runtime: Execute,
  scope: Scope,
  sessions: readonly Readonly<{ id: string; generation: number }>[]
): Promise<DevNavActionResult<undefined>> {
  for (const session of sessions) {
    const deleted = await run(runtime, devOperationMetadataFor_dev_session_delete, {
      scope,
      body: { runtimeSessionId: session.id, expectedGeneration: session.generation },
      resource: sessionResource(session),
    })
    if (!deleted.ok && deleted.code !== 'not_found') return deleted
  }
  return { ok: true, value: undefined }
}

export type DevCleanupPlan = Readonly<{
  id: string
  digest: string
  /** What the commit will do, in order, as words. */
  steps: readonly string[]
  /** Why the plan cannot run yet; a blocked plan is never committed. */
  blockers: readonly string[]
  /** What the plan would remove; read-only preview, never authority. */
  consequences: readonly Readonly<{ blocking: boolean; detail: string; kind: string }>[]
}>

/** Plan deleting a worktree (`dev.worktree.cleanupPlan`); nothing changes yet. */
export async function planWorktreeCleanup(
  runtime: Execute,
  scope: Scope,
  record: DevNavWorktreeRecord
): Promise<DevNavActionResult<DevCleanupPlan>> {
  const result = await run<Record<string, unknown>>(
    runtime,
    devOperationMetadataFor_dev_worktree_cleanupPlan,
    {
      scope,
      body: {
        worktreeId: record.id,
        expectedGeneration: record.generation ?? 1,
        selectedOwnedResourceIds: [],
        allowedSteps: [...CLEANUP_STEPS],
      },
      resource: worktreeResource(record),
    }
  )
  if (!result.ok) return result
  const plan = result.value
  if (typeof plan?.id !== 'string' || typeof plan.digest !== 'string')
    return { ok: false, message: 'The runtime returned an unreadable cleanup plan.' }
  const steps = Array.isArray(plan.steps) ? plan.steps : []
  const blockers = Array.isArray(plan.blockers) ? plan.blockers : []
  const consequences = Array.isArray(plan.consequences) ? plan.consequences : []
  return {
    ok: true,
    value: {
      id: plan.id,
      digest: plan.digest,
      steps: steps.map((step) => {
        const kind = (step as { kind?: unknown })?.kind
        return typeof kind === 'string' ? (cleanupStepLabels[kind] ?? kind) : 'Cleanup step'
      }),
      blockers: blockers.map((blocker) => {
        const message = (blocker as { message?: unknown })?.message
        return typeof message === 'string' ? message : 'Blocked'
      }),
      consequences: consequences.flatMap((entry) => {
        const candidate = entry as { blocking?: unknown; detail?: unknown; kind?: unknown }
        return typeof candidate.kind === 'string' &&
          typeof candidate.detail === 'string' &&
          typeof candidate.blocking === 'boolean'
          ? [{ blocking: candidate.blocking, detail: candidate.detail, kind: candidate.kind }]
          : []
      }),
    },
  }
}

/** Run a reviewed cleanup plan (`dev.worktree.cleanupCommit`). */
export function commitWorktreeCleanup(
  runtime: Execute,
  scope: Scope,
  record: DevNavWorktreeRecord,
  plan: DevCleanupPlan
): Promise<DevNavActionResult<unknown>> {
  return run(runtime, devOperationMetadataFor_dev_worktree_cleanupCommit, {
    scope,
    body: { planId: plan.id, planDigest: plan.digest },
    resource: worktreeResource(record),
  })
}

/**
 * Open a worktree's root outside the app (`dev.files.openExternal`): in the system file manager, or
 * in the editor named by `applicationId`.
 */
export function openWorktreeExternally(
  runtime: Execute,
  scope: Scope,
  record: DevNavWorktreeRecord,
  applicationId?: string
): Promise<DevNavActionResult<unknown>> {
  if (!record.rootIdentity)
    return Promise.resolve({ ok: false, message: 'This worktree has no verified root yet.' })
  return run(runtime, devOperationMetadataFor_dev_files_openExternal, {
    scope,
    body: {
      worktreeId: record.id,
      path: { worktreeId: record.id, rootIdentity: record.rootIdentity, relativePath: '.' },
      expectedIdentity: record.rootIdentity,
      ...(applicationId !== undefined ? { applicationId } : {}),
    },
    resource: worktreeResource(record, 'workspace_root'),
  })
}

/**
 * Looks again at a project's folders that were plain folders when they were added: one a person
 * has since run `git init` in is a Git repository now, and gets its main checkout. Answers whether
 * one did, or `folder` when they are all still plain, with the repository a folder lies in when it
 * is part of one; undefined when the project has none.
 */
export async function recheckPlainFolders(
  runtime: Execute,
  scope: Scope,
  projectId: string,
  /** Only this folder of the project. */
  repoId?: string
): Promise<'git' | 'folder' | Readonly<{ insideGitRoot: string }> | undefined> {
  const listed = await run<{ items: readonly Repo[] }>(
    runtime,
    devOperationMetadataFor_dev_repo_list,
    { scope, body: { projectId, limit: 500 } }
  )
  const plain = listed.ok
    ? listed.value.items.filter(
        (repo) => repo.kind === 'folder' && (repoId === undefined || repo.id === repoId)
      )
    : []
  if (plain.length === 0) return undefined
  const seen = await Promise.all(
    plain.map(async (repo) => {
      const reply = await run<RepoInspection>(runtime, devOperationMetadataFor_dev_repo_inspect, {
        scope,
        body: { repoId: repo.id, refresh: true },
        resource: { kind: 'repository', id: repo.id, generation: repo.version },
      })
      return reply.ok ? reply.value : undefined
    })
  )
  if (seen.some((inspection) => inspection?.repo.kind === 'git')) return 'git'
  const insideGitRoot = seen.find((inspection) => inspection?.insideGitRoot)?.insideGitRoot
  return insideGitRoot === undefined ? 'folder' : { insideGitRoot }
}

/** Starts a Git repository in the project's first plain folder, or in `repoId`'s. */
export async function startGitRepository(
  runtime: Execute,
  scope: Scope,
  projectId: string,
  repoId?: string
): Promise<DevNavActionResult<unknown>> {
  const listed = await run<{ items: readonly Repo[] }>(
    runtime,
    devOperationMetadataFor_dev_repo_list,
    { scope, body: { projectId, limit: 500 } }
  )
  if (!listed.ok) return listed
  const repo = listed.value.items.find(
    (entry) => entry.kind === 'folder' && (repoId === undefined || entry.id === repoId)
  )
  if (!repo) return { ok: true, value: undefined }
  return run(runtime, devOperationMetadataFor_dev_repo_initialize, {
    scope,
    body: { repoId: repo.id, expectedVersion: repo.version },
    resource: { kind: 'repository', id: repo.id, generation: repo.version },
  })
}

/** Start a session on a worktree that has none (`dev.session.create`). */
export async function createSessionOn(
  runtime: Execute,
  scope: Scope,
  projectId: string,
  record: DevNavWorktreeRecord
): Promise<DevNavActionResult<string>> {
  const created = await startSessionOn(runtime, scope, projectId, record)
  return created.ok ? { ok: true, value: created.value.id } : created
}

/**
 * `dev.session.create` on a worktree, answering the new session with what its first terminal
 * needs (its generation and worktree), so it can be shown before the projection lists it.
 */
export async function startSessionOn(
  runtime: Execute,
  scope: Scope,
  projectId: string,
  record: Pick<DevNavWorktreeRecord, 'id' | 'repoId'>,
  /** Recorded once on the session; Sandbox (adea#329) starts from the main checkout. */
  executionMode?: 'sandbox',
  /** A locked review (adea#452): the host refuses it where it cannot enforce the lock. */
  access?: 'locked_read_only'
): Promise<
  DevNavActionResult<
    Readonly<{ id: string; generation: number; worktreeId: string; repoId: string }>
  >
> {
  const repoId = record.repoId
  if (!repoId)
    return { ok: false, message: 'This worktree is not linked to a registered repository.' }
  const result = await run<{ id?: unknown; generation?: unknown }>(
    runtime,
    devOperationMetadataFor_dev_session_create,
    {
      scope,
      body: {
        projectId,
        repoId,
        worktreeId: record.id,
        ...(executionMode ? { executionMode } : {}),
        ...(access ? { access } : {}),
      },
      idempotencyKey: crypto.randomUUID(),
    }
  )
  if (!result.ok) return result
  const { id, generation } = result.value ?? {}
  return typeof id === 'string'
    ? {
        ok: true,
        value: {
          id,
          generation: typeof generation === 'number' ? generation : 1,
          worktreeId: record.id,
          repoId,
        },
      }
    : { ok: false, message: 'The runtime returned an unreadable session.' }
}

/**
 * Close a session from its tab or its row. A session an agent was prompted in (a message in Chat,
 * a line typed to an agent in its terminal, an agent turn) is archived, so the archive shelf can
 * restore it. Any other (a plain shell, a tab opened and closed, an agent launched and never
 * prompted) holds nothing worth keeping: its idle terminals are ended and it is deleted, so it
 * leaves no trace in the archive. The host's `hasActivity` is read at close time, never from the
 * list's copy, which can predate the session's first prompt.
 */
export async function closeSession(
  runtime: Execute,
  scope: Scope,
  session: SessionRef,
  /** Archive only, never delete: a delete removes what the session ran in (its own worktree). */
  options: Readonly<{ keepEnvironment?: boolean }> = {}
): Promise<DevNavActionResult<'archived' | 'deleted'>> {
  const read = await run<{
    generation?: unknown
    hasActivity?: unknown
    archived?: unknown
    executionMode?: unknown
  }>(runtime, devOperationMetadataFor_dev_session_get, {
    scope,
    body: { runtimeSessionId: session.id },
    resource: sessionResource(session),
  })
  // An unreadable session is archived as before: deleting is only ever chosen on a fresh read.
  const current =
    read.ok && typeof read.value?.generation === 'number'
      ? { id: session.id, generation: read.value.generation }
      : session
  // Only a host that tracks prompts says `false`; a session it cannot vouch for is kept.
  const unused =
    options.keepEnvironment !== true &&
    read.ok &&
    !worthArchiving(read.value) &&
    read.value?.archived !== true
  if (unused) await endSessionTerminals(runtime, scope, session.id)
  const archived = await archiveSession(runtime, scope, current)
  if (!archived.ok) return archived
  if (!unused) return { ok: true, value: 'archived' }
  const deleted = await run(runtime, devOperationMetadataFor_dev_session_delete, {
    scope,
    body: { runtimeSessionId: current.id, expectedGeneration: current.generation ?? 1 },
    resource: sessionResource(current),
  })
  // A refused delete leaves the session archived, which is still closed. Not found: the host
  // already cleared it (an archive list that loaded in between purges empty sessions).
  return {
    ok: true,
    value: deleted.ok || deleted.code === 'not_found' ? 'deleted' : 'archived',
  }
}

/**
 * Whether a session read from the host is worth an archive entry: an agent was prompted in it, or
 * the host cannot say (`hasActivity` absent, an older host). Only an explicit `false` is empty. A
 * Sandbox or Worktree session is always kept: closing it keeps its sandbox or worktree with every
 * file, and only the archived record leads back to it (adea#336 Q18, Q32).
 */
export function worthArchiving(
  session: Readonly<{ hasActivity?: unknown; executionMode?: unknown }> | undefined
): boolean {
  return (
    session?.executionMode === 'sandbox' ||
    session?.executionMode === 'worktree' ||
    session?.hasActivity !== false
  )
}

/** Ends a session's live terminals (best effort): a deleted session leaves no shell running. */
async function endSessionTerminals(runtime: Execute, scope: Scope, runtimeSessionId: string) {
  const listed = await run<{
    items?: readonly { id?: unknown; generation?: unknown; state?: unknown }[]
  }>(runtime, devOperationMetadataFor_dev_terminal_list, {
    scope,
    body: { runtimeSessionId, limit: 500 },
  })
  if (!listed.ok) return
  await Promise.all(
    (listed.value?.items ?? []).flatMap((terminal) =>
      typeof terminal.id === 'string' &&
      typeof terminal.generation === 'number' &&
      (terminal.state === 'running' || terminal.state === 'detached')
        ? [
            run(runtime, devOperationMetadataFor_dev_terminal_terminate, {
              scope,
              body: {
                terminalId: terminal.id,
                expectedGeneration: terminal.generation,
                confirmationId: `close-${terminal.id}-${terminal.generation}`,
              },
              resource: { kind: 'terminal', id: terminal.id, generation: terminal.generation },
            }),
          ]
        : []
    )
  )
}

/** A project's folder on an SSH machine: its terminals belong to the folder's location session. */
export type MachineFolderRef = Readonly<{
  rootId: string
  runtimeSessionId: string
  /** The machine as the person named it. */
  machineTitle: string
}>

/** A live terminal in one of those folders, as `dev.terminal.list` reports it. */
export type MachineFolderTerminal = Readonly<{
  id: string
  generation: number
  machineTitle: string
}>

/**
 * The live terminals of a project's folders on machines (adea#347): a machine folder keeps no
 * session record, so removing the project would otherwise leave them running there unseen. A
 * folder whose list cannot be read counts as none; the caller says nothing it cannot back.
 */
export async function listMachineFolderTerminals(
  runtime: Execute,
  scope: Scope,
  folders: readonly MachineFolderRef[]
): Promise<readonly MachineFolderTerminal[]> {
  const lists = await Promise.all(
    folders.map(async (folder) => {
      const listed = await run<{
        items?: readonly { id?: unknown; generation?: unknown; state?: unknown }[]
      }>(runtime, devOperationMetadataFor_dev_terminal_list, {
        scope,
        body: { worktreeId: folder.rootId, runtimeSessionId: folder.runtimeSessionId, limit: 500 },
      })
      if (!listed.ok) return []
      return (listed.value?.items ?? []).flatMap((terminal): MachineFolderTerminal[] =>
        typeof terminal.id === 'string' &&
        typeof terminal.generation === 'number' &&
        (terminal.state === 'running' || terminal.state === 'detached')
          ? [
              {
                id: terminal.id,
                generation: terminal.generation,
                machineTitle: folder.machineTitle,
              },
            ]
          : []
      )
    })
  )
  const seen = new Set<string>()
  return lists.flat().filter((terminal) => !seen.has(terminal.id) && Boolean(seen.add(terminal.id)))
}

/** Ends those terminals; resolves to how many could not be ended. */
export async function endMachineFolderTerminals(
  runtime: Execute,
  scope: Scope,
  terminals: readonly MachineFolderTerminal[]
): Promise<number> {
  const ended = await Promise.all(
    terminals.map((terminal) =>
      run(runtime, devOperationMetadataFor_dev_terminal_terminate, {
        scope,
        body: {
          terminalId: terminal.id,
          expectedGeneration: terminal.generation,
          confirmationId: `close-${terminal.id}-${terminal.generation}`,
        },
        resource: { kind: 'terminal', id: terminal.id, generation: terminal.generation },
      })
    )
  )
  return ended.filter((result) => !result.ok && result.code !== 'not_found').length
}

/** "3 terminals on vm103", "1 terminal on vm103 and devbox": what removing a project leaves. */
export function machineTerminalsSummary(terminals: readonly MachineFolderTerminal[]): string {
  const machines = [...new Set(terminals.map((terminal) => terminal.machineTitle))]
  const where =
    machines.length <= 1
      ? (machines[0] ?? '')
      : `${machines.slice(0, -1).join(', ')} and ${machines.at(-1)!}`
  return `${terminals.length} ${terminals.length === 1 ? 'terminal' : 'terminals'} on ${where}`
}

/** Name a session (`dev.session.rename`); the name shows wherever the session is listed. */
export function renameSession(
  runtime: Execute,
  scope: Scope,
  session: SessionRef,
  displayName: string
): Promise<DevNavActionResult<unknown>> {
  return run(runtime, devOperationMetadataFor_dev_session_rename, {
    scope,
    body: {
      runtimeSessionId: session.id,
      expectedGeneration: session.generation ?? 1,
      displayName,
    },
    resource: sessionResource(session),
  })
}

/** Remove a project's local binding (`dev.project.unbind`); files are never touched. */
export function unbindProject(
  runtime: Execute,
  scope: Scope,
  projectId: string,
  expectedVersion: number
): Promise<DevNavActionResult<unknown>> {
  return run(runtime, devOperationMetadataFor_dev_project_unbind, {
    scope,
    body: { projectId, expectedVersion },
    resource: { kind: 'project', id: projectId, generation: expectedVersion },
  })
}

/**
 * Archive a project's live sessions, then remove its local binding (`dev.project.unbind`), which
 * also revokes the folder access no other project uses. The runtime refuses to unbind a project
 * with a live session, so removing a project with one used to keep its binding, and its folder.
 */
export async function releaseProject(
  runtime: Execute,
  scope: Scope,
  projectId: string,
  expectedVersion: number
): Promise<DevNavActionResult<unknown>> {
  const listed = await run<{ items?: readonly { id?: unknown; generation?: unknown }[] }>(
    runtime,
    devOperationMetadataFor_dev_session_list,
    { scope, body: { projectId, archived: false, limit: 500 } }
  )
  if (!listed.ok) return listed
  for (const session of listed.value?.items ?? []) {
    if (typeof session.id !== 'string') continue
    // A session that cannot be archived (one that is not this device's own) is left to the
    // unbind, which refuses only while a live local session remains.
    await archiveSession(runtime, scope, {
      id: session.id,
      ...(typeof session.generation === 'number' ? { generation: session.generation } : {}),
    })
  }
  return unbindProject(runtime, scope, projectId, expectedVersion)
}

/**
 * Frees a folder for a new project when the project holding it on this device is one the
 * workspace no longer lists: a project removed while its binding stayed (the runtime refused to
 * unbind it while a session was live). Re-adding the folder then failed and the new project had
 * no folder. A folder a listed project holds is never taken from it.
 */
export async function releaseOrphanRoot(
  runtime: Execute,
  scope: Scope,
  input: Readonly<{
    canonicalRoot: string
    rootBookmarkId?: string
    /** Whether the workspace lists the project; a listed project keeps its folder. */
    isListed: (projectId: string) => boolean
    nameOf?: (projectId: string) => string | undefined
  }>
): Promise<DevNavActionResult<undefined>> {
  const listed = await run<{
    items?: readonly {
      id?: unknown
      version?: unknown
      repos?: readonly { rootBookmarkId?: unknown; canonicalRoot?: unknown }[]
    }[]
  }>(runtime, devOperationMetadataFor_dev_project_list, { scope, body: { limit: 500 } })
  if (!listed.ok) return listed
  const holder = (listed.value?.items ?? []).find((project) =>
    project.repos?.some(
      (repo) =>
        (input.rootBookmarkId !== undefined && repo.rootBookmarkId === input.rootBookmarkId) ||
        repo.canonicalRoot === input.canonicalRoot
    )
  )
  if (typeof holder?.id !== 'string')
    return { ok: false, message: 'No project on this device holds that folder.' }
  if (input.isListed(holder.id)) {
    const name = input.nameOf?.(holder.id)
    return {
      ok: false,
      code: 'held',
      message: name
        ? `That folder is already the project ${name}.`
        : 'That folder already belongs to another project.',
    }
  }
  const released = await releaseProject(
    runtime,
    scope,
    holder.id,
    typeof holder.version === 'number' ? holder.version : 1
  )
  return released.ok ? { ok: true, value: undefined } : released
}

/**
 * Whether a project's folder (its first, or `repoId`'s) is a git repository, proven again on disk
 * when the record says it is not: a folder that became one since (`git init`) gets its main
 * checkout with the proof. Undefined when the runtime cannot say.
 */
export async function projectFolderIsGit(
  runtime: Execute,
  scope: Scope,
  projectId: string,
  repoId?: string
): Promise<boolean | undefined> {
  const listed = await run<{ items?: readonly Repo[] }>(
    runtime,
    devOperationMetadataFor_dev_repo_list,
    { scope, body: { projectId, limit: 500 } }
  )
  const repos = listed.ok ? (listed.value?.items ?? []) : []
  const repo = repoId === undefined ? repos[0] : repos.find((entry) => entry.id === repoId)
  if (!repo) return undefined
  if (repo.kind === 'git') return true
  const proven = await run<{ repo?: Repo }>(runtime, devOperationMetadataFor_dev_repo_inspect, {
    scope,
    body: { repoId: repo.id, refresh: true },
    resource: { kind: 'repository', id: repo.id, generation: repo.version },
  })
  return proven.ok ? proven.value?.repo?.kind === 'git' : undefined
}

/**
 * Adds a folder to a project (adea#316): a folder on this computer by the path the person chose
 * (authorized first, as an import is), or a folder on a machine by its approved root, approving a
 * typed path on that machine first.
 */
export async function addProjectFolder(
  runtime: Execute,
  scope: Scope,
  input: Readonly<
    | { projectId: string; kind: 'local'; absolutePath: string }
    | { projectId: string; kind: 'root'; rootId: string }
    | { projectId: string; kind: 'machine-path'; machine: string; path: string }
  >,
  /**
   * The folder record that ties a machine's approved folder to a project the workspace no longer
   * lists, if one does. It is dropped first: nothing else frees the folder once its project is gone.
   */
  orphanOf?: (rootId: string) => Readonly<{ projectId: string; id: string }> | undefined
): Promise<DevNavActionResult<unknown>> {
  if (input.kind === 'local') {
    const authorized = await authorizeRoot(runtime, scope, input.absolutePath)
    if (!authorized.ok) return authorized
    const id = (authorized.value as { id?: unknown } | undefined)?.id
    if (typeof id !== 'string') return { ok: false, message: 'The folder was not authorized.' }
    return run(runtime, devOperationMetadataFor_dev_project_folderAdd, {
      scope,
      body: { projectId: input.projectId, rootBookmarkId: id },
      idempotencyKey: crypto.randomUUID(),
    })
  }
  let rootId = input.kind === 'root' ? input.rootId : undefined
  if (input.kind === 'machine-path') {
    const added = await run<{ id?: unknown }>(
      runtime,
      devOperationMetadataFor_dev_machine_rootAdd,
      {
        scope,
        body: { machine: input.machine, path: input.path },
        idempotencyKey: crypto.randomUUID(),
      }
    )
    if (!added.ok) return added
    if (typeof added.value?.id !== 'string')
      return { ok: false, message: 'The machine did not approve that folder.' }
    rootId = added.value.id
  }
  const orphan = rootId === undefined ? undefined : orphanOf?.(rootId)
  if (orphan) {
    const freed = await removeProjectFolder(runtime, scope, {
      projectId: orphan.projectId,
      folderId: orphan.id,
    })
    if (!freed.ok) return freed
  }
  return run(runtime, devOperationMetadataFor_dev_project_folderAdd, {
    scope,
    body: { projectId: input.projectId, machineRootId: rootId },
    idempotencyKey: crypto.randomUUID(),
  })
}

/** Approves a folder on a machine (`dev.machine.rootAdd`) and answers its root id. */
export async function approveMachineFolder(
  runtime: Execute,
  scope: Scope,
  input: Readonly<{ machine: string; path: string }>
): Promise<DevNavActionResult<string>> {
  const added = await run<{ id?: unknown }>(runtime, devOperationMetadataFor_dev_machine_rootAdd, {
    scope,
    body: { machine: input.machine, path: input.path },
    idempotencyKey: crypto.randomUUID(),
  })
  if (!added.ok) return added
  return typeof added.value?.id === 'string'
    ? { ok: true, value: added.value.id }
    : { ok: false, message: 'The machine did not approve that folder.' }
}

/**
 * The folders inside a machine's approved folders, for the shared path field's typeahead
 * (adea#326). Each listing is a `dev.machine.fileList` under the approved folder that holds the
 * typed directory, so nothing outside one is ever listed; a directory outside all of them says so.
 */
export function machineFolderBrowse(
  runtime: Execute,
  scope: Scope,
  roots: readonly Readonly<{ id: string; path: string }>[]
): (directoryPath: string) => Promise<{
  parentPath: string
  entries: { name: string; fullPath: string }[]
}> {
  return async (directoryPath) => {
    const directory = directoryPath.replace(/\/+$/, '') || '/'
    const root = roots
      .map((candidate) => ({ ...candidate, base: candidate.path.replace(/\/+$/, '') || '/' }))
      .filter(
        ({ base }) => directory === base || directory.startsWith(base === '/' ? '/' : `${base}/`)
      )
      .toSorted((left, right) => right.base.length - left.base.length)[0]
    if (!root) throw new Error('Only approved folders can be browsed. Type a path to approve it.')
    const relative =
      directory === root.base ? '' : directory.slice(root.base.length).replace(/^\//, '')
    const listed = await run<{ items?: unknown }>(
      runtime,
      devOperationMetadataFor_dev_machine_fileList,
      {
        scope,
        body: { rootId: root.id, ...(relative ? { path: relative } : {}) },
      }
    )
    if (!listed.ok) throw new Error(listed.message)
    const items = Array.isArray(listed.value?.items) ? listed.value.items : []
    const prefix = directory === '/' ? '/' : `${directory}/`
    return {
      parentPath: directory,
      entries: items.flatMap((item) => {
        const entry = item as { name?: unknown; kind?: unknown }
        return entry.kind === 'directory' && typeof entry.name === 'string'
          ? [{ name: entry.name, fullPath: `${prefix}${entry.name}` }]
          : []
      }),
    }
  }
}

/** Takes a folder on another machine out of its project; the machine keeps it approved. */
export function removeProjectFolder(
  runtime: Execute,
  scope: Scope,
  input: Readonly<{ projectId: string; folderId: string }>
): Promise<DevNavActionResult<unknown>> {
  return run(runtime, devOperationMetadataFor_dev_project_folderRemove, {
    scope,
    body: { ...input },
    idempotencyKey: crypto.randomUUID(),
  })
}
