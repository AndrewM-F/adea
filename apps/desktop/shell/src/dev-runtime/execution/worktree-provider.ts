// Worktree execution provider (adea#328): each Worktree session gets one git worktree of its
// own on the project's host, created from the chosen ref or adopted, and every pane of the
// session (agents, shells, dev servers, editors) works in that one path.
//
// This is a provider over the #165 worktree service, not a second implementation: creation (with
// its per-repo lock, idempotency, `.worktreeinclude` copy and approved bootstrap), adoption,
// leases, archive, merge-back and the cleanup state machine are the service's. The provider maps
// them onto the execution contract and adds only what a session needs:
// - one worktree per session: a retried prepare for the same session reuses its worktree;
// - panes hold leases tagged with the session, so stopping the session releases exactly its own;
// - a failed setup leaves the worktree inspectable and retryable, never deleted;
// - archive is lossless, and remove plans the service's cleanup and refuses, with its blockers,
//   while the worktree holds uncommitted, untracked or unpushed work or a live lease. The branch is
//   never deleted here.
import { realpathSync } from 'node:fs'

import {
  assertExecutionUnchanged,
  ExecutionError,
  executionCapabilities,
  routableExecutionContext,
  type ExecutionHostFacts,
  type ExecutionModeCapability,
  type ExecutionPrepareRequest,
  type ExecutionProvider,
  type SessionExecutionContext,
} from '../../../../../../packages/types/src/execution-mode'
import { LOCAL_FOLDER_HOST_ID } from '../../../../../../packages/types/src/machine-host'
import type { MachinePrerequisites } from '../../../../../../packages/types/src/machine-prerequisites'
import type { DevScope } from '../authority'
import type { BootstrapApproval, BootstrapWorkflow } from '../worktrees/bootstrap'
import { WorktreeError } from '../worktrees/errors'
import type { LeaseOwnerKind, LeaseRecord } from '../worktrees/leases'
import type { RepoRecord, WorktreeRecord, WorktreeService } from '../worktrees/service'
import {
  assertOwnHost,
  ownHostId,
  ProviderExecutionError,
  repoForBase,
  withPrerequisites,
} from './common'

/** What a Worktree session may add to the contract's request. */
type WorktreePrepareRequest = ExecutionPrepareRequest &
  Readonly<{
    /** The ref the worktree starts from; else the project's default base, else the repo's. */
    baseRef?: string
    /** Fetch the base from its remote first. */
    updateBase?: boolean
    /** Adopt this existing worktree of the repository instead of creating one. */
    adoptPath?: string
    /** An approved bootstrap to run once the worktree exists. */
    bootstrap?: Readonly<{ workflow: BootstrapWorkflow; approval: BootstrapApproval }>
  }>

/** A pane's hold on its session's worktree. */
type PaneLease = Readonly<{ leaseId: string; path: string; generation: number }>

/** Branch, base and head of a session's worktree, for a merge request or a handoff. */
type WorktreeHandoff = Readonly<{
  worktreeId: string
  path: string
  branch?: string
  baseRef?: string
  baseSha?: string
  headSha?: string
}>

export type WorktreeExecutionProviderInput = Readonly<{
  scope: DevScope
  platform?: NodeJS.Platform
  worktrees: Pick<
    WorktreeService,
    | 'listRepos'
    | 'listWorktrees'
    | 'getWorktree'
    | 'createWorktree'
    | 'adoptWorktree'
    | 'archiveWorktree'
    | 'unarchiveWorktree'
    | 'retryBootstrap'
    | 'bindBootstrap'
    | 'leases'
    | 'planCleanup'
    | 'commitCleanup'
    | 'ensurePrimaryWorktree'
  >
  /** Where the repository's worktrees go (the worktree register's own rule). */
  baseDirFor: (repo: RepoRecord) => string
  /** The project's default base ref, when it has one. */
  defaultBaseRef?: (projectId: string) => string | undefined
  /** Throws while GitButler manages the checkout (no new worktrees there). */
  gitButlerGuard?: (action: 'checkout', repoRoot?: string) => void
  /** True while GitButler manages the checkout. */
  gitButlerMode?: () => boolean
  /** Settings › Source control › "Copy into new worktrees". */
  copyEnvFiles?: () => boolean
  prerequisites?: MachinePrerequisites
  machineId?: string
}>

export type WorktreeExecutionProvider = ExecutionProvider &
  Readonly<{
    prepare(request: WorktreePrepareRequest): Promise<SessionExecutionContext>
    /** A pane joins the session: it gets the session's path and a lease on it. */
    attachPane(
      context: SessionExecutionContext,
      pane: Readonly<{ kind: LeaseOwnerKind; id: string }>
    ): PaneLease
    detachPane(context: SessionExecutionContext, leaseId: string): void
    /** Runs the session's bound bootstrap again after a failure. */
    retrySetup(context: SessionExecutionContext): Promise<SessionExecutionContext>
    unarchive(context: SessionExecutionContext): Promise<SessionExecutionContext>
    handoff(context: SessionExecutionContext): WorktreeHandoff
  }>

