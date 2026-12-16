/*
 * Task folders (adea#401): the client calls. The set operations carry no resource binding; the
 * host checks each member worktree's generation itself. Opening a member's pull or merge request
 * is Source control's own flow, step for step: find the remote's forge (GitHub, then GitLab),
 * reuse an open request for the branch, otherwise push the branch (planned, then committed) and
 * create a draft.
 */
import type {
  GitHubRepository,
  Repo,
  Scope,
  TaskFolder,
  TaskFolderList,
  TaskFolderPlan,
  TaskFolderRemovePlan,
  TaskFolderReview,
} from '@adea-ai/types/dev-runtime'
import {
  devOperationMetadataFor_dev_git_pushCommit,
  devOperationMetadataFor_dev_git_pushPlan,
  devOperationMetadataFor_dev_git_status,
  devOperationMetadataFor_dev_github_createPullRequest,
  devOperationMetadataFor_dev_github_pullRequests,
  devOperationMetadataFor_dev_github_pushCommit,
  devOperationMetadataFor_dev_github_pushPlan,
  devOperationMetadataFor_dev_github_repository,
  devOperationMetadataFor_dev_gitlab_createPullRequest,
  devOperationMetadataFor_dev_gitlab_pullRequestSummaries,
  devOperationMetadataFor_dev_gitlab_repository,
  devOperationMetadataFor_dev_repo_list,
  devOperationMetadataFor_dev_taskFolder_archive,
  devOperationMetadataFor_dev_taskFolder_create,
  devOperationMetadataFor_dev_taskFolder_list,
  devOperationMetadataFor_dev_taskFolder_plan,
  devOperationMetadataFor_dev_taskFolder_remove,
  devOperationMetadataFor_dev_taskFolder_removePreview,
  devOperationMetadataFor_dev_taskFolder_review,
} from '@adea-ai/types/dev-runtime-operation-metadata'

import {
  describeError,
  isRemoteElsewhere,
  remoteWords,
  truncateUntrusted,
  type RemoteProvider,
} from '../source-control/remote-model'
import { run, type DevNavActionResult, type Execute } from '../sidebar/runtime-actions'
import { pullRequestBase, pullRequestBody } from './task-folders-model'

export type TaskFolderRequest = Readonly<{
  projectId: string
  taskName: string
  branchName?: string
  members: readonly Readonly<{ repoId: string; baseRef: string }>[]
}>

function requestBody(request: TaskFolderRequest) {
  return {
    projectId: request.projectId,
    taskName: request.taskName,
    ...(request.branchName ? { branchName: request.branchName } : {}),
    members: request.members.map((member) => ({
      repoId: member.repoId,
      baseRef: member.baseRef,
    })),
  }
}

export async function listProjectRepos(
  runtime: Execute,
  scope: Scope,
  projectId: string
): Promise<DevNavActionResult<readonly Repo[]>> {
  const result = await run<{ items: readonly Repo[] }>(
    runtime,
    devOperationMetadataFor_dev_repo_list,
    { scope, body: { projectId, limit: 500 } }
  )
  return result.ok ? { ok: true, value: result.value.items } : result
}

export function planTaskFolder(
  runtime: Execute,
  scope: Scope,
  request: TaskFolderRequest
): Promise<DevNavActionResult<TaskFolderPlan>> {
  return run(runtime, devOperationMetadataFor_dev_taskFolder_plan, {
    scope,
    body: requestBody(request),
  })
}

export function createTaskFolder(
  runtime: Execute,
  scope: Scope,
  request: TaskFolderRequest,
  planDigest: string
): Promise<DevNavActionResult<TaskFolder>> {
  return run(runtime, devOperationMetadataFor_dev_taskFolder_create, {
    scope,
    body: { ...requestBody(request), planDigest },
  })
}

export async function listTaskFolders(
  runtime: Execute,
  scope: Scope,
  projectId: string
): Promise<DevNavActionResult<readonly TaskFolder[]>> {
  const result = await run<TaskFolderList>(runtime, devOperationMetadataFor_dev_taskFolder_list, {
    scope,
    body: { projectId },
  })
  return result.ok ? { ok: true, value: result.value.items } : result
}

