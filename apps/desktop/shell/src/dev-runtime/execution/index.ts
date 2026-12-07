// The execution providers this host serves (adea#325): Local (#327) and Worktree (#328), each
// registered once in the contract's provider registry. Sandbox (#329) registers its own when it
// ships; until then asking for it is `unsupported_mode`.
import {
  createExecutionProviderRegistry,
  type ExecutionProviderRegistry,
  type SessionExecutionContext,
} from '../../../../../../packages/types/src/execution-mode'
import type { MachinePrerequisites } from '../../../../../../packages/types/src/machine-prerequisites'
import {
  planSessionLifecycle,
  type SessionLifecycleAction,
  type SessionLifecyclePlan,
  type SessionWorkState,
} from '../../../../../../packages/types/src/session-execution-routing'
import type { DevScope } from '../authority'
import type { GitButlerHost } from '../../gitbutler/host'
import type { RepoRecord, WorktreeService } from '../worktrees/service'
import { storedSessionContext } from './common'
import { createLocalExecutionProvider, type LocalExecutionProvider } from './local-provider'
import {
  createWorktreeExecutionProvider,
  type WorktreeExecutionProvider,
} from './worktree-provider'

export { storedSessionContext } from './common'
export { LOCAL_SHARED_FOLDER_NOTE } from './local-provider'

export type HostExecutionProviders = Readonly<{
  registry: ExecutionProviderRegistry
  local: LocalExecutionProvider
  worktree: WorktreeExecutionProvider
  /**
   * Stops a stored session's execution context (its tab closed): the session's GitButler claims
   * end, or its worktree leases are released. Nothing on disk changes. Never throws.
   */
  stopSession(
    session: Parameters<typeof storedSessionContext>[0],
    worktreeKind?: 'primary' | 'managed' | 'external'
  ): Promise<SessionExecutionContext | undefined>
  /**
   * One of the five session lifecycle actions (adea#338), on the session's own provider. Closing
   * a pane and disconnecting a client never reach a provider; stopping releases claims or leases;
   * archiving keeps the resource; deleting removes it only when `planSessionLifecycle` allows
   * (never while it is dirty, unpushed or unproven, unless the loss was confirmed), and the
   * provider's own cleanup checks still apply.
   */
  applySessionLifecycle(
    action: SessionLifecycleAction,
    session: Parameters<typeof storedSessionContext>[0],
    options?: Readonly<{
      worktreeKind?: 'primary' | 'managed' | 'external'
      work?: SessionWorkState
      confirmedLoss?: boolean
    }>
  ): Promise<Readonly<{ plan: SessionLifecyclePlan; context?: SessionExecutionContext }>>
}>

export function createHostExecutionProviders(
  input: Readonly<{
    scope: DevScope
    platform?: NodeJS.Platform
    worktrees: WorktreeService
    baseDirFor: (repo: RepoRecord) => string
    defaultBaseRef?: (projectId: string) => string | undefined
    gitButler?: GitButlerHost
    copyEnvFiles?: () => boolean
    prerequisites?: MachinePrerequisites
  }>
): HostExecutionProviders {
  const local = createLocalExecutionProvider({
    scope: input.scope,
    ...(input.platform ? { platform: input.platform } : {}),
    worktrees: input.worktrees,
    ...(input.gitButler ? { gitButler: input.gitButler } : {}),
    ...(input.prerequisites ? { prerequisites: input.prerequisites } : {}),
  })
  const worktree = createWorktreeExecutionProvider({
    scope: input.scope,
    ...(input.platform ? { platform: input.platform } : {}),
    worktrees: input.worktrees,
    baseDirFor: input.baseDirFor,
    ...(input.defaultBaseRef ? { defaultBaseRef: input.defaultBaseRef } : {}),
    ...(input.gitButler
      ? {
          gitButlerGuard: (action: 'checkout', repoRoot?: string) =>
            input.gitButler!.gitWriteGuard(action, repoRoot),
          gitButlerMode: () => input.gitButler!.gitButlerMode(),
        }
      : {}),
    ...(input.copyEnvFiles ? { copyEnvFiles: input.copyEnvFiles } : {}),
    ...(input.prerequisites ? { prerequisites: input.prerequisites } : {}),
  })
  const registry = createExecutionProviderRegistry()
  registry.register(local)
  registry.register(worktree)
  return {
    registry,
    local,
    worktree,
    async stopSession(session, worktreeKind) {
      const context = storedSessionContext(session, input.scope, worktreeKind)
      if (!context) return undefined
      try {
        return await registry.get(context.mode).stop(context)
      } catch {
        return undefined
      }
    },
    async applySessionLifecycle(action, session, options = {}) {
      const plan = planSessionLifecycle(action, options.work, options.confirmedLoss)
      if (plan.state === 'blocked' || action === 'close_pane' || action === 'detach_client')
        return { plan }
      const context = storedSessionContext(session, input.scope, options.worktreeKind)
      if (!context) return { plan }
      const provider = registry.get(context.mode)
      if (action === 'stop_session') return { plan, context: await provider.stop(context) }
      if (action === 'archive_session') return { plan, context: await provider.archive(context) }
      await provider.remove(context)
      return { plan }
    },
  }
}
