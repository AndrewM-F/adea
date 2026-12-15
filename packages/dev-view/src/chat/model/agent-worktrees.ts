// The worktree facts and the one worktree mutation that agent switching, forking (adea#399) and
// comparisons (adea#402) need: the source checkout's exact revision and whether it has
// uncommitted changes, and a new isolated worktree started from that revision on this machine.
import type { GitStatus, Scope, Worktree } from '@adea-ai/types/dev-runtime'
import {
  devOperationMetadataFor_dev_git_status,
  devOperationMetadataFor_dev_worktree_create,
  devOperationMetadataFor_dev_worktree_list,
} from '@adea-ai/types/dev-runtime-operation-metadata'

import { run, type Execute } from '../../sidebar/runtime-actions'

export type WorktreeBase = Readonly<{
  worktree: Worktree
  /** The commit the source checkout is on; a new worktree starts exactly here. */
  headSha?: string
  /** Uncommitted and untracked entries in the source checkout; a new worktree does not carry them. */
  dirtyEntries?: number
}>

export class AgentWorktreeError extends Error {
  readonly code?: string
  constructor(message: string, code?: string) {
    super(message)
    this.name = 'AgentWorktreeError'
    this.code = code
  }
}

/** Reads the session's worktree record and its current revision (`dev.worktree.list`, `dev.git.status`). */
export async function readWorktreeBase(
  runtime: Execute,
  scope: Scope,
  input: Readonly<{ projectId: string; worktreeId: string }>
): Promise<WorktreeBase> {
  const listed = await run<{ items?: readonly Worktree[] }>(
    runtime,
    devOperationMetadataFor_dev_worktree_list,
    { scope, body: { projectId: input.projectId, archived: false, limit: 500 } }
  )
  if (!listed.ok) throw new AgentWorktreeError(listed.message, listed.code)
  const worktree = listed.value?.items?.find((item) => item.id === input.worktreeId)
  if (!worktree) throw new AgentWorktreeError('This session’s worktree was not found.', 'not_found')
  const status = await run<GitStatus>(runtime, devOperationMetadataFor_dev_git_status, {
    scope,
    body: { worktreeId: worktree.id, limit: 500 },
    resource: { kind: 'worktree', id: worktree.id, generation: worktree.generation },
  })
  const headSha = (status.ok ? status.value?.headSha : undefined) ?? worktree.headSha
  return {
    worktree,
    ...(headSha ? { headSha } : {}),
    ...(status.ok && Array.isArray(status.value?.entries)
      ? { dirtyEntries: status.value.entries.length }
      : {}),
  }
}

/**
 * Creates a worktree from an exact commit (`dev.worktree.create`). The idempotency key makes a
 * retry return the worktree the first attempt made instead of a second one.
 */
export async function createWorktreeAt(
  runtime: Execute,
  scope: Scope,
  input: Readonly<{
    projectId: string
    repoId: string
    baseSha: string
    branchName: string
    idempotencyKey: string
  }>
): Promise<string> {
  const created = await run<{ worktree?: { id?: unknown } }>(
    runtime,
    devOperationMetadataFor_dev_worktree_create,
    {
      scope,
      body: {
        projectId: input.projectId,
        repoId: input.repoId,
        baseRef: input.baseSha,
        branchName: input.branchName,
      },
      idempotencyKey: input.idempotencyKey,
    }
  )
  if (!created.ok) throw new AgentWorktreeError(created.message, created.code)
  const id = created.value?.worktree?.id
  if (typeof id !== 'string')
    throw new AgentWorktreeError('The runtime returned an unreadable worktree.')
  return id
}

/** A short, collision-resistant branch suffix from an id. */
export function branchSuffix(id: string): string {
  return (
    id
      .replace(/[^a-z0-9]/gi, '')
      .slice(0, 8)
      .toLowerCase() || 'x'
  )
}