export function reviewTaskFolder(
  runtime: Execute,
  scope: Scope,
  folder: TaskFolder
): Promise<DevNavActionResult<TaskFolderReview>> {
  return run(runtime, devOperationMetadataFor_dev_taskFolder_review, {
    scope,
    body: { taskFolderId: folder.id },
  })
}

export function archiveTaskFolder(
  runtime: Execute,
  scope: Scope,
  folder: TaskFolder
): Promise<DevNavActionResult<TaskFolder>> {
  return run(runtime, devOperationMetadataFor_dev_taskFolder_archive, {
    scope,
    body: { taskFolderId: folder.id, expectedVersion: folder.version },
  })
}

export function previewTaskFolderRemoval(
  runtime: Execute,
  scope: Scope,
  folder: TaskFolder
): Promise<DevNavActionResult<TaskFolderRemovePlan>> {
  return run(runtime, devOperationMetadataFor_dev_taskFolder_removePreview, {
    scope,
    body: { taskFolderId: folder.id, expectedVersion: folder.version },
  })
}

export function removeTaskFolder(
  runtime: Execute,
  scope: Scope,
  plan: TaskFolderRemovePlan
): Promise<DevNavActionResult<TaskFolder>> {
  return run(runtime, devOperationMetadataFor_dev_taskFolder_remove, {
    scope,
    body: { taskFolderId: plan.taskFolderId, planDigest: plan.digest },
  })
}

/** A refused call as Source control's error helpers read it. */
const asReply = (result: Readonly<{ message: string; code?: string }>) => ({
  error: { code: result.code ?? 'error', message: result.message },
})

const repoTarget = (repoId: string) => ({
  kind: 'repository',
  id: repoId,
  generation: 0,
})

/** The forge that owns a repository's remote, or 'elsewhere' (any other host, or none). */
export async function detectForge(
  runtime: Execute,
  scope: Scope,
  repoId: string
): Promise<DevNavActionResult<RemoteProvider | 'elsewhere'>> {
  for (const forge of ['github', 'gitlab'] as const) {
    const result = await run<GitHubRepository>(
      runtime,
      forge === 'github'
        ? devOperationMetadataFor_dev_github_repository
        : devOperationMetadataFor_dev_gitlab_repository,
      { scope, body: { repoId }, resource: repoTarget(repoId) }
    )
    if (result.ok) return { ok: true, value: forge }
    if (!isRemoteElsewhere(asReply(result)))
      return { ok: false, message: describeError(asReply(result), forge) }
  }
  return { ok: true, value: 'elsewhere' }
}

export type MemberTarget = Readonly<{
  repoId: string
  relativePath: string
  baseRef: string
  worktreeId: string
  generation: number
}>

type PullRequestRead = Readonly<{
  id: string
  number: number
  headRef: string
  url?: string
  reconciled?: boolean
}>

export type OpenedPullRequest = Readonly<{
  forge: RemoteProvider
  number: number
  url?: string
  /** The branch already had an open request; nothing was pushed or created. */
  existing: boolean
}>

/**
 * Push a member's task branch and open its draft pull or merge request, or find the one that is
 * open already. The same operations, bodies and bindings as Source control's Push and Create draft.
 */
