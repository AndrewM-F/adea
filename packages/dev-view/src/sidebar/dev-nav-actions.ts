/*
 * The Dev sidebar's runtime mutations (ADR 0011). Loaded on first use, so the
 * eager Dev shell carries only the reads. Each action issues exactly one
 * registry operation with the worktree's resource binding where the registry
 * requires one, and reports a refusal as a message instead of throwing.
 */
import type { Scope } from '@adea-ai/types/dev-runtime'
import {
  devOperationMetadataFor_dev_files_openExternal,
  devOperationMetadataFor_dev_project_authorizeRoot,
  devOperationMetadataFor_dev_project_list,
  devOperationMetadataFor_dev_project_unbind,
  devOperationMetadataFor_dev_session_archive,
  devOperationMetadataFor_dev_session_create,
  devOperationMetadataFor_dev_session_list,
  devOperationMetadataFor_dev_session_rename,
  devOperationMetadataFor_dev_worktree_archive,
  devOperationMetadataFor_dev_worktree_cleanupCommit,
  devOperationMetadataFor_dev_worktree_cleanupPlan,
  devOperationMetadataFor_dev_worktree_create,
  devOperationMetadataFor_dev_worktree_prepare,
  devOperationMetadataFor_dev_worktree_rename,
} from '@adea-ai/types/dev-runtime-operation-metadata'

import {
  buildDevCommandFromMetadata,
  type BoundDevOperationMetadata,
  type DevCommandBuildFields,
} from '../browser/command-core'
import type { DevRuntimeService } from '../platform'
import type { DevNavWorktreeRecord } from './dev-nav-model'

export type DevNavActionResult<T = undefined> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; message: string; code?: string }>

type Execute = Pick<DevRuntimeService, 'execute'>

/** Every cleanup step a sidebar delete may plan; the host drops what does not apply. */
const CLEANUP_STEPS = [
  'stop_owned_resource',
  'run_teardown',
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

async function run<T>(
  runtime: Execute,
  metadata: BoundDevOperationMetadata,
  fields: DevCommandBuildFields
): Promise<DevNavActionResult<T>> {
  try {
    const reply = await runtime.execute(buildDevCommandFromMetadata(metadata, fields))
    if (reply.ok) return { ok: true, value: reply.value as T }
    return { ok: false, message: reply.error.message, code: reply.error.code }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : 'The runtime refused.' }
  }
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
  input: Readonly<{ projectId: string; repoId: string; baseRef: string; branchName: string }>
): Promise<DevNavActionResult<unknown>> {
  return run(runtime, devOperationMetadataFor_dev_worktree_create, {
    scope,
    body: { ...input },
    idempotencyKey: crypto.randomUUID(),
  })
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
  record: Pick<DevNavWorktreeRecord, 'id' | 'repoId'>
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
      body: { projectId, repoId, worktreeId: record.id },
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

/** The part of a session the sidebar's session actions bind: its id at its generation. */
type SessionRef = Readonly<{ id: string; generation?: number }>

function sessionResource(session: SessionRef) {
  return { kind: 'runtime_session', id: session.id, generation: session.generation ?? 1 }
}

/**
 * Archive a session (`dev.session.archive`): it leaves the list and nothing else changes. The
 * archive shelf restores it.
 */
export function archiveSession(
  runtime: Execute,
  scope: Scope,
  session: SessionRef
): Promise<DevNavActionResult<unknown>> {
  return run(runtime, devOperationMetadataFor_dev_session_archive, {
    scope,
    body: { runtimeSessionId: session.id, expectedGeneration: session.generation ?? 1 },
    resource: sessionResource(session),
  })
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