const SESSION_OWNER = (sessionId: string) => `session:${sessionId}/`
/** The lease the service grants a new worktree's first terminal. */
const STARTUP_OWNER = 'terminal:startup'

function toExecutionError(error: unknown): ExecutionError {
  if (error instanceof ExecutionError) return error
  if (error instanceof WorktreeError) {
    const retryable = error.retryable
    const code =
      error.code === 'unauthorized_root' || error.code === 'not_git_repo'
        ? 'prerequisite_missing'
        : error.code === 'stale_generation'
          ? 'stale_context'
          : 'provider_failed'
    return new ProviderExecutionError(code, error.message, error.code, [], retryable)
  }
  const candidate = error as { code?: unknown; message?: unknown } | undefined
  if (candidate && typeof candidate.code === 'string' && typeof candidate.message === 'string')
    return new ProviderExecutionError('provider_failed', candidate.message, candidate.code)
  return new ExecutionError(
    'provider_failed',
    error instanceof Error ? error.message : 'the worktree could not be prepared'
  )
}

export function createWorktreeExecutionProvider(
  input: WorktreeExecutionProviderInput
): WorktreeExecutionProvider {
  const platform = input.platform ?? process.platform
  const hostId = ownHostId(input.scope)
  const machineId = input.machineId ?? hostId
  const service = input.worktrees

  function find(worktreeId: string): WorktreeRecord | undefined {
    try {
      return service.getWorktree(input.scope, worktreeId)
    } catch (error) {
      if (error instanceof WorktreeError && error.code === 'not_found') return undefined
      throw error
    }
  }

  function stateOf(record: WorktreeRecord): SessionExecutionContext['state'] {
    if (record.archived || record.lifecycle === 'archived') return 'archived'
    if (record.lifecycle === 'ready') {
      if (record.bootstrap.state === 'running') return 'preparing'
      if (record.bootstrap.state === 'failed' || record.bootstrap.state === 'cancelled')
        return 'failed'
      return 'ready'
    }
    if (
      record.lifecycle === 'discovered' ||
      record.lifecycle === 'authorizing' ||
      record.lifecycle === 'creating' ||
      record.lifecycle === 'bootstrapping'
    )
      return 'preparing'
    return 'failed'
  }

  function contextOf(
    base: Pick<SessionExecutionContext, 'sessionId' | 'projectId'>,
    record: WorktreeRecord
  ): SessionExecutionContext {
    return {
      sessionId: base.sessionId,
      projectId: base.projectId,
      hostId,
      mode: 'worktree',
      resource: {
        kind: 'worktree',
        worktreeId: record.id,
        path: record.canonicalRoot,
        ...(record.branchRef ? { branch: record.branchRef } : {}),
      },
      state: stateOf(record),
      generation: record.generation,
    }
  }

  function requireWorktree(context: SessionExecutionContext): WorktreeRecord {
    assertExecutionUnchanged(
      { hostId: assertOwnHost(context.hostId, input.scope), mode: context.mode },
      { hostId, mode: 'worktree' }
    )
    if (context.resource.kind !== 'worktree')
      throw new ExecutionError('context_unavailable', 'a Worktree session works in a worktree')
    const record = find(context.resource.worktreeId)
    if (!record) throw new ExecutionError('context_unavailable', 'the session worktree is gone')
    if (record.canonicalRoot !== context.resource.path)
      throw new ExecutionError('context_unavailable', 'the session worktree moved')
    return record
  }

  /** Whether a lease belongs to the session or is the startup lease on its worktree. */
  function isSessionLease(lease: LeaseRecord, sessionPrefix: string): boolean {
    return (
      lease.state !== 'released' &&
      (lease.ownerId.startsWith(sessionPrefix) || lease.ownerId === STARTUP_OWNER)
    )
  }

  function releaseSessionLeases(worktreeId: string, sessionId: string): void {
    const sessionPrefix = SESSION_OWNER(sessionId)
    let leaseIds: string[] | undefined
    for (const view of service.leases.list(worktreeId)) {
      const lease = view.lease
      if (isSessionLease(lease, sessionPrefix)) (leaseIds ??= []).push(lease.id)
    }
    if (!leaseIds) return
    for (const leaseId of leaseIds)
      service.leases.release({ scope: input.scope, worktreeId, leaseId })
  }

  function ownsSessionLease(worktreeId: string, sessionId: string, leaseId: string): boolean {
    const sessionPrefix = SESSION_OWNER(sessionId)
    for (const view of service.leases.list(worktreeId)) {
      const lease = view.lease
      if (lease.id === leaseId && isSessionLease(lease, sessionPrefix)) return true
    }
    return false
  }

  function baseRefFor(repo: RepoRecord, request: WorktreePrepareRequest): Promise<string> {
    const chosen = request.baseRef ?? input.defaultBaseRef?.(request.projectId)
    if (chosen) return Promise.resolve(chosen)
    if (repo.defaultBranch) return Promise.resolve(repo.defaultBranch)
    // The branch the project's own checkout is on, read (never changed) on this host.
    return service
      .ensurePrimaryWorktree({ scope: input.scope, repoId: repo.id })
      .then((primary) => primary?.branchRef?.replace(/^refs\/heads\//, '') ?? 'HEAD')
      .catch(() => 'HEAD')
  }

  return {
    mode: 'worktree',

    async capability(facts: ExecutionHostFacts): Promise<ExecutionModeCapability> {
      const base = executionCapabilities({
        ...facts,
        hostId: LOCAL_FOLDER_HOST_ID,
        platform,
        gitButlerMode: facts.gitButlerMode ?? input.gitButlerMode?.() ?? false,
      }).worktree
      return withPrerequisites(base, input.prerequisites, machineId)
    },

    async prepare(request: WorktreePrepareRequest): Promise<SessionExecutionContext> {
      request.signal?.throwIfAborted()
      assertOwnHost(request.hostId, input.scope)
      const repo = repoForBase(service.listRepos(input.scope), request.projectId, request.basePath)
      if (repo.kind !== 'git')
        throw new ExecutionError('unsupported_mode', 'worktrees need a git repository')
      try {
        input.gitButlerGuard?.('checkout', repo.canonicalRoot)
      } catch (error) {
        throw new ExecutionError(
          'unsupported_mode',
          error instanceof Error ? error.message : 'GitButler manages this checkout'
        )
      }
      if (request.adoptPath !== undefined) {
        try {
          const adopted = await service.adoptWorktree({
            scope: input.scope,
            repoId: repo.id,
            projectId: request.projectId,
            worktreePath: request.adoptPath,
          })
          return contextOf(request, adopted)
        } catch (error) {
          throw toExecutionError(error)
        }
      }
      const before = new Set<string>()
      for (const record of service.listWorktrees({ scope: input.scope, repoId: repo.id }))
        before.add(record.id)
      try {
        const result = await service.createWorktree({
          scope: input.scope,
          repoId: repo.id,
          projectId: request.projectId,
          baseRef: await baseRefFor(repo, request),
          ...(request.name ? { branchName: request.name } : {}),
          worktreeBaseDir: input.baseDirFor(repo),
          // One worktree per session: a retry after a timeout or a lost reply gets the same one.
          idempotencyKey: `execution-session:${request.sessionId}`,
          ...(request.updateBase ? { updateBase: true } : {}),
          ...(input.copyEnvFiles?.() ? { copyEnvFiles: true } : {}),
          ...(request.bootstrap
            ? {
                bootstrapWorkflow: request.bootstrap.workflow,
                bootstrapApproval: request.bootstrap.approval,
              }
            : {}),
          ...(request.signal ? { signal: request.signal } : {}),
        })
        if (request.bootstrap)
          service.bindBootstrap({
            worktreeId: result.worktree.id,
            workflow: request.bootstrap.workflow,
            approval: request.bootstrap.approval,
          })
        // A replayed key answers with the stored result: read the record as it stands now.
        return contextOf(request, find(result.worktree.id) ?? result.worktree)
      } catch (error) {
        // A setup that failed after the worktree exists leaves it as it is, inspectable and
        // retryable: the session gets a failed context on it, never a deletion.
        const made = service
          .listWorktrees({ scope: input.scope, repoId: repo.id })
          .find((record) => !before.has(record.id) && record.kind === 'managed')
        if (made && made.lifecycle === 'failed') {
          if (request.bootstrap)
            service.bindBootstrap({
              worktreeId: made.id,
              workflow: request.bootstrap.workflow,
              approval: request.bootstrap.approval,
            })
          return contextOf(request, made)
        }
        throw toExecutionError(error)
      }
    },

    async resume(context: SessionExecutionContext): Promise<SessionExecutionContext> {
      assertExecutionUnchanged(
        { hostId: assertOwnHost(context.hostId, input.scope), mode: context.mode },
        { hostId, mode: 'worktree' }
      )
      const failed = (): SessionExecutionContext =>
        context.state === 'failed'
          ? context
          : { ...context, state: 'failed', generation: context.generation + 1 }
      if (context.resource.kind !== 'worktree') return failed()
      const record = find(context.resource.worktreeId)
      // The exact worktree or nothing: never the base checkout, never another worktree.
      if (!record || record.canonicalRoot !== context.resource.path) return failed()
      if (record.lifecycle === 'quarantined' || record.lifecycle === 'cleaned') return failed()
      try {
        if (realpathSync(record.canonicalRoot) !== record.canonicalRoot) return failed()
      } catch {
        return failed()
      }
      return contextOf(context, record)
    },

    async stop(context: SessionExecutionContext): Promise<SessionExecutionContext> {
      const record = requireWorktree(context)
      releaseSessionLeases(record.id, context.sessionId)
      // Releasing leases only changes the lease store; the record read a moment
      // ago is still the worktree's current record.
      return contextOf(context, record)
    },

    async archive(context: SessionExecutionContext): Promise<SessionExecutionContext> {
      const record = requireWorktree(context)
      releaseSessionLeases(record.id, context.sessionId)
      if (record.archived) return contextOf(context, record)
      try {
        // Lossless: the checkout, its branch and every file stay.
        const archived = service.archiveWorktree({
          scope: input.scope,
          worktreeId: record.id,
          expectedGeneration: record.generation,
        })
        return contextOf(context, archived)
      } catch (error) {
        throw toExecutionError(error)
      }
    },

    async unarchive(context: SessionExecutionContext): Promise<SessionExecutionContext> {
      const record = requireWorktree(context)
      try {
        return contextOf(
          context,
          service.unarchiveWorktree({
            scope: input.scope,
            worktreeId: record.id,
            expectedGeneration: record.generation,
          })
        )
      } catch (error) {
        throw toExecutionError(error)
      }
    },

    async remove(context: SessionExecutionContext): Promise<void> {
      const record = requireWorktree(context)
      if (record.kind !== 'managed' || record.provenance !== 'adea')
        // An adopted worktree is the person's: the session lets go of it and nothing is deleted.
        return
      let plan
      try {
        plan = await service.planCleanup({
          scope: input.scope,
          worktreeId: record.id,
          expectedGeneration: record.generation,
          selectedSteps: ['quarantine_worktree', 'unregister_worktree', 'delete_quarantine'],
        })
      } catch (error) {
        throw toExecutionError(error)
      }
      if (plan.blockers.length > 0) {
        const codes = [...new Set(plan.blockers.map((blocker) => blocker.code))]
        throw new ProviderExecutionError(
          'provider_failed',
          `the worktree keeps its work: ${plan.blockers.map((blocker) => blocker.detail).join('; ')}`,
          'cleanup_blocked',
          codes
        )
      }
      let result
      try {
        result = await service.commitCleanup({ scope: input.scope, plan, digest: plan.digest })
      } catch (error) {
        throw toExecutionError(error)
      }
      if (result.state !== 'completed')
        throw new ProviderExecutionError(
          'provider_failed',
          'the worktree could not be removed completely; it is kept for recovery',
          result.state === 'recovery_required' ? 'recovery_required' : 'cleanup_partial'
        )
    },

    attachPane(context, pane): PaneLease {
      const ready = routableExecutionContext(context)
      const record = requireWorktree(ready)
      if (record.generation !== ready.generation)
        throw new ExecutionError('stale_context', 'the session worktree changed', true)
      try {
        const lease = service.leases.acquire({
          scope: input.scope,
          worktreeId: record.id,
          expectedGeneration: record.generation,
          ownerKind: pane.kind,
          ownerId: `${SESSION_OWNER(context.sessionId)}${pane.kind}:${pane.id}`,
        })
        return { leaseId: lease.id, path: record.canonicalRoot, generation: record.generation }
      } catch (error) {
        throw toExecutionError(error)
      }
    },

    detachPane(context, leaseId): void {
      const record = requireWorktree(context)
      if (!ownsSessionLease(record.id, context.sessionId, leaseId))
        throw new ExecutionError('context_unavailable', 'the pane holds no lease here')
      service.leases.release({ scope: input.scope, worktreeId: record.id, leaseId })
    },

    async retrySetup(context: SessionExecutionContext): Promise<SessionExecutionContext> {
      const record = requireWorktree(context)
      try {
        return contextOf(
          context,
          await service.retryBootstrap({ scope: input.scope, worktreeId: record.id })
        )
      } catch (error) {
        throw toExecutionError(error)
      }
    },

    handoff(context: SessionExecutionContext): WorktreeHandoff {
      const record = requireWorktree(context)
      return {
        worktreeId: record.id,
        path: record.canonicalRoot,
        ...(record.branchRef ? { branch: record.branchRef } : {}),
        ...(record.baseRef ? { baseRef: record.baseRef } : {}),
        ...(record.baseSha ? { baseSha: record.baseSha } : {}),
        ...(record.headSha ? { headSha: record.headSha } : {}),
      }
    },
  }
}