export async function openMemberPullRequest(
  runtime: Execute,
  scope: Scope,
  folder: TaskFolder,
  member: MemberTarget
): Promise<DevNavActionResult<OpenedPullRequest>> {
  const forge = await detectForge(runtime, scope, member.repoId)
  if (!forge.ok) return forge
  if (forge.value === 'elsewhere')
    return {
      ok: false,
      message: `${member.relativePath}'s remote is not on GitHub or GitLab. Push it from Source control.`,
    }
  const provider = forge.value
  const worktree = {
    kind: 'worktree',
    id: member.worktreeId,
    generation: member.generation,
  }
  const status = await run<{ headRef?: string; headSha?: string }>(
    runtime,
    devOperationMetadataFor_dev_git_status,
    {
      scope,
      body: { worktreeId: member.worktreeId, limit: 1 },
      resource: worktree,
    }
  )
  if (!status.ok) return { ok: false, message: describeError(asReply(status), 'git') }
  const headRef = status.value.headRef
  const headSha = status.value.headSha
  if (!headRef || !headSha)
    return { ok: false, message: `${member.relativePath} is not on a branch.` }
  const base = pullRequestBase(member.baseRef)
  if (!base)
    return {
      ok: false,
      message: `${member.relativePath} started from ${member.baseRef}, not a branch. Choose a base in Source control.`,
    }
  const open = await run<{ items: readonly PullRequestRead[] }>(
    runtime,
    provider === 'gitlab'
      ? devOperationMetadataFor_dev_gitlab_pullRequestSummaries
      : devOperationMetadataFor_dev_github_pullRequests,
    {
      scope,
      body: { repoId: member.repoId, state: 'open', limit: 50 },
      resource: repoTarget(member.repoId),
    }
  )
  if (!open.ok) return { ok: false, message: describeError(asReply(open), provider) }
  const found = open.value.items.find((pr) => pr.headRef === headRef)
  if (found)
    return {
      ok: true,
      value: {
        forge: provider,
        number: found.number,
        existing: true,
        ...(found.url ? { url: found.url } : {}),
      },
    }
  // GitHub pushes through its provider; every other remote is a plain git push to origin.
  const viaGitHub = provider === 'github'
  const pushTarget = viaGitHub ? repoTarget(member.repoId) : worktree
  const plan = await run<{
    id: string
    digest: string
    blockers: readonly { message: string }[]
  }>(
    runtime,
    viaGitHub
      ? devOperationMetadataFor_dev_github_pushPlan
      : devOperationMetadataFor_dev_git_pushPlan,
    {
      scope,
      body: viaGitHub
        ? {
            repoId: member.repoId,
            worktreeId: member.worktreeId,
            ref: headRef,
            expectedLocalSha: headSha,
          }
        : {
            worktreeId: member.worktreeId,
            ref: headRef,
            expectedLocalSha: headSha,
          },
      resource: pushTarget,
    }
  )
  if (!plan.ok)
    return {
      ok: false,
      message: describeError(asReply(plan), viaGitHub ? 'github' : 'git'),
    }
  if (plan.value.blockers.length > 0)
    return {
      ok: false,
      message: plan.value.blockers.map((blocker) => truncateUntrusted(blocker.message)).join('; '),
    }
  const pushed = await run(
    runtime,
    viaGitHub
      ? devOperationMetadataFor_dev_github_pushCommit
      : devOperationMetadataFor_dev_git_pushCommit,
    {
      scope,
      body: { planId: plan.value.id, planDigest: plan.value.digest },
      resource: pushTarget,
    }
  )
  if (!pushed.ok)
    return {
      ok: false,
      message: describeError(asReply(pushed), viaGitHub ? 'github' : 'git'),
    }
  const created = await run<PullRequestRead>(
    runtime,
    provider === 'gitlab'
      ? devOperationMetadataFor_dev_gitlab_createPullRequest
      : devOperationMetadataFor_dev_github_createPullRequest,
    {
      scope,
      body: {
        repoId: member.repoId,
        headRef,
        baseRef: base,
        title: truncateUntrusted(folder.taskName, 200),
        body: pullRequestBody(folder, member.relativePath),
        draft: true,
      },
      resource: repoTarget(member.repoId),
    }
  )
  if (!created.ok) return { ok: false, message: describeError(asReply(created), provider) }
  return {
    ok: true,
    value: {
      forge: provider,
      number: created.value.number,
      existing: created.value.reconciled === true,
      ...(created.value.url ? { url: created.value.url } : {}),
    },
  }
}

/** "Draft merge request !12 created." / "Pull request #4 is already open." */
export function openedSentence(opened: OpenedPullRequest): string {
  const words = remoteWords[opened.forge]
  const mark = opened.forge === 'gitlab' ? `!${opened.number}` : `#${opened.number}`
  return opened.existing
    ? `${words.section} ${mark} is already open.`
    : `Draft ${words.noun} ${mark} created.`
}
